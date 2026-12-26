import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { BackendDatabase } from "../db.js";
import { studioSegmentQueueReader } from "../server/drama-production-routes.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore, type JobRow } from "./pipeline-store.js";
import { EpisodeProductionService } from "./production.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { createStores } from "../stores/index.js";
import { recoverTasks } from "./pipeline/recovery.js";
import { readSegmentVideoDependencies } from "./pipeline/video-dependencies.js";

const clip = (id: string, patch: Record<string, unknown> = {}) => ({ id: `h3-${id}`, prompt: "saved prompt", productionClipProjection: { targetId: id }, ...patch });
const node = (id: string, segments: Array<Record<string, unknown>>, metadata = {}) => ({ id, type: "minimax-h3", metadata: { segments, ...metadata } });
const owner = { kind: "episode", id: "episode" } as const;
const native = { selectedVideoModel: "fixture::legacy", selectedVideoModelEnabled: false };

function fixture(t: TestContext) {
    const directory = mkdtempSync(join(tmpdir(), "studio-clip-dependencies-"));
    const file = join(directory, "runtime.sqlite");
    const db = new BackendDatabase(file);
    const store = new PipelineStore(file);
    const service = new EpisodeProductionService(db, undefined, directory);
    const pipeline = new DramaPipeline({ store, token: "t", segmentQueueReader: studioSegmentQueueReader(service) });
    t.after(() => { pipeline.stop(); store.close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
    db.upsertCanvasFolder({ id: "drama", name: "Drama", isDrama: true, createdAt: new Date().toISOString() });
    db.createCanvasProject({ id: "canvas", nodes: [
        node("scene", [clip("source", { tailFrameContinuation: true, result: "old.mp4" }), clip("dependent")]),
        node("cut", [clip("unrelated")]),
    ], connections: [] });
    db.upsertDramaEpisode({ id: owner.id, dramaId: "drama", episodeNumber: 1, title: "E", synopsis: "", canvasId: "canvas" });
    const source = { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 },
        segments: ["dependent", "unrelated", "head", "middle", "tail", "source"].map(id => ({ id })) };
    const draft = { ...service.getForRead(owner.id).draft, director: { schemaVersion: 1, engine: {
        commit: "a".repeat(40), patchVersion: "test", runtimeId: "test-engine", version: "4.3.9" }, source,
        sourceHash: "a".repeat(64), modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [] } };
    db.db.prepare("INSERT INTO episode_productions(episode_id,draft_json,updated_at) VALUES (?,?,?)").run(owner.id, JSON.stringify(draft), new Date().toISOString());
    const row = store.upsert({ dramaId: "drama", status: "running", mediaMode: "auto", reviewMode: "auto" });
    function enqueue(id: string, kind: "prompts" | "segment_prompt" | "segment_video", index: number, targetId: string, priority = 0) {
        store.enqueue({ id, dramaId: "drama", episodeId: owner.id, kind, stage: kind, dedupeKey: id, priority,
            payload: { episodeNumber: 1, segmentIndex: index, segmentId: targetId, canvasSegmentId: `h3-${targetId}` } });
    }
    enqueue("prompts", "prompts", 0, "");
    store.succeed("prompts", {});
    const reason = (jobId: string) => (pipeline.status("drama").segmentJobs as Array<{ jobId: string; waitReason: string }>).find(item => item.jobId === jobId)?.waitReason;
    return { db, store, pipeline, row, enqueue, reason };
}

test("dispatch and status follow same-node saved edges, not episode indexes, while preserving queue priority", t => {
    const { db, store, pipeline, row, enqueue, reason } = fixture(t);
    // Production order changed: the stored predecessor now has a higher
    // numeric slot and the segment in dependent's prior slot is unrelated.
    for (const [i, target] of ["unrelated", "dependent", "source"].entries()) {
        enqueue(`p-${target}`, "segment_prompt", i + 8, target);
        store.succeed(`p-${target}`, {});
        enqueue(target, "segment_video", i, target, target === "dependent" ? 9 : target === "unrelated" ? 2 : 1);
    }
    // 这一轮上一段没有留下任何选中成片（旧成片已被清掉）：重拍失败时接续段只能等它重试。
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_h3_segment", nodeId: "scene", segmentId: "h3-source",
        patch: { result: "" } }], { runtimeWrite: true });
    store.fail("source", "no output for this run");
    assert.match(reason("dependent") || "", /等待第 3 段重试/);
    assert.match(reason("unrelated") || "", /等待调度提交/);
    const launched: string[] = [];
    const internals = pipeline as unknown as { dispatch(row: unknown): void; launchJob(row: unknown, job: JobRow): void };
    t.mock.method(internals, "launchJob", (_row: unknown, job: JobRow) => { launched.push(job.id); });
    internals.dispatch(row);
    assert.deepEqual(launched, ["unrelated"], "the real scheduler claims an independent Clip despite a failed predecessor elsewhere");
    assert.equal(store.job("dependent")?.status, "queued");

    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_h3_segment", nodeId: "scene", segmentId: "h3-source",
        patch: { tailFrameContinuation: false } }], { operationId: "disable-saved-edge" });
    store.requeueForRetry("source");
    assert.match(reason("dependent") || "", /等待调度提交/, "a queued Clip reacts to the saved switch without resubmission");
    internals.dispatch(row);
    assert.deepEqual(launched, ["unrelated", "dependent", "source"], "removing the edge does not reorder the remaining ready jobs");
});

test("a restored history take and an edited take both still supply a pipeline tail frame", () => {
    const key = "video:archived", log = "historical-log";
    const take = clip("source", { tailFrameContinuation: true, result: "/old.mp4", resultStorageKey: key,
        generationLogId: log, results: [{ source: "restore", generationLogId: log, storageKey: key, productionSelection: { generationLogId: log } }] });
    const read = () => readSegmentVideoDependencies([node("scene", [take, clip("dependent")])], owner, {}, () => false).get("dependent");
    assert.equal(read()?.previousReady, true, "a take restored from an older version is still archived media");
    Object.assign(take, { inputOutdated: true });
    assert.equal(read()?.previousReady, true, "editing the prompt does not invalidate the archived take");
    Object.assign(take, { result: "", resultStorageKey: "" });
    assert.equal(read()?.previousReady, false, "without any selected take the dependent waits");
});

test("valid predecessor media from a prior manual run satisfies continuation without a scheduler row", t => {
    const { db, enqueue, store, reason } = fixture(t);
    enqueue("p-dependent", "segment_prompt", 0, "dependent");
    store.succeed("p-dependent", {});
    enqueue("dependent", "segment_video", 1, "dependent");
    enqueue("wrong-source", "segment_video", 0, "wrong-source");
    store.fail("wrong-source", "not the dependency");
    assert.match(reason("dependent") || "", /等待调度提交/);
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_h3_segment", nodeId: "scene", segmentId: "h3-source",
        patch: { result: "", inputOutdated: true } }], { runtimeWrite: true });
    assert.match(reason("dependent") || "", /上一画布 Clip.*尾帧/);
});

test("a failed retry does not invalidate the predecessor's archived take, while a live run still blocks the dependent", t => {
    const { db, store, pipeline, row, enqueue, reason } = fixture(t);
    for (const [i, id] of ["source", "dependent"].entries()) {
        enqueue(`prompt-${id}`, "segment_prompt", i, id);
        store.succeed(`prompt-${id}`, {});
        enqueue(id, "segment_video", i, id);
    }
    // 上一段这一轮没有留下选中成片：重拍失败时接续段只能等它重试。
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_h3_segment", nodeId: "scene", segmentId: "h3-source",
        patch: { result: "" } }], { runtimeWrite: true });
    store.fail("source", "old scheduler failure");
    const failedRow = store.job("source")!;
    const failedAt = Date.parse(failedRow.finished_at!);
    assert.match(reason("dependent") || "", /等待第 1 段重试/);
    const media = createStores(db).media.store(Buffer.from("test media; no provider"), { name: "manual.mp4", mimeType: "video/mp4", category: "output" });
    const log = (time: number) => db.createGenerationLog({
        projectId: "canvas", nodeId: "scene", segmentId: "h3-source", platform: "fixture", status: "success", source: "pipeline",
        runtimeTaskId: "manual-task", references: [], inputCounts: {}, params: {},
        startedAt: new Date(time - 1).toISOString(), finishedAt: new Date(time).toISOString(), durationMs: 1,
        outputs: [{ storageKey: media.storageKey, mimeType: "video/mp4" }],
    });
    const select = (logId: string, options: Record<string, unknown> = {}) => db.applyCanvasProjectOperations("canvas", undefined, [
        { type: "update_h3_segment", nodeId: "scene", segmentId: "h3-source",
            patch: { generationLogId: logId, resultStorageKey: media.storageKey, result: `/media/${encodeURIComponent(media.storageKey)}`, ...options } },
    ], { runtimeWrite: true });
    // 选回一个旧版本成片（日志早于这次失败，提示词也改过 → 过期）：文件还在就能接续，不再等上一段重试。
    const older = log(failedAt - 10);
    select(older.id, { inputOutdated: true });
    assert.match(reason("dependent") || "", /等待调度提交/, "an outdated archived take remains usable after the predecessor retry failed");
    select(older.id, { inputOutdated: false, tailFrameContinuation: false, videoContinuation: true });
    assert.match(reason("dependent") || "", /等待调度提交/);
    select(older.id, { tailFrameContinuation: true, videoContinuation: false });
    const active = db.createTask("active-h3", "canvas-h3-run", { projectId: "canvas", nodeId: "scene" }, {});
    select(older.id, { parentTaskId: active.id });
    assert.match(reason("dependent") || "", /等待第 1 段视频完成/, "a live run still blocks its dependent");
    select(older.id, { parentTaskId: "" });
    const launched: string[] = [];
    const internals = pipeline as unknown as { dispatch(row: unknown): void; launchJob(row: unknown, job: JobRow): void };
    t.mock.method(internals, "launchJob", (_row: unknown, job: JobRow) => { launched.push(job.id); });
    internals.dispatch(row);
    assert.deepEqual(launched, ["dependent"]);
    assert.deepEqual(store.job("source"), failedRow, "dependency resolution does not rewrite failure history");
});

test("no identifiable Clip fails closed; same index with a different prompt owner does not release it", t => {
    const { db, enqueue, store, reason } = fixture(t);
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_h3_segment", nodeId: "scene",
        segmentId: "h3-dependent", patch: { prompt: "", promptCustom: true } }]);
    enqueue("p-old", "segment_prompt", 0, "old");
    store.succeed("p-old", {});
    enqueue("dependent", "segment_video", 0, "dependent");
    assert.match(reason("dependent") || "", /提示词为空.*撰写/);
    enqueue("p-missing", "segment_prompt", 1, "missing");
    store.succeed("p-missing", {});
    enqueue("missing", "segment_video", 1, "missing");
    assert.match(reason("missing") || "", /缺少唯一的正式画布 Clip/);
});

test("video continuation and native latent match actual saved edge settings; another node starts independently", t => {
    const { db } = fixture(t);
    const stores = createStores(db);
    stores.settings.set("plugin:minimax-h3:defaults:v1", native);
    const nodes = [
        node("motion", [clip("a", { motionContextEnabled: true, resultStorageKey: "video:one", generationLogId: "video-log", runtimeTaskId: "active" }), clip("b")]),
        node("selected", [clip("c", { motionContextEnabled: true }), clip("d", { selectedVideoModelEnabled: true, selectedVideoModel: "custom::video" })]),
        node("video", [clip("e", { videoContinuation: true }), clip("f")]),
        node("different", [clip("g")]),
    ];
    const deps = readSegmentVideoDependencies(nodes, owner, native, id => id === "active", () => assert.fail("native latent must never use an ordinary video receipt"));
    assert.equal(deps.get("a"), null);
    assert.deepEqual(deps.get("b"), { previousSegmentId: "a", previousCanvasSegmentId: "h3-a", previousReady: true, previousActive: true, motionContext: true });
    assert.equal(deps.get("d"), null);
    assert.equal(deps.get("f")?.previousReady, false);
    assert.equal(deps.get("g"), null);
    const planner = new H3RunPlanner(stores);
    const headOnly = planner.plansFor({ projectId: "canvas", nodeId: "motion", segmentId: "h3-a", segmentIds: ["h3-a"] },
        { ...db.getCanvasProject("canvas")!, nodes });
    assert.deepEqual(headOnly.map(plan => [plan.segmentId, plan.continuation?.index]), [["h3-a", 1]]);
});

test("queued native ancestor protects downstream Clips even with a previously completed intermediate row", t => {
    const { db, store, enqueue, reason } = fixture(t);
    createStores(db).settings.set("plugin:minimax-h3:defaults:v1", native);
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "add_node", id: "native", nodeType: "minimax-h3", title: "Native group",
        position: { x: 0, y: 0 }, metadata: { segments: [
            clip("head", { motionContextEnabled: true }),
            clip("middle", { motionContextEnabled: true, resultStorageKey: "video:middle" }),
            clip("tail"),
        ] } }], { runtimeWrite: true });
    for (const [index, id] of ["head", "middle", "tail"].entries()) {
        enqueue(`p-${id}`, "segment_prompt", index, id);
        store.succeed(`p-${id}`, {});
        enqueue(id, "segment_video", index, id);
    }
    store.succeed("middle", {});
    assert.match(reason("tail") || "", /等待第 1 段的潜空间连续组完成/);
    store.setJobRecovery("tail", { videoSubmission: { command: { idempotencyKey: "not a safe task id" } } });
    assert.match(reason("tail") || "", /等待第 1 段的潜空间连续组完成/, "malformed snapshots cannot bypass the group");
    store.requeueForRetry("middle");
    store.fail("p-tail", "new prompt attempt not ready");
    store.setJobRecovery("tail", { videoSubmission: { command: { idempotencyKey: "owned-original-task" } } });
    assert.match(reason("tail") || "", /等待调度提交/, "an earlier frozen submission remains eligible for its same-key replay");
    store.upsert({ dramaId: "drama", reviewMode: "every" });
    assert.equal(reason("tail"), "等待审阅", "frozen replay preserves permission gates");
});

test("manual/MCP saved text releases only its formal target, with no matching prompt or fanout job; scheduler, status and preflight agree", t => {
    const { db, store, pipeline, row, enqueue, reason } = fixture(t);
    store.fail("prompts", "old fanout");
    enqueue("old-write", "segment_prompt", 0, "old-id");
    store.succeed("old-write", {});
    const history = store.job("old-write");
    enqueue("take", "segment_video", 0, "unrelated");
    const internals = pipeline as unknown as { dispatch(row: unknown): void; launchJob(row: unknown, job: JobRow): void };
    const launched: string[] = [];
    t.mock.method(internals, "launchJob", (_row: unknown, job: JobRow) => launched.push(job.id));
    const patch = (fields: Record<string, unknown>) => db.applyCanvasProjectOperations("canvas", undefined,
        [{ type: "update_h3_segment", nodeId: "cut", segmentId: "h3-unrelated", patch: fields }], { runtimeWrite: true });
    patch({ prompt: "", promptCustom: true });
    assert.match(reason("take") || "", /提示词为空.*撰写/);
    internals.dispatch(row);
    assert.deepEqual(launched, []);
    patch({ prompt: "subject_definitions:\nActor", promptCustom: true });
    assert.match(reason("take") || "", /尚未写完整/);
    patch({ prompt: "Current manually saved shot", referenceBindings: [{ id: "no-media" }] });
    assert.match(reason("take") || "", /修正本段参考图/);
    internals.dispatch(row);
    assert.deepEqual(launched, []);
    patch({ referenceBindings: [] });
    assert.match(reason("take") || "", /等待调度提交/);
    internals.dispatch(row);
    internals.dispatch(row);
    assert.deepEqual(launched, ["take"]);
    assert.deepEqual(store.job("old-write"), history);
    assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM tasks").get()?.n, 0);
});

test("restart closes abandoned direct-write display rows by the saved target, once, without touching real writers, receipts or history", async t => {
    const { db, store, pipeline, enqueue, reason } = fixture(t);
    const raw = db.db;
    const clear = (physical: string, nodeId: string) => db.applyCanvasProjectOperations("canvas", undefined,
        [{ type: "update_h3_segment", nodeId, segmentId: physical, patch: { prompt: "", promptCustom: true } }]);
    clear("h3-dependent", "scene");
    clear("h3-unrelated", "cut");
    const seed = (id: string, segmentId: string, taskId?: string) => {
        enqueue(id, "segment_prompt", 0, segmentId);
        store.setJobRecovery(id, { directWrite: true, ...(taskId ? { recoveryTaskId: taskId } : {}),
            // The missing target occupies the saved Clip's old ordinal.
            canvasSegmentId: "h3-" + segmentId });
        raw.prepare(`INSERT INTO episode_segment_prompt_states(episode_id,segment_id,prompt_status,task_id,updated_at)
            VALUES (?,?,'queued',?,?) ON CONFLICT(episode_id,segment_id) DO UPDATE SET prompt_status='queued',task_id=excluded.task_id`)
            .run(owner.id, segmentId, taskId ?? null, new Date().toISOString());
    };
    seed("saved", "source");
    seed("empty", "dependent", "pruned-text-task");
    seed("old-id", "deleted");
    // Task-center display rows can reach running before their writer receipt disappears.
    // Keep them running during the baseline check instead of pretending they were never started.
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "add_node", id: "saved-extra", nodeType: "minimax-h3",
        title: "Saved prompt", position: { x: 0, y: 0 }, metadata: { segments: [clip("middle")] } }]);
    seed("running-ready", "middle", "lost-ready-writer");
    raw.prepare("UPDATE drama_pipeline_jobs SET status='running',task_id=? WHERE id=?").run("lost-ready-writer", "running-ready");
    seed("missing-running", "tail", "lost-running-writer");
    raw.prepare("UPDATE drama_pipeline_jobs SET status='running',task_id=? WHERE id=?").run("lost-running-writer", "missing-running");
    raw.prepare("UPDATE episode_segment_prompt_states SET prompt_status='running' WHERE segment_id IN ('tail','middle')").run();
    // Active task center ownership exists even if a legacy row lost its receipt.
    const task = db.createTask("real-text", "canvas-text", { projectId: "canvas", segmentId: "unrelated" }, {});
    const writing = store.listJobs("drama").find(j => j.task_id === task.id)!;
    raw.prepare("UPDATE drama_pipeline_jobs SET task_id=NULL WHERE id=?").run(writing.id);
    enqueue("waiting", "segment_video", 99, "unrelated");
    assert.equal(reason("waiting"), "等待本段视频提示词完成");
    // A historical running display row can coexist with the new writer for this same target.
    enqueue("saved-running", "segment_prompt", 0, "unrelated");
    store.setJobRecovery("saved-running", { directWrite: true });
    raw.prepare("UPDATE drama_pipeline_jobs SET status='running',task_id=? WHERE id=?").run("lost-saved-writer", "saved-running");
    const receipt = db.getTask(task.id);
    const beforeActive = store.job(writing.id);
    const service = new EpisodeProductionService(db);
    const reader = studioSegmentQueueReader(service);
    const recovered = new DramaPipeline({ token: "fixture", store, segmentQueueReader: reader,
        readRecoveryTask: async id => db.getTask(id) ?? null });
    t.after(() => recovered.stop());
    const internals = recovered as any;
    // Only non-direct orphans need the formal source over HTTP. These are the
    // same in-memory synthetic IDs as the stored test draft; prohibit any POST.
    internals.request = async (method: string, path: string) => {
        assert.equal(method, "GET");
        if (path.endsWith("/episodes")) return { episodes: [{ id: owner.id }] };
        if (path.includes("/production")) return { production: service.getForRead(owner.id) };
        assert.fail("unexpected request: " + path);
    };
    const ports = internals.recoveryPorts();
    await recoverTasks("drama", { ...ports, readTask: async (id: string) => {
        if (id === "lost-running-writer" || id === "lost-ready-writer") throw new Error("HTTP 404 observer offline");
        return ports.readTask(id);
    } });
    assert.equal(store.job("missing-running")?.status, "running", "remote 404 is not an authoritative absence");
    assert.equal(store.job("running-ready")?.status, "running", "even saved text cannot substitute for proof the old task is gone");
    await internals.reconcileRunningJobs("drama");
    assert.equal(store.job("saved")?.status, "succeeded");
    assert.equal(store.job("running-ready")?.status, "succeeded", "the formal saved prompt releases the lost display row without calling the writer");
    assert.equal(store.job("missing-running")?.status, "failed", "a lost task with no matching saved Clip cannot remain running forever");
    assert.match(store.job("missing-running")!.error!, /DIRECT_WRITE_NOT_COMMITTED/);
    assert.equal(store.job("saved-running")?.status, "running", "a newer writer on this target remains authoritative");
    for (const id of ["empty", "old-id"]) {
        assert.equal(store.job(id)?.status, "failed");
        assert.match(store.job(id)?.error || "", /DIRECT_WRITE_NOT_COMMITTED/);
        assert.throws(() => pipeline.retryJobManually("drama", id), /当前 Clip 重新撰写/);
    }
    const byTarget = new Map(raw.prepare("SELECT segment_id,prompt_status FROM episode_segment_prompt_states WHERE episode_id=?").all(owner.id)
        .map(row => [row.segment_id, row.prompt_status]));
    assert.equal(byTarget.get("source"), "ready");
    assert.equal(byTarget.get("dependent"), "failed");
    assert.deepEqual(store.job(writing.id), beforeActive);
    assert.deepEqual(db.getTask(task.id), receipt);
    const history = store.listJobs("drama");
    await internals.reconcileRunningJobs("drama");
    assert.deepEqual(store.listJobs("drama"), history);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM tasks").get()?.n, 1);
});

test("real saved Clip fingerprints track only changed targets and never treat missing projections as ready", t => {
    const { db, pipeline, store } = fixture(t);
    store.upsert({ dramaId: "drama", status: "running", reviewMode: "every" });
    store.enqueue({ id: "episode-video", dramaId: "drama", episodeId: owner.id, kind: "video", stage: "video", dedupeKey: "episode-video", payload: { episodeNumber: 1 } });
    const before = (pipeline.status("drama") as any).episodeReadiness.episode;
    assert.equal(before.total, 6);
    assert.equal(before.counts.ready, 3);
    assert.equal(before.counts.unverifiable, 3);
    assert.equal(before.review.action, "none");
    const prior = new Map(before.segments.map((s: any) => [s.segmentId,s.contentFingerprint]));
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_h3_segment", nodeId: "cut", segmentId: "h3-unrelated",
        patch: { prompt: "subject_definitions: A person\nsummary: New action\nretention_analysis: Preserve identity\ndetailed_description: Walk slowly\noverall_soundscape: Quiet room\nnon_diegetic_music: N/A", promptCustom: true } }], { operationId: "edit-actual-prompt" });
    const after = (pipeline.status("drama") as any).episodeReadiness.episode;
    assert.equal(after.contentFingerprint, null);
    for (const segment of after.segments) {
        if (segment.segmentId === "unrelated") assert.notEqual(segment.contentFingerprint, prior.get(segment.segmentId));
        else assert.equal(segment.contentFingerprint, prior.get(segment.segmentId));
    }
});

test("effective catalog media and actual incoming edge change only the relevant approval fingerprint", t => {
    const { db, pipeline, store, enqueue } = fixture(t);
    store.upsert({ dramaId: "drama", status: "running", reviewMode: "every" });
    enqueue("episode-video", "segment_video", 0, "unrelated");
    const asset = { id:"catalog-photo",label:"reference",mediaType:"image",role:"other",tags:[],storageKey:"image:initial" };
    db.applyCanvasProjectOperations("canvas",undefined,[
        {type:"upsert_reference_asset",asset},
        {type:"update_h3_segment",nodeId:"cut",segmentId:"h3-unrelated",patch:{
            referenceBindings:[{id:"ref",assetId:asset.id,label:"reference",mediaType:"image",role:"other",tags:[],enabled:true,usage:"reference",storageKey:"image:initial"}]
        }},
    ],{runtimeWrite:true});
    const read=()=>new Map((pipeline.status("drama") as any).episodeReadiness.episode.segments.map((s:any)=>[s.segmentId,s.contentFingerprint]));
    const before=read();
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"upsert_reference_asset",asset:{...asset,storageKey:"image:replacement"}}],{runtimeWrite:true});
    const changed=read();
    assert.notEqual(changed.get("unrelated"),before.get("unrelated"));
    assert.equal(changed.get("dependent"),before.get("dependent"));
    db.applyCanvasProjectOperations("canvas",undefined,[{type:"update_h3_segment",nodeId:"scene",segmentId:"h3-source",patch:{tailFrameContinuation:false}}],{runtimeWrite:true});
    const withoutEdge=read();
    assert.notEqual(withoutEdge.get("dependent"),changed.get("dependent"));
    assert.equal(withoutEdge.get("unrelated"),changed.get("unrelated"));
});

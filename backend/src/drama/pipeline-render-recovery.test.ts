import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { commitStudioFinal } from "./studio-final-compose.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { FinalComposer } from "./final-composer.js";
import { H3ClipInputs } from "../canvas/h3-clip-inputs.js";
import { createStores } from "../stores/index.js";
import { BackendDatabase } from "../db.js";
import { listTakes } from "./clip-video-versions.js";
import { directorHash } from "./director.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore, type JobRow } from "./pipeline-store.js";
import { executeClaim } from "./pipeline/execution.js";
import { renderCommit } from "./pipeline/render-commit.js";
import { EpisodeProductionService } from "./production.js";
import { ensureProductionCanvas } from "./production-canvas.js";

type Row = Record<string, any>;

async function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "render-recovery-"));
    const file = join(dir, "runtime.sqlite");
    const db = new BackendDatabase(file);
    const store = new PipelineStore(file);
    t.after(() => { store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
    db.upsertCanvasFolder({ id: "d", name: "Drama", createdAt: new Date().toISOString(), isDrama: true });
    db.upsertDramaEpisode({ id: "e", dramaId: "d", episodeNumber: 1, title: "Episode", synopsis: "" });
    const canvasId = ensureProductionCanvas(db, "episode", "e").project.id;
    const production = new EpisodeProductionService(db, undefined, dir, false, () => {});
    const source = { version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        subject_registry: [], character_registry: [], asset_plan: [],
        scene_registry: [{ id: "room", name: "Room" }],
        script_scenes: [{ id: "arrival", scene_id: "room", scene_name: "Arrival", text: "Hello", beat_ids: ["beat"] }],
        shots: ["a", "b"].map((id, i) => ({ id, scene_id: "room", timeline_id: "main", story_beat_ids: ["beat"],
            story_order: i, duration_frames: (2 + i) * 24, visual: "Enter", camera: "static",
            utterance_refs: i ? [] : [{ utteranceId: "u", role: "speaker", textStart: 0, textEnd: 2, localStartFrame: 0, localEndFrame: 24 }] })),
        utterances: [{ id: "u", text: "你好", speakerName: "林", start: { shotId: "a", localFrame: 0 }, end: { shotId: "a", localFrame: 24 } }],
        segments: ["a", "b"].map(id => ({ id: "seg-" + id, timeline_id: "main", shot_ids: [id], mode: "T2VA" })),
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] } };
    const director = { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test-engine", version: "4.3.9" },
        source, sourceHash: directorHash(source), modules: {}, artifacts: [], assets: {}, shotInputs: {},
        boundaries: [], executionAuthorized: false, unresolved: [], workflow: {} };
    await production.edit("e", { operationId: "seed", ops: [{ type: "set_director_production", director }] });
    function video(key: string) {
        const filePath = join(dir, key);
        writeFileSync(filePath, key);
        db.upsertMediaFile({ storageKey: key, filePath, mimeType: "video/mp4", bytes: key.length, width: 16, height: 9,
            durationMs: 5000, createdAt: new Date().toISOString() });
    }
    const groups = production.get("e").draft.clipGroups;
    const stores = createStores(db);
    const planner = new H3RunPlanner(stores);
    function select(index: number, key: string) {
        video(key);
        const group = groups[index];
        const generationLogId = "fixture-log:" + key;
        const taskId = "fixture-child:" + key;
        const patch = (data: Row) => db.applyCanvasProjectOperations(canvasId, undefined, [{ type: "update_h3_segment", nodeId: group.nodeId!,
            segmentId: group.segmentId!, patch: data }], { runtimeWrite: true });
        patch({ status: "success", resultStorageKey: key, result: "/media/" + key, prompt: "Enter.",
            generationLogId, results: [{ storageKey: key, generationLogId, taskId }], inputOutdated: false });
        const project = planner.projectWithDerivedStoryboard(canvasId).project!;
        const node = (project.nodes as Row[]).find(row => row.id === group.nodeId)!;
        const segmentIndex = node.metadata.segments.findIndex((row: Row) => row.id === group.segmentId);
        const clips = new H3ClipInputs(stores, { project, defaults: new H3ClipInputs(stores).defaults() });
        patch({ cacheFingerprint: clips.cacheState({ projectId: canvasId, requireMatchingOutput: true },
            { nodeId: group.nodeId!, segmentId: group.segmentId!, segmentIndex }, {}, new Map()).matchingOutputFingerprint });
    }
    select(0, "A");
    select(1, "B");
    store.upsert({ dramaId: "d", status: "running" });
    store.enqueue({ id: "render", kind: "render", stage: "render", dramaId: "d", episodeId: "e",
        dedupeKey: "render", payload: { episodeId: "e" } });
    const job = store.claimById("render")!;
    const submitted: Row[] = [];
    const state = { offline: true, loseSubmission: false, taskOverride: {} as Row };
    function runtime() {
        const connection = new PipelineStore(file);
        const pipeline = new DramaPipeline({ store: connection, token: "test", baseUrl: "http://127.0.0.1:9",
            commitRender: renderCommit(db, production, connection) });
        pipeline.stop();
        t.after(() => connection.close());
        const p = pipeline as unknown as {
            request(method: string, url: string, body?: Row): Promise<Row>;
            execute(job: JobRow): Promise<Row>;
            reconcileRunningJobs(id: string): Promise<void>;
        };
        p.request = async (method, url, body) => {
            if (url === "/drama/episodes/e") return { episode: db.getDramaEpisode("e"), canvas: db.getCanvasProject(canvasId) };
            if (url === "/drama/episodes/e/production") return { production: production.get("e") };
            if (method === "POST" && url === "/agent/video-concat/tasks") {
                submitted.push(body!);
                const task = db.createTask("concat-1", "video-concat", { videos: body!.videos, durations: body!.durations }, { layout: body!.layout });
                video("final.mp4");
                db.updateTask(task.id, { status: "succeeded", result: { media: { storageKey: "final.mp4", mimeType: "video/mp4" } } });
                if (state.loseSubmission) throw new Error("SELF_CALL_OUTCOME_UNKNOWN: fetch failed");
                return { task };
            }
            if (url === "/tasks/concat-1" || url === "/agent/runtime/tasks/concat-1") {
                if (state.offline) throw new TypeError("fetch failed");
                return { task: { ...db.getTask("concat-1"), ...state.taskOverride } };
            }
            if (url === "/drama/pipeline/assets/restore") return { ok: true };
            throw new Error("unexpected request: " + method + " " + url);
        };
        return {
            execute: (claim = job) => executeClaim(claim, { store: connection, execute: () => p.execute(claim), ownsClaim: () => true, afterCommit() {} }),
            reconcile: () => p.reconcileRunningJobs("d"),
        };
    }
    return { store, db, dir, job, select, submitted, production, state, runtime,
        final: () => production.get("e").draft.director!.workflow.finalResource as Row | undefined,
        takes: () => listTakes(db, "e", "final:e", "final") };
}

test("查询断线和重启：原合成任务只补回成片、字幕与版本，保留 attempt", async t => {
    const f = await fixture(t);
    await f.runtime().execute();
    const pending = f.store.job(f.job.id)!;
    assert.equal(pending.status, "running", pending.attempts_json);
    assert.equal(pending.task_id, "concat-1");
    assert.deepEqual(JSON.parse(pending.attempts_json), []);
    assert.equal(f.store.recoverStaleRunning("d", 0), 0);
    const restarted = f.runtime();
    f.state.offline = false;
    for (const override of [{ id: "other" }, { id: "" }, { kind: "canvas-text" }, { status: "running" }]) {
        f.state.taskOverride = override;
        await restarted.reconcile();
        assert.deepEqual(f.store.job(f.job.id), pending);
        assert.equal(f.final(), undefined);
    }
    f.state.taskOverride = {};
    await restarted.reconcile();
    await restarted.reconcile();
    const done = f.store.job(f.job.id)!;
    assert.equal(done.status, "succeeded", done.error || "");
    assert.equal(done.task_id, "concat-1");
    assert.equal(done.attempt, f.job.attempt);
    assert.equal(JSON.parse(done.attempts_json).length, 1);
    assert.equal(f.submitted.length, 1);
    assert.deepEqual(f.submitted[0].videos, ["A", "B"]);
    assert.equal(f.final()?.storageKey, "final.mp4");
    assert.equal(f.db.getDramaEpisode("e")!.finalResource, "final.mp4");
    assert.match(f.final()!.subtitleSrt, /你好/);
    assert.deepEqual(f.takes().map(take => take.source_task_id), ["concat-1"]);
});

test("成片写入后调度器未收尾：重启复用原回执，不再更新制作稿或新增版本", async t => {
    const f = await fixture(t);
    await f.runtime().execute();
    const current = f.store.job(f.job.id)!;
    await renderCommit(f.db, f.production, f.store)(current);
    const revision = f.production.get("e").revision;
    f.state.offline = false;
    await f.runtime().reconcile();
    const done = f.store.job(f.job.id)!;
    assert.equal(done.status, "succeeded", done.error || "");
    assert.equal(f.production.get("e").revision, revision);
    assert.equal(f.takes().length, 1);
    assert.equal(f.submitted.length, 1);
});

for (const change of ["改稿", "重分组", "另选成片", "换片", "未归档", "归属未知"] as const) {
    test("重启后" + change + "：拒绝旧成片，不覆盖当前选择或重新合成", async t => {
        const f = await fixture(t);
        await f.runtime().execute();
        if (change === "改稿") await f.production.edit("e", { operationId: "new-script",
            ops: [{ type: "set_director_brief", brief: "已修订的需求" }] });
        if (change === "重分组") await f.production.edit("e", { operationId: "merged",
            ops: [{ type: "repartition_director_clips", shotIds: ["a", "b"],
                segments: [{ id: "seg-a", timeline_id: "main", shot_ids: ["a", "b"], mode: "T2VA" }] }] });
        if (change === "另选成片") f.db.setEpisodeFinalResource("e", { storageKey: "new.mp4" });
        if (change === "换片") f.select(1, "C");
        if (change === "未归档") writeFileSync(join(f.dir, "final.mp4"), "");
        if (change === "归属未知") f.store.setJobRecovery(f.job.id, { renderInput: undefined });
        const revision = f.production.get("e").revision;
        const final = f.db.getDramaEpisode("e")!.finalResource;
        f.state.offline = false;
        await f.runtime().reconcile();
        const row = f.store.job(f.job.id)!;
        assert.equal(row.status, "failed");
        assert.match(row.error || "", /RENDER_RECOVERY_WRITEBACK_FAILED/);
        assert.equal(row.task_id, "concat-1");
        assert.equal(row.attempt, f.job.attempt);
        assert.equal(f.final(), undefined);
        assert.equal(f.production.get("e").revision, revision);
        assert.equal(f.db.getDramaEpisode("e")!.finalResource, final);
        assert.deepEqual(f.takes(), []);
        assert.equal(f.submitted.length, 1);
    });
}

test("补写与换任务交错：事务回滚，迟到回执不得结束新领取", async t => {
    const f = await fixture(t);
    await f.runtime().execute();
    const revision = f.production.get("e").revision;
    const edit = f.production.edit.bind(f.production);
    f.production.edit = (...args) => {
        f.store.markRunning(f.job.id, "new-task");
        return edit(...args);
    };
    f.state.offline = false;
    await f.runtime().reconcile();
    const row = f.store.job(f.job.id)!;
    assert.equal(row.task_id, "new-task");
    assert.equal(row.status, "running");
    assert.equal(row.attempts_json, "[]");
    assert.equal(f.production.get("e").revision, revision);
    assert.equal(f.final(), undefined);
    assert.equal(f.db.getDramaEpisode("e")!.finalResource, "");
    assert.equal(f.takes().length, 0);
    assert.equal(f.submitted.length, 1);
});

test("提交事务前切换成片，即使制作稿版本未变也不能覆盖", async t => {
    const f = await fixture(t);
    await f.runtime().execute();
    const revision = f.production.get("e").revision;
    const edit = f.production.edit.bind(f.production);
    f.production.edit = (...args) => {
        f.db.setEpisodeFinalResource("e", { storageKey: "new.mp4" });
        return edit(...args);
    };
    f.state.offline = false;
    await f.runtime().reconcile();
    assert.equal(f.store.job(f.job.id)!.status, "failed");
    assert.equal(f.production.get("e").revision, revision);
    assert.equal(f.db.getDramaEpisode("e")!.finalResource, "new.mp4");
    assert.equal(f.final(), undefined);
    assert.equal(f.takes().length, 0);
    assert.equal(f.submitted.length, 1);
});

test("正常合成走同一回写事务，单次生成、单条版本", async t => {
    const f = await fixture(t);
    f.state.offline = false;
    await f.runtime().execute();
    const row = f.store.job(f.job.id)!;
    assert.equal(row.status, "succeeded", row.attempts_json);
    assert.equal(f.final()?.taskId, row.task_id);
    assert.equal(f.db.getDramaEpisode("e")!.finalResource, "final.mp4");
    assert.equal(f.takes().length, 1);
    assert.equal(f.submitted.length, 1);
});

test("提交回执丢失时不再启动另一次合成", async t => {
    const f = await fixture(t);
    f.state.loseSubmission = true;
    await f.runtime().execute();
    const row = f.store.job(f.job.id)!;
    assert.equal(row.status, "failed");
    assert.equal(row.task_id, null);
    assert.match(row.error || "", /RENDER_SUBMISSION_UNKNOWN/);
    assert.equal(f.submitted.length, 1);
    assert.equal(f.final(), undefined);
});

test("重启后媒体缺失，补齐归档再重试只写回原任务", async t => {
    const f = await fixture(t);
    await f.runtime().execute();
    f.state.offline = false;
    const file = join(f.dir, "final.mp4");
    writeFileSync(file, "");
    await f.runtime().reconcile();
    const failed = f.store.job(f.job.id)!;
    assert.equal(failed.status, "failed");
    assert.equal(f.store.jobPayload(failed).renderRecoveryTaskId, "concat-1");
    assert.equal(f.store.requeueForRetry(failed), true);
    writeFileSync(file, "final.mp4");
    await f.runtime().execute(f.store.claimById(f.job.id)!);
    assert.equal(f.store.job(f.job.id)!.status, "succeeded");
    assert.equal(f.submitted.length, 1);
    assert.equal(f.final()?.taskId, "concat-1");
    assert.equal(f.takes().length, 1);
});

test("POST 回执落库前退出，超时不重新领取或合成", async t => {
    const f = await fixture(t);
    f.store.setJobRecovery(f.job.id, { renderSubmissionPending: true });
    assert.equal(f.store.recoverStaleRunning("d", -1000), 0);
    await f.runtime().reconcile();
    const row = f.store.job(f.job.id)!;
    assert.equal(row.attempt, f.job.attempt);
    assert.equal(row.status, "failed");
    assert.match(row.error || "", /RENDER_SUBMISSION_UNKNOWN/);
    assert.equal(f.submitted.length, 0);
});

test("重拆镜显式重置会移除旧成片的写回凭证", async t => {
    const f = await fixture(t);
    f.state.offline = false;
    await f.runtime().execute();
    for (const stages of [true, false]) {
        f.store.setJobRecovery(f.job.id, { renderRecoveryStorageKey: "final.mp4", renderRecoveryTaskId: "concat-1", renderInput: {} });
        if (stages) f.store.resetJobsForEpisodeStages("d", "e", ["render"]);
        else f.store.resetJobsForEpisode("d", "e");
        const payload = f.store.jobPayload(f.store.job(f.job.id)!);
        assert.equal(payload.renderInput, undefined);
        assert.equal(payload.renderRecoveryTaskId, undefined);
        assert.equal(payload.renderRecoveryStorageKey, undefined);
        assert.equal(payload.episodeId, "e");
    }
});

test("Studio deferred concat: switching B preserves the historical final, selected take and independent edit", async t => {
    const f = await fixture(t);
    const { production, db } = f;
    const canvasId = db.getDramaEpisode("e")!.canvasId!;
    const stores = createStores(db);
    const planner = new H3RunPlanner(stores);
    const groups = production.get("e").draft.clipGroups;
    const patchClip = (i: number, patch: Row) => db.applyCanvasProjectOperations(canvasId, undefined, [{
        type: "update_h3_segment", nodeId: groups[i].nodeId!, segmentId: groups[i].segmentId!, patch,
    }], { runtimeWrite: true });
    const previousFinal = { storageKey: "old.mp4", at: "2025-01-01T00:00:00Z" };
    await production.edit("e", { operationId: "old-final", ops: [{ type: "set_director_workflow", patch: { finalResource: { ...previousFinal, stale: true } } }] });
    db.setEpisodeFinalResource("e", { storageKey: previousFinal.storageKey, stale: true });
    const archive = (key: string) => {
        writeFileSync(join(f.dir, key), key);
        db.upsertMediaFile({ storageKey: key, filePath: join(f.dir, key), mimeType: "video/mp4", bytes: key.length, width: 16, height: 9, durationMs: 5000, createdAt: new Date().toISOString() });
    };
    archive(previousFinal.storageKey);
    // Synthetic takes, with fingerprints from the real read-only planner and files in a temporary archive.
    function select(i: number, key: string, generationLogId: string) {
        archive(key);
        patchClip(i, { prompt: "An actor enters.", status: "success", result: "/media/" + key, resultStorageKey: key,
            generationLogId, results: [{ storageKey: key, generationLogId }], inputOutdated: false, tailFrameContinuation: false });
        const project = planner.projectWithDerivedStoryboard(canvasId).project!;
        const group = groups[i], node = (project.nodes as Row[]).find(n => n.id === group.nodeId)!;
        const segmentIndex = node.metadata!.segments!.findIndex((seg: Row) => seg.id === group.segmentId);
        const state = new H3ClipInputs(stores, { project, defaults: new H3ClipInputs(stores).defaults() }).cacheState(
            { projectId: canvasId, requireMatchingOutput: true }, { nodeId: group.nodeId!, segmentId: group.segmentId!, segmentIndex }, {}, new Map());
        patchClip(i, { cacheFingerprint: state.matchingOutputFingerprint });
    }
    select(0, "A", "log-A");
    select(1, "B", "log-B");
    function manifest() {
        const project = db.getCanvasProject(canvasId)!;
        assert.deepEqual(planner.selectedOutputStates(project).map(row => row.state), ["current", "current"]);
        return groups.map(group => {
            const raw = (project.nodes as Row[]).find(node => node.id === group.nodeId)!.metadata.segments.find((clip: Row) => clip.id === group.segmentId);
            return { targetId: group.id, nodeId: group.nodeId!, segmentId: group.segmentId!, duration: Number(raw.duration),
                storageKey: String(raw.resultStorageKey), generationLogId: String(raw.generationLogId) };
        });
    }
    function submit(taskId: string) {
        const clips = manifest(), storageKey = taskId + ".mp4";
        db.createTask(taskId, "video-concat", { videos: clips.map(c => c.storageKey), durations: clips.map(c => c.duration) }, { layout: "sequence" });
        const gate = Promise.withResolvers<void>();
        const input = { canvasId, previousFinal: { ...previousFinal, episodeStorageKey: db.getDramaEpisode("e")!.finalResource }, clips, taskId, storageKey, operationId: taskId };
        const commit = gate.promise.then(async () => {
            archive(storageKey);
            db.updateTask(taskId, { status: "succeeded", result: { media: { storageKey } } });
            return commitStudioFinal(production, "e", input);
        });
        return { input, commit, finish: gate.resolve };
    }

    const old = submit("old-concat");
    select(1, "B2", "log-B2");
    await production.edit("e", { operationId: "concurrent-review", ops: [{ type: "set_director_workflow", patch: { finalReviewNotes: [{ shotId: "b", note: "keep my note" }] } }] });
    const revision = production.get("e").revision;
    old.finish();
    await assert.rejects(old.commit, { code: "FINAL_COMPOSE_CHANGED" });
    assert.equal(production.get("e").revision, revision);
    assert.equal(f.final()?.storageKey, previousFinal.storageKey);
    assert.equal(db.getDramaEpisode("e")!.finalStale, true);
    assert.equal(db.getMediaFile(old.input.storageKey)!.storageKey, old.input.storageKey, "rejected result remains archived");
    assert.equal(manifest()[1].storageKey, "B2");
    assert.deepEqual(f.takes(), []);

    const sameBytes = submit("other-take");
    select(1, "B2", "another-log-for-B2");
    sameBytes.finish();
    await assert.rejects(sameBytes.commit, { code: "FINAL_COMPOSE_CHANGED" });

    const changedColumn = submit("changed-final-column");
    db.setEpisodeFinalResource("e", { storageKey: "separate-legacy-column" });
    changedColumn.finish();
    await assert.rejects(changedColumn.commit, { code: "FINAL_COMPOSE_CHANGED" });
    assert.equal(db.getDramaEpisode("e")!.finalResource, "separate-legacy-column");
    assert.equal(f.final()?.storageKey, previousFinal.storageKey);
    const fresh = submit("fresh-concat");
    const canvasRevision = db.getCanvasProjectRevision(canvasId);
    await production.edit("e", { operationId: "independent-workflow", ops: [{ type: "set_director_workflow", patch: { finalReviewNotes: [{ shotId: "b", note: "later edit" }] } }] });
    fresh.finish();
    assert.equal((await fresh.commit).storageKey, fresh.input.storageKey);
    assert.equal(f.final()?.storageKey, fresh.input.storageKey);
    assert.equal(db.getDramaEpisode("e")!.finalResource, fresh.input.storageKey);
    assert.equal(db.getDramaEpisode("e")!.finalStale, false);
    assert.deepEqual(production.get("e").draft.director?.workflow.finalReviewNotes, [{ shotId: "b", note: "later edit" }]);
    const after = production.get("e").revision;
    await commitStudioFinal(production, "e", fresh.input);
    assert.equal(production.get("e").revision, after);
    assert.equal(db.getCanvasProjectRevision(canvasId), canvasRevision, "review notes and final adoption must not rewrite Clip inputs");
    assert.equal(f.takes().length, 1);
});

test("Automatic deferred concat rechecks takes, durations, and final pointers in the real production transaction", async t => {
    const f = await fixture(t);
    const { db, production } = f;
    const canvasId = db.getDramaEpisode("e")!.canvasId!;
    const groups = production.get("e").draft.clipGroups;
    const planner = new H3RunPlanner(createStores(db));
    const now = "2026-08-01T00:00:00.000Z";
    const archive = (key: string) => {
        const filePath = join(f.dir, key);
        writeFileSync(filePath, key);
        db.upsertMediaFile({ storageKey: key, filePath, mimeType: "video/mp4", bytes: key.length, width: 16, height: 9, durationMs: 5000, createdAt: now });
    };
    archive("prior");
    await production.edit("e", { operationId: "prior-final", ops: [{
        type: "set_director_workflow", patch: { finalResource: { storageKey: "prior", at: now, stale: true } },
    }] });
    // Leave the episode column empty to exercise the read model's legacy fallback.
    const patchClip = (i: number, patch: Row) => db.applyCanvasProjectOperations(canvasId, undefined, [{
        type: "update_h3_segment", nodeId: groups[i].nodeId!, segmentId: groups[i].segmentId!, patch,
    }], { runtimeWrite: true });
    function select(i: number, key: string, log: string, duration?: number) {
        archive(key);
        patchClip(i, { status: "success", result: "/media/" + key, resultStorageKey: key, prompt: "Enter.",
            generationLogId: log, results: [{ storageKey: key, generationLogId: log }], inputOutdated: false,
            ...(duration === undefined ? {} : { duration }) });
        const project = planner.projectWithDerivedStoryboard(canvasId).project!;
        const group = groups[i], node = (project.nodes as Row[]).find(row => row.id === group.nodeId)!;
        const segmentIndex = node.metadata.segments.findIndex((row: Row) => row.id === group.segmentId);
        const clips = new H3ClipInputs(createStores(db), { project, defaults: new H3ClipInputs(createStores(db)).defaults() });
        patchClip(i, { cacheFingerprint: clips.cacheState({ projectId: canvasId, requireMatchingOutput: true },
            { nodeId: group.nodeId!, segmentId: group.segmentId!, segmentIndex }, {}, new Map()).matchingOutputFingerprint });
    }
    select(0, "A", "log-A");
    select(1, "B", "log-B");
    const events: unknown[] = [], submissions: string[] = [];
    let complete: () => void;
    const composer = new FinalComposer({
        db, production, planner, tasks: { get: db.getTask.bind(db) },
        events: { publish: event => events.push(event) },
        now: () => now,
        videoConcat: { run: (videos, _output, _longEdge, id, _parent, layout, durations) => {
            submissions.push(id!);
            const gate = Promise.withResolvers<ReturnType<typeof db.createTask>>();
            const task = db.createTask(id!, "video-concat", { videos, durations }, { layout });
            complete = () => {
                const output = "automatic-" + submissions.length;
                archive(output);
                db.updateTask(task.id, { status: "succeeded", result: { media: { storageKey: output } } });
                gate.resolve(task);
            };
            return gate.promise;
        } },
    });

    const pending = composer.recomposeIfStale("e", { force: true });
    select(1, "B", "new-take-with-the-same-bytes");
    complete!();
    assert.deepEqual(await pending, { status: "skipped", episodeId: "e", reason: "inputs-changed" });
    assert.equal(f.final()?.storageKey, "prior");
    assert.equal(f.final()?.stale, true);
    assert.equal(db.getDramaEpisode("e")!.finalResource, "prior");
    assert.equal(db.getMediaFile("automatic-1")?.storageKey, "automatic-1");
    assert.deepEqual(events, []);

    const durationPending = composer.recomposeIfStale("e", { force: true });
    select(1, "B", "new-take-with-the-same-bytes", 4);
    complete!();
    assert.deepEqual(await durationPending, { status: "skipped", episodeId: "e", reason: "inputs-changed" });
    const independent = composer.recomposeIfStale("e", { force: true });
    assert.notEqual(submissions[1], submissions[2], "different trim with identical media keys needs a new concat task");
    await production.edit("e", { operationId: "review-while-rendering", ops: [
        { type: "set_director_workflow", patch: { finalReviewNotes: [{ shotId: "b", note: "kept" }] } },
    ] });
    complete!();
    assert.equal((await independent).status, "composed");
    assert.equal(f.final()?.storageKey, "automatic-3");
    assert.equal(db.getDramaEpisode("e")!.finalResource, "automatic-3");
    assert.equal(db.getDramaEpisode("e")!.finalStale, false);
    assert.equal(events.length, 1);
    assert.equal(f.takes().length, 1);
    assert.deepEqual(production.get("e").draft.director?.workflow.finalReviewNotes, [{ shotId: "b", note: "kept" }]);
});

// Hosted settlement exercises the real persisted receipt path, not the mock HTTP compositor above.
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { effectiveTargetInput, inputHash } from "./canvas-inputs.js";
import { createHostedRender } from "./pipeline/hosted-render.js";
import { hostedSelectionProject } from "./pipeline/hosted-render-proof.js";
import { VideoConcatBackend } from "../engine-contract/video-concat.js";
import { createMediaStore } from "../stores/media-store.js";
import { engineDirs, setEngineDirs } from "../engine-contract/dirs.js";

type Fixture = Awaited<ReturnType<typeof fixture>>;
const delivery = {width:1920,height:1080};
function hostedRows(f: Fixture, runId="hosted", reuse=false, seed?: number) {
    const snapshot = f.production.get("e"), groups = snapshot.draft.clipGroups;
    const canvasId = f.db.getDramaEpisode("e")!.canvasId!, project = f.db.getCanvasProject(canvasId)!;
    const clips = groups.map((g,i) => ({targetId:g.id,nodeId:g.nodeId!,segmentId:g.segmentId!,sourceTaskId:runId+"-parent-"+i,
        storageKey:["A","B"][i],nativeWidth:1920,nativeHeight:1088}));
    const members = clips.map(c => {
        const {nodeId,segmentId,storageKey,sourceTaskId} = c;
        const childTaskId = "fixture-child:"+storageKey, generationLogId = "fixture-log:"+storageKey;
        const originalParentTaskId = f.db.getTask(childTaskId)?.parentTaskId;
        const inputFingerprint = "fixture-pin:"+segmentId;
        let runPlan: Row | undefined, completedFingerprint: string | undefined;
        if (seed !== undefined) {
            const stores=createStores(f.db), planner=new H3RunPlanner(stores);
            const view=planner.projectWithDerivedStoryboard(canvasId).project!;
            const n=(view.nodes as Row[]).find(n=>n.id===nodeId)!;
            const i=n.metadata.segments.findIndex((s:Row)=>s.id===segmentId);
            Object.assign(n.metadata.segments[i],{seed,noiseSeed:seed,noiseSeedMode:"random"});
            const clips=new H3ClipInputs(stores,{project:view,defaults:new H3ClipInputs(stores).defaults()});
            completedFingerprint=clips.cacheState({projectId:canvasId,requireMatchingOutput:true},{nodeId,segmentId,segmentIndex:i},{},new Map()).outputFingerprint;
            f.db.applyCanvasProjectOperations(canvasId,undefined,[{type:"update_h3_segment",nodeId,segmentId,patch:{cacheFingerprint:completedFingerprint}}],{runtimeWrite:true});
            runPlan={project:{nodes:view.nodes},plans:[{nodeId,segmentId,hostedInputFingerprint:inputFingerprint,
                canvasInputHash:inputHash(effectiveTargetInput(project,nodeId,segmentId,f.db.canvasEditorDefaults(canvasId)))}]};
        }
        f.db.createTask(sourceTaskId, "canvas-h3-run", {projectId:canvasId,nodeId,...(runPlan?{runPlan}:{})}, { });
        if (!reuse) {
            f.db.createTask(childTaskId, "canvas-video", {projectId:canvasId,nodeId,segmentId,...(seed===undefined?{}:{params:{seed,noiseSeed:seed}})},
                {parentTaskId:sourceTaskId,canvasBinding:{projectId:canvasId,nodeId,segmentId,generationLogId}});
            f.db.updateTask(childTaskId, {status:"succeeded", result:{media:[{storageKey,mimeType:"video/mp4"}]}});
        }
        f.db.updateTask(sourceTaskId,{status:"succeeded"});
        const raw = (project.nodes as Row[]).find(n=>n.id===nodeId)!.metadata.segments.find((s:Row)=>s.id===segmentId);
        f.db.addTaskEvent(sourceTaskId,reuse ? "clip_reused" : "clip_completed", {nodeId,segmentId,childTaskId,originalParentTaskId,generationLogId,
            output:{storageKey},fingerprint:completedFingerprint??raw.cacheFingerprint,hostedInputFingerprint:inputFingerprint});
        return { targetId:c.targetId,status:"succeeded",taskId:sourceTaskId,childTaskId,storageKey,
            targetMetadata:{width:c.nativeWidth,height:c.nativeHeight,finalWidth:delivery.width,finalHeight:delivery.height,inputFingerprint} };
    });
    const ids=clips.map(c=>c.targetId), targets=clips.map(c=>({id:"segment:"+c.targetId,nodeId:c.nodeId,segmentId:c.segmentId,
        inputHash:inputHash(effectiveTargetInput(project,c.nodeId,c.segmentId,f.db.canvasEditorDefaults(canvasId)))}));
    const submitted=clips.map(c=>({id:"segment:"+c.targetId,kind:"h3",status:"succeeded",projectId:canvasId,nodeId:c.nodeId,segmentId:c.segmentId,taskId:c.sourceTaskId}));
    const settings={hosted:{autoRender:true,forceRegenerate:!reuse,clips:members}};
    const now=new Date().toISOString();
    f.db.db.prepare("INSERT INTO episode_production_batches (run_id,episode_id,idempotency_key,request_hash,version,source_revision,status,targets_json,plan_json,settings_json,submitted_json,created_at,updated_at,execution_snapshot_json) VALUES (?,?,?,?,?,?,'running',?,?,?,?,?,?,?)")
        .run(runId,"e",runId,runId,1,snapshot.revision,JSON.stringify(targets.map(t=>t.id)),JSON.stringify({clipGroupIds:ids}),JSON.stringify(settings),
            JSON.stringify(submitted),now,now,JSON.stringify({canvasId,sourceHash:snapshot.draft.director?.sourceHash,targets}));
    return {clips,settings,canvasId,runId};
}
function writeHost(f:Fixture, runId:string,settings:unknown) {
    f.db.db.prepare("UPDATE episode_production_batches SET settings_json=? WHERE run_id=?").run(JSON.stringify(settings),runId);
}
async function waitUntil<T>(fn:()=>T|undefined) {
    for(let i=0;i<3000;i++){const v=fn(); if(v)return v;await new Promise(r=>setTimeout(r,20));}
    throw Error("timed out waiting for local media task");
}
test("托管只接收本轮所有成功且顺序吻合的原始回执",async t=>{
    for (const problem of ["partial","swapped","unowned","paused","reuse-forced","missing-proof"]){
        const f=await fixture(t), h=hostedRows(f);
        let clips=h.clips;
        if(problem==="partial") clips=clips.slice(0,1);
        if(problem==="swapped") clips=[...clips].reverse();
        if(problem==="unowned") clips=clips.map((c,i)=>i?c:{...c,sourceTaskId:"other"});
        if(problem==="paused") f.db.db.prepare("UPDATE episode_production_batches SET pause_requested=1 WHERE run_id=?").run(h.runId);
        if(problem==="reuse-forced" || problem==="missing-proof") {
            f.db.db.prepare("UPDATE task_events SET type=? WHERE task_id=? AND type='clip_completed'").run(problem==="reuse-forced"?"clip_reused":"unknown",clips[0].sourceTaskId);
        }
        let calls=0;
        const advance=createHostedRender(f.db,f.production,f.store,{run: async()=>{calls++;throw Error("unexpected concat");}});
        const result=await advance("e",h.runId,clips,delivery);
        assert.equal(result.status,"failed",problem);
        assert.equal(calls,0,problem);assert.equal(f.takes().length,0);
    }
});
test("托管 FFmpeg 核验两条原片、混合音轨与交付帧；SQLite 重开只补回同一归档",async t=>{
    const f=await fixture(t), h=hostedRows(f);
    const previous=engineDirs();setEngineDirs({...previous,mediaDir:f.dir});t.after(()=>setEngineDirs(previous));
    const made=(db:BackendDatabase,encoder="ffmpeg")=>new VideoConcatBackend(createStores(db).tasks,encoder,undefined,createMediaStore(db,f.dir));
    const advance=createHostedRender(f.db,f.production,f.store,made(f.db));
    const run=(retry=false)=>advance("e",h.runId,h.clips,delivery,retry);
    const settled=(id:string)=>waitUntil(()=>{const task=f.db.getTask(id);return task && ["failed","succeeded"].includes(task.status)?task:undefined;});
    const bad=await run(); assert.equal(bad.status,"composing",bad.error);
    assert.match((await settled(bad.taskId!)).error || "",/ffprobe/);
    assert.equal((await run()).status,"failed");
    assert.equal((await run()).taskId,bad.taskId);
    function source(key:"A"|"B",size:string,videoSeconds:number) {
        const isB=key==="B", filePath=join(f.dir,key);
        execFileSync("ffmpeg",["-hide_banner","-loglevel","error","-y","-f","lavfi","-i",
            `color=c=${isB?"blue":"red"}:s=${size}:r=30:d=${videoSeconds}`,...(isB?["-f","lavfi","-i","sine=frequency=440:duration=3"]:[]),
             "-threads","2","-c:v","libx264","-preset","ultrafast","-pix_fmt","yuv420p","-f","mp4",filePath]);
        const old=f.db.getMediaFile(key)!;f.db.upsertMediaFile({...old,filePath,bytes:statSync(filePath).size});
    }
    source("A","1920x1088",2);
    for(const [size,sec,pattern] of [["320x180",3,/320×180/],["1920x1088",0.2,/视频流实测/],["1920x1088",3.5,/视频流实测/]] as const){
        source("B",size,sec);const id=(await run(true)).taskId!;
        assert.match((await settled(id)).error || "",pattern); assert.equal((await run()).status,"failed");assert.equal(f.takes().length,0);
    }
    source("B","1920x1088",3);
    const pending=await run(true), id=pending.taskId!;assert.equal(pending.status,"composing",pending.error);
    const finished=await settled(id);assert.equal(finished.status,"succeeded",finished.error||"");
    const receipt=finished.result as Row, key=receipt.media.storageKey;
    assert.equal(receipt.technicalVerification.sourceMedia[0].hasAudio,false);
    assert.deepEqual(receipt.technicalVerification.sourceMedia.map((p:Row)=>[p.width,p.height,p.videoDurationMs]),[[1920,1088,2000],[1920,1088,3000]]);
    assert.equal(f.takes().length,0,"concat archived before scheduler adopted");
    f.db.updateTask(id,{status:"running",result:null});
    const file=join(f.dir,"runtime.sqlite"),db=new BackendDatabase(file),store=new PipelineStore(file);
    t.after(()=>{store.close();db.close();});
    const prod=new EpisodeProductionService(db,undefined,f.dir,false,()=>{});
    const restarted=createHostedRender(db,prod,store,made(db,"/missing/ffmpeg-must-not-run"));
    const again=()=>restarted("e",h.runId,h.clips,delivery);
    await again();assert.equal((await settled(id)).status,"succeeded");
    const adopted=await again();assert.equal(adopted.status,"completed",adopted.error);assert.equal(adopted.storageKey,key);
    assert.equal((await again()).storageKey,key);assert.equal(f.takes().length,1);
    const final=f.final()!, verified=final.technicalVerification;
    assert.equal(final.taskId,id);assert.equal(final.runId,h.runId);
    assert.deepEqual(final.clipManifest.clips.map((c:Row)=>[c.sourceTaskId,c.runTaskId]),h.clips.map(c=>["fixture-child:"+c.storageKey,c.sourceTaskId]));
    assert.deepEqual([verified.width,verified.height,verified.durationMs,verified.hasAudio],[1920,1080,5000,true]);
    const path=db.getMediaFile(key)!.filePath;
    function samples(time:string,audio:boolean){return execFileSync("ffmpeg",["-v","error","-ss",time,"-i",path,...(audio?
        ["-t","0.05","-vn","-ac","1","-c:a","pcm_s16le","-f","s16le"]:["-frames:v","1","-vf","scale=1:1","-pix_fmt","rgb24","-f","rawvideo"]),"-threads","1","pipe:1"]);}
    const red=samples("0.5",false),blue=samples("2.5",false);assert.ok(red[0]>200 && red[2]<30);assert.ok(blue[2]>200 && blue[0]<30);
    assert.ok(samples("0.5",true).every(n=>n===0));assert.ok(samples("2.5",true).some(n=>n!==0));
    const h2=hostedRows(f,"reuse-history",true),next=await advance("e",h2.runId,h2.clips,delivery);
    assert.equal(next.status,"composing",next.error);
    await f.production.edit("e",{operationId:"edited-while-composing",ops:[{type:"set_director_brief",brief:"later edit"}]});
    const historical=await settled(next.taskId!);assert.equal(historical.status,"succeeded",historical.error||"");
    const stale=await advance("e",h2.runId,h2.clips,delivery);assert.equal(stale.status,"failed");assert.match(stale.error||"",/制作稿已变更/);
    assert.ok(f.db.getMediaFile((historical.result!.media as Row).storageKey));assert.deepEqual(f.final(),final);assert.equal(f.takes().length,1);
});
test("托管独立覆盖不改画布设置，编辑原画布后不能采用旧运行",async t=>{
    const f=await fixture(t), h=hostedRows(f), settings=h.settings as Row;
    settings.hosted.videoSettings={resolution:"1080p"};
    settings.hosted.clips.forEach((m:Row)=>Object.assign(m.targetMetadata,{megapixels:2,aspectRatio:"16:9"}));writeHost(f,h.runId,settings);
    const db=f.db, id=h.canvasId, intent={runId:h.runId,clips:h.clips,format:delivery};
    const base=db.getCanvasProject(id)!, hash=f.production.get("e").draft.director!.sourceHash;
    const view=hostedSelectionProject(db,f.production,"e",base,hash,intent)!;
    assert.notDeepEqual(view.nodes,base.nodes);
    const stores=createStores(db), derived=new H3RunPlanner(stores).projectWithDerivedStoryboard(id).project!;
    const projection=hostedSelectionProject(db,f.production,"e",derived,hash,intent)!;
    const planner=new H3ClipInputs(stores,{project:projection,defaults:new H3ClipInputs(stores).defaults()});
    for(const c of h.clips){
        const n=(projection.nodes as Row[]).find(n=>n.id===c.nodeId)!;
        const i=n.metadata.segments.findIndex((s:Row)=>s.id===c.segmentId);
        const val=planner.cacheState({projectId:id,requireMatchingOutput:true},{nodeId:c.nodeId,segmentId:c.segmentId,segmentIndex:i},{},new Map()).matchingOutputFingerprint;
        db.applyCanvasProjectOperations(id,undefined,[{type:"update_h3_segment",nodeId:c.nodeId,segmentId:c.segmentId,patch:{cacheFingerprint:val}}],{runtimeWrite:true});
    }
    let calls=0;const advance=createHostedRender(db,f.production,f.store,{run:async()=>{calls++;throw Error("verified concat reached");}});
    assert.match((await advance("e",h.runId,h.clips,delivery)).error||"",/verified concat reached/);
    const c=h.clips[0];db.applyCanvasProjectOperations(id,undefined,[{type:"update_h3_segment",nodeId:c.nodeId,segmentId:c.segmentId,
        patch:{prompt:["subject_definitions: A person enters.","summary: Later edited arrival.","retention_analysis: Keep the room.","detailed_description: Enter and sit.",
            "overall_soundscape: Wind.","non_diegetic_music: None."].join("\n")}}]);
    assert.match((await advance("e",h.runId,h.clips,delivery,true)).error||"",/画布输入|原分段/);assert.equal(calls,1);
});

test("非零随机数只从重开的本轮亲本恢复；种子与子任务不符则不能领取合成",async t=>{
    for (const corrupt of [false,true]){
        const f=await fixture(t),h=hostedRows(f,"seed-proof",false,987654321);
        const current=f.db.getCanvasProject(h.canvasId)!;
        const segment=(p:typeof current)=>((p.nodes as Row[])[0].metadata.segments as Row[]).find(s=>s.id===h.clips[0].segmentId)!;
        assert.notEqual(segment(current).seed,987654321);
        if(corrupt) {
            const row=f.db.getTask(h.clips[0].sourceTaskId)!;
            const input=structuredClone(row.input) as Row;
            segment(input.runPlan.project).seed=123456;segment(input.runPlan.project).noiseSeed=123456;
            f.db.db.prepare("UPDATE tasks SET input_json=? WHERE id=?").run(JSON.stringify(input),row.id);
        }
        const file=join(f.dir,"runtime.sqlite"),db=new BackendDatabase(file),store=new PipelineStore(file);
        t.after(()=>{store.close();db.close();});
        const prod=new EpisodeProductionService(db,undefined,f.dir,false,()=>{});
        let calls=0;const render=createHostedRender(db,prod,store,{run:async()=>{calls++;throw Error("verified seeded take");}});
        const outcome=await render("e",h.runId,h.clips,delivery);
        assert.match(outcome.error || "",corrupt?/种子与所选子任务/:/verified seeded take/);assert.equal(calls,corrupt?0:1);
        assert.deepEqual(db.getCanvasProject(h.canvasId)!.nodes,current.nodes);
    }
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { H3ClipInputs } from "../canvas/h3-clip-inputs.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { BackendDatabase } from "../db.js";
import { createStores } from "../stores/index.js";
import { listTakes } from "./clip-video-versions.js";
import { directorHash } from "./director.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore, type JobRow } from "./pipeline-store.js";
import { executeClaim } from "./pipeline/execution.js";
import { renderCommit } from "./pipeline/render-commit.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { EpisodeProductionService } from "./production.js";

type Row = Record<string, any>;

async function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "scheduled-render-"));
    const file = join(dir, "runtime.sqlite");
    const db = new BackendDatabase(file);
    const store = new PipelineStore(file);
    const connections: PipelineStore[] = [];
    t.after(() => {
        for (const connection of connections) connection.close();
        store.close();
        db.close();
        rmSync(dir, { recursive: true, force: true });
    });
    db.upsertCanvasFolder({ id: "d", name: "Drama", createdAt: new Date().toISOString(), isDrama: true });
    db.upsertDramaEpisode({ id: "e", dramaId: "d", episodeNumber: 1, title: "Episode", synopsis: "" });
    const canvasId = ensureProductionCanvas(db, "episode", "e").project.id;
    const production = new EpisodeProductionService(db, undefined, dir, false, () => {});
    const source = { version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        subject_registry: [], character_registry: [], asset_plan: [], scene_registry: [{ id: "room", name: "Room" }],
        script_scenes: [{ id: "arrival", scene_id: "room", scene_name: "Arrival", text: "Hello", beat_ids: ["beat"] }],
        shots: ["a", "b"].map((id, i) => ({ id, scene_id: "room", timeline_id: "main", story_beat_ids: ["beat"],
            story_order: i, duration_frames: (2 + i) * 24, visual: "Enter", camera: "static", utterance_refs: [] })),
        utterances: [],
        segments: ["a", "b"].map(id => ({ id: "seg-" + id, timeline_id: "main", shot_ids: [id], mode: "T2VA" })),
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] } };
    const director = { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test-engine", version: "4.3.9" },
        source, sourceHash: directorHash(source), modules: {}, artifacts: [], assets: {}, shotInputs: {},
        boundaries: [], executionAuthorized: false, unresolved: [], workflow: {} };
    await production.edit("e", { operationId: "seed", ops: [{ type: "set_director_production", director }] });
    const groups = production.get("e").draft.clipGroups;
    const stores = createStores(db);
    const planner = new H3RunPlanner(stores);
    function archive(key: string) {
        const filePath = join(dir, key);
        writeFileSync(filePath, key);
        db.upsertMediaFile({ storageKey: key, filePath, mimeType: "video/mp4", bytes: key.length, width: 16, height: 9,
            durationMs: 5000, createdAt: new Date().toISOString() });
    }
    function clipPatch(i: number, patch: Row) {
        const group = groups[i];
        db.applyCanvasProjectOperations(canvasId, undefined, [{ type: "update_h3_segment", nodeId: group.nodeId!,
            segmentId: group.segmentId!, patch }], { runtimeWrite: true });
    }
    function select(i: number, storageKey: string, taskId: string) {
        archive(storageKey);
        const group = groups[i], nodeId = group.nodeId!, segmentId = group.segmentId!;
        db.createTask(taskId, "canvas-video", { projectId: canvasId, nodeId, segmentId }, {});
        db.updateTask(taskId, { status: "succeeded", result: { videos: [{ storageKey, mimeType: "video/mp4" }] } });
        const log = db.createGenerationLog({ projectId: canvasId, nodeId, segmentId, platform: "video-model", status: "success",
            model: "fixture", runtimeTaskId: taskId, references: [], inputCounts: {}, startedAt: new Date().toISOString(),
            durationMs: 0, outputs: [{ storageKey, mimeType: "video/mp4" }], params: {} });
        const take = { storageKey, generationLogId: log.id, taskId };
        const previous = (db.getCanvasProject(canvasId)!.nodes as Row[]).find(node => node.id === nodeId)!.metadata.segments.find((clip: Row) => clip.id === segmentId);
        clipPatch(i, { prompt: "An actor enters.", status: "success", result: "/media/" + storageKey, resultStorageKey: storageKey,
            generationLogId: log.id, results: [...(previous.results || []), take], inputOutdated: false, tailFrameContinuation: false });
        const project = planner.projectWithDerivedStoryboard(canvasId).project!;
        const node = (project.nodes as Row[]).find(row => row.id === nodeId)!;
        const segmentIndex = node.metadata.segments.findIndex((clip: Row) => clip.id === segmentId);
        const state = new H3ClipInputs(stores, { project, defaults: new H3ClipInputs(stores).defaults() }).cacheState(
            { projectId: canvasId, requireMatchingOutput: true }, { nodeId, segmentId, segmentIndex }, {}, new Map());
        clipPatch(i, { cacheFingerprint: state.matchingOutputFingerprint });
    }
    select(0, "A", "log-task-A");
    select(1, "B", "log-task-B");
    assert.deepEqual(planner.selectedOutputStates(db.getCanvasProject(canvasId)!).map(row => row.state), ["current", "current"]);
    store.upsert({ dramaId: "d", status: "running" });
    store.enqueue({ id: "render", kind: "render", stage: "render", dramaId: "d", episodeId: "e",
        dedupeKey: "render", payload: { episodeId: "e" } });
    const submitted: Row[] = [];
    const state = { offline: false };
    const commit = renderCommit(db, production, store);
    function runtime(autoFinalCompose = true) {
        const connection = new PipelineStore(file);
        connections.push(connection);
        const pipeline = new DramaPipeline({ store: connection, token: "test", baseUrl: "http://127.0.0.1:9",
            commitRender: renderCommit(db, production, connection), autoFinalCompose });
        pipeline.stop();
        const p = pipeline as unknown as { request(method: string, url: string, body?: Row): Promise<Row>;
            execute(job: JobRow): Promise<Row>; reconcileRunningJobs(id: string): Promise<void> };
        p.request = async (method, url, body) => {
            if (method === "POST" && url === "/agent/video-concat/tasks") {
                submitted.push(body!);
                const taskId = submitted.length === 1 ? "concat" : `concat-${submitted.length}`;
                const task = db.createTask(taskId, "video-concat", { videos: body!.videos, durations: body!.durations }, { layout: body!.layout });
                archive("final.mp4");
                db.updateTask(task.id, { status: "succeeded", result: { media: { storageKey: "final.mp4" } } });
                return { task };
            }
            if (url.startsWith("/tasks/concat") || url.startsWith("/agent/runtime/tasks/concat")) {
                if (state.offline) throw new TypeError("fetch failed");
                return { task: db.getTask(url.split("/").at(-1)!) };
            }
            if (url === "/drama/pipeline/assets/restore") return { ok: true };
            throw new Error("unexpected request: " + method + " " + url);
        };
        return { execute: (claim = store.claimById("render")!) => executeClaim(claim, {
            store: connection, execute: () => p.execute(claim), ownsClaim: () => true, afterCommit() {},
        }), reconcile: () => p.reconcileRunningJobs("d") };
    }
    const final = () => db.getDramaEpisode("e")!.finalResource;
    const takes = () => listTakes(db, "e", "final:e", "final");
    return { db, canvasId, groups, store, commit, production, runtime, submitted, state, final, takes, clipPatch, select };
}

for (const [name, patch] of [
    ["outdated", { inputOutdated: true }],
    ["history-only", { result: "", resultStorageKey: "", generationLogId: "" }],
    ["unverified", { cacheFingerprint: "historic-fingerprint" }],
] as const) {
    test(`frozen episode render does not submit a concat with Clip state ${name}`, async t => {
        const f = await fixture(t);
        f.store.setJobRecovery("render", { episodeRun: { operationId: "freeze", canvasId: f.canvasId, forceRegenerate: true },
            renderTargets: f.groups.map(group => group.id) });
        f.clipPatch(1, patch);
        await f.runtime().execute();
        const job = f.store.job("render")!;
        assert.equal(job.status, "queued", job.error || "");
        assert.equal(job.attempt, 0);
        assert.deepEqual(f.submitted, []);
        assert.equal(f.final(), "");
        assert.deepEqual(f.takes(), []);
    });
}

test("ordinary scheduled render accepts selected archives with outdated/unverified generation inputs", async t => {
    const f = await fixture(t);
    f.clipPatch(0, {inputOutdated: true});
    f.clipPatch(1, {cacheFingerprint: "historic-fingerprint"});
    assert.equal(f.commit.selectedRenderReady("e"), true);
    await f.runtime().execute();
    assert.equal(f.store.job("render")!.status, "succeeded", f.store.job("render")!.error || "");
    assert.deepEqual(f.submitted.map(({videos}) => videos), [["A", "B"]]);
    assert.equal(f.final(), "final.mp4");
});

test("ordinary scheduled render refuses history-only and missing archives", async t => {
    const f = await fixture(t);
    f.clipPatch(1, {result: "", resultStorageKey: ""});
    assert.equal(f.commit.selectedRenderReady("e"), false);
    await f.runtime().execute();
    assert.deepEqual(f.submitted, []);
    assert.equal(f.store.job("render")!.status, "queued");
});

test("ordinary and frozen assembly use the selected archives' fractional durations even when shots are shorter or longer", async t => {
    const f = await fixture(t);
    for (const [key, durationMs] of [["A", 6583], ["B", 2458]] as const) {
        f.db.upsertMediaFile({ ...f.db.getMediaFile(key)!, durationMs });
    }
    const job = f.store.job("render")!;
    const ordinary = f.commit.readInputs(job);
    assert.deepEqual(ordinary.clips.map(c => c.duration), [6.583, 2.458]);
    f.store.setJobRecovery(job.id, { episodeRun: { operationId: "freeze", canvasId: f.canvasId },
        renderTargets: f.groups.map(group => group.id) });
    const frozen = f.commit.readInputs(f.store.job(job.id)!);
    assert.deepEqual(frozen.clips.map(c => c.duration), [6.583, 2.458]);
    assert.deepEqual(frozen.clips.map(c => c.plannedDuration), [2, 3]);
});

test("scheduled render submits in formal order, and freezes exact take identities even for shared bytes", async t => {
    const f = await fixture(t);
    f.select(1, "A", "B-with-same-media");
    const [a, b] = f.groups;
    assert.equal(a.nodeId, b.nodeId);
    f.db.applyCanvasProjectOperations(f.canvasId, undefined, [
        { type: "move_h3_segment", nodeId: a.nodeId!, segmentId: b.segmentId!, beforeSegmentId: a.segmentId! },
    ], { runtimeWrite: true });
    const project = f.db.getCanvasProject(f.canvasId)!;
    assert.deepEqual((project.nodes as Row[]).find(node => node.id === a.nodeId)!.metadata.segments.map((seg: Row) => seg.id), [b.segmentId, a.segmentId]);
    await f.runtime().execute();
    const row = f.store.job("render")!;
    assert.equal(row.status, "succeeded", row.error || "");
    // 合成切点按媒体实测时长（两个归档视频都是 5s），不按分镜计划 2s/3s。
    assert.deepEqual(f.submitted.map(({ videos, durations }) => ({ videos, durations })), [{ videos: ["A", "A"], durations: [5, 5] }]);
    const frozen = (f.store.jobPayload(row).renderInput as Row).clips;
    assert.deepEqual(frozen.map(({ targetId, sourceTaskId }: Row) => [targetId, sourceTaskId]), [["seg-a", "log-task-A"], ["seg-b", "B-with-same-media"]]);
    assert.notEqual(frozen[0].generationLogId, frozen[1].generationLogId);
    assert.equal(f.final(), "final.mp4");
});

test("switching the chosen take without changing media key or duration rejects the interrupted concat", async t => {
    const f = await fixture(t);
    f.state.offline = true;
    await f.runtime().execute();
    assert.equal(f.store.job("render")!.status, "running");
    const revision = f.production.get("e").revision;
    f.select(1, "B", "different-task-same-media-B");
    assert.equal(f.production.get("e").revision, revision);
    f.state.offline = false;
    await f.runtime().reconcile();
    assert.match(f.store.job("render")!.error || "", /RENDER_RECOVERY_WRITEBACK_FAILED.*所选视频版本/);
    assert.equal(f.submitted.length, 1);
    assert.equal(f.db.getMediaFile("final.mp4")?.storageKey, "final.mp4");
    assert.equal(f.final(), "");
    assert.deepEqual(f.takes(), []);
});

for (const alreadyCommitted of [false, true]) {
    test(`upgrade of a legacy render ${alreadyCommitted ? "only finishes bookkeeping for an already committed final" : "preserves the original archive and does not resubmit or adopt it"}`, async t => {
        const f = await fixture(t);
        f.state.offline = true;
        await f.runtime().execute();
        const current = f.store.job("render")!;
        const { taskId, revision, canvasId, previousFinal } = f.store.jobPayload(current).renderInput as Row;
        if (alreadyCommitted) await f.commit(current);
        f.store.setJobRecovery("render", { renderInput: { taskId, revision, canvasId, previousFinal } });
        f.state.offline = false;
        if (!alreadyCommitted) {
            // Simulate an older retry/reload that cleared the job's task_id.
            f.store.requeueForRetry("render");
            await f.runtime().execute();
        } else await f.runtime().reconcile();
        const result = f.store.job("render")!;
        assert.equal(result.task_id, "concat");
        assert.equal(f.submitted.length, 1);
        assert.equal(f.db.getMediaFile("final.mp4")?.storageKey, "final.mp4");
        if (alreadyCommitted) {
            assert.equal(result.status, "succeeded", result.error || "");
            assert.equal(f.final(), "final.mp4");
            assert.equal(f.takes().length, 1);
        } else {
            assert.match(result.error || "", /RENDER_INPUT_UNVERIFIED/);
            assert.equal(f.final(), "");
            assert.deepEqual(f.takes(), []);
        }
    });
}

test("same-media selection changed just before the render transaction rolls back both final pointers", async t => {
    const f = await fixture(t);
    f.state.offline = true;
    await f.runtime().execute();
    f.state.offline = false;
    const revision = f.production.get("e").revision;
    const edit = f.production.edit.bind(f.production);
    f.production.edit = (...args) => {
        f.select(1, "B", "racing-task-same-media-B");
        return edit(...args);
    };
    await f.runtime().reconcile();
    assert.match(f.store.job("render")!.error || "", /RENDER_RECOVERY_WRITEBACK_FAILED.*所选视频版本/);
    assert.equal(f.production.get("e").revision, revision);
    assert.equal(f.production.get("e").draft.director!.workflow.finalResource, undefined);
    assert.equal(f.final(), "");
    assert.equal(f.db.getMediaFile("final.mp4")?.storageKey, "final.mp4");
    assert.equal(f.submitted.length, 1);
    assert.deepEqual(f.takes(), []);
});

for (const [name, error] of [["unverified observation", "TASK_OBSERVATION_PENDING"], ["definitive render failure", "ffmpeg failed"]]) {
    test(`scheduled retry distinguishes a ${name} on its exact prior task`, async t => {
        const f = await fixture(t);
        f.state.offline = true;
        await f.runtime().execute();
        assert.equal(f.store.job("render")!.status, "running");
        f.db.updateTask("concat", { status: "failed", error });
        f.store.requeueForRetry("render");
        f.state.offline = false;
        await f.runtime().execute();
        const row = f.store.job("render")!;
        if (name === "unverified observation") {
            assert.equal(row.status, "running");
            assert.equal(row.task_id, "concat");
            assert.equal(f.submitted.length, 1);
            assert.equal(f.final(), "");
        } else {
            assert.equal(row.status, "succeeded", row.error || "");
            assert.equal(row.task_id, "concat-2");
            assert.equal(f.submitted.length, 2);
            assert.equal(f.final(), "final.mp4");
        }
    });
}

test("already committed exact final reconciles queued ordinary row outside admission without claim or new concat", async t => {
    const f = await fixture(t);
    await f.runtime().execute();
    assert.equal(f.submitted.length,1);
    const final = f.db.getMediaFile("final.mp4")!;
    // Only synthesize a tiny local test fixture; no engine/provider invocation.
    execFileSync("ffmpeg",["-v","error","-y","-f","lavfi","-i","color=c=black:s=16x16:r=24","-t","5","-c:v","mpeg4",final.filePath],{stdio:"pipe"});
    const bytes=readFileSync(final.filePath);
    f.db.upsertMediaFile({...final,bytes:statSync(final.filePath).size,width:16,height:16,durationMs:5000,sha256:createHash("sha256").update(bytes).digest("hex")});
    f.store.enqueue({id:"render-reconciled",kind:"render",stage:"render",dramaId:"d",episodeId:"e",dedupeKey:"render-reconciled",payload:{episodeId:"e"}});
    const row=f.store.job("render-reconciled")!;
    assert.equal(await f.commit.reconcileSelectedFinal(row,()=>false),undefined);
    assert.equal(f.store.job(row.id)?.status,"queued");
    f.store.enqueue({id:"foreign-frozen-render",kind:"render",stage:"render",dramaId:"d",episodeId:"other",dedupeKey:"foreign-frozen-render",
        payload:{episodeOnly:true,episodeRun:{operationId:"foreign"},renderTargets:["foreign"],previousStatus:"paused"}});
    const pipeline=new DramaPipeline({store:f.store,token:"test",baseUrl:"http://127.0.0.1:9",commitRender:f.commit});
    (pipeline as any).wake=()=>{};
    try {
        assert.equal(await (pipeline as any).reconcileExistingFinals("d"),1);
    } finally { await pipeline.stop(); }
    const after=f.store.job(row.id)!;
    assert.equal(after.status,"succeeded");
    assert.equal(after.attempt,0,"no execution claim");
    assert.equal(after.task_id,"concat");
    assert.equal(f.submitted.length,1);
    assert.equal(f.takes().length,1,"do not mint another take");
    assert.equal(await f.commit.reconcileSelectedFinal(after,()=>true),undefined);
    // Same bytes but changed selected take is a distinct archived final input.
    f.select(1,"B","another-version-B");
    f.store.enqueue({id:"render-mismatch",kind:"render",stage:"render",dramaId:"d",episodeId:"e",dedupeKey:"render-mismatch",payload:{episodeId:"e"}});
    assert.equal(await f.commit.reconcileSelectedFinal(f.store.job("render-mismatch")!,()=>true),undefined);
    assert.equal(f.store.job("render-mismatch")?.status,"queued");
    assert.equal(f.submitted.length,1);
});


test("ordinary review-only completion preserves selected clips without submitting concat or pretending to have a final", async t=>{
    const f=await fixture(t);
    await f.runtime(false).execute();
    const job=f.store.job("render")!;
    assert.equal(job.status,"succeeded",job.error||"");
    assert.equal(JSON.parse(job.attempts_json).at(-1).result.previewOnly,true);
    assert.equal(job.task_id,null);
    assert.deepEqual(f.submitted,[]);
    assert.equal(f.final(),"");
    assert.deepEqual(f.takes(),[]);
    assert.equal(f.commit.selectedRenderReady("e"),true);
});

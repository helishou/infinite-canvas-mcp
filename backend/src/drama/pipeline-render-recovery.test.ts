import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import express from "express";
import { once } from "node:events";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";
import { mediaToolPath } from "../engine-contract/media-tools.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { commitStudioFinal } from "./studio-final-compose.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { FinalComposer, resolveCurrentFinalSelection } from "./final-composer.js";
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

/** Tests must use the same authoritative backend log as live selected media. */
function successfulClipLog(db: BackendDatabase, projectId: string, group: {nodeId?: string|null;segmentId?: string|null}, key: string, fixtureId: string) {
    return db.createGenerationLog({ projectId,nodeId:group.nodeId!,segmentId:group.segmentId!,platform:"fixture",status:"success",references:[],inputCounts:{},
        startedAt:new Date().toISOString(),durationMs:1000,outputs:[{storageKey:key,mimeType:"video/mp4"}],params:{legacyLogId:fixtureId} }).id;
}
async function fixture(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "render-recovery-"));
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
        const generationLogId = successfulClipLog(db,canvasId,group,key,"fixture-log:" + key);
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
        connections.push(connection);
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

test("recovery rejects a same-size substituted final and retries only the original receipt after restoration", async t => {
    const f = await fixture(t);
    await f.runtime().execute();
    const key = "final.mp4", original = f.db.getMediaFile(key)!;
    const bytes = readFileSync(original.filePath);
    f.db.upsertMediaFile({...original, sha256: createHash("sha256").update(bytes).digest("hex")});
    const changed = Buffer.from(bytes); changed[0] ^= 1;
    writeFileSync(original.filePath, changed);
    const current = f.store.job(f.job.id)!;
    await assert.rejects(renderCommit(f.db, f.production, f.store)(current), /成片归档内容已变化/);
    assert.equal(f.final(), undefined);
    assert.equal(f.takes().length, 0);
    writeFileSync(original.filePath, bytes);
    await renderCommit(f.db, f.production, f.store)(current);
    assert.equal(f.final()?.storageKey, key);
    assert.equal(f.takes().length, 1);
    assert.equal(f.submitted.length, 1);
    writeFileSync(original.filePath, changed);
    await assert.rejects(renderCommit(f.db, f.production, f.store)(current), /成片归档内容已变化/);
    assert.equal(f.takes().length, 1);
});

test("archive swap between render verification and transaction blocks adoption", async t => {
    const f = await fixture(t);
    await f.runtime().execute();
    const original = f.db.getMediaFile("final.mp4")!;
    const bytes = readFileSync(original.filePath);
    f.db.upsertMediaFile({...original, sha256: createHash("sha256").update(bytes).digest("hex")});
    const edit = f.production.edit.bind(f.production);
    f.production.edit = (...args) => {
        const changed = Buffer.from(bytes); changed[0] ^= 1;
        writeFileSync(original.filePath, changed);
        return edit(...args);
    };
    await assert.rejects(renderCommit(f.db, f.production, f.store)(f.store.job(f.job.id)!), /成片归档在核验后变化/);
    assert.equal(f.final(), undefined);
    assert.equal(f.takes().length, 0);
    assert.equal(f.submitted.length, 1);
});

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
    const sample = join(f.dir, "sample.mp4");
    const created = spawnSync(mediaToolPath("ffmpeg"), ["-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "color=c=black:s=32x32:d=0.4:r=5", "-c:v", "mpeg4", sample], { windowsHide: true });
    assert.equal(created.status, 0, String(created.stderr));
    const bytes = readFileSync(sample);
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
        writeFileSync(join(f.dir, key), bytes);
        db.upsertMediaFile({ storageKey: key, filePath: join(f.dir, key), mimeType: "video/mp4", bytes: bytes.length, width: 32, height: 32, durationMs: 400,
            sha256: createHash("sha256").update(bytes).digest("hex"), createdAt: new Date().toISOString() });
    };
    archive(previousFinal.storageKey);
    // Synthetic takes, with fingerprints from the real read-only planner and files in a temporary archive.
    function select(i: number, key: string, generationLogId: string) {
        archive(key);
        generationLogId=successfulClipLog(db,canvasId,groups[i],key,generationLogId);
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
    // Manual explicit adoption must not confuse generation input freshness with
    // whether the user has selected a playable archived take. Exercise the real HTTP route.
    const app = express();
    app.use(express.json());
    registerDramaProductionRoutes(app, production);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    const url = `http://127.0.0.1:${(server.address() as {port: number}).port}/drama/episodes/e/production/final-compose`;
    const post = async (input: unknown) => {
        const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
        return { status: response.status, body: await response.json() as Row };
    };
    const prepare = (task: string) => {
        const clips = manifest();
        const storageKey = task + ".mp4";
        archive(storageKey);
        db.createTask(task, "video-concat", { videos: clips.map(c => c.storageKey), durations: clips.map(c => c.duration) }, { layout: "sequence" });
        db.updateTask(task, { status: "succeeded", result: { media: { storageKey } } });
        const final = f.final()!;
        return { operationId: task, taskId: task, canvasId, storageKey, clips, previousFinal: { storageKey: final.storageKey, at: final.at, episodeStorageKey: db.getDramaEpisode("e")!.finalResource } };
    };
    patchClip(0, { inputOutdated: true });
    patchClip(1, { cacheFingerprint: "" });
    const states = () => planner.selectedOutputStates(db.getCanvasProject(canvasId)!).map(row => row.state);
    assert.deepEqual(states(), ["outdated", "unverified"]);
    assert.ok(resolveCurrentFinalSelection("e", production.get("e"), db.getCanvasProject(canvasId), planner, db).reason, "automatic compositing still requires current verified inputs");
    const selected = prepare("manual-stale");
    const oldPointer = db.getDramaEpisode("e")!.finalResource;
    const versionCount = f.takes().length;
    const rejected = async (input: unknown, code: string) => {
        const result = await post(input);
        assert.equal(result.body.ok, false, JSON.stringify(result));
        assert.equal(result.body.code, code, JSON.stringify(result));
        assert.equal(db.getDramaEpisode("e")!.finalResource, oldPointer);
        assert.equal(f.takes().length, versionCount);
    };
    await rejected({ ...selected, canvasId: "another-canvas" }, "FINAL_COMPOSE_CHANGED");
    await rejected({ ...selected, clips: selected.clips.slice(0, 1) }, "FINAL_COMPOSE_CHANGED");
    await rejected({ ...selected, clips: [...selected.clips].reverse() }, "FINAL_COMPOSE_CHANGED");
    await rejected({ ...selected, clips: selected.clips.map((clip, i) => i ? { ...clip, nodeId: "other-node" } : clip) }, "FINAL_COMPOSE_CHANGED");
    patchClip(0, { duration: selected.clips[0].duration + 1 });
    await rejected(selected, "FINAL_COMPOSE_CHANGED");
    patchClip(0, { duration: selected.clips[0].duration });
    patchClip(1, { resultStorageKey: undefined });
    await rejected(selected, "FINAL_COMPOSE_CHANGED");
    patchClip(1, { resultStorageKey: selected.clips[1].storageKey });
    const first = selected.clips[0].storageKey;
    const firstFile = db.getMediaFile(first)!;
    rmSync(firstFile.filePath);
    await rejected(selected, "FINAL_COMPOSE_ARCHIVE_INVALID");
    writeFileSync(firstFile.filePath, bytes.subarray(0, bytes.length - 1));
    await rejected(selected, "FINAL_COMPOSE_ARCHIVE_INVALID");
    writeFileSync(firstFile.filePath, Buffer.alloc(bytes.length));
    await rejected(selected, "FINAL_COMPOSE_ARCHIVE_INVALID");
    // Even a legacy archive without SHA has to be a recognizable video, not
    // arbitrary data with video MIME and a matching stat size.
    db.db.prepare("UPDATE media_files SET sha256=NULL WHERE storage_key=?").run(first);
    await rejected(selected, "FINAL_COMPOSE_ARCHIVE_INVALID");
    archive(first);
    const end = db.getMediaFile(selected.storageKey)!;
    writeFileSync(end.filePath, Buffer.alloc(bytes.length));
    await rejected(selected, "FINAL_COMPOSE_ARCHIVE_INVALID");
    archive(selected.storageKey);
    const foreignLog = db.createGenerationLog({ projectId: "foreign-canvas", nodeId: selected.clips[0].nodeId, segmentId: selected.clips[0].segmentId,
        status: "success", platform: "fixture", references: [], inputCounts: {}, startedAt: new Date().toISOString(), durationMs: 1,
        outputs: [{ storageKey: first, mimeType: "video/mp4" }], params: {} });
    patchClip(0, { generationLogId: foreignLog.id });
    const foreignInput = prepare("foreign-receipt");
    await rejected(foreignInput, "FINAL_COMPOSE_CHANGED");
    patchClip(0, { generationLogId: selected.clips[0].generationLogId });
    const accepted = await post(selected);
    assert.equal(accepted.status, 200, JSON.stringify(accepted));
    assert.equal(accepted.body.storageKey, selected.storageKey);
    assert.equal(f.final()!.storageKey, selected.storageKey);
    assert.equal(db.getDramaEpisode("e")!.finalResource, selected.storageKey);
    assert.deepEqual(states(), ["outdated", "unverified"]);
    assert.equal(f.takes().length, versionCount + 1);
    assert.equal((await post(selected)).status, 200);
    assert.equal(f.takes().length, versionCount + 1);

    // A one-Clip episode takes the existing archive directly, without a concat task.
    await production.edit("e", { operationId: "merge-single", ops: [{ type: "repartition_director_clips", shotIds: ["a", "b"],
        segments: [{ id: "seg-a", timeline_id: "main", shot_ids: ["a", "b"], mode: "T2VA" }] }] });
    groups.splice(0, groups.length, ...production.get("e").draft.clipGroups);
    select(0, "single", "single-log");
    patchClip(0, { inputOutdated: true, cacheFingerprint: "" });
    const singleFinal = f.final()!;
    const single = { operationId: "manual-single", canvasId, storageKey: "single", clips: manifest(),
        previousFinal: { storageKey: singleFinal.storageKey, at: singleFinal.at, episodeStorageKey: db.getDramaEpisode("e")!.finalResource } };
    assert.equal(single.clips.length, 1);
    assert.equal((await post(single)).status, 200);
    assert.equal(db.getDramaEpisode("e")!.finalResource, "single");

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
        log=successfulClipLog(db,canvasId,groups[i],key,log);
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


test("ordinary pending render reuses an already adopted exact final, with zero new concat tasks", async t => {
    const f = await fixture(t);
    const { db, production, store } = f;
    const canvasId = db.getDramaEpisode("e")!.canvasId!;
    const groups = production.get("e").draft.clipGroups;
    const planner = new H3RunPlanner(createStores(db));
    const selection = resolveCurrentFinalSelection("e", production.get("e"), db.getCanvasProject(canvasId), planner, db);
    assert.equal(selection.reason, undefined);
    const clips = selection.clips;
    // Valid adopted media and original concat receipt; reuse has to probe it.
    const key = "already-assembled.mp4", filePath = join(f.dir, key);
    const created = spawnSync(mediaToolPath("ffmpeg"), ["-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "color=c=black:s=32x32:d=5:r=5", "-c:v", "mpeg4", filePath], { windowsHide: true });
    assert.equal(created.status, 0, String(created.stderr));
    const bytes = readFileSync(filePath);
    db.upsertMediaFile({storageKey:key,filePath,mimeType:"video/mp4",bytes:bytes.length,width:32,height:32,durationMs:5000,
        sha256:createHash("sha256").update(bytes).digest("hex"),createdAt:new Date().toISOString()});
    const priorTask = db.createTask("manual-concat", "video-concat", {videos:clips.map(c=>c.storageKey),durations:clips.map(c=>c.duration)}, {layout:"sequence"});
    db.updateTask(priorTask.id,{status:"succeeded",result:{media:{storageKey:key}}});
    const {finalClipManifest} = await import("./final-compose-guards.js");
    await production.edit("e",{operationId:"prior-manual",ops:[{type:"set_director_workflow",patch:{finalResource:{
        storageKey:key,taskId:priorTask.id,at:new Date().toISOString(),stale:false,clipManifest:finalClipManifest(clips)}}}]});
    db.setEpisodeFinalResource("e",{storageKey:key,stale:false});
    const revision = production.get("e").revision;
    f.state.offline = false;
    await f.runtime().execute();
    const row = store.job("render")!;
    assert.equal(row.status,"succeeded",row.error || "");
    assert.equal(row.task_id,priorTask.id);
    assert.equal(JSON.parse(row.attempts_json).length,1);
    assert.equal(JSON.parse(row.attempts_json)[0].result.reusedFinal,true);
    assert.equal(f.submitted.length,0);
    assert.equal(production.get("e").revision,revision);
    assert.equal(db.getDramaEpisode("e")!.finalResource,key);
    assert.equal(db.listTasks({kind:"video-concat"}).length,1);
    assert.equal(groups.length,2);
});

test("committed last Clip wakes first automatic final, uses real FFmpeg, retains unverified flags and writes one final", async t => {
    const f = await fixture(t);
    const {db, production, store} = f;
    const {BackendEventBus} = await import("../events.js");
    const {startFinalComposition} = await import("./final-compose-trigger.js");
    const {VideoConcatBackend} = await import("../engine-contract/video-concat.js");
    const canvasId = db.getDramaEpisode("e")!.canvasId!;
    const groups = production.get("e").draft.clipGroups;
    const events = new BackendEventBus();
    const errors: unknown[] = [];
    const stores = createStores(db);
    // The fixture's scheduled render must relinquish ownership for individual generation.
    store.cancelById("render");
    for (const [index, key] of ["A", "B"].entries()) {
        const file = db.getMediaFile(key)!;
        const duration = index + 2;
        const generated = spawnSync(mediaToolPath("ffmpeg"), ["-y", "-v", "error", "-f", "lavfi", "-i", `color=c=${index ? "blue" : "red"}:s=64x64:r=30`,
            "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", String(duration), "-c:v", "libx264", "-threads", "1",
            "-c:a", "aac", "-f", "mp4", file.filePath]);
        assert.equal(generated.status, 0, String(generated.stderr));
        db.upsertMediaFile({...file, bytes: readFileSync(file.filePath).length, width:64, height:64, durationMs: duration * 1000});
    }
    const patch = (index: number, data: Row) => {
        const group = groups[index];
        db.applyCanvasProjectOperations(canvasId, undefined, [{type:"update_h3_segment", nodeId:group.nodeId!, segmentId:group.segmentId!, patch:data}], {runtimeWrite:true});
    };
    db.onCanvasCommit(commit => events.publishCanvasDelta({entityId:commit.projectId, revision:commit.revision, operations:commit.operations}));
    const composer = new FinalComposer({db, production, planner: new H3RunPlanner(stores), tasks:stores.tasks,
        videoConcat: new VideoConcatBackend(stores.tasks, mediaToolPath("ffmpeg"), events, stores.media), events, pollMs:10});
    const automatic = startFinalComposition({db, pipeline:store, composer, events, onError:(_episode,error) => errors.push(error)});
    t.after(() => automatic.stop());
    const parent = db.createTask("last-parent", "canvas-h3-run", {projectId:canvasId}, {});
    db.updateTask(parent.id, {status:"running"});
    patch(0,{inputOutdated:true});
    patch(1,{resultStorageKey:"",generationLogId:"", status:"loading"});
    automatic.request("e");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(db.getDramaEpisode("e")!.finalResource, "");
    const completion = new Promise<void>(resolve => {
        const off = events.subscribe(event => { if (event.type === "final-recomposed") {off();resolve();} });
    });
    // Terminal notification before the original task's canvas result write.
    db.updateTask(parent.id,{status:"succeeded"});
    events.publish({type:"task.completed",entityId:parent.id,payload:db.getTask(parent.id)});
    patch(1,{resultStorageKey:"B",generationLogId:successfulClipLog(db,canvasId,groups[1],"B","fixture-log:B"),status:"success",inputOutdated:true});
    events.publish({type:"task.completed",entityId:parent.id,payload:db.getTask(parent.id)});
    await Promise.race([completion,new Promise<never>((_,reject) => {const timer = setTimeout(() => reject(new Error("auto concat did not complete: "+JSON.stringify(errors))),10000);timer.unref();})]);
    assert.deepEqual(errors,[]);
    const final = db.getDramaEpisode("e")!.finalResource;
    assert.ok(final);
    const archived = db.getMediaFile(final)!;
    assert.ok(archived.bytes>0);
    const probe = spawnSync(mediaToolPath("ffprobe"), ["-v","error","-show_entries","format=duration","-of","default=nw=1:nk=1",archived.filePath]);
    assert.equal(probe.status,0);
    assert.ok(Math.abs(Number(String(probe.stdout).trim())-5)<0.15);
    const technical = production.get("e").draft.director?.workflow.finalResource as Row;
    assert.equal(technical.technicalVerification.hasAudio,true);
    assert.equal(technical.technicalVerification.sha256,archived.sha256);
    assert.equal(technical.technicalVerification.durationMs,archived.durationMs);
    assert.equal(technical.technicalVerification.sourceMedia.length,2);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.takes().length,1);
    assert.equal(db.listTasks({kind:"video-concat"}).length,1);
    const project = db.getCanvasProject(canvasId)!;
    assert.deepEqual(new H3RunPlanner(stores).selectedOutputStates(project).map(row=>row.state),["outdated","outdated"]);
});


test("automatic final cannot bypass a failed frozen episode delivery or unrelated active scope", async t => {
    const f = await fixture(t);
    const {db,store} = f;
    const { BackendEventBus } = await import("../events.js");
    const { startFinalComposition } = await import("./final-compose-trigger.js");
    const events = new BackendEventBus();
    let calls = 0;
    const previous = process.env.IC_FINAL_COMPOSE_COALESCE_MS;
    process.env.IC_FINAL_COMPOSE_COALESCE_MS = "0"; // This gate test waits one event-loop turn, not the production debounce.
    const auto = startFinalComposition({db,pipeline:store,events,composer:{recomposeIfStale: async episodeId => {calls++;return {status:"skipped",episodeId,reason:"not-stale"};}},onError:(_episode,error)=>assert.fail(String(error))});
    t.after(()=>{auto.stop(); if(previous===undefined) delete process.env.IC_FINAL_COMPOSE_COALESCE_MS; else process.env.IC_FINAL_COMPOSE_COALESCE_MS=previous;});
    store.setJobRecovery("render", {episodeRun:{operationId:"frozen"}});
    store.fail("render", "EPISODE_RUN_BLOCKED: test");
    const request = async () => {auto.request("e"); await new Promise(resolve=>setImmediate(resolve));};
    await request(); assert.equal(calls,0);
    store.setJobRecovery("render", {episodeRun:undefined});
    store.enqueue({id:"other-render",kind:"render",stage:"render",dramaId:"d",episodeId:"other",dedupeKey:"other-render",payload:{episodeOnly:true,episodeRun:{operationId:"other"}}});
    await request(); assert.equal(calls,0);
    store.cancelById("other-render");
    store.enqueue({id:"historical",kind:"segment_video",stage:"segment_video",dramaId:"d",episodeId:"e",dedupeKey:"historical",payload:{segmentId:"seg-a"}});
    store.fail("historical","VIDEO_WORKFLOW_UNVERIFIED: old result");
    await request(); assert.equal(calls,0);
    store.succeed("historical",{reconciledSelectedTake:true});
    await request(); assert.equal(calls,1);
});

test("known multi-Clip repairs wait for all required selected takes across event windows; manual HTTP composition remains available", async t => {
    const f = await fixture(t);
    const { db, store } = f;
    const { BackendEventBus } = await import("../events.js");
    const { startFinalComposition } = await import("./final-compose-trigger.js");
    const { registerDramaFinalComposeRoutes } = await import("../server/drama-final-compose-routes.js");
    const events = new BackendEventBus();
    const calls: {episodeId:string; force?:boolean}[] = [];
    const composer = { recomposeIfStale: async (episodeId:string, opts?:{force?:boolean}) => {
        calls.push({episodeId, ...(opts ? {force:opts.force} : {})});
        return {status:"skipped" as const, episodeId, reason:"not-stale" as const};
    }};
    const prev = process.env.IC_FINAL_COMPOSE_COALESCE_MS;
    process.env.IC_FINAL_COMPOSE_COALESCE_MS = "10";
    // Simulate one admitted cohort, with existing playable selected takes and no render owner.
    store.cancelById("render");
    for (const segmentId of ["seg-a", "seg-b"])
        assert.ok(store.enqueue({id:"repair-"+segmentId,dramaId:"d",episodeId:"e",kind:"segment_video",
            stage:"segment_video",dedupeKey:"repair-"+segmentId,payload:{segmentId,standaloneRepairBatchId:"same-admission"}}));
    const auto = startFinalComposition({db,pipeline:store,events,composer,onError:(_episode,error) => assert.fail(String(error))});
    t.after(() => { auto.stop(); if(prev===undefined) delete process.env.IC_FINAL_COMPOSE_COALESCE_MS; else process.env.IC_FINAL_COMPOSE_COALESCE_MS=prev; });
    const settle = async () => {
        events.publish({type:"production.segment-video.settled",entityId:"e",payload:{}});
        await new Promise(resolve=>setTimeout(resolve,60));
    };
    store.succeed("repair-seg-a",{});
    await settle(); assert.equal(calls.length,0,"the remaining segment is queued");
    store.fail("repair-seg-b","temporary repair failure");
    await settle(); assert.equal(calls.length,0,"the required failed member still has an old selected take");
    const app=express(); app.use(express.json());
    registerDramaFinalComposeRoutes(app,store,composer);
    const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
    const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
    const immediate=await fetch(base+"/drama/episodes/e/final/recompose",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({force:true})});
    assert.equal(immediate.status,200);
    assert.deepEqual(calls,[{episodeId:"e",force:true}]);
    assert.equal(store.job("repair-seg-b")?.status,"failed","manual composition does not silently change required repair status");
    assert.equal(store.job("repair-seg-b")?.error,"temporary repair failure");
    assert.equal(store.jobPayload(store.job("repair-seg-b")!).standaloneRepairBatchId,undefined,"explicit manual composition relinquishes the failed scope");
    assert.ok(store.requeueForRetry("repair-seg-b"));
    await settle(); assert.equal(calls.length,1);
    store.succeed("repair-seg-b",{});
    await settle(); assert.deepEqual(calls,[{episodeId:"e",force:true},{episodeId:"e"}]);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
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
    function select(index: number, key: string) {
        video(key);
        const group = groups[index];
        db.applyCanvasProjectOperations(canvasId, undefined, [{ type: "update_h3_segment", nodeId: group.nodeId!,
            segmentId: group.segmentId!, patch: { status: "success", resultStorageKey: key, result: "/media/" + key } }], { runtimeWrite: true });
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

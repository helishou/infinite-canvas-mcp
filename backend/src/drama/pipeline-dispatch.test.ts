import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore, type JobRow, type PipelineRow } from "./pipeline-store.js";

function setup(t: TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "pipeline-dispatch-"));
    const file = join(dir, "runtime.sqlite");
    const db = new DatabaseSync(file);
    db.exec(DRAMA_PIPELINE_DDL);
    db.close();
    const store = new PipelineStore(file);
    const pipeline = new DramaPipeline({ store, token: "fake", baseUrl: "http://127.0.0.1:9" });
    t.after(() => {
        pipeline.stop();
        store.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const dramaId = "show";
    store.upsert({ dramaId, status: "running", reviewMode: "auto", mediaMode: "auto" });
    const enqueue = (id: string, kind: string, segmentIndex = 0, episodeId = "ep1") => {
        store.enqueue({ id, dramaId, episodeId, kind, stage: kind, dedupeKey: id,
            payload: { episodeId, segmentIndex, segmentId: "s" + segmentIndex } });
    };
    const scheduler = pipeline as unknown as {
        launchJob(row: PipelineRow, job: JobRow): void;
        dispatch(row: PipelineRow): void;
        reconcileRunningJobs(dramaId: string): Promise<void>;
        request(method: string, path: string): Promise<unknown>;
    };
    const launched: string[] = [];
    scheduler.launchJob = (_row, job) => { launched.push(job.id); };
    const list = store.listJobs.bind(store);
    let reads = 0;
    store.listJobs = (...args) => { reads++; return list(...args); };
    const dispatch = () => {
        launched.length = reads = 0;
        scheduler.dispatch(store.get(dramaId)!);
        assert.equal(reads, 1);
        return launched;
    };
    const status = () => {
        reads = 0;
        const result = pipeline.status(dramaId) as {
            jobs: Array<{ id: string; waitReason: string }>;
            segmentJobs: Array<{ id: string; waitReason: string; waitKind: string; status: string }>;
        };
        assert.equal(reads, 1);
        return result;
    };
    return { pipeline, store, scheduler, dramaId, enqueue, status, dispatch };
}

test("领取只能使用当前队列快照，直写任务切换后旧选择失效", t => {
    const { store, enqueue, dispatch } = setup(t);
    enqueue("a", "assets");
    store.succeed("a", {});
    enqueue("j", "segment_prompt");
    const observed = store.job("j")!;
    store.setJobRecovery("j", { directWrite: true, recoveryTaskId: "external" });
    assert.equal(store.claimById("j", observed), undefined);
    assert.deepEqual(dispatch(), []);
    assert.equal(store.job("j")!.attempt, 0);
    store.setJobRecovery("j", { directWrite: false });
    assert.deepEqual(dispatch(), ["j"]);
    assert.deepEqual(dispatch(), []);
    assert.equal(store.job("j")!.attempt, 1);
});

test("等待说明和实际派发共用同集同段提示词、上一段视频与合成门槛", t => {
    const { pipeline, store, enqueue, dispatch, status } = setup(t);
    let promptSaved = false;
    (pipeline as any).segmentQueueReader = {
        readPromptInputs: () => new Map([["s1", { clipId: "clip1", issue: promptSaved ? null : { code: "SEGMENT_PROMPT_EMPTY", message: "本段视频提示词为空" } }]]),
        readVideoDependencies: () => new Map([["s1", { previousSegmentId: "s0", previousCanvasSegmentId: "clip0", previousReady: store.job("prev")?.status === "succeeded" }]]),
    };
    for (const kind of ["prompts", "video"]) {
        enqueue(kind, kind);
        store.succeed(kind, {});
    }
    enqueue("other", "segment_prompt", 1, "ep2");
    store.succeed("other", {});
    enqueue("next", "segment_video", 1);
    enqueue("render", "render");
    const current = () => status().segmentJobs.find(row => row.id === "seg:ep1:s1:video")!;
    const reason = () => current().waitReason;
    assert.equal(current().waitKind, "input");
    assert.equal(current().status, "queued");
    assert.match(reason(), /本段视频提示词/);
    assert.deepEqual(dispatch(), []);
    enqueue("prompt", "segment_prompt", 1);
    store.succeed("prompt", {});
    promptSaved = true;
    assert.match(reason(), /上一画布 Clip/);
    assert.equal(current().waitKind, "upstream");
    assert.deepEqual(dispatch(), []);
    enqueue("prev", "segment_video", 0);
    store.succeed("prev", {});
    assert.deepEqual(dispatch(), ["next"]);
    assert.match(status().jobs.find(row => row.id === "render")!.waitReason, /还有 1 段/);
    store.succeed("next", {});
    enqueue("obsolete", "segment_video", 2);
    store.cancelById("obsolete");
    assert.doesNotMatch(status().jobs.find(row => row.id === "render")!.waitReason, /段视频/);
    assert.deepEqual(dispatch(), ["render"]);
});

test("大量上游未完成时，每轮派发和状态查询各读取一次队列", t => {
    const { enqueue, status, dispatch } = setup(t);
    for (let index = 0; index < 100; index++) enqueue("v" + index, "segment_video", index);
    assert.equal(status().segmentJobs.length, 100);
    assert.deepEqual(dispatch(), []);
});

test("直写接管：旧成功回包不能收敛新任务，回填后缺画布写回只收口一次", async t => {
    const { store, enqueue, dramaId, scheduler } = setup(t);
    enqueue("j", "segment_prompt");
    store.setJobRecovery("j", { directWrite: true, recoveryTaskId: "old" });
    let status = "running";
    const read: string[] = [];
    const text = ["subject_definitions:\n角色甲", "summary:\n角色甲在雨中等候", "retention_analysis:\nN/A", "detailed_description:\n中景，角色甲扶门", "overall_soundscape:\n雨声", "non_diegetic_music:\nN/A"].join("\n\n");
    scheduler.request = async (_, path) => {
        if (path.endsWith("/episodes")) return { episodes: [] };
        read.push(path);
        if (path === "/tasks/old") {
            store.setJobRecovery("j", { recoveryTaskId: "new" });
            return { task: { id: "old", status: "succeeded", result: { texts: [{ content: text }] } } };
        }
        assert.equal(path, "/tasks/new");
        return { task: { id: "new", status, result: { texts: [{ content: text }] } } };
    };
    await scheduler.reconcileRunningJobs(dramaId);
    assert.equal(store.job("j")!.status, "queued");
    assert.equal(store.job("j")!.attempts_json, "[]");
    await scheduler.reconcileRunningJobs(dramaId);
    assert.equal(store.job("j")!.task_id, "new");
    assert.equal(store.job("j")!.status, "queued");
    status = "completed";
    await scheduler.reconcileRunningJobs(dramaId);
    const closed = store.job("j")!;
    assert.equal(closed.task_id, "new");
    assert.equal(closed.status, "failed");
    assert.match(closed.error || "", /尚未写回画布/);
    assert.deepEqual(JSON.parse(closed.attempts_json).map((x: { error: unknown }) => x.error), [closed.error]);
    await scheduler.reconcileRunningJobs(dramaId);
    assert.deepEqual(store.job("j"), closed, "对账重放不得添加第二条尝试或重新入队");
    assert.deepEqual(read, ["/tasks/old", "/tasks/new", "/tasks/new"]);
});

test("重启对账：旧失败回包不能清掉已切换的真实任务号", async t => {
    const { store, enqueue, dramaId, scheduler } = setup(t);
    enqueue("j", "script");
    store.claimById("j");
    store.markRunning("j", "old");
    scheduler.request = async () => {
        store.markRunning("j", "replacement");
        return { task: { id: "old", status: "error", error: "obsolete" } };
    };
    await scheduler.reconcileRunningJobs(dramaId);
    const row = store.job("j")!;
    assert.equal(row.task_id, "replacement");
    assert.equal(row.status, "running");
    assert.equal(row.attempts_json, "[]");
    assert.equal(store.jobPayload(row).retryAfter, undefined);
});

test("孤儿对账：缺失段清单或暂时查不到任务不能误作废；只取在排队的集", async t => {
    const { store, enqueue, dramaId, scheduler } = setup(t);
    enqueue("j", "segment_video");
    store.setJobRecovery("j", { recoveryTaskId: "external" });
    const reads: string[] = [];
    let validSource = false;
    let errorCode = 503;
    scheduler.request = async (_, path) => {
        reads.push(path);
        if (path.endsWith("/episodes")) return { episodes: [{ id: "ep1" }, { id: "ep2" }] };
        if (path.endsWith("/production")) return { production: { source: validSource ? { segments: [] } : {} } };
        throw new Error("HTTP " + errorCode + " GET " + path);
    };
    await scheduler.reconcileRunningJobs(dramaId);
    assert.deepEqual(reads, ["/drama/projects/show/episodes", "/drama/episodes/ep1/production"]);
    validSource = true;
    await scheduler.reconcileRunningJobs(dramaId);
    assert.equal(store.job("j")!.status, "queued");
    errorCode = 404;
    await scheduler.reconcileRunningJobs(dramaId);
    assert.equal(store.job("j")!.status, "canceled");
    assert.match(store.job("j")!.attempts_json, /ORPHAN_SEGMENT_CANCELED/);
});

test("对账事务：事件写入异常时，状态、尝试与重试时间一并回滚", t => {
    const { store, enqueue } = setup(t);
    enqueue("j", "script");
    const job = store.claimById("j")!;
    assert.throws(() => store.commitCurrentJob(job, () => {
        store.fail(job.id, "transient");
        store.requeue(job.id);
        store.setRetryAfter(job.id, Date.now() + 5000);
        throw new Error("log failed");
    }), /log failed/);
    assert.deepEqual(store.job(job.id), job);
});

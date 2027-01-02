/**
 * 调度可观测性补齐测试（不触发真实生成）：
 * - status().inbox 聚合失败作业 / 待审阅集 / 暂停原因（对齐影策 DramaInboxItem）；
 * - waitReason 覆盖账号空位 / 作品空位 / 参考图生成中 / 本集未放行生图 / 排队兜底；
 * - acceptingWork=false 排空时不派发新作业，但 status().draining 为真。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

const DRAMA = "drama-status-inbox";

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-status-inbox-"));
    const file = path.join(dir, "runtime.sqlite");
    const seed = new DatabaseSync(file);
    seed.exec(DRAMA_PIPELINE_DDL);
    seed.close();
    const store = new PipelineStore(file);
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA busy_timeout = 5000;");
    const pipeline = new DramaPipeline({
        store, token: "test-token", baseUrl: "http://127.0.0.1:9",
        resolveTextModel: () => "test-text-model",
    });
    return {
        pipeline, store, raw,
        close: () => { pipeline.stop(); raw.close(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); },
    };
}

const statusOf = (p: DramaPipeline): Record<string, any> => p.status(DRAMA) as Record<string, any>;

test("写回冲突后仅认更新的人工成稿，保留原调用和失败历史，不再重复派发", () => {
    const { raw, store, close } = fixture();
    try {
        raw.exec(`CREATE TABLE IF NOT EXISTS drama_episodes (id TEXT PRIMARY KEY, drama_id TEXT);
            CREATE TABLE IF NOT EXISTS episode_segment_prompt_states (episode_id TEXT, segment_id TEXT, prompt_status TEXT, task_id TEXT, updated_at TEXT);
            CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, status TEXT);`);
        store.upsert({ dramaId: DRAMA, status: "running" });
        store.enqueue({ id: "writer", dramaId: DRAMA, episodeId: "ep1", kind: "segment_prompt", stage: "segment_prompt",
            dedupeKey: "key", payload: { episodeId: "ep1", segmentId: "clip" } });
        raw.prepare("INSERT INTO drama_episodes (id, drama_id) VALUES ('ep1', ?)").run(DRAMA);
        raw.exec("INSERT INTO tasks (id, status) VALUES ('written','succeeded')");
        assert.ok(store.claimById("writer"));
        store.markRunning("writer", "written");
        store.fail("writer", "SEGMENT_PROMPT_TARGET_MISMATCH: conflict");
        const failed = store.job("writer")!;
        raw.exec("INSERT INTO episode_segment_prompt_states (episode_id,segment_id,prompt_status,task_id,updated_at) VALUES ('ep1','clip','ready',NULL,'2000-01-01')");
        assert.equal(store.reconcileSavedPrompt(failed, () => true), false);
        raw.exec("UPDATE episode_segment_prompt_states SET updated_at='2099-01-01'");
        assert.equal(store.reconcileSavedPrompt(failed, () => false), false);
        const scan = new DramaPipeline({
            store, token: "test-token", baseUrl: "http://127.0.0.1:9",
            segmentQueueReader: {
                listEpisodes: () => [], readEpisode: () => ({ segments: [], canvasSegmentIds: new Map() }),
                readPromptInputs: episode => new Map(episode === "ep1" ? [["clip",
                    { projectId: "project", clipId: "canvas-clip", activeWriter: false, issue: null }]] : []),
            },
        });
        assert.equal(scan.recoverStaleBlockers(), 1);
        assert.equal(scan.recoverStaleBlockers(), 0);
        void scan.stop();
        assert.equal(store.reconcileSavedPrompt(failed, () => true), false);
        const result = store.job("writer")!;
        assert.equal(result.status, "succeeded");
        assert.equal(result.error, null);
        assert.equal(result.task_id, "written");
        assert.match(result.attempts_json, /conflict/);
        assert.equal(raw.prepare("SELECT count(*) n FROM tasks").get()!.n, 1);
    } finally { close(); }
});

test("status().inbox：失败作业、待审阅集、暂停原因各一条，不与 jobs/waitingSummary 重复", () => {
    const f = fixture();
    try {
        f.store.upsert({ dramaId: DRAMA, status: "running", reviewMode: "every", mediaMode: "auto" });
        f.store.enqueue({ id: "j-fail", dramaId: DRAMA, episodeId: "ep1", kind: "video", stage: "video", dedupeKey: "k-fail", payload: { episodeNumber: 1 } });
        f.store.enqueue({ id: "j-review", dramaId: DRAMA, episodeId: "ep2", kind: "video", stage: "video", dedupeKey: "k-review", payload: { episodeNumber: 2 } });
        f.raw.prepare("UPDATE drama_pipeline_jobs SET status='failed', error='模型调用失败' WHERE id='j-fail'").run();

        const inbox = statusOf(f.pipeline).inbox as Array<Record<string, any>>;
        assert.ok(Array.isArray(inbox));
        const failed = inbox.find(item => item.severity === "error");
        assert.ok(failed, "失败作业应进入 inbox");
        assert.equal(failed.kind, "episode_error", "video 失败按影策分类为 episode_error");
        assert.equal(Number((statusOf(f.pipeline) as Record<string, any>).inboxFailureCount), 1);
        assert.equal(failed.detail, "模型调用失败");
        assert.equal(failed.episodeId, "ep1");
        const review = inbox.find(item => item.kind === "review");
        assert.ok(review, "every 模式下未 approve 的 queued video 应进入 inbox");
        assert.equal(review.title, "第 2 集待审阅");
        assert.equal(inbox.filter(item => item.kind === "review").length, 1, "同一集只出一条");

        f.store.upsert({ dramaId: DRAMA, status: "paused", reviewMode: "every", mediaMode: "auto", pauseReason: "已达到预算上限" });
        const paused = (statusOf(f.pipeline).inbox as Array<Record<string, any>>).find(item => item.kind === "paused");
        assert.ok(paused, "暂停原因应进入 inbox");
        assert.equal(paused.detail, "已达到预算上限");
    } finally { f.close(); }
});

test("waitReason：账号/作品空位、参考图生成中、未放行生图、排队兜底", () => {
    const f = fixture();
    try {
        f.store.upsert({ dramaId: DRAMA, status: "running", reviewMode: "auto", mediaMode: "manual" });
        // video 的上游 prompts 必须先成功，否则先显示「等待上游」，挡住后续原因。
        f.store.enqueue({ id: "p1", dramaId: DRAMA, episodeId: "ep1", kind: "prompts", stage: "prompts", dedupeKey: "kp", payload: { episodeNumber: 1 } });
        f.store.succeed("p1", {});
        f.store.enqueue({ id: "j1", dramaId: DRAMA, episodeId: "ep1", kind: "video", stage: "video", dedupeKey: "k1", payload: { episodeNumber: 1 } });
        const wait = (): string | null => (statusOf(f.pipeline).jobs as Array<Record<string, any>>).find(j => j.id === "j1")!.waitReason;

        (f.pipeline as any).active = 99;
        assert.match(wait() || "", /等待账号空位/);
        (f.pipeline as any).active = 0;

        (f.pipeline as any).poolRunning.video = 4;
        (f.pipeline as any).poolOwners.video = [{
            kind: "segment_video", dramaId: "d2", dramaName: "另一部戏", label: "段视频重跑", episodeNumber: 2, startedAt: "2026-12-25T14:36:07.000Z",
        }];
        const owner = (f.pipeline as any).poolOwners.video[0];
        assert.equal(wait(), "等待作品空位：段视频同时生成 4 个已满（占用：《另一部戏》 第2集 段视频重跑 · 2026-12-25 14:36 UTC 起），完成一个后提交");
        owner.startedAt = "2026-12-26T00:36:07+08:00"; // UTC is still the previous date.
        assert.match(wait() || "", /段视频重跑 · 2026-12-25 16:36 UTC 起/);
        for (const unknownStart of ["2026-12-26T00:36:07", "invalidZ"]) {
            owner.startedAt = unknownStart;
            assert.match(wait() || "", /（占用：《另一部戏》 第2集 段视频重跑），/);
        }
        (f.pipeline as any).poolOwners.video = [{
            kind: "segment_video", dramaId: DRAMA, dramaName: "", label: "本集段视频", episodeNumber: 1, startedAt: null,
        }];
        assert.match(wait() || "", /（占用：本剧 第1集 本集段视频），/);
        (f.pipeline as any).poolOwners.video = [];
        assert.doesNotMatch(wait() || "", /占用/);
        (f.pipeline as any).poolRunning.video = 0;

        f.store.enqueue({ id: "img1", dramaId: DRAMA, episodeId: "ep1", kind: "cast_image", stage: "cast_image", dedupeKey: "ki", label: "主角参考图" });
        assert.match(wait() || "", /等待参考图生成：主角参考图/);
        f.store.cancelById("img1");

        assert.equal(wait(), "本集尚未放行生图");
        f.store.addApproval(DRAMA, "release", "ep1");
        assert.equal(wait(), "排队中，等待调度提交");
    } finally { f.close(); }
});

test("acceptingWork=false 排空：不派发新作业，status().draining 为真", async () => {
    const f = fixture();
    try {
        f.store.upsert({ dramaId: DRAMA, status: "running", reviewMode: "auto", mediaMode: "auto" });
        f.store.enqueue({ id: "j1", dramaId: DRAMA, episodeId: "ep1", kind: "script", stage: "script", dedupeKey: "k1" });
        await f.pipeline.updateOptions(DRAMA, { acceptingWork: false });
        assert.equal(statusOf(f.pipeline).draining, true);
        const row = f.store.get(DRAMA)!;
        (f.pipeline as any).dispatch(row);
        assert.equal(f.store.job("j1")?.status, "queued", "排空中不应领取新作业");

        await f.pipeline.updateOptions(DRAMA, { acceptingWork: true });
        assert.equal(statusOf(f.pipeline).draining, false);
        // 只检查闸门已放行，不真正派发——避免测试关闭 DB 后异步生成继续跑。
        assert.equal((f.pipeline as any).jobAllowed(row, f.store.job("j1"), new Set(), new Set()), true);
    } finally { f.close(); }
});

test("分场冲突以单独待确认行和待办暴露，不占池、不入失败重试；失去领取权不挂旧候选", async () => {
    const { executeClaim, ScriptProposalReviewRequired } = await import("./pipeline/execution.js");
    const f = fixture();
    try {
        f.store.upsert({dramaId: DRAMA, status: "running"});
        for (const [id, owned] of [["ours", true], ["stale", false]] as const) {
            f.store.enqueue({id, dramaId: DRAMA, episodeId: id, kind: "script", stage: "script", dedupeKey: id, payload: {episodeNumber: 7}});
            const job = f.store.claimById(id)!;
            const handle = "original:" + id;
            await executeClaim(job, {store: f.store, ownsClaim: () => owned,
                execute: async () => { throw new ScriptProposalReviewRequired(handle); },
                afterCommit: retryAt => { assert.equal(retryAt, undefined); }});
            if (!owned) {
                assert.equal(f.store.job(id)?.status, "running");
                assert.equal(f.store.jobPayload(f.store.job(id)!).scriptProposalReview, undefined);
                continue;
            }
            const status = statusOf(f.pipeline);
            const presented = status.jobs.find((row: any) => row.id === id);
            assert.equal(presented.status, "awaiting_review");
            assert.deepEqual(presented.scriptProposalReview, {operationId: handle});
            const inbox = status.inbox.filter((item: any) => item.jobId === id);
            assert.equal(inbox.length, 1);
            assert.equal(inbox[0].kind, "script_proposal_review");
            assert.equal(inbox[0].operationId, handle);
            assert.equal(status.jobCounts.running, 0);
            assert.equal(status.jobCounts.queued, 0);
            assert.equal(status.jobCounts.succeeded, 0);
            assert.equal(status.jobCounts.retryableFailed, 0);
            assert.equal(status.inboxFailureCount, 0);
            assert.equal(f.store.recoverStaleRunning(DRAMA, 0), 0);
            assert.equal(f.store.claimById(id), undefined);
        }
    } finally { f.close(); }
});

test("原下游占用在拆镜模型调用前可等；模型返回后发生冲突，不能自动重复请求", async () => {
    const { classifyFailure } = await import("./pipeline/execution.js");
    assert.equal(classifyFailure("RESCRIPT_DOWNSTREAM_ACTIVE: waiting", 1).action, "dependency");
    const after = "RESCRIPT_DOWNSTREAM_CHANGED: retain original receipt";
    assert.deepEqual(classifyFailure(after, 1), { action: "failed", message: after });
});

test("status separates exact receipt verification from executing work and uses actual successful finish time", () => {
    const f = fixture();
    try {
        f.store.upsert({ dramaId: DRAMA, status: "running" });
        for (const id of ["old", "active", "verify"]) f.store.enqueue({ id, dramaId: DRAMA, kind: "script", stage: "script", dedupeKey: id, payload: {} });
        f.store.claimById("old"); f.store.succeed("old", {});
        f.store.claimById("active"); f.store.claimById("verify"); f.store.markRunning("verify", "verify-task");
        f.store.setJobRecovery("verify", { awaitingObservationForTaskId: "verify-task" });
        const status = statusOf(f.pipeline);
        assert.equal(status.executionSummary.executing, 1);
        assert.equal(status.executionSummary.needsVerification, 1);
        assert.equal(status.lastProgressAt, f.store.job("old")?.finished_at);
        assert.equal(status.activeScope.kind, "drama");
    } finally { f.close(); }
});


test("分集状态按真实执行、待核验、失败分桶，避免一集状态覆盖另一集", () => {
    const f = fixture();
    try {
        f.store.upsert({ dramaId: DRAMA, status: "running" });
        for (const [id,episodeId] of [["active","ep1"],["verify","ep2"],["failure","ep3"],["history","ep2"]]) {
            f.store.enqueue({id,dramaId:DRAMA,episodeId,kind:"script",stage:"script",dedupeKey:id,payload:{episodeId}});
            f.store.claimById(id);
        }
        f.store.markRunning("verify","verify-task");
        f.store.setJobRecovery("verify",{awaitingObservationForTaskId:"verify-task"});
        f.store.fail("failure","explicit failure");
        f.store.succeed("history",{});
        const state = statusOf(f.pipeline);
        assert.equal(state.episodeExecution.ep1.executing,1);
        assert.equal(state.episodeExecution.ep2.executing,0);
        assert.equal(state.episodeExecution.ep2.needsVerification,1);
        assert.equal(state.episodeExecution.ep2.failed,0);
        assert.equal(state.episodeExecution.ep3.failed,1);
    } finally { f.close(); }
});

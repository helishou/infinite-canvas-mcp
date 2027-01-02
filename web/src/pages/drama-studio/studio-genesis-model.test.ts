import assert from "node:assert/strict";
import test from "node:test";
import type { DramaPipelineStatus } from "@/services/backend-api";
import { buildClipTaskIndex } from "./studio-clip-task-state";
import {
    deriveStudioProgress, deriveGenesisSteps, formatGenesisCount, studioProgressCounts,
    type PipelineRequest, type StudioGenesisInput,
} from "./studio-genesis-model";

const snapshot = (jobs: NonNullable<DramaPipelineStatus["jobs"]> = [], pipelineState: DramaPipelineStatus["pipelineState"] = "running"): DramaPipelineStatus =>
    ({ ok: true, pipelineState, jobs });
const progress = (pipeline: DramaPipelineStatus | null, request?: PipelineRequest, unavailable = false) =>
    deriveStudioProgress({ pipeline, counts: studioProgressCounts(pipeline), unavailable, request });
const steps = (overrides: Partial<StudioGenesisInput> = {}) => deriveGenesisSteps({
    progress: progress(snapshot([], "draft")), chapterTruth: null, episodeCount: 0, firstSampleReady: false, ...overrides,
});

test("万 / 十万 / 千分位，负数不出现", () => {
    assert.equal(formatGenesisCount(0), "0");
    assert.equal(formatGenesisCount(1234), "1,234");
    assert.equal(formatGenesisCount(12_345), "1.2万");
    assert.equal(formatGenesisCount(123_456), "12万");
    assert.equal(formatGenesisCount(-1), "0");
});

test("未开工：章节已导入不意味着已开始改编，无章节或字数真值不补零、不勾选", () => {
    const draft = progress(snapshot([], "draft"));
    assert.equal(draft.state, "draft");
    assert.match(draft.description, /开始制作/);
    assert.deepEqual(steps().map(s => s.state), ["idle", "idle", "idle", "idle"]);
    assert.equal(steps()[0].label, "读取小说");
    assert.equal(steps({ chapterTruth: { count: 8 } })[0].label, "读取小说 · 8 章");
    const imported = steps({ chapterTruth: { count: 12, wordCount: 34567 } });
    assert.deepEqual(imported.map(s => s.label), [
        "读取小说 · 12 章 3.5万 字",
        "建立作品圣经：角色、道具、场景与画面规则",
        "分集改编：每集开场钩子与结尾悬念",
        "第 1 集样片：剧本、段提示词与段视频",
    ]);
    assert.deepEqual(imported.map(s => s.key), ["read", "bible", "adapt", "sample"]);
    assert.deepEqual(imported.map(s => s.state), ["done", "idle", "idle", "idle"]);
});

test("提交、受理、拒绝与零调度记录均不冒充正在执行", () => {
    const draft = snapshot([], "draft");
    const request = { action: "开始制作" } as const;
    assert.equal(progress(draft, { ...request, state: "submitting" }).state, "submitting");
    assert.match(progress(draft, { ...request, state: "accepted" }).heading, /已受理/);
    const rejection = progress(draft, { ...request, state: "rejected", error: "缺少文本模型" });
    assert.equal(rejection.state, "failed");
    assert.match(rejection.description, /缺少文本模型/);
    const waiting = progress(snapshot());
    assert.equal(waiting.state, "accepted");
    assert.match(waiting.description, /暂无运行或排队/);
    assert.equal(waiting.bible, "idle");
    assert.equal(waiting.plan, "idle");
});

test("无集也按真实剧目级作业推进，排队显示等待原因、成功不猜下一步", () => {
    const queued = progress(snapshot([{ stage: "bible", status: "queued", waitReason: "等待账号空位" }]));
    assert.equal(queued.bible, "queued");
    assert.equal(queued.description, "等待账号空位");
    const active = progress(snapshot([{ stage: "bible", status: "running" }]));
    assert.equal(active.state, "active");
    assert.equal(active.bible, "active");
    assert.equal(active.plan, "idle");
    const bible = { stage: "bible", status: "succeeded" };
    const gap = progress(snapshot([bible]));
    assert.equal(gap.bible, "done");
    assert.equal(gap.plan, "idle");
    const planning = progress(snapshot([bible, { stage: "plan", status: "running" }]));
    assert.equal(planning.heading, "正在规划分集");
    assert.deepEqual(steps({ progress: planning, episodeCount: 1 }).map(s => s.state), ["idle", "done", "active", "idle"]);
    assert.equal(steps({ episodeCount: 3 })[2].state, "done");
    assert.equal(steps({ firstSampleReady: true })[3].state, "done");
});

test("零集暂停仍应继续制作，退回排队不转圈；失败、取消均有明确状态", () => {
    const paused = progress(snapshot([{ stage: "bible", status: "queued" }], "paused"));
    assert.equal(paused.state, "paused");
    assert.match(paused.description, /继续制作/);
    assert.equal(paused.bible, "paused");
    const failed = progress(snapshot([{ id: "p", stage: "plan", status: "failed", error: "第 2 批规划失败" }]));
    assert.equal(failed.plan, "failed");
    assert.equal(failed.description, "第 2 批规划失败");
    assert.equal(failed.failedJobId, "p");
    assert.equal(progress(snapshot([{ stage: "plan", status: "canceled" }])).state, "cancelled");
    assert.equal(progress(snapshot([], "completed")).state, "done");
});

test("未查询、读失败、失联与后台未返回状态都不等于草稿或空队列", () => {
    assert.equal(progress(null).state, "checking");
    assert.equal(progress({ ok: true }).state, "unavailable");
    assert.equal(studioProgressCounts(null), null);
    assert.equal(studioProgressCounts({ ok: true }), null);
    const stale = progress(snapshot([{ stage: "bible", status: "running" }]), undefined, true);
    assert.equal(stale.state, "unavailable");
    assert.equal(stale.bible, "idle");
    const accepted = progress(null, { action: "开始制作", state: "accepted" }, true);
    assert.match(accepted.description, /已受理.*刷新/);
    assert.doesNotMatch(accepted.heading, /失败/);
});

test("画布有真实任务但剧目级作业无记录，不漏报、不冒充作品圣经或分集规划", () => {
    const pipeline = snapshot([], "draft");
    const clips = buildClipTaskIndex([{ id: "T1", kind: "canvas-video", segmentId: "C", status: "running" }]);
    const counts = studioProgressCounts(pipeline, clips);
    const active = deriveStudioProgress({ pipeline, counts, unavailable: false });
    assert.equal(active.state, "active");
    assert.equal(active.bible, "idle");
    assert.equal(active.plan, "idle");
    assert.deepEqual(studioProgressCounts({ ...pipeline, segmentJobs: [{ status: "running", runtimeTaskId: "T1" }] }, clips),
        { running: 1, queued: 0, succeeded: 0 });
});

test("待核验和恢复不冒充生成；终态忽略陈旧的等待信息，未列出的正式作业仍计入", () => {
    const p = snapshot([{ id: "b", stage: "bible", status: "running", waitKind: "verification", waitReason: "等原回执" }]);
    p.segmentJobs = [{ jobId: "r", status: "running", waitKind: "restoring" }, { status: "succeeded", waitKind: "verification" }];
    assert.deepEqual(studioProgressCounts(p), { running: 0, queued: 2, succeeded: 1 });
    assert.equal(progress(p).state, "queued");
    assert.equal(progress(p).description, "等原回执");
    p.jobCounts = { running: 3, queued: 1, succeeded: 1, failed: 0 };
    assert.deepEqual(studioProgressCounts(p), { running: 1, queued: 3, succeeded: 1 });
});

test("classified execution summary wins over old raw running total; parked receipt is not an executing job", () => {
    const p = snapshot();
    p.jobCounts = { running: 2, queued: 0, succeeded: 4, failed: 0 };
    p.executionSummary = { executing: 0, dispatchable: 0, waitingResource: 0, waitingUpstream: 0,
        waitingInput: 0, needsVerification: 2, outsideScope: 0, waitingRetry: 0, paused: 0, restoring: 0 };
    assert.equal(progress(p).label, "待核实");
    assert.equal(progress(p).state, "queued");
});

test("historical workflow verification wait preserves raw failed totals but counts only as waiting", () => {
    const p = snapshot([{id:"J",status:"failed",waitKind:"verification",waitReason:"待核验"}]);
    p.jobCounts={running:0,queued:0,succeeded:0,failed:1,historicalVerificationFailures:1};
    p.executionSummary={executing:0,dispatchable:0,waitingResource:0,waitingUpstream:0,waitingInput:0,needsVerification:1,outsideScope:0,waitingRetry:0,paused:0,restoring:0};
    assert.equal(studioProgressCounts(p)?.queued,1);
    assert.equal(studioProgressCounts(p)?.running,0);
    assert.equal(progress(p).label,"待核实");
});

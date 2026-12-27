import assert from "node:assert/strict";
import test from "node:test";
import { describeStudioOriginalTask, isVideoObservationFailure, matchesStudioOriginalTask, pipelineRecoveryItems, sameRetryFailure, studioBulkRetryTargets, studioRetryCandidates, studioRetryObservation } from "./studio-inbox-retry.js";
import type { BackendRuntimeTask } from "@/services/backend-api";

const episodes = [{ id: "E", no: 4, title: "第4集", canvasId: "C" }];
test("real failed inbox IDs and explicit segment job IDs count, never synthetic IDs", () => {
    const items = pipelineRecoveryItems({
        ok: true, jobs: [],
        inbox: [
            { severity: "error", kind: "segment_failed", stage: "segment_video", episodeId: "E", jobId: "A", detail: "正式出片失败" },
            { severity: "error", kind: "segment_failed", stage: "segment_prompt", episodeId: "E", jobId: "S", detail: "旧失败" },
        ],
        segmentJobs: [
            { id: "seg:E:1:video", status: "failed", jobId: "A", episodeId: "E", stage: "video", segmentId: "1" },
            { id: "seg:E:2:prompts", status: "failed", jobId: "B", episodeId: "E", stage: "prompts", segmentId: "2", retryExhausted: true },
            { id: "seg:E:3:video", status: "failed", episodeId: "E", stage: "video", segmentId: "3" },
            { id: "seg:E:4:prompts", status: "running", jobId: "S", episodeId: "E", stage: "prompts", segmentId: "4" },
        ],
    }, episodes);
    assert.deepEqual(items.map(item => item.jobId), ["A", "B"]);
    assert.equal(items[0].segmentId, "1");
    assert.deepEqual([...studioRetryCandidates(items).keys()], ["A"]);
    assert.deepEqual([...studioRetryCandidates(items, true).keys()], ["A", "B"]);
});

test("blocked, archived and historical work never enters bulk or manual retry", () => {
    const items = pipelineRecoveryItems({
        ok: true, segmentJobs: [
            { status: "failed", jobId: "backend", episodeId: "E", stage: "video", segmentId: "A", retryBlockReason: "原任务尚不可核验" },
            { status: "failed", jobId: "old", episodeId: "E", stage: "video", segmentId: "B", error: "查询 ComfyUI 任务状态失败" },
            { status: "failed", jobId: "archived", episodeId: "X", stage: "prompts", segmentId: "C" },
        ],
    }, [...episodes, { id: "X", no: 5, title: "第5集", archived: true }]);
    assert.equal(items[0].retryBlocked, "原任务尚不可核验");
    assert.equal(items[1].observationOnly, true);
    assert.equal(studioRetryCandidates(items, true).size, 0);
    assert.equal(isVideoObservationFailure("ComfyUI 输出节点执行失败：输入参数错误"), false);
});

test("checking historical runtime uses exact provenance for video and episode-level Hermes", () => {
    const base = { id: "L", title: "历史", detail: "历史", severity: "error" as const, kind: "segment_failed" as const, runtimeTaskId: "T", canvasId: "C", episodeId: "E", nodeId: "N", segmentId: "s" };
    const task = { id: "T", kind: "canvas-video", projectId: "C", nodeId: "N", segmentId: "s", progress: 0, status: "running" } as BackendRuntimeTask;
    assert.equal(matchesStudioOriginalTask(task, base, "D"), true);
    assert.equal(matchesStudioOriginalTask({ ...task, nodeId: "other" }, base, "D"), false);
    assert.equal(matchesStudioOriginalTask({ ...task, kind: "drama-hermes-author", input: { dramaId: "other", episodeId: "E" } }, base, "D"), false);
    assert.equal(matchesStudioOriginalTask({ ...task, kind: "drama-hermes-author", input: { dramaId: "D", episodeId: "E" } }, base, "D"), true);
});

test("checking an original video requires a matching segment even when the task has only a node binding", () => {
    const item = { id: "L", title: "段", detail: "fetch failed", severity: "error" as const, kind: "segment_failed" as const,
        canvasId: "C", episodeId: "E", nodeId: "N", segmentId: "source-clip", runtimeTaskId: "T" };
    const task = { id: "T", kind: "canvas-video", projectId: "C", nodeId: "N", progress: 0, status: "failed" } as const;
    assert.equal(matchesStudioOriginalTask(task, item, "D"), false);
    assert.equal(matchesStudioOriginalTask({ ...task, segmentId: "other" }, item, "D"), false);
    assert.equal(matchesStudioOriginalTask({ ...task, segmentId: "canvas-clip" }, { ...item, currentSegmentId: "canvas-clip" }, "D"), true);
});

test("a receipt with archived media or an observation error never advises a new submission", () => {
    const item = { id: "L", title: "段", detail: "fetch failed", severity: "error" as const, kind: "segment_failed" as const };
    const task = { id: "T", status: "failed", progress: 0, error: "fetch failed" } as const;
    assert.equal(describeStudioOriginalTask(task, item).state, "unknown");
    assert.equal(describeStudioOriginalTask({ ...task, status: "succeeded" }, item).state, "succeeded");
    assert.equal(describeStudioOriginalTask({ ...task, canRecoverMedia: true }, item).state, "recover_media");
    assert.equal(describeStudioOriginalTask({ ...task, error: "Invalid model", params: { waitReason: "网络查询失败" } }, { ...item, observationOnly: true }).state, "ended");
    assert.equal(describeStudioOriginalTask({ ...task, status: "queued", error: undefined }, item).state, "active");
});

test("lost retry receipt observes exact job without treating a status as a POST acknowledgement", () => {
    const snapshot = {
        ok: true,
        jobs: [{ id: "other", status: "succeeded" }, { id: "B", status: "failed" }],
        segmentJobs: [{ id: "legacy", status: "queued" }, { jobId: "A", status: "queued" }],
    };
    assert.match(studioRetryObservation(snapshot, "A"), /当前已在队列/);
    assert.match(studioRetryObservation(snapshot, "B"), /当前仍显示失败/);
    assert.match(studioRetryObservation(snapshot, "legacy"), /未确认是否受理/);
    assert.match(studioRetryObservation(null, "A"), /未自动重发/);
});

test("a shared reference-image parent is retried once, without swapping a confirmed child or failure", () => {
    const items = pipelineRecoveryItems({ ok: true, jobs: ["A", "B"].map(id => ({
        id, episodeId: "E", kind: "cast_image", stage: "cast_image", status: "failed",
        retryVersion: "failure-" + id, retryTargetId: "assets-parent",
    })) }, episodes);
    assert.deepEqual([...studioBulkRetryTargets(items).keys()], ["assets-parent"]);
    const confirmed = items[0];
    assert.equal(confirmed.retryVersion, "failure-A");
    assert.equal(sameRetryFailure(confirmed, items[1]), false);
    assert.equal(sameRetryFailure(confirmed, { ...confirmed, retryVersion: "next" }), false);
    assert.equal(sameRetryFailure(confirmed, { ...confirmed, retryVersion: undefined }), false);
    assert.equal(sameRetryFailure(confirmed, { ...confirmed, retryTargetId: "other" }), false);
    assert.equal(sameRetryFailure(confirmed, { ...confirmed }), true);
});

test("无集时作品圣经与分集规划失败属于剧目，不虚构集号或露出阶段码", () => {
    const items = pipelineRecoveryItems({
        ok: true,
        jobs: [{ stage: "bible", id: "B", status: "failed" }, { stage: "plan", id: "P", status: "failed" }],
        inbox: [{ jobId: "B", kind: "episode_error", severity: "error", title: "第?集 · 作品圣经失败" }],
    }, []);
    assert.deepEqual(items.map(item => item.title), ["剧目 · 作品圣经失败", "剧目 · 分集规划失败"]);
});

test("superseded segment history remains in the queue but is not actionable inbox work", () => {
    const items = pipelineRecoveryItems({ ok: true, segmentJobs: [
        { status:"failed", jobId:"old", episodeId:"E", stage:"video", segmentId:"s", historicalSegmentJob:true },
        { status:"failed", jobId:"current", episodeId:"E", stage:"video", segmentId:"s" },
    ], inbox: [{ severity:"error", kind:"segment_failed", jobId:"old", episodeId:"E", stage:"segment_video" }] }, episodes);
    assert.deepEqual(items.map(item=>item.jobId),["current"]);
});

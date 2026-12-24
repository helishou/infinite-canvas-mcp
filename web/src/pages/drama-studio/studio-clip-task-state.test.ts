import assert from "node:assert/strict";
import test from "node:test";
import {
    buildClipTaskIndex,
    findLatestClipTask,
    resolveEffectiveClipStatus,
    supplementalCanvasQueue,
    reconcileSegmentVideoRows,
    segmentNumberForTarget,
    segmentPillToneClass,
} from "./studio-clip-task-state.js";

test("队列按制作稿段顺序显示段号，并在目标缺失时不猜", () => {
    const ordered = ["segment-a", "segment-b", "segment-c"];
    assert.equal(segmentNumberForTarget("segment-b", ordered), 2);
    assert.equal(segmentNumberForTarget("missing", ordered), undefined);
    assert.equal(segmentNumberForTarget(undefined, ordered), undefined);
});

// 片段3实测：画布 status=success 已是终态，但片段2的 clip 残留 loading、子任务已 succeeded。
test("画布 loading 残留 + 子任务 succeeded → 已生成而非生成中", () => {
    assert.equal(resolveEffectiveClipStatus({ clipStatus: "loading", taskStatus: "succeeded", hasVideo: true }), "success");
});

test("子任务 running → running（停止按钮只认这条）", () => {
    assert.equal(resolveEffectiveClipStatus({ clipStatus: "success", taskStatus: "running" }), "running");
});

test("任务表完整且该段无子任务时，loading 残留降级：有视频→success、无视频→idle", () => {
    assert.equal(resolveEffectiveClipStatus({ clipStatus: "loading", hasVideo: true, taskLookupComplete: true }), "success");
    assert.equal(resolveEffectiveClipStatus({ clipStatus: "loading", hasVideo: false, taskLookupComplete: true }), "idle");
    // 表不完整时不猜：回落原 status
    assert.equal(resolveEffectiveClipStatus({ clipStatus: "loading", hasVideo: false }), "loading");
});

test("succeeded 但输入已变更 → stale（与后端 deriveVideoStatus 同口径）", () => {
    assert.equal(resolveEffectiveClipStatus({ clipStatus: "success", taskStatus: "succeeded", inputOutdated: true }), "stale");
});

test("父任务不进逐段表，running 子任务单独可数", () => {
    const idx = buildClipTaskIndex([
        { id: "parent", kind: "canvas-h3-run", status: "running" },
        { id: "child-run", kind: "canvas-video", status: "running", segmentId: "clip-a", parentTaskId: "parent", updatedAt: "2026-01-01T00:00:00Z" },
        { id: "child-old", kind: "canvas-video", status: "running", segmentId: "clip-a", updatedAt: "2026-01-01T00:00:00Z" },
        { id: "child-bad", kind: "canvas-video", status: "failed", segmentId: "clip-b", updatedAt: "2026-01-02T00:00:00Z" },
        { id: "child-good", kind: "canvas-video", status: "succeeded", segmentId: "clip-b", updatedAt: "2026-01-03T00:00:00Z" },
    ]);
    assert.equal(findLatestClipTask(idx, "node-a", "clip-a", true)?.taskId, "child-run");
    assert.equal(findLatestClipTask(idx, "node-a", "clip-b", true)?.taskId, "child-good");
    assert.deepEqual(idx.activeParents.map(parent => parent.taskId), ["parent"]);
    assert.equal(idx.runningChildren.length, 2);
});

test("Clip if reused in different nodes does not borrow the other node or an ambiguous legacy task", () => {
    const idx = buildClipTaskIndex([
        { id: "A", kind: "canvas-video", status: "succeeded", nodeId: "node-a", segmentId: "clip", updatedAt: "2026-01-01T00:00:00Z" },
        { id: "B", kind: "canvas-video", status: "failed", nodeId: "node-b", segmentId: "clip", updatedAt: "2026-01-02T00:00:00Z" },
        { id: "legacy", kind: "canvas-video", status: "running", segmentId: "clip", updatedAt: "2026-01-03T00:00:00Z" },
    ]);
    assert.equal(findLatestClipTask(idx, "node-a", "clip", false)?.taskId, "A");
    assert.equal(findLatestClipTask(idx, "node-b", "clip", false)?.taskId, "B");
    assert.equal(findLatestClipTask(idx, "node-unmapped", "clip", false), undefined);
    assert.equal(findLatestClipTask(idx, "node-unmapped", "clip", true)?.taskId, "legacy");
});

test("同一段较新的提示词和图片任务不遮盖已完成视频，也不计入视频队列", () => {
    const target = { nodeId: "node-a", segmentId: "clip-a" };
    const idx = buildClipTaskIndex([
        { ...target, id: "video", kind: "canvas-video", status: "succeeded", updatedAt: "2026-01-01T00:00:00Z" },
        { ...target, id: "prompt", kind: "canvas-text", status: "running", updatedAt: "2026-01-02T00:00:00Z" },
        { ...target, id: "image", kind: "canvas-image", status: "queued", updatedAt: "2026-01-03T00:00:00Z" },
    ]);
    const latest = findLatestClipTask(idx, target.nodeId, target.segmentId, true);
    assert.equal(latest?.taskId, "video");
    assert.equal(resolveEffectiveClipStatus({ clipStatus: "loading", taskStatus: latest?.status, hasVideo: true }), "success");
    assert.deepEqual(idx.runningChildren, []);
    assert.deepEqual(idx.queuedChildren, []);
});

test("补充队列显示确切 H3 视频回执，去重并把派发和确认与执行区分", () => {
    const idx = buildClipTaskIndex([
        { id: "with-child", kind: "canvas-h3-run", status: "running" },
        { id: "waiting-parent", kind: "canvas-h3-run", status: "running" },
        { id: "running", kind: "canvas-video", segmentId: "a", status: "running", parentTaskId: "with-child", createdAt: "2026-01-01T00:00:00Z" },
        { id: "confirmation", kind: "canvas-video", segmentId: "b", status: "awaiting_confirmation" },
        { id: "queued", kind: "canvas-video", segmentId: "c", status: "queued" },
        { id: "done", kind: "canvas-video", segmentId: "d", status: "succeeded" },
        { id: "prompt", kind: "canvas-text", segmentId: "a", status: "running" },
    ]);
    const rows = supplementalCanvasQueue(idx, []);
    assert.deepEqual(rows.map(row => [row.taskId, row.status]), [
        ["running", "running"], ["confirmation", "queued"], ["queued", "queued"], ["waiting-parent", "queued"],
    ]);
    assert.equal(rows[0].createdAt, "2026-01-01T00:00:00Z");
    assert.match(rows[1].waitReason || "", /确认原请求/);
    assert.deepEqual(supplementalCanvasQueue(idx, [{ runtimeTaskId: "running" }, { runtimeTaskId: "waiting-parent" }])
        .map(row => row.taskId), ["confirmation", "queued"]);
});

test("pill 同 tone 同色：busy 蓝、blocked/stale 黄", () => {
    assert.match(segmentPillToneClass("busy"), /sky/);
    assert.match(segmentPillToneClass("review"), /violet/);
    assert.notEqual(segmentPillToneClass("review"), segmentPillToneClass("stale"));
    assert.notEqual(segmentPillToneClass("review"), segmentPillToneClass("blocked"));
    assert.match(segmentPillToneClass("blocked"), /amber/);
    assert.equal(segmentPillToneClass("blocked"), segmentPillToneClass("stale"));
});

test("画布 Clip 活动态隐藏重复段级视频行，终态覆盖流水线残留状态", () => {
    const rows = [
        { segmentId: "prod-1", stage: "video", status: "running", runtimeTaskId: "old" },
        { segmentId: "prod-2", stage: "video", status: "running", runtimeTaskId: "old-2", error: "stale failure" },
        { segmentId: "prod-3", stage: "prompt", status: "running" },
    ];
    const result = reconcileSegmentVideoRows(rows, [
        { targetId: "prod-1", canvasTaskId: "live", canvasTaskStatus: "running" },
        { targetId: "prod-2", canvasTaskId: "cancelled-task", canvasTaskStatus: "cancelled" },
    ]);
    assert.deepEqual(result, [
        { segmentId: "prod-2", stage: "video", status: "cancelled", runtimeTaskId: "cancelled-task", error: "" },
        rows[2],
    ]);
});

test("H3 首采等待人工选择不算生成，渠道等待按本子任务自己的回执展示", () => {
    const idx = buildClipTaskIndex([
        { id: "choose", kind: "canvas-h3-run", status: "awaiting_confirmation" },
        { id: "slot", kind: "canvas-video", status: "running", segmentId: "b", params: { waitReason: "等待视频渠道并发空位" } },
    ]);
    const rows = supplementalCanvasQueue(idx, []);
    assert.deepEqual(rows.map(item => [item.taskId, item.status, item.waitKind]), [["slot", "queued", "channel"], ["choose", "queued", "input"]]);
    assert.equal(rows[0].waitReason, "等待视频渠道并发空位");
});

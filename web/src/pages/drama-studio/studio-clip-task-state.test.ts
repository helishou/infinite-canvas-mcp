import assert from "node:assert/strict";
import test from "node:test";
import {
    buildClipTaskIndex,
    findLatestClipTask,
    resolveEffectiveClipStatus,
    deriveStudioBottomCounts,
    segmentPillToneClass,
} from "./studio-clip-task-state.js";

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
    assert.deepEqual(idx.runningParentIds, ["parent"]);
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

test("底部计数：pipeline=0 但 canvas 有 running 子任务 → 非 0；父任务兜底至少 1", () => {
    const a = deriveStudioBottomCounts({ pipelineRunning: 0, canvasRunningChildIds: ["h3-x"], canvasRunningParentCount: 1 });
    assert.equal(a.running, 1);
    const b = deriveStudioBottomCounts({ pipelineRunning: 0, canvasRunningParentCount: 1 });
    assert.equal(b.running, 1);
    // pipeline 已计入同一 runtimeTaskId 时不双计
    const c = deriveStudioBottomCounts({ pipelineRunning: 1, pipelineRunningTaskIds: ["h3-x"], canvasRunningChildIds: ["h3-x"], canvasRunningParentCount: 1 });
    assert.equal(c.running, 1);
});

test("pill 同 tone 同色：busy 蓝、blocked/stale 黄", () => {
    assert.match(segmentPillToneClass("busy"), /sky/);
    assert.match(segmentPillToneClass("blocked"), /amber/);
    assert.equal(segmentPillToneClass("blocked"), segmentPillToneClass("stale"));
});

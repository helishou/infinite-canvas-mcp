import assert from "node:assert/strict";
import test from "node:test";
import { batchContinuityLabel, batchContinuityMode, batchContinuityOps } from "./studio-batch-continuity";
import type { ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";

const boundaryOf = (op: ProductionOperation) => op.type === "set_director_boundary" ? op.boundary : undefined;

const cards = (...modes: Array<"tail" | "video" | "motion" | "off" | null>) => modes.map(mode => ({
    tailBoundary: mode === null ? undefined : mode === "tail" ? { from: "a", to: "b", enabled: true }
        : mode === "video" ? { from: "a", to: "b", enabled: false, alternate: "视频续写" }
        : mode === "motion" ? { from: "a", to: "b", enabled: false, alternate: "潜空间续写" }
        : { from: "a", to: "b", enabled: false },
}));

test("批选承接方式：仅所选段边界一致时显示具体模式", () => {
    assert.equal(batchContinuityMode(cards("tail", "tail")), "tail-frame");
    assert.equal(batchContinuityMode(cards("video", "video")), "video-continuation");
    assert.equal(batchContinuityMode(cards("off", "off")), "off");
    assert.equal(batchContinuityMode(cards("motion")), "motion-context");
    assert.equal(batchContinuityMode(cards("tail", "video")), "");
    assert.equal(batchContinuityMode(cards(null)), "");
    assert.equal(batchContinuityMode(cards(null, "tail")), "tail-frame", "无上一段的第一段不参与模式判定");
});

test("批选承接方式：尾帧参考、视频接续与关闭互斥，且同一边界只写一次", () => {
    const boundaries = [
        { from: "a", to: "b", enabled: false },
        { from: "a", to: "b", enabled: false },
        { from: "b", to: "c", enabled: true },
    ];
    assert.deepEqual(batchContinuityOps(boundaries, "tail-frame").map(boundaryOf), [
        { from: "a", to: "b", tailFrame: true, motionContext: false, videoContinuation: false, reason: "制作台批量设置尾帧参考 / 视频接续" },
        { from: "b", to: "c", tailFrame: true, motionContext: false, videoContinuation: false, reason: "制作台批量设置尾帧参考 / 视频接续" },
    ]);
    assert.equal(boundaryOf(batchContinuityOps(boundaries, "video-continuation")[0])?.videoContinuation, true);
    assert.equal(boundaryOf(batchContinuityOps(boundaries, "video-continuation")[0])?.tailFrame, false);
    assert.equal(boundaryOf(batchContinuityOps(boundaries, "off")[0])?.tailFrame, false);
    assert.equal(boundaryOf(batchContinuityOps(boundaries, "off")[0])?.videoContinuation, false);
    assert.equal(boundaryOf(batchContinuityOps(boundaries, "motion-context")[0])?.motionContext, true);
    assert.deepEqual(batchContinuityOps([], "tail-frame"), []);
});

test("批选承接方式：各模式文案与沿用默认值", () => {
    assert.equal(batchContinuityLabel(""), "承接：各段已保存");
    assert.equal(batchContinuityLabel("tail-frame"), "承接：尾帧参考");
    assert.equal(batchContinuityLabel("video-continuation"), "承接：视频接续");
    assert.equal(batchContinuityLabel("off"), "承接：关闭接续");
});

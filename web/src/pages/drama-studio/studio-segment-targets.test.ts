import assert from "node:assert/strict";
import test from "node:test";
import { buildSegmentTargetIndex } from "./studio-segment-targets";

test("制作稿 clipGroups 优先，画布投影作补充", () => {
    const index = buildSegmentTargetIndex({
        clipGroups: [{ id: "seg-1", nodeId: "h3-a", segmentId: "clip-1" }, { id: "seg-2", nodeId: "", segmentId: "clip-2" }],
        nodes: [
            { id: "h3-a", type: "minimax-h3:video", metadata: { segments: [
                { id: "clip-1", productionClipProjection: { targetId: "seg-1" } },
                { id: "clip-2", productionClipProjection: { targetId: "seg-2" } },
            ] } },
            { id: "config-x", type: "config", metadata: { segments: [{ id: "clip-9", productionClipProjection: { targetId: "seg-9" } }] } },
        ],
    });
    assert.deepEqual(index.get("seg-1"), { nodeId: "h3-a", segmentId: "clip-1" }, "clipGroups 命中");
    assert.deepEqual(index.get("seg-2"), { nodeId: "h3-a", segmentId: "clip-2" }, "clipGroups 字段不全时按投影补");
    assert.equal(index.has("seg-9"), false, "非 H3 节点不参与");
});

test("投影优先于过期 clipGroups 时仍以 clipGroups 为准", () => {
    const index = buildSegmentTargetIndex({
        clipGroups: [{ id: "seg-1", nodeId: "h3-new", segmentId: "clip-new" }],
        nodes: [{ id: "h3-old", type: "minimax-h3:video", metadata: { segments: [{ id: "clip-old", productionClipProjection: { targetId: "seg-1" } }] } }],
    });
    assert.deepEqual(index.get("seg-1"), { nodeId: "h3-new", segmentId: "clip-new" });
});

test("没有任何映射时返回空索引，不抛错", () => {
    assert.equal(buildSegmentTargetIndex({}).size, 0);
    assert.equal(buildSegmentTargetIndex({ clipGroups: "bad", nodes: null }).size, 0);
});

import assert from "node:assert/strict";
import test from "node:test";
import { buildSegmentTargetIndex, findSegmentTarget } from "./studio-segment-targets";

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

test("单段和批量对有效映射、未编译及不完整的制作稿保持一致", () => {
    let seed = 0x51c0;
    const next = (max: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % max;
    };
    const clip = (index: number) => ({ id: "clip-" + index, productionClipProjection: { targetId: "seg-" + index } });
    for (let round = 0; round < 100; round++) {
        const ids = Array.from({ length: 1 + next(20) }, (_, i) => i + 1);
        const input = {
            clipGroups: ids.map(i => ({ id: "seg-" + i, nodeId: next(3) ? "new" : "", segmentId: next(3) ? "new-" + i : "" })),
            nodes: [
                { id: "ignore", type: "config", metadata: { segments: ids.map(clip) } },
                { id: "old", type: "minimax-h3:video", metadata: { segments: ids.filter(() => next(3)).map(clip) } },
            ],
        };
        const index = buildSegmentTargetIndex(input);
        for (const i of ids) {
            const id = "seg-" + i;
            for (const source of ["panel", "operation"] as const) assert.deepEqual(findSegmentTarget(input, id, source), index.get(id));
        }
    }
});

test("单段仍取第一条映射；旧数字零编号在面板和写回路径的含义不混用", () => {
    const input = {
        clipGroups: [{ id: 1, nodeId: 2, segmentId: 0 }, { id: "1", nodeId: "later", segmentId: "later" }],
        nodes: [{ id: "fallback", type: "minimax-h3", metadata: { segments: [{ id: 3, productionClipProjection: { targetId: 1 } }] } }],
    };
    assert.deepEqual(findSegmentTarget(input, "1", "panel"), { nodeId: "2", segmentId: "0" });
    assert.deepEqual(findSegmentTarget(input, "1", "operation"), { nodeId: "fallback", segmentId: "3" });
    assert.deepEqual(buildSegmentTargetIndex(input).get("1"), { nodeId: "later", segmentId: "later" });
});

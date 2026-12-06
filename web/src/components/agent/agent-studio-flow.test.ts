import assert from "node:assert/strict";
import test from "node:test";
import { inferProductionStageKey, studioFlowSignals } from "./agent-studio-flow";

test("没有阶段游标时按已有数据推断当前阶段", () => {
    assert.equal(inferProductionStageKey({}), "script", "全空 = 剧本阶段");
    assert.equal(inferProductionStageKey({ assets: 11 }), "assets");
    assert.equal(inferProductionStageKey({ shots: 45 }), "shots");
    assert.equal(inferProductionStageKey({ shots: 45, segments: 11 }), "shots");
    assert.equal(inferProductionStageKey({ shots: 45, segments: 11, keyframes: 3 }), "keyframes");
    assert.equal(inferProductionStageKey({ videoClips: 2 }), "clips");
    assert.equal(inferProductionStageKey({ hasFinal: true }), "clips");
});

test("从制作稿抽计数：只认真实字段，缺字段算 0", () => {
    const signals = studioFlowSignals({
        draft: {
            director: {
                source: { shots: [{ id: "s1" }, { id: "s2" }], asset_plan: [{ storageKey: "image:1" }, { id: "no-media" }] },
                workflow: { finalResource: { storageKey: "video:final" } },
            },
            clipGroups: [{ resultStorageKey: "video:a" }, { id: "b" }],
            keyframes: { k1: {} },
        },
    });
    assert.deepEqual(signals, { shots: 2, segments: 2, videoClips: 1, keyframes: 1, assets: 1, hasFinal: true });
    assert.deepEqual(studioFlowSignals(null), { shots: 0, segments: 0, videoClips: 0, keyframes: 0, assets: 0, hasFinal: false });
});

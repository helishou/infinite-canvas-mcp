import assert from "node:assert/strict";
import test from "node:test";
import { inferProductionStageKey, inferProductionStageValue, studioFlowSignals } from "./agent-studio-flow";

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

test("无游标推断 done 与 current 单调一致：current 之前的段全部完成，不再出现后面进行中、前面未开始", () => {
    const value = inferProductionStageValue({ shots: 45, segments: 12, videoClips: 10, keyframes: 0, assets: 6, hasFinal: true });
    assert.equal(value?.current, "clips");
    // clips 是最后一段，之前五段（含没有独立证据的 spatial/keyframes）一律记完成。
    assert.deepEqual(value?.done, ["script", "assets", "spatial", "shots", "keyframes"]);
});
test("全空信号不推断：返回 null 让面板退回计划流而不是假称 0/6 剧情", () => {
    assert.equal(inferProductionStageValue({}), null);
    assert.equal(inferProductionStageValue(null), null);
});
test("资产证据认 Subject 图片绑定：asset_plan 不带 storageKey 时 pictureBindings 也计入资产", () => {
    const signals = studioFlowSignals({ draft: { director: { source: { shots: [{ id: "s1" }], subject_registry: [{ kind: "character", pictureBindings: [{ id: "pb1" }] }, { kind: "scene", pictureBindings: [{ id: "pb2" }, { id: "pb3" }] }] } } } });
    assert.equal(signals.assets, 3);
    const value = inferProductionStageValue({ shots: 45, segments: 12, videoClips: 12, keyframes: 0, assets: 3, hasFinal: true });
    assert.deepEqual(value?.done, ["script", "assets", "spatial", "shots", "keyframes"]);
    assert.equal(value?.current, "clips");
});

test("hasFinal 但零出片时不再谎报「剪辑进行中」（第 4 集回归）", () => {
    // 第 4 集真实信号：有镜/有段/有资产/hasFinal，但 keyframes=0、videoClips=0、无运行作业。
    // 成片资源是上一轮遗留，本集没在剪辑——current 应停在镜头段，剪辑显示未开始。
    const value = inferProductionStageValue({ shots: 54, segments: 18, videoClips: 0, keyframes: 0, assets: 10, hasFinal: true });
    assert.equal(value?.current, "shots");
    assert.deepEqual(value?.done, ["script", "assets", "spatial"]);
});

test("真有出片进度（videoClips>0）才把剪辑标为进行中", () => {
    const value = inferProductionStageValue({ shots: 54, segments: 18, videoClips: 6, keyframes: 0, assets: 10, hasFinal: false });
    assert.equal(value?.current, "clips");
    assert.deepEqual(value?.done, ["script", "assets", "spatial", "shots", "keyframes"]);
});

test("导演源稿的段从 director.source.segments 计数（draft.clipGroups 为空也能认）", () => {
    const signals = studioFlowSignals({ draft: { director: { source: { shots: [{ id: "s1" }, { id: "s2" }], segments: [{ id: "seg1", shot_ids: ["s1"] }] } } } });
    assert.equal(signals.shots, 2);
    assert.equal(signals.segments, 1);
});

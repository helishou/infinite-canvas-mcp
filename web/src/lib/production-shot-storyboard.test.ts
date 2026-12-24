import { test } from "node:test";
import assert from "node:assert/strict";

import {
    buildShotStoryboardOperation, shotStoryboardBindingId, shotStoryboardImageEnabled, shotStoryboardState,
} from "./production-shot-storyboard.js";

const ASSET_ID = "storyboard:binding-shot-a";
type AnyRecord = Record<string, any>;

function directorWith(shot: AnyRecord | undefined, extra: AnyRecord = {}) {
    return {
        settings: { storyboardImageMode: "skip" },
        source: {
            shots: shot ? [shot] : [],
            segments: [{ id: "SEG_1", shot_ids: [shot?.id || "shot-a"] }],
        },
        assets: {
            [ASSET_ID]: {
                nodeId: "image-old", storageKey: "image:old", canvasReferenceBindingId: "binding-shot-a",
                manualStoryboardSelection: true, status: "generated", version: "bound",
            },
        },
        shotInputs: {
            "shot-a": { keyframePolicy: "reuse", assetIds: [ASSET_ID], keyframeAssetId: ASSET_ID },
        },
        ...extra,
    };
}

function shotWithFrame(shotId = "shot-a") {
    return {
        id: shotId,
        keyframes: [{
            id: `KF:${shotId}:opening`, assetId: ASSET_ID,
            sourceNode: { projectId: "proj-1", nodeId: "image-old" }, selection: { mode: "node_selection" },
            subjectIds: ["SUBJ_1"], retain: ["保留构图"], exclude: ["不出现水印"],
            requiredForSubmission: true, anchor: "opening",
        }],
    };
}

const choice = { nodeId: "image-new", storageKey: "image:new", label: "新分镜" };
const asOp = (op: unknown) => op as AnyRecord;

test("绑定分镜：已有分镜帧沿用它原来的资产与画布参考格", () => {
    const director = directorWith(shotWithFrame());
    const op = asOp(buildShotStoryboardOperation({ director, projectId: "proj-1", segmentId: "SEG_1", shot: director.source.shots[0], shotInput: director.shotInputs["shot-a"], choice }));
    assert.equal(op.patch, true);
    assert.equal(op.segmentId, "SEG_1");
    const frame = op.shots[0].keyframes[0];
    assert.equal(frame.assetId, ASSET_ID);
    assert.deepEqual(frame.sourceNode, { projectId: "proj-1", nodeId: "image-new" });
    assert.deepEqual(frame.subjectIds, ["SUBJ_1"]);
    assert.deepEqual(frame.retain, ["保留构图"]);
    assert.equal(op.keyframeBindings[0].assetId, ASSET_ID);
    assert.equal(op.keyframeBindings[0].bindingId, "binding-shot-a");
    assert.equal(op.keyframeBindings[0].storageKey, "image:new");
    assert.equal(op.shotInputs["shot-a"].keyframePolicy, "reuse");
    assert.equal(op.shotInputs["shot-a"].keyframeAssetId, ASSET_ID);
    assert.equal("removedStoryboardBindingIds" in op, false);
});

test("新增分镜：由镜头生成新的 storyboard 资产并给出独立画布参考格 id", () => {
    const shot = { id: "shot-a" };
    const director = directorWith(shot, { assets: {}, shotInputs: {} });
    const op = asOp(buildShotStoryboardOperation({ director, projectId: "proj-1", segmentId: "SEG_1", shot, shotInput: undefined, choice }));
    const binding = op.keyframeBindings[0];
    assert.match(binding.bindingId, /^binding-[A-Za-z0-9_-]{10,}$/);
    assert.equal(binding.assetId, `storyboard:${binding.bindingId}`);
    const frame = op.shots[0].keyframes[0];
    assert.equal(frame.id, "KF:shot-a:opening");
    assert.equal(frame.anchor, "opening");
    assert.equal(frame.requiredForSubmission, true);
    assert.equal(frame.assetId, binding.assetId);
    assert.deepEqual(frame.selection, { mode: "node_selection" });
    assert.equal(op.shotInputs["shot-a"].keyframeAssetId, binding.assetId);
    assert.deepEqual(op.shotInputs["shot-a"].assetIds, [binding.assetId]);
});

test("移除分镜：删掉帧、清 keyframeAssetId 并把旧库存参考格登记为移除", () => {
    const director = directorWith(shotWithFrame());
    const op = asOp(buildShotStoryboardOperation({ director, projectId: "proj-1", segmentId: "SEG_1", shot: director.source.shots[0], shotInput: director.shotInputs["shot-a"], choice: null }));
    assert.deepEqual(op.shots[0].keyframes, []);
    assert.equal("keyframeAssetId" in op.shotInputs["shot-a"], false);
    assert.equal(op.shotInputs["shot-a"].keyframePolicy, "none");
    assert.deepEqual(op.shotInputs["shot-a"].assetIds, []);
    assert.deepEqual(op.removedStoryboardBindingIds, ["binding-shot-a"]);
    assert.equal("keyframeBindings" in op, false);
});

test("移除一个本来没有分镜图的镜头不产生写入", () => {
    const shot = { id: "shot-a" };
    const director = directorWith(shot, { assets: {}, shotInputs: {} });
    assert.equal(buildShotStoryboardOperation({ director, projectId: "proj-1", segmentId: "SEG_1", shot, shotInput: undefined, choice: null }), null);
});

test("绑定必须落在该 Clip 的镜头里", () => {
    const director = directorWith(shotWithFrame());
    assert.throws(() => buildShotStoryboardOperation({ director, projectId: "proj-1", segmentId: "SEG_404", shot: director.source.shots[0], shotInput: undefined, choice }), /CLIP_NOT_FOUND/);
    const other = { id: "shot-x", keyframes: [] };
    assert.throws(() => buildShotStoryboardOperation({ director, projectId: "proj-1", segmentId: "SEG_1", shot: other, shotInput: undefined, choice }), /CLIP_SHOTS_MISSING/);
});

test("读取状态：资产缺引用格 id 时由 storyboard:<bindingId> 还原", () => {
    const director = directorWith(shotWithFrame(), {
        assets: { [ASSET_ID]: { nodeId: "image-old", storageKey: "image:old" } },
    });
    const state = shotStoryboardState(director, director.source.shots[0]);
    assert.ok(state);
    assert.equal(state.storageKey, "image:old");
    assert.equal(state.bindingId, "binding-shot-a");
    assert.equal(shotStoryboardBindingId(ASSET_ID, undefined), "binding-shot-a");
    assert.equal(shotStoryboardBindingId("storyboard:binding-abc", { canvasReferenceBindingId: "binding-recorded" }), "binding-recorded");
});

test("分镜图启用判定：skip 模式只认手动选定的图", () => {
    const frame = shotWithFrame().keyframes[0];
    assert.equal(shotStoryboardImageEnabled({ storyboardImageMode: "auto" }, { storageKey: "image:new" }, frame), true);
    assert.equal(shotStoryboardImageEnabled({ storyboardImageMode: "skip" }, { storageKey: "image:new" }, frame), false);
    assert.equal(shotStoryboardImageEnabled({ storyboardImageMode: "skip" }, { storageKey: "image:new", manualStoryboardSelection: true }, frame), true);
    assert.equal(shotStoryboardImageEnabled({ storyboardImageMode: "skip" }, { storageKey: "image:new" }, { selection: { mode: "selected_result", resultId: "image:new" } }), true);
    assert.equal(shotStoryboardImageEnabled({ storyboardImageMode: "skip" }, undefined, frame), false);
});

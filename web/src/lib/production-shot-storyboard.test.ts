import { test } from "node:test";
import assert from "node:assert/strict";

import {
    buildShotStoryboardOperation, saveShotStoryboardEdit, shotStoryboardBindingId, shotStoryboardImageEnabled, shotStoryboardState,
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

test("a shared keyframe asset is forked for replacement and retained for removal", () => {
    const director = directorWith(shotWithFrame());
    director.source.shots.push(shotWithFrame("shot-b"));
    director.source.segments[0].shot_ids.push("shot-b");
    const base = { director, projectId: "proj-1", segmentId: "SEG_1", shot: director.source.shots[0], shotInput: director.shotInputs["shot-a"] };
    const replaced = asOp(buildShotStoryboardOperation({ ...base, choice }));
    assert.notEqual(replaced.keyframeBindings[0].assetId, ASSET_ID);
    const removed = asOp(buildShotStoryboardOperation({ ...base, choice: null }));
    assert.equal(removed.removedStoryboardBindingIds, undefined);
    assert.equal(director.source.shots[1].keyframes[0].assetId, ASSET_ID);
});


test("Studio retries only a rejected, unchanged shot image command against its exact physical Clip", async t => {
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    const observedDirector = directorWith(shotWithFrame());
    const observed = { revision: 7, draft: { director: observedDirector } } as any;
    const target = { id: "h3", type: "minimax-h3:video", metadata: { productionOwnerKind: "episode", productionOwnerId: "episode", segments: [{ id: "clip", productionClipProjection: { targetId: "SEG_1" } }] } };
    const image = { id: choice.nodeId, type: "image", metadata: { storageKey: choice.storageKey } };
    const observedCanvas = { id: "proj-1", revision: 3, nodes: [target, image] };
    let phase: "independent" | "refresh" | "same" | "deleted" | "moved" | "clip" | "media" | "fulfilled" | "twice" | "unknown" | "scene";
    let writes: any[] = [];
    globalThis.fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/ops")) {
            writes.push(JSON.parse(String(init?.body)));
            if (writes.length === 1 || phase === "twice") return Response.json({ code: phase === "unknown" ? "IDEMPOTENCY_CONFLICT" : "REVISION_CONFLICT" }, { status: 409 });
            return Response.json({ production: { revision: 9 } });
        }
        if (path.endsWith("/production")) {
            const director = structuredClone(observedDirector);
            director.source.shots[0].keyframes[0].retain.push("新独立构图说明");
            if (phase === "refresh") {
                director.assets[ASSET_ID].canvasReferenceBindingId = "refreshed-id";
                director.assets[ASSET_ID].status = "generated";
            }
            if (phase === "scene") (director.source.shots[0] as any).scene_id = "MOVED";
            if (phase === "same") director.assets[ASSET_ID].storageKey = "image:another-person";
            if (phase === "fulfilled") {
                director.assets[ASSET_ID].storageKey = choice.storageKey;
                director.assets[ASSET_ID].nodeId = choice.nodeId;
                director.source.shots[0].keyframes[0].sourceNode.nodeId = choice.nodeId;
            }
            if (phase === "deleted") director.source.shots = [];
            return Response.json({ production: { revision: 8, draft: { director } } });
        }
        if (path.endsWith("/drama/episodes/episode")) return Response.json({ episode: { id: "episode", canvasId: "proj-1" }, canvas: { ...observedCanvas, revision: 4,
            nodes: [{ ...target, id: phase === "moved" ? "different-h3" : target.id, metadata: { ...target.metadata, segments: [{ ...target.metadata.segments[0], id: phase === "clip" ? "new-clip" : "clip" }] } },
                { ...image, metadata: { storageKey: phase === "media" ? "image:changed" : choice.storageKey } }] } });
        throw new Error("unexpected " + path);
    };
    const run = () => saveShotStoryboardEdit({ episodeId: "episode", projectId: "proj-1", segmentId: "SEG_1", shotId: "shot-a", production: observed, canvas: observedCanvas, choice });
    for (phase of ["independent", "refresh", "same", "deleted", "moved", "clip", "media", "fulfilled", "twice", "unknown", "scene"] as const) {
        writes = [];
        if (phase === "independent" || phase === "refresh" || phase === "fulfilled") {
            assert.equal((await run()).revision, phase === "fulfilled" ? 8 : 9, phase);
            assert.equal(writes.length, phase === "fulfilled" ? 1 : 2, phase);
            if (phase !== "fulfilled") {
                assert.equal(writes[1].expectedRevision, 8);
                const [op] = writes[1].ops;
                assert.deepEqual(op.canvasEdit, { projectId: "proj-1", nodeId: "h3", segmentId: "clip", expectedCanvasRevision: 4 });
                assert.deepEqual(op.shots[0].keyframes[0].retain, ["保留构图", "新独立构图说明"]);
                assert.deepEqual(op.shots.map((shot: any) => shot.id), ["shot-a"]);
            }
        } else {
            await assert.rejects(run(), phase);
            assert.equal(writes.length, phase === "twice" ? 2 : 1, phase);
        }
    }
});

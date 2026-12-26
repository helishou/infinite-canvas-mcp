import assert from "node:assert/strict";
import test from "node:test";
import { deriveSegmentReferenceBindings } from "./segment-reference-bindings.js";
import { entityStorageMap } from "./reference-storage.js";
import { alignStoryboardSceneAssets } from "./production-edit/storyboard.js";

type Rec = Record<string, any>;

function episodeData(no: number, generation: string) {
    const charId = `entity-char-ep${no}`;
    const charAsset = `AC-CHAR-EP${no}`;
    const sceneId = `entity-scene-ep${no}`;
    const sceneAsset = `AC-SCENE-EP${no}`;
    const propAsset = `asset-prop-ep${no}`;
    const shotId = `shot-${generation}-ep${no}`;
    const segId = `seg-${generation}-ep${no}`;
    const source: Rec = {
        asset_plan: [
            { id: charAsset, kind: "character", entity_id: charId, asset_name: `角色${no}` },
            { id: propAsset, kind: "prop", asset_name: `道具${no}` },
            { id: sceneAsset, kind: "scene", entity_id: sceneId, asset_name: `场景${no}` },
        ],
        character_registry: [{ id: charId, name: `角色${no}` }],
        scene_registry: [{ id: sceneId, name: `场景${no}` }],
        script_scenes: [{ id: `scene-${no}`, scene_name: `场景${no}` }],
        shots: [{ id: shotId, characters: [{ id: charId }], scene_id: sceneId, title: `镜头${no}` }],
        segments: [{ id: segId, shot_ids: [shotId] }],
    };
    const director: Rec = {
        assets: {
            [charAsset]: { storageKey: `image:char-ep${no}` },
            [propAsset]: { storageKey: `image:prop-ep${no}` },
            [sceneAsset]: { storageKey: `image:scene-ep${no}` },
        },
        shotInputs: { [shotId]: { assetIds: [propAsset] } },
    };
    // 共享画布 canonical 节点：道具没有 entity_id，节点身份就是 assetId。
    const sharedNodes = [
        { id: `node-char-${no}`, metadata: { productionEntity: { entityId: charId }, characterImages: [{ storageKey: `image:char-shared-${no}` }] } },
        { id: `node-prop-${no}`, metadata: { productionEntity: { entityId: propAsset }, propImage: { storageKey: `image:prop-shared-${no}` } } },
        { id: `node-scene-${no}`, metadata: { productionEntity: { entityId: sceneId }, sceneImage: { storageKey: `image:scene-shared-${no}` } } },
    ];
    return { source, director, shotId, segId, sharedNodes, propAsset, charAsset, sceneAsset };
}

test("五集拆分镜：每段按当前集资产派生到真实参考图，共享节点图为权威", () => {
    for (let no = 1; no <= 5; no += 1) {
        const d = episodeData(no, "v1");
        const override = entityStorageMap(d.sharedNodes, d.source);
        const derived = deriveSegmentReferenceBindings(d.source, d.director, d.segId, [d.shotId], d.source.shots, override);
        const keys = derived.bindings.map((b) => String(b.storageKey));
        assert.equal(derived.bindings.length, 3, `ep${no} 应有场景/角色/道具三张参考图`);
        assert.ok(keys.includes(`image:scene-shared-${no}`), `ep${no} 场景图取共享节点真值`);
        assert.ok(keys.includes(`image:char-shared-${no}`), `ep${no} 角色图取共享节点真值`);
        assert.ok(keys.includes(`image:prop-shared-${no}`), `ep${no} 道具图按 assetId 桥接共享节点`);
        assert.deepEqual(derived.bindings.map((b) => b.label), ["<Picture 1>", "<Picture 2>", "<Picture 3>"]);
        assert.equal(derived.warnings.length, 0, `ep${no} 不应有缺图告警`);
    }
});

test("重新分镜后新段只引用新生成代的资产，旧 storageKey 不残留", () => {
    const old = episodeData(2, "v1");
    const fresh = episodeData(2, "v2");
    const override = entityStorageMap(fresh.sharedNodes, fresh.source);
    const derived = deriveSegmentReferenceBindings(fresh.source, fresh.director, fresh.segId, [fresh.shotId], fresh.source.shots, override);
    const keys = derived.bindings.map((b) => String(b.storageKey));
    assert.equal(keys.includes(`image:char-shared-2`), true);
    assert.equal(keys.some((key) => key.includes("v1")), false, "旧代 storageKey 不得进入新段绑定");
    assert.notEqual(fresh.segId, old.segId, "重新分镜产生新段身份");
});

test("分集缓存与共享节点不一致时以共享节点为准（UI 与提交同源）", () => {
    const d = episodeData(3, "v1");
    const override = entityStorageMap(d.sharedNodes, d.source);
    const derived = deriveSegmentReferenceBindings(d.source, d.director, d.segId, [d.shotId], d.source.shots, override);
    assert.equal(derived.bindings.some((b) => String(b.storageKey).startsWith("image:char-ep")), false, "不得使用陈旧分集缓存图");
    assert.equal(derived.bindings.some((b) => String(b.storageKey).startsWith("image:char-shared")), true);
});

test("MCP 拆镜写入后段绑定补齐分镜设计的场景图与共享角色真图", () => {
    const sceneId = "env-bedside";
    const charEntity = "CHAR_shared-canvas_library-AST-CHAR-MULI";
    const charAsset = "SHARED_shared-canvas_library-AST-CHAR-MULI";
    const shotId = "shot-bedside-1";
    const segId = "clip-bedside-1";
    const canvasId = "production-episode-5";
    const sharedCanvasId = "production-shared-assets-1";
    const director: Rec = {
        assets: {},
        shotInputs: {},
        source: {
            scene_registry: [{ id: sceneId, name: "龙宫拔步床畔" }],
            subject_registry: [{ id: charEntity, kind: "character", entityRef: { id: charEntity },
                pictureBindings: [{ id: `pb-${charEntity}`, assetId: charAsset, provides: ["identity"], defaultFor: ["identity"] }] }],
            asset_plan: [{ id: charAsset, kind: "character", entity_id: charEntity, asset_name: "慕璃",
                sharedSource: { dramaId: "drama-1", assetId: "AST-CHAR-MULI", sourceProjectId: sharedCanvasId, sourceNodeId: "library-AST-CHAR-MULI" } }],
            shots: [{ id: shotId, scene_id: sceneId, source_scene_id: sceneId, characters: [charEntity], title: "锦囊置床头", imagePrompt: "龙宫拔步床畔，夜。" }],
            segments: [{ id: segId, shot_ids: [shotId] }],
        },
        sourceHash: "0".repeat(64),
        artifacts: [],
    };
    const canvas = { nodes: [
        { id: "production-entity-scene", type: "scene", title: "龙宫拔步床畔",
            metadata: { productionEntity: { kind: "scene", entityId: sceneId }, sceneName: "龙宫拔步床畔", sceneImage: { storageKey: "image:scene-bedside" } } },
    ] };
    const sharedCanvas = { nodes: [
        { id: "library-AST-CHAR-MULI", metadata: { characterImages: [{ storageKey: "image:muli-true" }] } },
    ] };
    const ctx = {
        owner: { kind: "episode" as const, id: "episode-5" },
        canvasId: () => canvasId,
        db: { getCanvasProject: (id: string) => id === canvasId ? canvas : id === sharedCanvasId ? sharedCanvas : null },
    };
    alignStoryboardSceneAssets(director as any, { sceneId, shots: director.source.shots }, ctx as any);
    const scenePlan = director.source.asset_plan.find((row: Rec) => row.kind === "scene");
    assert.ok(scenePlan, "分镜设计的场景应登记为 asset_plan(kind=scene)");
    assert.equal(director.shotInputs[shotId]?.sceneAssetId, scenePlan.id, "镜头输入应指向本场场景资产");

    // 读时占位：共享节点 + 分集场景节点的真图都进派生
    const override = entityStorageMap([...canvas.nodes, ...sharedCanvas.nodes], director.source);
    const derived = deriveSegmentReferenceBindings(director.source, director, segId, [shotId], director.source.shots, override);
    assert.deepEqual(derived.bindings.map((binding) => binding.storageKey), ["image:scene-bedside", "image:muli-true"]);

    // 源稿直投：只靠补齐的 director.assets 也能派生同样两张真图
    const cached = deriveSegmentReferenceBindings(director.source, director, segId, [shotId], director.source.shots);
    assert.deepEqual(cached.bindings.map((binding) => binding.storageKey), ["image:scene-bedside", "image:muli-true"]);
});

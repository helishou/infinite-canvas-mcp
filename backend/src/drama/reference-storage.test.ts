import assert from "node:assert/strict";
import test from "node:test";
import { entityStorageMap } from "./reference-storage.js";

test("道具没有 entity_id 时按 assetId 桥接节点真图", () => {
    const nodes = [
        { id: "n-prop", metadata: { productionEntity: { entityId: "asset-prop-whip" }, propImage: { storageKey: "image:whip-new" } } },
        { id: "n-char", metadata: { productionEntity: { entityId: "entity-character-a" }, characterImages: [{ storageKey: "image:char-old" }] } },
    ];
    const source = { asset_plan: [
        { id: "asset-prop-whip", kind: "prop", asset_name: "铁鞭" },
        { id: "AC-CHAR-A", kind: "character", entity_id: "entity-character-a", asset_name: "崇良" },
    ] };
    const map = entityStorageMap(nodes, source);
    assert.equal(map.get("asset-prop-whip"), "image:whip-new");
    assert.equal(map.get("AC-CHAR-A"), "image:char-old");
});

test("共享节点顶层 storageKey 与实体图都能作为权威图，重复 assetId 不串图", () => {
    const nodes = [
        { id: "n-scene", metadata: { productionEntity: { entityId: "entity-scene-1" }, sceneImage: { storageKey: "image:scene-1" }, storageKey: "image:scene-projection" } },
    ];
    const source = { asset_plan: [{ id: "AC-SCENE-1", kind: "scene", entity_id: "entity-scene-1" }] };
    assert.equal(entityStorageMap(nodes, source).get("AC-SCENE-1"), "image:scene-1");
});

test("共享画布节点用 productionAssetId 桥接资产库真图，压过实体节点旧图与分集缓存", () => {
    const nodes = [
        { id: "production-entity-old", metadata: { productionEntity: { entityId: "entity-character-16pxnor" }, characterImages: [{ storageKey: "image:stale-entity" }] } },
        { id: "shared-image-asset-character-526xuk", metadata: { productionAssetId: "asset-character-526xuk", storageKey: "image:shared-new" } },
        { id: "shared-import-prop-1gt8t1b-prop", metadata: { productionAssetId: "asset-prop-1gt8t1b", propImage: { storageKey: "image:shared-prop" } } },
    ];
    const source = { asset_plan: [
        { id: "asset-character-526xuk", kind: "character", entity_id: "entity-character-16pxnor", asset_name: "崇良" },
        { id: "asset-prop-1gt8t1b", kind: "prop", asset_name: "大红嫁衣" },
    ] };
    const map = entityStorageMap(nodes, source);
    assert.equal(map.get("asset-character-526xuk"), "image:shared-new");
    assert.equal(map.get("asset-prop-1gt8t1b"), "image:shared-prop");
});

test("sharedSource 稳定来源身份对齐共享节点真图，节点缺 productionAssetId 也能解析", () => {
    const nodes = [
        { id: "library-AST-CHAR-MULI", metadata: { characterImages: [{ storageKey: "image:muli-true" }] } },
        { id: "library-AST-CHAR-LUCHEN", metadata: { characterImages: [{ storageKey: "image:luchen-true" }] } },
        { id: "other-node", metadata: { characterImages: [{ storageKey: "image:other" }] } },
    ];
    const source = { asset_plan: [
        { id: "SHARED_shared-canvas_library-AST-CHAR-MULI", kind: "character", entity_id: "CHAR_shared-canvas_library-AST-CHAR-MULI",
            sharedSource: { dramaId: "drama-1", assetId: "AST-CHAR-MULI", sourceProjectId: "shared-canvas", sourceNodeId: "library-AST-CHAR-MULI" } },
        { id: "SHARED_shared-canvas_library-AST-CHAR-LUCHEN", kind: "character", entity_id: "CHAR_shared-canvas_library-AST-CHAR-LUCHEN",
            sharedSource: { dramaId: "drama-1", assetId: "AST-CHAR-LUCHEN", sourceProjectId: "shared-canvas", sourceNodeId: "library-AST-CHAR-LUCHEN" } },
    ] };
    const map = entityStorageMap(nodes, source);
    assert.equal(map.get("SHARED_shared-canvas_library-AST-CHAR-MULI"), "image:muli-true");
    assert.equal(map.get("SHARED_shared-canvas_library-AST-CHAR-LUCHEN"), "image:luchen-true");
    assert.equal(map.size, 2, "未登记的共享节点不得被猜测进资产映射");
});

test("explicit shared source empty or missing never uses a stale projection/card", () => {
    const ref = { dramaId: "drama", assetId: "canonical", sourceProjectId: "shared", sourceNodeId: "source" };
    const source = { asset_plan: [{ id: "asset", kind: "scene", entity_id: "scene", sharedSource: ref }] };
    const old = { id: "old", type: "scene", metadata: { productionEntity: { entityId: "scene" }, sceneImage: { storageKey: "image:stale" } } };
    const projection = { ...old, id: "projection", metadata: { ...old.metadata, sharedAssetReference: { ...ref, writeThrough: true } } };
    const canonical = { id: "source", type: "scene", metadata: { sceneImage: {}, storageKey: "image:old-cover" } };
    assert.equal(entityStorageMap([old, projection, canonical], source).get("asset"), "");
    assert.equal(entityStorageMap([old], source).get("asset"), "");
    assert.equal(entityStorageMap([{ ...projection, metadata: { ...projection.metadata, sharedAssetMissing: true } }], source).get("asset"), "");
    assert.equal(entityStorageMap([projection], source).get("asset"), "image:stale", "a resolved live exact projection is a read-only view");
    assert.equal(entityStorageMap([{ ...projection, metadata: { ...projection.metadata, sharedAssetReference: { ...ref, assetId: "different", writeThrough: true } } }], source).get("asset"), "");
    assert.equal(entityStorageMap([{ ...canonical, type: "character" }], source).get("asset"), "");
});

test("empty local selected image and duplicate entities block stale cache and wrong type", () => {
    const source = { asset_plan: [{ id: "asset", kind: "character", entity_id: "hero" }] };
    const node = { id: "a", type: "character", metadata: { productionEntity: { entityId: "hero" },
        characterImages: [{ storageKey: "image:old" }, {}], characterPrimaryIndex: 1, storageKey: "image:old" } };
    assert.equal(entityStorageMap([node], source).get("asset"), "");
    assert.equal(entityStorageMap([node, { ...node, id: "b" }], source).get("asset"), "");
    assert.equal(entityStorageMap([{ ...node, type: "scene" }], source).has("asset"), false);
});

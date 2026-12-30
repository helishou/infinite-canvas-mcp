import assert from "node:assert/strict";
import test from "node:test";

import { compileProductionLayout } from "./production-layout.js";

const SHARED = "production-shared-assets";
const FENG = "MANUAL_CHARACTER_mxnh1vmv";
const ENTITY = "CHAR_MANUAL_CHARACTER_mxnh1vmv";
const LIB = "library-" + FENG;
const PROJ = "production-entity-legacy-projection";

const production = (): never => ({
  clipGroups: [], keyframes: {},
  director: { assets: {}, source: {
    asset_plan: [{ id: FENG, kind: "character", asset_name: "凤凌霄", entity_id: ENTITY }],
    character_registry: [{ id: ENTITY, name: "凤凌霄", description: "凤凌霄" }],
    scene_registry: [], shots: [], script_scenes: [], subject_registry: [],
  } },
} as never);

function compile(nodes: Array<Record<string, unknown>>) {
  return compileProductionLayout({
    canvasId: SHARED, owner: { kind: "canvas", id: SHARED },
    production: production(), project: { id: SHARED, nodes } as never,
    previous: undefined, h3Defaults: undefined,
  });
}

const libNode = {
  id: LIB, type: "character", title: "凤凌霄", position: { x: 0, y: 400 },
  metadata: { sharedLibraryAssetId: FENG, characterAssetId: FENG, storageKey: "image:f8ca54ce" },
};
const projNode = {
  id: PROJ, type: "character", title: "凤凌霄", position: { x: 420, y: 400 },
  metadata: { productionAssetId: FENG, productionLayoutUnitId: `entity:character:${ENTITY}`,
    productionEntity: { ownerKind: "canvas", ownerId: SHARED, kind: "character", entityId: ENTITY },
    characterImages: [] },
};

test("共享画布只在已有持久化身份凭证时归并历史投影", () => {
  assert.throws(() => compile([libNode, projNode]), /制作实体存在冲突的正式来源/);
  const plan = compile([libNode, { ...projNode, metadata: { ...projNode.metadata,
    sharedAssetHistoricalAlias: { sourceProjectId: SHARED, sourceNodeId: LIB } } }]);
  const unit = plan.units.find(item => item.id === `entity:character:${ENTITY}`);
  assert.equal(unit?.members[0]?.nodeId, LIB);
});

test("两个独立正式来源仍报冲突，不按名称猜测", () => {
  assert.throws(() => compile([libNode, { ...libNode, id: "library-other-conflict" }]),
    /制作实体存在冲突的正式来源/);
});

test("分集画布尚无实体节点时按稳定 ID 预留新节点，不误报冲突", () => {
  const plan = compileProductionLayout({
    canvasId: "episode-canvas", owner: { kind: "episode", id: "ep" },
    production: production(), project: { id: "episode-canvas", nodes: [] } as never,
    previous: undefined, h3Defaults: undefined,
  });
  const unit = plan.units.find(item => item.id === `entity:character:${ENTITY}`);
  assert.ok(unit?.members[0]?.nodeId.startsWith("production-entity-"));
});

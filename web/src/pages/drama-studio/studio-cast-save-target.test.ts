import assert from "node:assert/strict";
import test from "node:test";
import { nextSharedAssetStatus, sharedAssetKeyForNode, sharedAssetLockedByNode, sharedAssetStatus, sharedCastNodeOperation, planAddCast, selectAddCastTarget } from "./studio-cast-save-target";

const base = {
    scope: "shared" as const,
    canvasId: "production-shared-assets-3a3b9f3351ad81275c4dc682",
    nodeId: "production-entity-b0d7bd3db4725183146c55d8",
    entity: "character" as const,
    name: "蟒妻",
    description: "素衣长身",
    aliasNames: ["素衣女子", "巨蟒"],
};

test("共享角色卡片：保存写共享画布节点的 characterName/characterAliases，不拼 episodeId", () => {
    const save = sharedCastNodeOperation(base);
    assert.ok(save);
    assert.equal(save.projectId, base.canvasId);
    assert.equal(save.operation.type, "update_node");
    assert.equal(save.operation.id, base.nodeId);
    assert.deepEqual(save.operation.patch, { title: "蟒妻" });
    const metadata = save.operation.metadata as Record<string, unknown>;
    assert.equal(metadata.characterName, "蟒妻");
    assert.equal(metadata.characterDescription, "素衣长身");
    assert.deepEqual(metadata.characterAliases, ["素衣女子", "巨蟒"]);
    assert.ok(!("prompt" in metadata), "空提示词不覆盖节点上已有 prompt");
});

test("共享角色卡片：有提示词时一起落节点 prompt", () => {
    const save = sharedCastNodeOperation({ ...base, imagePrompt: "  白色素衣、木钗  " });
    assert.equal((save?.operation.metadata as Record<string, unknown>).prompt, "白色素衣、木钗");
});

test("分集卡片与缺少定位的卡片不走共享画布分支", () => {
    assert.equal(sharedCastNodeOperation({ ...base, scope: "episode" }), null);
    assert.equal(sharedCastNodeOperation({ ...base, canvasId: undefined }), null);
    assert.equal(sharedCastNodeOperation({ ...base, nodeId: undefined }), null);
    assert.equal(sharedCastNodeOperation({ ...base, name: "   " }), null);
});

test("共享场景/道具卡片写各自的字段前缀", () => {
    const scene = sharedCastNodeOperation({ ...base, entity: "environment", name: "荒野古道" });
    assert.equal((scene?.operation.metadata as Record<string, unknown>).sceneName, "荒野古道");
    assert.ok(!("characterName" in (scene?.operation.metadata as Record<string, unknown>)));
    const prop = sharedCastNodeOperation({ ...base, entity: "asset", name: "青竹纸伞" });
    assert.equal((prop?.operation.metadata as Record<string, unknown>).propName, "青竹纸伞");
});

// 共享制作稿 director.assets 的真实形态：key 是资产 ID，nodeId 指回画布节点。
const sharedAssets = {
    "asset-prop-1k1idhs": { nodeId: "production-entity-a727c33e7366b52a8ea48757", status: "approved", storageKey: "image:d458" },
    "asset-prop-1o5dl1h": { nodeId: "production-entity-976d9339cbc48f0456e83cec", status: "planned" },
};

test("共享卡片按画布节点反查资产 key，用的是 assets key 而不是 nodeId", () => {
    assert.equal(sharedAssetKeyForNode(sharedAssets, "production-entity-a727c33e7366b52a8ea48757"), "asset-prop-1k1idhs");
    assert.equal(sharedAssetKeyForNode(sharedAssets, "production-entity-976d9339cbc48f0456e83cec"), "asset-prop-1o5dl1h");
    assert.equal(sharedAssetKeyForNode(sharedAssets, "production-entity-missing"), "");
    assert.equal(sharedAssetKeyForNode(undefined, "production-entity-a727c33e7366b52a8ea48757"), "");
    assert.equal(sharedAssetKeyForNode({ junk: null, other: "text" } as never, "production-entity-a727c33e7366b52a8ea48757"), "");
});

test("共享卡片锁定真值读 assets.status，切换方向由它决定（解锁不是永远锁不上）", () => {
    const lockedKey = sharedAssetKeyForNode(sharedAssets, "production-entity-a727c33e7366b52a8ea48757");
    const unlockedKey = sharedAssetKeyForNode(sharedAssets, "production-entity-976d9339cbc48f0456e83cec");
    assert.equal(sharedAssetStatus(sharedAssets, lockedKey), "approved");
    assert.equal(nextSharedAssetStatus(sharedAssetStatus(sharedAssets, lockedKey)), "planned", "已锁定的共享卡片再点一次是解锁");
    assert.equal(nextSharedAssetStatus(sharedAssetStatus(sharedAssets, unlockedKey)), "approved");
    assert.equal(nextSharedAssetStatus(""), "approved", "没有记录时按锁定处理");
});

test("卡片锁定标记按画布节点投影，只认 approved（锁图标不再是写死的 false）", () => {
    const locked = sharedAssetLockedByNode(sharedAssets);
    assert.equal(locked["production-entity-a727c33e7366b52a8ea48757"], true);
    assert.equal(locked["production-entity-976d9339cbc48f0456e83cec"], undefined, "planned 不显示为已锁");
    assert.deepEqual(sharedAssetLockedByNode(undefined), {});
    assert.deepEqual(sharedAssetLockedByNode({ broken: null, missingNode: { status: "approved" } } as never), {});
});

// 「新增设定」保存链：全剧共享语义。首集已归档、当前在第4集时，新增不得走分集 ops，
// 必须进共享资产（POST /canvas/assets canonical 节点 + 共享画布 production 登记）。
test("新增设定：首集归档不阻断共享创建，计划落点是共享画布而非任一分集", () => {
    const plan = planAddCast({
        kind: "character", name: "凤凌霄", dramaId: "drama-1",
        sharedCanvasId: "production-shared-assets-x",
    });
    assert.deepEqual(plan, { mode: "create-shared", requiresSharedCanvas: true, episodeId: null });
});

test("新增设定：共享画布已有同名角色时只关联，不再新建第二份", () => {
    const plan = planAddCast({
        kind: "character", name: "凤凌霄", dramaId: "drama-1",
        sharedCanvasId: "production-shared-assets-x",
        existingShared: { nodeId: "library-asset-1", name: "凤凌霄", aliases: [] },
    });
    assert.deepEqual(plan, { mode: "existing-shared", nodeId: "library-asset-1", name: "凤凌霄" });
});

test("新增设定：无剧目或共享画布未就绪时明确不可用，不静默回落分集写入", () => {
    assert.equal(planAddCast({ kind: "character", name: "凤凌霄", dramaId: null, sharedCanvasId: "c1" }).mode, "unavailable");
    assert.equal(planAddCast({ kind: "character", name: "凤凌霄", dramaId: "d1", sharedCanvasId: null }).mode, "unavailable");
});

// 旧分集选集纯函数保留作回归对照：URL 当前集优先于列表顺序/选中卡片，首集归档时也不选首集。
test("选集对照：URL 第4集优先于首集归档与列表顺序", () => {
    const sources = [
        { episodeId: "ep1", episodeNo: 1, archived: true, source: { id: 1 } },
        { episodeId: "ep4", episodeNo: 4, archived: false, source: { id: 4 } },
    ];
    assert.equal(selectAddCastTarget(sources, { urlEpisodeId: "ep4", currentEpisodeId: "ep1" })?.episodeId, "ep4");
    assert.equal(selectAddCastTarget(sources, { currentEpisodeId: "ep4" })?.episodeId, "ep4");
    assert.equal(selectAddCastTarget(sources, {})?.episodeId, "ep4", "无 URL/选中时避开已归档首集");
});

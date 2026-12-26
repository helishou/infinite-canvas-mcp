/**
 * 资产 → 当前真实图片 storageKey 的唯一派生（提交与 UI 读时占位共用）。
 *
 * 影策的做法是「镜头只存 ID，出图前现场从 cast 行取 image_resource_id」；本地等价物是
 * 画布实体节点上的权威图 + asset_plan 身份桥接。提交路径（runPrompts）与读时占位
 * （drama-production-routes）此前各写一份、取值不同源，导致段卡显示与 H3 真提交不一致。
 *
 * 道具没有 asset_plan.entity_id：productionEntities 定义其 entityId 就是 asset_plan.id/asset_id
 * （canvas-agent/src/drama/production-entities.ts），画布节点 metadata.productionEntity.entityId
 * 写的也是同一个值。这里显式补齐该桥接，不做任何数据写入或伪造。
 */
type Rec = Record<string, any>;

const rows = (value: unknown): Rec[] => Array.isArray(value)
    ? value.filter(item => Boolean(item) && typeof item === "object" && !Array.isArray(item)) as Rec[]
    : [];
const text = (value: unknown): string => String(value ?? "").trim();

export function imageStorageKey(md: Rec): string {
    const pick = (field: unknown): string => {
        const image = Array.isArray(field)
            ? field[Number(md.characterPrimaryIndex || 0)] || field[0]
            : field;
        return String((image as Rec | undefined)?.storageKey || "");
    };
    return pick(md.characterImages) || pick(md.sceneImage) || pick(md.propImage) || text(md.storageKey);
}

/**
 * 从画布节点与制作稿 asset_plan 派生 assetId → storageKey。
 * nodes 可以来自剧目共享资产画布或分集画布；两者都用同一函数，保证 UI 与提交同源。
 * asset_plan.sharedSource 以稳定 sourceProjectId/sourceNodeId 对齐共享画布源节点，
 * 不要求共享节点额外带 productionAssetId（实测老共享库角色节点缺该字段但有真实主图）。
 */
export function entityStorageMap(nodes: unknown, source: Rec): Map<string, string> {
    const byEntity = new Map<string, string>();
    const byAssetNode = new Map<string, string>();
    const byNodeId = new Map<string, string>();
    for (const node of rows(nodes)) {
        const md = (node.metadata || {}) as Rec;
        const key = imageStorageKey(md);
        if (!key) continue;
        const entityId = text(md.productionEntity?.entityId);
        const assetId = text(md.productionAssetId);
        // 共享画布的 canonical 节点用 productionAssetId 指向资产库 ID；分集实体节点用 productionEntity.entityId。
        // 两者可能同时存在且图不同（实测崇良：entity 节点是旧图、canonical 节点是新图），
        // 必须以资产库身份为准，否则"采用共享源图"后段上仍是旧图。
        if (entityId) byEntity.set(entityId, key);
        if (assetId) byAssetNode.set(assetId, key);
        if (text(node.id)) byNodeId.set(text(node.id), key);
    }
    const map = new Map<string, string>();
    for (const row of rows(source?.asset_plan)) {
        const assetId = text(row.id || row.asset_id);
        if (!assetId) continue;
        const kind = text(row.kind || row.asset_kind).toLowerCase();
        const entityId = text(row.entity_id || row.entityId)
            || (kind === "prop" || /^asset-prop-/.test(assetId) ? assetId : "");
        const sharedNodeId = text((row as Rec).sharedSource?.sourceNodeId);
        // 稳定来源身份是共享节点真图的权威桥接，优先于实体缓存与 assetId 猜测。
        const key = (sharedNodeId ? byNodeId.get(sharedNodeId) : "")
            || byAssetNode.get(assetId) || (entityId ? byEntity.get(entityId) : "") || byEntity.get(assetId);
        if (key) map.set(assetId, key);
    }
    return map;
}

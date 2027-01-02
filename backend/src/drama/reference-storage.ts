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

/** A typed selected image owns the cover; an empty or pending selection must
 * not resurrect an old top-level storageKey. Legacy untyped covers remain readable. */
export function imageStorageKey(md: Rec, kind?: string): string {
    if (md.sharedAssetMissing === true) return "";
    const field = kind === "character" ? "characterImages" : kind === "scene" ? "sceneImage" : kind === "prop" ? "propImage"
        : ["characterImages", "sceneImage", "propImage"].find(key => Object.hasOwn(md, key));
    if (field && Object.hasOwn(md, field)) {
        const value = md[field];
        if (field === "characterImages") {
            const images = rows(value);
            const index = Number(md.characterPrimaryIndex);
            const primary = Number.isFinite(index) ? Math.max(0, Math.min(Math.trunc(index), images.length - 1)) : 0;
            return text(images[primary]?.storageKey);
        }
        return text(value?.storageKey);
    }
    return text(md.storageKey);
}

const exactSource = (a: Rec | undefined, b: Rec) => !!a &&
    ["dramaId", "assetId", "sourceProjectId", "sourceNodeId"].every(field => text(a[field]) && a[field] === b[field]);

/**
 * The map distinguishes absent legacy identity from an explicitly missing image.
 * A known empty canonical source or ambiguous identity must override stale caches.
 * A consumer projection can be read only when it carries the exact shared source
 * and the DB has resolved that live write-through reference; it is never a source
 * for restoring/replacing canonical content.
 */
export function entityStorageMap(nodes: unknown, source: Rec): Map<string, string> {
    const all = rows(nodes);
    const map = new Map<string, string>();
    for (const row of rows(source?.asset_plan)) {
        const assetId = text(row.id || row.asset_id);
        if (!assetId) continue;
        const kind = text(row.kind || row.asset_kind).toLowerCase();
        const entityId = text(row.entity_id || row.entityId)
            || (kind === "prop" || /^asset-prop-/.test(assetId) ? assetId : "");
        const compatible = (node: Rec) => {
            const type = text(node.type || node.metadata?.productionEntity?.kind);
            return !type || !kind || type === kind;
        };
        const select = (matches: Rec[]) => matches.length === 1 ? imageStorageKey(matches[0].metadata || {}, kind) : "";
        const ref = row.sharedSource;
        if (ref) {
            // A canonical node, even an empty one, outranks all projections.
            // Duplicate IDs or incompatible types cannot establish identity.
            const direct = all.filter(node => text(node.id) === text(ref.sourceNodeId));
            const projection = all.filter(node => compatible(node) &&
                node.metadata?.sharedAssetReference?.writeThrough === true &&
                exactSource(node.metadata.sharedAssetReference, ref) &&
                node.metadata.sharedAssetMissing !== true);
            const key = direct.length
                ? direct.length === 1 && compatible(direct[0]) ? select(direct) : ""
                : select(projection);
            map.set(assetId, key);
            continue;
        }
        // Retain old asset-node precedence for legacy drafts, without silently
        // choosing a duplicate or a differently typed node. A current empty
        // node must not let the previous image in director.assets reappear.
        const local = all.filter(node => compatible(node) && !node.metadata?.sharedAssetReference);
        const byAsset = local.filter(node => text(node.metadata?.productionAssetId) === assetId);
        const byEntity = local.filter(node => text(node.metadata?.productionEntity?.entityId) === (entityId || assetId));
        const matches = byAsset.length ? byAsset : byEntity;
        if (matches.length) map.set(assetId, select(matches));
    }
    return map;
}

import type { AssetSchemeId } from "@basketikun/canvas-agent/drama/asset-spec";

/**
 * 资产名归一：与 canvas-agent normalizeAssetName 同规则（去掉「角色：」前缀、空白/间隔符）。
 * 这里内联实现，避免浏览器端跨包 dist 动态导入时序导致 `normalizeAssetName is not defined`
 * （dev HMR / 分包懒加载时更易触发）；与 studio-looks-panel 的 aliasKey 归一口径一致。
 */
function normalizeAssetName(value?: string): string {
    return (value || "").toLocaleLowerCase("zh-CN").replace(/^角色[：:]\s*/, "").replace(/[\s·•・._-]+/g, "").trim();
}

export type CastKind = "角色" | "造型" | "道具" | "场景";
export type Entity = "character" | "environment" | "asset";
export type GenStatus = "ready" | "failed" | "busy" | "idle";
export type CastLookThumb = { lookId: string; storageKey: string; url: string; name: string };
export type CastEntry = {
    key: string;
    id: string; name: string; kind: CastKind; role: string;
    description: string; appearance: string; voice: string; coverUrl: string;
    episodeId: string; revision: number; entity: Entity; entityId: string;
    entityRefId?: string;
    assetId: string;
    locked: boolean;
    genStatus: GenStatus; thumb: string;
    prompt: string;
    aliasNames: string[];
    imageStyleId: string; imageStyleName: string; imageStylePrompt: string;
    imagePrompt: string;
    scheme: AssetSchemeId;
    voiceAssetId: string; voiceStorageKey: string; voiceUrl: string;
    scope: "shared" | "episode";
    canvasId?: string; nodeId?: string; canvasRevision?: number;
    libraryAssetId: string;
    referenceStorageKey: string;
    canonicalName: string;
    lookOf: string;
    lookThumbs: CastLookThumb[];
    images: string[];
};

/** 影策「别名同一人 + 造型归主卡」归一：共享优先、稳定实体 ID 优先、别名指回权威主卡。 */
export function dedupeCastEntries(orderedInput: CastEntry[]): CastEntry[] {
    const normalizeName = (name: string) => normalizeAssetName(name).replace(/[（(].*$/, "");
    /**
     * 表记尾缀归一：`巨蟒-设定V2` / `崇良-定妆` / `素衣女子 造型1` 与主卡别名 `巨蟒` 必须同一身份。
     * 只剥离「版本/形态」尾缀，不剥离语义词干，避免把「县令-反面」这类真实区分并掉。
     */
    const stripFormSuffix = (name: string) => name
        .replace(/[-_—·\s]*(?:设定|定妆|造型|立绘|剧照|概念|参考)?图?\s*[vV]\d+(?:\.\d+)*$/, "")
        .replace(/[-_—·\s]*(?:设定|定妆|造型|立绘|剧照|概念图|参考图)图?$/, "")
        .replace(/[-_—·\s]+$/, "");
    /**
     * `form=false` 时不追加形态首段 key：场景名里的 `·` 是并列修饰（「古床内室 · 动画背景」），
     * 切首段会把不同场景并成一个，只有角色名才把 `·` 后内容当造型分支。
     */
    const identityKeysOf = (name: string, form = true): string[] => {
        const n = normalizeName(name);
        const formless = stripFormSuffix(n);
        const stripped = (formless || n).replace(/(?:蟒身|蛇身)$/, "");
        // 形态名（`慕璃·人首龙身` / `蟒妻·蟒身`）：`·` 之后是造型分支，身份仍是前段主名。
        // 与造型面板 identityKeys 同口径；不并入的话同一套妆造在角色页会多出一张独立角色卡
        // （制作台「角色 5」里那张 0 图的「慕璃·人首龙身」）。只切形态分隔符，不切 `-`，
        // 保住「县令-反面」这类真实区分。必须按原始名切段——normalizeName 已把 `·` 抹平。
        const head = form ? stripFormSuffix(normalizeName(String(name || "").split(/[·•・]/)[0])) : "";
        return Array.from(new Set([n, formless, stripped, head].filter(Boolean)));
    };
    const ordered = orderedInput.map(entry => ({ ...entry, images: [...entry.images], lookThumbs: [...entry.lookThumbs] }));
    ordered.sort((a, b) => (a.scope === "shared" ? 0 : 1) - (b.scope === "shared" ? 0 : 1));
// 场景按共享节点身份对齐：分集 asset_plan 可能使用 shared-<hash> 镜像 ID，
// 而共享画布节点使用 AST-SCENE-* / bukkw... 身份；两者指向同一 sourceNodeId 时统一到共享节点 assetId，
// 避免 dedupe 把同一场景拆成两张卡。
const sharedScenes = ordered.filter(e => e.scope === "shared" && e.kind === "场景");
const sharedSceneIdByAsset = new Map<string, string>();
const sharedSceneIdByName = new Map<string, string>();
for (const s of sharedScenes) {
    const canonical = s.assetId || s.id;
    if (s.assetId) sharedSceneIdByAsset.set(s.assetId, canonical);
    if (s.libraryAssetId) sharedSceneIdByAsset.set(s.libraryAssetId, canonical);
    for (const key of identityKeysOf(s.name, false)) sharedSceneIdByName.set(key, canonical);
}
for (const e of ordered) {
    if (e.kind !== "场景" || e.scope !== "episode") continue;
    let canonical = sharedSceneIdByAsset.get(e.assetId) || sharedSceneIdByAsset.get(e.libraryAssetId);
    if (!canonical) {
        for (const key of identityKeysOf(e.name, false)) {
            const hit = sharedSceneIdByName.get(key);
            if (hit) { canonical = hit; break; }
        }
    }
    if (!canonical) {
        const n = normalizeName(e.name);
        const hit = sharedScenes.find(s => {
            const sn = normalizeName(s.name);
            return Boolean(sn) && (sn.includes(n) || n.includes(sn));
        });
        if (hit) canonical = hit.assetId || hit.id;
    }
    if (canonical && canonical !== (e.assetId || e.id)) {
        e.assetId = canonical;
        e.entityId = canonical;
    }
}
    const aliasKeyToCanonical = new Map<string, string>();
    const keyPriority = new Map<string, number>();
    const identityById = new Map<string, string>();
    const sharedChars = ordered.filter(e => e.scope === "shared" && e.kind === "角色");
    const sharedMainIdentities = new Set(sharedChars.filter(e => !e.lookOf).map(e => e.assetId || e.id));
    const registerIdentity = (identity: string, e: CastEntry, priority: number) => {
        if (!identity) return;
        for (const id of [e.assetId, e.id, e.entityRefId]) if (id) identityById.set(id, identity);
        for (const name of [e.name, e.canonicalName, ...e.aliasNames]) {
            for (const key of identityKeysOf(name)) {
                if (!aliasKeyToCanonical.has(key) || priority > (keyPriority.get(key) ?? -1)) {
                    aliasKeyToCanonical.set(key, identity);
                    keyPriority.set(key, priority);
                }
            }
        }
    };
    const lookupIdentity = (e: CastEntry): string | undefined => {
        const idRef = e.entityRefId && identityById.get(e.entityRefId);
        const assetRef = e.assetId && identityById.get(e.assetId);
        const byAliases = [e.name, e.canonicalName, ...e.aliasNames]
            .flatMap(value => identityKeysOf(value)).map(k => aliasKeyToCanonical.get(k)).filter(Boolean) as string[];
        // 自身 assetId 绝不能算「别的共享主卡」：分集条目在第二遍里会把自己的
        // entityRefId 登记成自己的 assetId，若把它当权威，别名指向的真主卡会被自己压掉
        // （`巨蟒-设定V2` 因此一直留在蟒妻旁边）。
        const ownAsset = e.assetId;
        const aliasMain = byAliases.find(i => sharedMainIdentities.has(i) && i !== ownAsset);
        if (aliasMain) return aliasMain;
        if (idRef && sharedMainIdentities.has(idRef) && idRef !== ownAsset) return idRef;
        if (assetRef && assetRef !== ownAsset) return assetRef;
        return byAliases[0] || idRef || assetRef;
    };
    for (const e of [...sharedChars.filter(e => !e.lookOf), ...sharedChars.filter(e => e.lookOf)]) {
        const mainIdentity = e.lookOf
            ? (identityById.get(e.lookOf) || lookupIdentity({ ...e, name: e.lookOf, canonicalName: "", aliasNames: [] }))
            : undefined;
        registerIdentity(mainIdentity || e.assetId || e.id, e, e.lookOf ? 0 : 1);
    }
    for (const e of ordered) {
        if (e.kind !== "角色") continue;
        const ownIdentity = e.assetId || e.id;
        if (e.scope === "episode") {
            const hit = lookupIdentity(e);
            if (hit && hit !== ownIdentity) {
                const oldIds = [e.assetId, e.id, e.entityRefId].filter(Boolean) as string[];
                const main = sharedChars.find(s => !s.lookOf && (s.assetId || s.id) === hit);
                e.canonicalName = main?.canonicalName || e.canonicalName;
                e.assetId = hit;
                e.entityId = hit;
                // 旧 ID 必须重新指向终态主卡，否则其它条目/共享卡仍会查回这张旧卡。
                for (const old of oldIds) identityById.set(old, hit);
                // 归并得到的别名必须登记到终态主卡，才能把共享画布里的旧别名卡也带过去。
                registerIdentity(hit, e, 2);
                continue;
            }
        }
        registerIdentity(e.assetId || e.id, e, 0);
    }
    for (const e of ordered) {
        if (e.kind !== "角色" || e.scope !== "shared" || e.lookOf) continue;
        const ownIdentity = e.assetId || e.id;
        const canonicalByAlias = [e.name, e.canonicalName, ...e.aliasNames]
            .flatMap(value => identityKeysOf(value)).map(k => aliasKeyToCanonical.get(k))
            .map(i => (i && identityById.get(i)) || i)
            .find(i => i && sharedMainIdentities.has(i) && i !== ownIdentity);
        if (!canonicalByAlias) continue;
        const oldIds = [e.assetId, e.id, e.entityRefId].filter(Boolean) as string[];
        const main = sharedChars.find(s => !s.lookOf && (s.assetId || s.id) === canonicalByAlias);
        e.assetId = canonicalByAlias;
        e.entityId = canonicalByAlias;
        e.canonicalName = main?.name || e.canonicalName;
        e.lookOf = canonicalByAlias;
        // 同样把旧 ID 重指到主卡：巨蟒-设定V2 等分集条目靠旧 assetId 也能归到蟒妻。
        for (const old of oldIds) identityById.set(old, canonicalByAlias);
    }
    const identityKeyOf = (e: CastEntry): string => `role:${lookupIdentity(e) || e.assetId || e.id}`;
    const targetKeyOf = (e: CastEntry): string => {
        if (e.lookOf && e.kind === "角色") {
            const looked = identityById.get(e.lookOf) || aliasKeyToCanonical.get(normalizeName(e.lookOf)) || e.lookOf;
            return `role:${looked}`;
        }
        return e.kind === "角色" ? identityKeyOf(e) : `${e.kind}:${e.assetId || e.name}`;
    };
    const seen = new Set<string>();
    const imagesByKey = new Map<string, string[]>();
    const lookThumbsByKey = new Map<string, CastLookThumb[]>();
    const result: CastEntry[] = [];
    for (const e of ordered) {
        const key = targetKeyOf(e);
        const isLook = Boolean(e.lookOf && e.kind === "角色");
        if (!seen.has(key) && !isLook) { seen.add(key); result.push(e); }
        const collectedImages = [...(imagesByKey.get(key) || []), ...e.images, ...(e.thumb ? [e.thumb] : [])];
        imagesByKey.set(key, Array.from(new Set(collectedImages.filter(Boolean))));
        // 封面兜底只给「没有节点造型」的角色卡：角色节点已归档造型时，thumb 可能来自制作稿残留
        // （ep1 慕璃记的是裁剪拼图 image:5c036721…），把它当额外造型会让缩略条比画布多一张
        // （制作台 3 张 vs 共享画布 2 张）。造型真值只认 characterImages。
        const thumbAsLook = e.kind !== "角色" || !e.lookThumbs.length;
        const collectedThumbs: CastLookThumb[] = [
            ...(lookThumbsByKey.get(key) || []), ...e.lookThumbs,
            ...(e.thumb && thumbAsLook ? [{ lookId: "", storageKey: "", url: e.thumb, name: "" }] : []),
        ];
        const seenThumbKey = new Set<string>();
        const seenThumbUrl = new Set<string>();
        lookThumbsByKey.set(key, collectedThumbs.filter(thumb => {
            if (!thumb.url) return false;
            const thumbKey = thumb.storageKey || thumb.url;
            if (seenThumbUrl.has(thumb.url) || seenThumbKey.has(thumbKey)) return false;
            seenThumbUrl.add(thumb.url);
            seenThumbKey.add(thumbKey);
            return true;
        }));
    }
    for (const e of result) {
        const key = targetKeyOf(e);
        const extraImages = imagesByKey.get(key);
        if (extraImages?.length) e.images = Array.from(new Set([...e.images, ...extraImages]));
        // 卡片上「基础造型」按钮已单独渲染 e.thumb，横条只列额外造型。
        // 不能按位置 slice(1)：characterPrimaryIndex 未必指向 characterImages[0]
        // （慕璃主图是第 2 张真龙形态），按位置删会删掉人形三视图、留下与基础造型
        // 相同的真龙，横条就出现两张一模一样的龙。按 URL 精确剔除基础造型本身。
        const baseThumb = String(e.thumb || "").trim();
        e.lookThumbs = e.kind === "角色"
            ? (lookThumbsByKey.get(key) || []).filter(thumb => !baseThumb || thumb.url !== baseThumb)
            : [];
    }
    return result;
}

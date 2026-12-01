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
    const identityKeysOf = (name: string): string[] => {
        const n = normalizeName(name);
        const formless = stripFormSuffix(n);
        const stripped = (formless || n).replace(/(?:蟒身|蛇身)$/, "");
        return Array.from(new Set([n, formless, stripped].filter(Boolean)));
    };
    const ordered = orderedInput.map(entry => ({ ...entry, images: [...entry.images], lookThumbs: [...entry.lookThumbs] }));
    ordered.sort((a, b) => (a.scope === "shared" ? 0 : 1) - (b.scope === "shared" ? 0 : 1));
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
            .flatMap(identityKeysOf).map(k => aliasKeyToCanonical.get(k)).filter(Boolean) as string[];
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
            .flatMap(identityKeysOf).map(k => aliasKeyToCanonical.get(k))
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
        const collectedThumbs: CastLookThumb[] = [
            ...(lookThumbsByKey.get(key) || []), ...e.lookThumbs,
            ...(e.thumb ? [{ lookId: "", storageKey: "", url: e.thumb, name: "" }] : []),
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
        e.lookThumbs = e.kind === "角色" ? (lookThumbsByKey.get(key) || []).slice(1) : [];
    }
    return result;
}

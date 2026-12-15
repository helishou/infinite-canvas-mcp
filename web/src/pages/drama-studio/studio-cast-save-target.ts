/**
 * 制作台「保存」的目标选择：共享资产卡片没有 episodeId，
 * 走 `/drama/episodes//production/ops` 只会拿到 404（真实事故：
 * `保存失败：Backend POST /drama/episodes//production/ops failed: HTTP 404`）。
 * 共享卡片的权威真值是共享画布节点本身：characterName / characterDescription /
 * characterAliases 由 Backend 的 entity-node 同步与共享素材核对扩散到资产记录、
 * 分集引用和 MCP 视图，所以这里直接产出共享画布上的 update_node 操作。
 */

export type CastSaveScope = "shared" | "episode";
export type CastSaveEntity = "character" | "environment" | "asset";

export type SharedCastNodeSaveInput = {
    scope: CastSaveScope;
    canvasId?: string;
    nodeId?: string;
    entity: CastSaveEntity;
    name: string;
    description: string;
    aliasNames: string[];
    imagePrompt?: string;
};

export type SharedCastNodeSave = {
    projectId: string;
    operation: Record<string, unknown>;
};

export type AddCastTargetSource = {
    episodeId: string;
    episodeNo?: number;
    archived?: boolean;
    source?: unknown;
};

export type AddCastSharedExisting = {
    nodeId: string;
    name: string;
    aliases: string[];
};

/**
 * 「新增设定」的保存链判定（纯函数）：产品语义是全剧共享资产，不是某一集分片。
 * 1) 共享画布已有同名角色 → 只关联，不新建第二份档案（canonical 节点已存在）。
 * 2) 否则先经 POST /canvas/assets 建 canonical 共享节点，再登记进共享画布制作稿。
 * 绝不走分集 production ops（任一分集归档都不应阻断共享资产新增）。
 */
export type AddCastPlan =
    | { mode: "existing-shared"; nodeId: string; name: string }
    | { mode: "create-shared"; requiresSharedCanvas: true; episodeId: null }
    | { mode: "unavailable"; reason: string };

export function planAddCast(input: {
    kind: "character" | "scene" | "prop";
    name: string;
    dramaId?: string | null;
    sharedCanvasId?: string | null;
    existingShared?: AddCastSharedExisting | undefined;
}): AddCastPlan {
    if (input.existingShared) {
        return { mode: "existing-shared", nodeId: input.existingShared.nodeId, name: input.existingShared.name };
    }
    if (!input.dramaId) return { mode: "unavailable", reason: "未定位到当前剧目，无法新增共享设定" };
    if (!input.sharedCanvasId) return { mode: "unavailable", reason: "共享资产画布尚未就绪，无法新增设定" };
    return { mode: "create-shared", requiresSharedCanvas: true, episodeId: null };
}

/**
 * 「新增设定」的目标集选择：必须写用户当前正在查看的集（URL episodeId），
 * 不能按选中卡片/列表首集猜——卡片列表是全剧汇总，默认选中第 1 集卡片时
 * 会把写入打到已归档的首集（后端归档拦截文案正确，前端不应绕行）。
 * 优先级：URL 当前集 > 当前选中卡片所属集 > 首个未归档且制作稿就绪的集 > 首个未归档集 > 首集兜底。
 */
export function selectAddCastTarget<T extends AddCastTargetSource>(
    sources: readonly T[] | null | undefined,
    options: { urlEpisodeId?: string | null; currentEpisodeId?: string | null } = {},
): T | undefined {
    if (!sources?.length) return undefined;
    const byId = (id: string | null | undefined) => {
        const wanted = (id || "").trim();
        return wanted ? sources.find((s) => s.episodeId === wanted) : undefined;
    };
    return byId(options.urlEpisodeId)
        || byId(options.currentEpisodeId)
        || sources.find((s) => !s.archived && s.source)
        || sources.find((s) => !s.archived)
        || sources.find((s) => Boolean(s.source))
        || sources[0];
}

export function sharedCastNodeOperation(input: SharedCastNodeSaveInput): SharedCastNodeSave | null {
    if (input.scope !== "shared") return null;
    if (!input.canvasId || !input.nodeId) return null;
    const name = input.name.trim();
    if (!name) return null;
    const prompt = (input.imagePrompt || "").trim();
    const metadata: Record<string, unknown> = input.entity === "character"
        ? {
            characterName: name,
            characterDescription: input.description,
            characterAliases: [...input.aliasNames],
            ...(prompt ? { prompt } : {}),
        }
        : input.entity === "environment"
            ? { sceneName: name, sceneDescription: input.description, ...(prompt ? { prompt } : {}) }
            : { propName: name, propDescription: input.description, ...(prompt ? { prompt } : {}) };
    return {
        projectId: input.canvasId,
        operation: { type: "update_node", id: input.nodeId, patch: { title: name }, metadata },
    };
}

export type SharedAssetRecord = { nodeId?: unknown; status?: unknown } & Record<string, unknown>;

/**
 * 共享制作稿 `director.assets` 里按画布节点反查资产 key。
 * 共享卡片没有 episodeId，锁定/解锁要写的 `patch_director_source(entity:"asset", id)` 必须是
 * 这个 key（`asset-prop-…` 一类），不是画布 nodeId，也不是 `entity:prop:…` 的 plan 目标。
 */
export function sharedAssetKeyForNode(assets: Record<string, unknown> | null | undefined, nodeId: string | undefined): string {
    if (!assets || !nodeId) return "";
    for (const [key, value] of Object.entries(assets)) {
        if (!value || typeof value !== "object") continue;
        if (String((value as SharedAssetRecord).nodeId || "") === nodeId) return key;
    }
    return "";
}

/** 共享卡片的锁定状态真值：以共享制作稿里该资产的 status 为准，不看前端缓存的 locked。 */
export function sharedAssetStatus(assets: Record<string, unknown> | null | undefined, key: string): string {
    const value = assets && key ? assets[key] : undefined;
    return value && typeof value === "object" ? String((value as SharedAssetRecord).status || "") : "";
}

/** 共享道具卡「锁定形象」下一次要写的 status：已 approved 则解锁回 planned。 */
export function nextSharedAssetStatus(currentStatus: string): "approved" | "planned" {
    return currentStatus === "approved" ? "planned" : "approved";
}

/**
 * 共享卡片的锁定标记投影：`{ 画布节点ID: 是否已 approved }`。
 * 共享条目在列表里没有分集 locked 字段（历史实现恒为 false），
 * 不按制作稿真值投影就会出现「锁上了但图标不变、再点还是锁」。
 */
export function sharedAssetLockedByNode(assets: Record<string, unknown> | null | undefined): Record<string, boolean> {
    const out: Record<string, boolean> = {};
    if (!assets) return out;
    for (const value of Object.values(assets)) {
        if (!value || typeof value !== "object") continue;
        const record = value as SharedAssetRecord;
        const nodeId = String(record.nodeId || "");
        if (!nodeId) continue;
        if (String(record.status || "") === "approved") out[nodeId] = true;
    }
    return out;
}

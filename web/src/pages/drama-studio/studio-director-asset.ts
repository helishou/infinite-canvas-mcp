import type { DramaEpisode } from "@/services/backend-api";
import type { CastEntry } from "./studio-cast-dedupe";

export type DirectorAssetFocus = {
    episodeId: string;
    assetId: string;
    kind: "角色" | "场景" | "道具";
    entityId: string;
    shared?: { canvasId: string; nodeId: string };
};

// A local navigation must not carry another episode's Director target or run with it.
export function studioNavigationParams(query: URLSearchParams) {
    const params = new URLSearchParams(query);
    params.delete("target");
    params.delete("runId");
    params.delete("studioFilter");
    return params;
}

/** Resolve only a unique plan in the requested episode. A fallback episode is never an owner. */
export function studioDirectorAsset(
    query: URLSearchParams, dramaId: string | null, episodes: Pick<DramaEpisode, "id" | "dramaId">[],
    production: { episodeId: string; draft: { director?: { source: Record<string, unknown> } } } | undefined,
    sharedCanvasId?: string | null,
): DirectorAssetFocus | null {
    const target = query.get("target");
    if (!target?.startsWith("asset:") || query.get("workspace") !== "assets" || !dramaId || query.get("dramaId") !== dramaId) return null;
    const episodeId = query.get("episodeId");
    const assetId = target.slice("asset:".length);
    if (!assetId.trim() || !episodeId || production?.episodeId !== episodeId
        || ["episodeId", "dramaId", "workspace", "target"].some(key => query.getAll(key).length !== 1)) return null;
    const owners = episodes.filter(ep => ep.id === episodeId);
    if (owners.length !== 1 || owners[0].dramaId !== dramaId) return null;

    const plans = production.draft?.director?.source?.asset_plan;
    if (!Array.isArray(plans)) return null;
    const matching = plans.filter(plan => plan?.id === assetId || plan?.asset_id === assetId);
    if (matching.length !== 1) return null;
    const [plan] = matching;
    if ((plan.id && plan.id !== assetId) || (plan.asset_id && plan.asset_id !== assetId)) return null;
    const type = String(plan.kind || plan.asset_type || "").toLowerCase();
    const kind = ["character", "角色"].includes(type) ? "角色"
        : ["scene", "environment", "场景", "环境"].includes(type) ? "场景"
        : ["prop", "道具"].includes(type) ? "道具" : null;
    if (!kind) return null;
    const entityId = kind === "道具" ? assetId : plan.entity_id || assetId;
    if (typeof entityId !== "string") return null;
    const focus: DirectorAssetFocus = { episodeId, assetId, kind, entityId };
    const shared = plan.sharedSource;
    if (plan.canvas_scope === "shared" || shared) {
        if (!sharedCanvasId || plan.canvas_scope === "episode" || shared?.dramaId !== dramaId || shared.sourceProjectId !== sharedCanvasId
            || typeof shared.sourceNodeId !== "string" || !shared.sourceNodeId) return null;
        focus.shared = { canvasId: sharedCanvasId, nodeId: shared.sourceNodeId };
    }
    return focus;
}

/** Select before presentation-only name/alias grouping. Never move a write to the grouped card. */
export function exactDirectorEntry(entries: CastEntry[], focus: DirectorAssetFocus) {
    const matches = entries.filter(entry => entry.kind === focus.kind && (focus.shared
        ? entry.scope === "shared" && entry.canvasId === focus.shared.canvasId && entry.nodeId === focus.shared.nodeId
        : entry.scope === "episode" && entry.episodeId === focus.episodeId
            && entry.assetId === focus.assetId && entry.entityId === focus.entityId));
    return matches.length === 1 ? matches[0] : null;
}

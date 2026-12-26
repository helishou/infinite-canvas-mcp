import type { ProductionPresentation, ProductionTarget } from "@/services/backend-api";

export function productionTarget(owner: ProductionPresentation["owner"]): ProductionTarget {
    if (owner.kind === "canvas") return { projectId: owner.id };
    if (owner.kind === "scene") return { sceneId: owner.id };
    return owner.id;
}

const STUDIO_WORKSPACES = new Set(["story", "shots", "clips", "overview", "assets", "continuity", "production", "advanced"]);

export type ProductionDestination = { view: "director" } | { view: "studio"; dramaId: string };

export function productionPresentationPath(presentation: ProductionPresentation, mountedCanvas?: { id: string; path: string }, options?: ProductionDestination) {
    if (options?.view === "studio") {
        if (presentation.owner.kind !== "episode") throw new Error("剧目制作台只支持分集对象");
        if (!options.dramaId) throw new Error("剧目制作台需要分集所属剧目");
        const query = new URLSearchParams({ dramaId: options.dramaId, episodeId: presentation.owner.id });
        if (STUDIO_WORKSPACES.has(presentation.workspace)) query.set("workspace", presentation.workspace);
        if (presentation.targetKind && presentation.targetId) query.set("target", `${presentation.targetKind}:${presentation.targetId}`);
        if (presentation.runId) query.set("runId", presentation.runId);
        return `/drama-studio?${query.toString()}`;
    }
    const canvasId = presentation.canvasId || (presentation.owner.kind === "canvas" ? presentation.owner.id : "");
    // An already mounted canvas receives a focus event; routing through /canvas
    // would tear down its production workbench before the entry redirect returns.
    if (canvasId && mountedCanvas?.id === canvasId) return mountedCanvas.path;
    const isCanvasProduction = Boolean(canvasId);
    if (isCanvasProduction) {
        const query = new URLSearchParams();
        query.set("edit", "1");
        if (presentation.nodeId) query.set("nodeId", presentation.nodeId);
        if (presentation.segmentId) query.set("segmentId", presentation.segmentId);
        query.set("workId", presentation.workId);
        query.set("productionKind", presentation.owner.kind);
        query.set("productionId", presentation.owner.id);
        query.set("workspace", presentation.workspace);
        if (presentation.targetKind && presentation.targetId) query.set("target", `${presentation.targetKind}:${presentation.targetId}`);
        if (presentation.runId) query.set("runId", presentation.runId);
        return `/canvas/${encodeURIComponent(canvasId)}?${query.toString()}`;
    }

    // 制作归属只有画布与分集（Backend ownerKind 仅 canvas | episode）；场景没有独立页面。
    const base = presentation.owner.kind === "episode"
        ? `/drama/episodes/${encodeURIComponent(presentation.owner.id)}/production`
        : "/drama-studio";
    const query = new URLSearchParams();
    if (presentation.owner.kind === "episode") query.set("from", "dramas");
    query.set("workspace", presentation.workspace);
    if (presentation.targetKind && presentation.targetId) query.set("target", `${presentation.targetKind}:${presentation.targetId}`);
    query.set("workId", presentation.workId);
    if (presentation.runId) query.set("runId", presentation.runId);
    return `${base}?${query.toString()}`;
}

export function productionLocationKey(path: string, search: string) {
    return `${path}${search}`;
}

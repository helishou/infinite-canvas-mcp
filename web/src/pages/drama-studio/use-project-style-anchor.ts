import { useEffect } from "react";
import { editEpisodeProduction, fetchBackendCanvasFolders, fetchEpisodeProduction, upsertBackendCanvasFolder } from "@/services/backend-api";
import { useCanvasStore, type CanvasFolder } from "@/stores/canvas/use-canvas-store";

const transferring = new Map<string, Promise<void>>();

// A style image explicitly selected on new-project creation is pending until its shared director exists.
async function transfer(dramaId: string, canvasId: string, nodeId: string) {
    const target = { projectId: canvasId };
    const { production } = await fetchEpisodeProduction(target);
    const director = production?.draft?.director;
    if (!director) return;
    const selected = String(director.source?.style_anchor_node_id || "");
    if (selected && selected !== nodeId) return;
    if (selected !== nodeId) await editEpisodeProduction(target, production.revision, [{
        type: "patch_director_source", entity: "style",
        patch: { anchor_asset_id: "", style_anchor_node_id: nodeId, style_policy: "waived", style_policy_reason: "使用建剧时选择的画风参考图" },
    }]);
    const { folders } = await fetchBackendCanvasFolders();
    const current = folders?.find(f => f.id === dramaId) as unknown as CanvasFolder | undefined;
    if (current?.sharedAssetCanvasId !== canvasId || current.productionPlan?.styleAnchorNodeId !== nodeId) return;
    const { styleAnchorNodeId: _bound, ...productionPlan } = current.productionPlan;
    const { folder } = await upsertBackendCanvasFolder({ ...current, productionPlan, expectedPlanningUpdatedAt: current.updatedAt || current.createdAt, updatedAt: new Date().toISOString() });
    if (folder?.id === dramaId) useCanvasStore.setState(s => ({ folders: s.folders.map(f => f.id === dramaId ? folder as unknown as CanvasFolder : f) }));
}

export function useProjectStyleAnchor(folder: CanvasFolder | undefined, onError: (error: string) => void) {
    const id = folder?.id, shared = folder?.sharedAssetCanvasId, node = folder?.productionPlan?.styleAnchorNodeId;
    useEffect(() => {
        if (!id || !shared || !node) return;
        const key = JSON.stringify([id, shared, node]);
        const run = () => {
            if (transferring.has(key)) return;
            transferring.set(key, transfer(id, shared, node).catch(error => onError(error instanceof Error ? error.message : "未能保存画风参考图")).finally(() => transferring.delete(key)));
        };
        run();
        // The shared director may first be initialized later in the asset canvas.
        window.addEventListener("focus", run);
        return () => window.removeEventListener("focus", run);
    }, [id, shared, node, onError]);
}

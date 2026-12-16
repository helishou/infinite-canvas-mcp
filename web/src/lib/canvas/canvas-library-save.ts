import { nanoid } from "nanoid";
import type { Asset, useAssetStore } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

type SaveInput = Parameters<ReturnType<typeof useAssetStore.getState>["addAsset"]>[0];

function storageKey(data: Asset["data"]) {
    return "storageKey" in data ? data.storageKey : undefined;
}

/** A shared reference identifies its asset directly. Otherwise scope the match to this drama
 * and source node; one smart node can publish several distinct generated files. */
export function canvasLibrarySaveAsset(projectId: string, node: CanvasNodeData, input: SaveInput, assets: Asset[]): Asset {
    const ref = node.metadata?.sharedAssetReference;
    const previous = assets.find(asset => {
        if (asset.id === ref?.assetId || asset.id === node.metadata?.sharedLibraryAssetId) return true;
        if (asset.dramaId !== input.dramaId) return false;
        if (asset.id === input.id) return true;
        if (asset.metadata?.projectId !== projectId || asset.metadata?.nodeId !== node.id) return false;
        return node.type !== CanvasNodeType.Config || storageKey(asset.data) === storageKey(input.data);
    });
    const now = new Date().toISOString();
    return {
        ...previous,
        ...input,
        tags: previous?.tags || input.tags,
        folderId: previous?.folderId ?? input.folderId,
        note: previous?.note ?? input.note,
        title: node.type === CanvasNodeType.Config ? input.title : node.title || input.title,
        id: previous?.id || nanoid(),
        createdAt: previous?.createdAt || now,
        updatedAt: now,
        metadata: { ...previous?.metadata, ...input.metadata, projectId, nodeId: node.id },
    } as Asset;
}

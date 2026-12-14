import type { BackendRuntimeTask } from "@/services/backend-api";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

/** A frozen task is only eligible for a whole-node retry in its original project. */
export function reusableImageTask(task: BackendRuntimeTask | undefined, projectId: string, nodeId: string, sourceNodeId: string) {
    if (task?.kind !== "canvas-image" || task.projectId !== projectId) return false;
    if (task.nodeId !== nodeId && task.input?.sourceNodeId !== sourceNodeId) return false;
    return task.status === "failed" || task.status === "cancelled";
}

/** Smart nodes follow live links until an explicit history selection. Plain results retry their primary image. */
export function retryImageSelection(node: CanvasNodeData, imageId?: string) {
    const smartImage = node.type === CanvasNodeType.Config && node.metadata?.smart && (node.metadata.generationMode || "image") === "image";
    const baseSavedImageMetadata = node.type === CanvasNodeType.Image || smartImage ? node.metadata : undefined;
    const selectedImageHistoryId = imageId || (node.type === CanvasNodeType.Config
        ? node.metadata?.activeImageHistoryExplicit === true ? node.metadata?.activeImageHistoryId || node.metadata?.primaryImageId : undefined
        : node.metadata?.primaryImageId);
    const selectedImageHistory = selectedImageHistoryId ? baseSavedImageMetadata?.images?.find((image) => image.id === selectedImageHistoryId)?.generationSnapshot : undefined;
    const savedImageMetadata = selectedImageHistory && baseSavedImageMetadata ? {
        ...baseSavedImageMetadata,
        model: selectedImageHistory.model,
        quality: selectedImageHistory.quality,
        size: selectedImageHistory.size,
        background: selectedImageHistory.background,
        count: selectedImageHistory.count,
        comfyParams: selectedImageHistory.params,
        generationType: selectedImageHistory.maskEdit || selectedImageHistory.references.length ? "edit" as const : "generation" as const,
        maskEdit: selectedImageHistory.maskEdit,
    } : baseSavedImageMetadata;
    return { selectedImageHistory, savedImageMetadata };
}

import type { BackendRuntimeTask } from "@/services/backend-api";
import type { CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";

export type ActiveCanvasGenerationRequest = {
    targetNodeId: string;
    originNodeId: string;
    runningNodeId: string;
    controller: AbortController;
};

export function startCanvasGenerationRequest(
    requests: Map<string, ActiveCanvasGenerationRequest>,
    targetNodeId: string,
    originNodeId: string,
    runningNodeId = originNodeId,
    controller = new AbortController(),
) {
    const previous = requests.get(targetNodeId);
    if (previous?.controller !== controller) previous?.controller.abort();
    requests.set(targetNodeId, { targetNodeId, originNodeId, runningNodeId, controller });
    return controller;
}

export function finishCanvasGenerationRequest(
    requests: Map<string, ActiveCanvasGenerationRequest>,
    targetNodeId: string,
    controller: AbortController,
) {
    const request = requests.get(targetNodeId);
    if (request?.controller === controller) requests.delete(targetNodeId);
}

export function abortCanvasGenerationRequestsByRunningId(
    requests: Map<string, ActiveCanvasGenerationRequest>,
    runningNodeId: string,
) {
    const affectedNodeIds = new Set<string>();
    requests.forEach((request) => {
        if (request.runningNodeId !== runningNodeId) return;
        request.controller.abort();
        affectedNodeIds.add(request.targetNodeId);
        affectedNodeIds.add(request.originNodeId);
    });
    return affectedNodeIds;
}

/** Reconcile a legacy cancellation race after refreshing the project. A newer binding always wins. */
export function reconcileTerminalGeneration(node: CanvasNodeData, task: BackendRuntimeTask, failed: string): CanvasNodeData {
    if (node.metadata?.runtimeTaskId !== task.id) return node;
    if (task.status !== "succeeded" && task.status !== "failed" && task.status !== "cancelled") return node;
    const metadata: CanvasNodeMetadata = {
        ...node.metadata,
        status: task.status === "succeeded" ? "success" : task.status === "failed" ? "error" : "idle",
    };
    delete metadata.runtimeTaskId;
    if (task.status === "failed") metadata.errorDetails = task.error || failed;
    else delete metadata.errorDetails;
    if (task.status === "succeeded") {
        metadata.runProgress = 1;
        const media = task.result?.media?.[0];
        if (media?.url) {
            metadata.images = metadata.images?.length
                ? metadata.images.map(image => image.status === "loading" || image.status === "queued"
                    ? {
                        ...image, status: "success", content: media.url, errorDetails: undefined,
                        storageKey: media.storageKey || image.storageKey, mimeType: media.mimeType || image.mimeType,
                        bytes: media.bytes ?? image.bytes, naturalWidth: media.width ?? image.naturalWidth, naturalHeight: media.height ?? image.naturalHeight,
                    }
                    : image)
                : [{
                    id: node.id + "-result", status: "success", content: media.url,
                    storageKey: media.storageKey || "", mimeType: media.mimeType || "image/png",
                    bytes: media.bytes || 0, naturalWidth: media.width || 0, naturalHeight: media.height || 0,
                }];
        }
    }
    return { ...node, metadata };
}

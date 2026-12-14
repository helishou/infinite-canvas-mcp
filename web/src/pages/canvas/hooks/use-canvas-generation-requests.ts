import { reconcileTerminalGeneration, abortCanvasGenerationRequestsByRunningId, finishCanvasGenerationRequest as finishCanvasGenerationRequestInRegistry, startCanvasGenerationRequest as startCanvasGenerationRequestInRegistry, type ActiveCanvasGenerationRequest } from "@/lib/canvas/canvas-generation-lifecycle";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BackendApiError, cancelBackendTask, fetchBackendTask } from "@/services/backend-api";
import { App } from "antd";
import { hydrateCanvasProjects } from "@/stores/canvas/use-canvas-store";
import { NODE_STATUS_IDLE, NODE_STATUS_LOADING, NODE_STATUS_ERROR } from "@/lib/canvas/canvas-node-status";
import type { GenerationGraph } from "./use-canvas-generation";

/** Each surface owns one request registry shared by tools, retries and loop rounds. */
export function useCanvasGenerationRequests({ nodesRef, setNodes }: Pick<GenerationGraph, "nodesRef" | "setNodes">) {
    const { message, modal } = App.useApp();
    const { t } = useTranslation();
    const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
    const generationRequestsRef = useRef(new Map<string, ActiveCanvasGenerationRequest>());

    const isGenerating = useCallback((id: string, controller?: AbortController) => {
        const request = generationRequestsRef.current.get(id);
        return Boolean(request && (!controller || request.controller === controller));
    }, []);
    const isGeneratingFrom = useCallback((id: string) =>
        [...generationRequestsRef.current.values()].some(request => request.originNodeId === id), []);

    const startGenerationRequest = useCallback((targetNodeId: string, originNodeId: string, runningId = originNodeId, controller = new AbortController()) => {
        return startCanvasGenerationRequestInRegistry(generationRequestsRef.current, targetNodeId, originNodeId, runningId, controller);
    }, []);

    const finishGenerationRequest = useCallback((targetNodeId: string, controller: AbortController) => {
        finishCanvasGenerationRequestInRegistry(generationRequestsRef.current, targetNodeId, controller);
    }, []);

    const stopGenerationByRunningId = useCallback(
        async (runningId: string) => {
            const affectedNodeIds = abortCanvasGenerationRequestsByRunningId(generationRequestsRef.current, runningId);
            if (!affectedNodeIds.size) {
                setRunningNodeId((current) => (current === runningId ? null : current));
                const node = nodesRef.current.find((item) => item.id === runningId);
                const taskId = String(node?.metadata?.runtimeTaskId || "");
                if (taskId && (node?.metadata?.status === NODE_STATUS_LOADING || node?.metadata?.status === "queued")) {
                    try {
                        await cancelBackendTask(taskId);
                    } catch (error) {
                        // 终态任务不可取消（409 TASK_TERMINAL）：重新拉取画布对账并查询任务终态，
                        // succeeded 时结果由后端 ops 落图并退出生成中；不得只弹 toast 后原地卡住。
                        if (error instanceof BackendApiError && error.details.code === "TASK_TERMINAL") {
                            try { await hydrateCanvasProjects(); } catch { /* 对账失败不掩盖终态提示 */ }
                            try {
                                const { task } = await fetchBackendTask(taskId);
                                if (!task || task.id !== taskId) return;
                                // 对账后仅补齐仍绑定本次任务的旧节点，不覆盖已经生效的后端结果。
                                if (["succeeded", "failed", "cancelled"].includes(task.status)) {
                                    setNodes(prev => {
                                        const next = prev.map(item => item.id === runningId
                                            ? reconcileTerminalGeneration(item, task, t("canvas.projectPage.generationFailed"))
                                            : item);
                                        nodesRef.current = next;
                                        return next;
                                    });
                                }
                                if (task?.status === "failed") message.error(task.error || t("canvas.projectPage.generationFailed"));
                                else if (task?.status === "cancelled") message.warning(t("common.requestCanceled"));
                            } catch { /* 任务查询失败不重复弹错 */ }
                        } else {
                            message.error(error instanceof Error ? error.message : String(error));
                        }
                    }
                }
                return;
            }
            setNodes((prev) =>
                prev.map((node) =>
                    affectedNodeIds.has(node.id) &&
                    node.metadata?.status === NODE_STATUS_LOADING &&
                    // Backend 绑定的任意任务都等待权威取消 delta；只清理没有任务身份的旧本地状态。
                    !node.metadata.runtimeTaskId
                        ? {
                              ...node,
                              metadata: {
                                  ...node.metadata,
                                  status: NODE_STATUS_IDLE,
                                  errorDetails: undefined,
                                  images: node.metadata.images?.map((image) => (image.status === NODE_STATUS_LOADING ? { ...image, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } : image)),
                                  texts: node.metadata.texts?.map((text) => (text.status === NODE_STATUS_LOADING ? { ...text, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } : text)),
                              },
                          }
                        : node,
                ),
            );
        },
        [message, nodesRef, setNodes, t],
    );

    const confirmStopGeneration = useCallback(
        (nodeId: string) => {
            modal.confirm({
                title: t("canvas.projectPage.stopTitle"),
                content: t("canvas.projectPage.stopDescription"),
                okText: t("canvas.projectPage.stop"),
                cancelText: t("canvas.projectPage.continue"),
                okButtonProps: { danger: true },
                onOk: () => stopGenerationByRunningId(nodeId),
            });
        },
        [modal, stopGenerationByRunningId, t],
    );

    return { runningNodeId, setRunningNodeId, isGenerating, isGeneratingFrom, startGenerationRequest, finishGenerationRequest, confirmStopGeneration };
}

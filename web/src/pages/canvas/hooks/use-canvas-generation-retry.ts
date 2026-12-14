import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useConfigStore, VIDEO_CONCAT_MODEL } from "@/stores/use-config-store";
import { resolveComfyImageSize } from "@/services/api/comfyui";
import { fetchBackendTask, retryBackendTask } from "@/services/backend-api";
import { runCanvasImageTask } from "@/services/api/canvas-image";
import { runCanvasVideoTask } from "@/services/api/canvas-video";
import { runCanvasAudioTask } from "@/services/api/canvas-audio";
import { runCanvasTextTask } from "@/services/api/canvas-text-task";
import { App } from "antd";
import { buildNodeGenerationContext, hydrateNodeGenerationContext } from "@/components/canvas/canvas-node-generation";
import { flushCanvasProjectBeforeGeneration, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import {
    buildGenerationConfig,
    findRetrySourceNode,
    getGenerationCount,
    isGenerationCanceled,
    resolveImageGenerationReferences,
    resolveMetadataReferences,
    sourceNodeReferenceImages,
} from "@/lib/canvas/canvas-generation-helpers";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";
import { NODE_STATUS_SUCCESS, NODE_STATUS_ERROR } from "@/lib/canvas/canvas-node-status";
import { retryImageSelection, reusableImageTask } from "@/lib/canvas/canvas-generation-retry";
import type { GenerationGraph } from "./use-canvas-generation";
import type { useCanvasGenerationRequests } from "./use-canvas-generation-requests";

type RetryRequests = Pick<ReturnType<typeof useCanvasGenerationRequests>,
    "isGenerating" | "setRunningNodeId" | "startGenerationRequest" | "finishGenerationRequest">;

export function useCanvasGenerationRetry(
    { projectId, nodesRef, connectionsRef, setNodes, effectiveConfig }: GenerationGraph,
    { isGenerating, setRunningNodeId, startGenerationRequest, finishGenerationRequest }: RetryRequests,
) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);

    return useCallback(
        async (initialNode: CanvasNodeData, imageId?: string) => {
            let node = initialNode;
            let projectFlushed = false;
            if (isGenerating(node.id)) return;
            if (node.metadata?.maskEdit) {
                try {
                    await flushCanvasProjectBeforeGeneration(projectId);
                    projectFlushed = true;
                    node = useCanvasStore.getState().projects.find((project) => project.id === projectId)?.nodes.find((item) => item.id === node.id) || node;
                } catch (error) {
                    message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                    return;
                }
            }
            const sourceNode = findRetrySourceNode(node.id, nodesRef.current, connectionsRef.current) || node;
            // 失败结果节点的面板允许重新选择模型。重试时优先沿用结果节点当前模型，
            // 避免回溯到上游配置节点里的旧模型（例如“视频拼接”）而与面板显示不一致。
            const retryConfigSource = node.metadata?.model ? { ...sourceNode, metadata: { ...sourceNode.metadata, model: node.metadata.model } } : sourceNode;
            const smartMode = node.type === CanvasNodeType.Config && node.metadata?.smart ? node.metadata.generationMode || "image" : undefined;
            const retryUseCanvasDispatcher = node.type === CanvasNodeType.Image || (node.type === CanvasNodeType.Config && smartMode === "image");
            // A normal retry of a failed Backend image task should reuse the frozen
            // task input. Reconstructing from current canvas metadata can lose the
            // prompt or references on older/result nodes and send nothing useful.
            if (!imageId && retryUseCanvasDispatcher && typeof node.metadata?.runtimeTaskId === "string") {
                try {
                    const { task } = await fetchBackendTask(node.metadata.runtimeTaskId);
                    if (task && reusableImageTask(task, projectId, node.id, sourceNode.id)) {
                        await retryBackendTask(task.id);
                        return;
                    }
                } catch (error) {
                    message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                    return;
                }
            }
            const { selectedImageHistory, savedImageMetadata } = retryImageSelection(node, imageId);
            const hasSavedImageMetadata = Boolean(savedImageMetadata?.generationType);
            const generationConfig =
                hasSavedImageMetadata && savedImageMetadata
                    ? {
                          ...effectiveConfig,
                          model: savedImageMetadata.model || effectiveConfig.imageModel || effectiveConfig.model,
                          quality: savedImageMetadata.quality || effectiveConfig.quality,
                          size: savedImageMetadata.size || effectiveConfig.size,
                          background: savedImageMetadata.background ?? effectiveConfig.background,
                          count: "1",
                      }
                    : {
                          ...buildGenerationConfig(effectiveConfig, retryConfigSource, smartMode || (node.type === CanvasNodeType.Text ? "text" : node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image")),
                          count: "1",
                      };
            if (generationConfig.model !== VIDEO_CONCAT_MODEL && !isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }

            const retrySourcePrompt = sourceNode.metadata?.composerContent || sourceNode.metadata?.prompt || node.metadata?.prompt || "";
            const context = selectedImageHistory
                ? null
                : await (async () => {
                      const sourceContext = await hydrateNodeGenerationContext(buildNodeGenerationContext(sourceNode.id, nodesRef.current, connectionsRef.current, retrySourcePrompt), { preserveStorageKeys: retryUseCanvasDispatcher });
                      if (sourceNode.id === node.id) return sourceContext;
                      // 结果节点面板展示的是结果节点自己的参考图。重试时不能只回溯到配置节点，
                      // 否则配置节点没有直接连图时，H3 会收到空的 references。
                      const targetContext = await hydrateNodeGenerationContext(buildNodeGenerationContext(node.id, nodesRef.current, connectionsRef.current, retrySourcePrompt), { preserveStorageKeys: retryUseCanvasDispatcher });
                      return targetContext.referenceImages.length || targetContext.referenceVideos.length || targetContext.referenceAudios.length ? targetContext : sourceContext;
                  })();
            const prompt = (selectedImageHistory?.effectivePrompt || (
                savedImageMetadata?.maskEdit && typeof savedImageMetadata.composerContent === "string"
                    ? savedImageMetadata.composerContent
                    : savedImageMetadata?.prompt || retrySourcePrompt || context?.prompt || ""
            )).trim();
            if (!prompt) {
                message.warning(t("canvas.projectPage.retryPromptMissing"));
                return;
            }
            const useReferenceImages = selectedImageHistory
                ? Boolean(selectedImageHistory.maskEdit || selectedImageHistory.references.length)
                : Boolean(context?.referenceImages.length || savedImageMetadata?.maskEdit || savedImageMetadata?.generationType === "edit");
            let retryReferenceImages: ReferenceImage[] | null;
            if (selectedImageHistory) {
                retryReferenceImages = resolveImageGenerationReferences(selectedImageHistory.references);
            } else if (context?.referenceImages.length) {
                // Live links are the default source for smart-node retries, same as a new run.
                retryReferenceImages = context.referenceImages;
            } else {
                const savedReferences = hasSavedImageMetadata && savedImageMetadata
                    ? await resolveMetadataReferences(savedImageMetadata)
                    : null;
                retryReferenceImages = savedReferences?.length ? savedReferences : sourceNodeReferenceImages(sourceNode);
            }
            if (useReferenceImages && !retryReferenceImages?.length) {
                message.error(t("canvas.projectPage.referenceMissing"));
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === node.id
                            ? {
                                  ...item,
                                  metadata: {
                                      ...item.metadata,
                                      status: item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                      errorDetails: item.metadata?.content ? undefined : t("canvas.projectPage.referenceMissing"),
                                      images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails: t("canvas.projectPage.referenceMissing") } : image)),
                                  },
                              }
                            : item,
                    ),
                );
                return;
            }
            const retryImages = retryReferenceImages || [];
            // 客户端预生成 taskId 只交给 Backend 调度任务；直连请求刷新后无法续跑。
            const retryClientTaskId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const retryUseVideoDispatcher = node.type === CanvasNodeType.Video || (node.type === CanvasNodeType.Config && smartMode === "video");
            const retryUseTextDispatcher = node.type === CanvasNodeType.Text || (node.type === CanvasNodeType.Config && smartMode === "text");
            const retryUseAudioDispatcher = node.type === CanvasNodeType.Audio || (node.type === CanvasNodeType.Config && smartMode === "audio");

            if (!retryUseCanvasDispatcher && !retryUseVideoDispatcher && !retryUseTextDispatcher && !retryUseAudioDispatcher) return;
            const retryVideos = context?.referenceVideos || [];
            if (retryUseVideoDispatcher && generationConfig.model === VIDEO_CONCAT_MODEL && retryVideos.length < 2) {
                message.error("视频拼接至少需要连接两个视频");
                return;
            }

            setRunningNodeId(node.id);
            const controller = startGenerationRequest(node.id, sourceNode.id, node.id);
            try {
                if (!projectFlushed || !retryUseCanvasDispatcher) await flushCanvasProjectBeforeGeneration(projectId);
                if (retryUseCanvasDispatcher) {
                    const targetImageId = imageId || node.metadata?.primaryImageId || node.metadata?.images?.[0]?.id;
                    const size = resolveComfyImageSize(generationConfig.size);
                    await runCanvasImageTask(
                        {
                            mode: "image",
                            ...(savedImageMetadata?.maskEdit ? { maskEdit: true } : {}),
                            model: generationConfig.model,
                            prompt,
                            references: retryImages,
                            ...size,
                            size: `${size.width}x${size.height}`,
                            quality: generationConfig.quality,
                            count: 1,
                            ...(targetImageId ? { imageIds: [targetImageId] } : {}),
                            runTarget: sourceNode.metadata?.imageRunTarget,
                            params: savedImageMetadata?.comfyParams ?? sourceNode.metadata?.comfyParams,
                            clientTaskId: retryClientTaskId,
                            projectId,
                            nodeId: node.id,
                            sourceNodeId: sourceNode.id,
                        },
                        controller.signal,
                    );
                } else if (retryUseVideoDispatcher) {
                    await runCanvasVideoTask(
                        {
                            mode: "video",
                            model: generationConfig.model,
                            prompt,
                            references: retryImages,
                            videoReferences: retryVideos.map((item) => ({ id: item.id, name: item.name, url: item.url, storageKey: item.storageKey, mimeType: item.type })),
                            size: generationConfig.size,
                            seconds: generationConfig.videoSeconds,
                            resolution: generationConfig.vquality,
                            params: sourceNode.metadata?.comfyParams,
                            clientTaskId: retryClientTaskId,
                            projectId,
                            nodeId: node.id,
                            sourceNodeId: sourceNode.id,
                        },
                        controller.signal,
                    );
                } else if (retryUseTextDispatcher) {
                    await runCanvasTextTask(
                        {
                            mode: "text",
                            model: generationConfig.model,
                            prompt,
                            count: getGenerationCount(String(sourceNode.metadata?.textCount || 1)),
                            references: retryImages,
                            params: { systemPrompt: generationConfig.systemPrompt, reasoningEffort: generationConfig.reasoningEffort, targetTextNodeId: node.id },
                            clientTaskId: retryClientTaskId,
                            projectId,
                            nodeId: sourceNode.id,
                            sourceNodeId: sourceNode.id,
                            resultPolicy: "replace-active",
                        },
                        controller.signal,
                    );
                } else {
                    await runCanvasAudioTask(
                        {
                            mode: "audio",
                            model: generationConfig.model,
                            prompt,
                            audioReferences: (context?.referenceAudios || []).map((item) => ({ id: item.id, name: item.name, url: item.url, storageKey: item.storageKey, mimeType: item.type })),
                            params: { voice: generationConfig.audioVoice, format: generationConfig.audioFormat, speed: generationConfig.audioSpeed, instructions: generationConfig.audioInstructions },
                            clientTaskId: retryClientTaskId,
                            projectId,
                            nodeId: node.id,
                            sourceNodeId: sourceNode.id,
                        },
                        controller.signal,
                    );
                }
            } catch (error) {
                if (!isGenerationCanceled(error)) message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
            } finally {
                finishGenerationRequest(node.id, controller);
                setRunningNodeId(null);
            }
        },
        [connectionsRef, effectiveConfig, finishGenerationRequest, isAiConfigReady, isGenerating, message,
            nodesRef, openConfigDialog, projectId, setNodes, setRunningNodeId, startGenerationRequest, t],
    );
}

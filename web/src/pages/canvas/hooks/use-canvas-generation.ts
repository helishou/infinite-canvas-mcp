import { useCallback, useEffect, useRef, type RefObject } from "react";
import { productionImageInput } from "@basketikun/canvas-agent/reference-contract";
import { useTranslation } from "react-i18next";
import { useConfigStore, type useEffectiveConfig, VIDEO_CONCAT_MODEL } from "@/stores/use-config-store";
import { resolveComfyImageSize } from "@/services/api/comfyui";
import { runCanvasImageTask } from "@/services/api/canvas-image";
import { runCanvasVideoTask } from "@/services/api/canvas-video";
import { runCanvasAudioTask } from "@/services/api/canvas-audio";
import { runCanvasTextTask } from "@/services/api/canvas-text-task";
import { isEntityAssetNode } from "@/lib/canvas/canvas-image-renderability";
import { App } from "antd";
import { buildNodeGenerationContext, hydrateNodeGenerationContext, recordLoopGenerationOutput, type CanvasLoopRuntimeContext } from "@/components/canvas/canvas-node-generation";
import { loopForGenerationCommand, singleLoopOutputBinding } from "@/lib/canvas/canvas-loop-execution";
import type { CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import { flushCanvasProjectBeforeGeneration, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import type { useCanvasDocument } from "@/pages/canvas/hooks/use-canvas-document";
import { buildGenerationConfig, getGenerationCount, isGenerationCanceled, resolveImageGenerationReferences } from "@/lib/canvas/canvas-generation-helpers";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { NODE_STATUS_IDLE } from "@/lib/canvas/canvas-node-status";
import { useCanvasGenerationLoop } from "./use-canvas-generation-loop";
import { useCanvasGenerationRequests } from "./use-canvas-generation-requests";
import { useCanvasGenerationRetry } from "./use-canvas-generation-retry";

function linkLoopAbort(signal: AbortSignal | undefined, controller: AbortController) {
    if (!signal) return () => undefined;
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) controller.abort();
    return () => signal.removeEventListener("abort", abort);
}

/** Preserve the document's single edit history; async callbacks read the last committed graph. */
export type GenerationGraph = {
    projectId: string;
    nodesRef: RefObject<CanvasNodeData[]>;
    connectionsRef: RefObject<CanvasConnection[]>;
    setNodes: ReturnType<typeof useCanvasDocument>["setNodes"];
    effectiveConfig: ReturnType<typeof useEffectiveConfig>;
};
type GenerationOptions = GenerationGraph & {
    setSelectedNodeIds: (ids: Set<string>) => void;
    setSelectedConnectionId: (id: string | null) => void;
    setDialogNodeId: (id: string | null) => void;
};

export function useCanvasGeneration(options: GenerationOptions) {
    const { projectId, nodesRef, connectionsRef, setNodes, effectiveConfig, setSelectedNodeIds, setSelectedConnectionId, setDialogNodeId } = options;
    const { message } = App.useApp();
    const { t } = useTranslation();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const updateProject = useCanvasStore((state) => state.updateProject);
    const generateNodeRef = useRef<((nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, loopContext?: CanvasLoopRuntimeContext) => Promise<void>) | null>(null);
    const requests = useCanvasGenerationRequests(options);
    const { setRunningNodeId, startGenerationRequest, finishGenerationRequest, isGenerating, isGeneratingFrom } = requests;
    const handleRetryNode = useCanvasGenerationRetry(options, requests);

    const handleGenerateNode = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, loopContext?: CanvasLoopRuntimeContext) => {
            // 同一源节点已有生成请求时，重复点击/重复事件只复用当前请求，
            // 不再新建结果节点，也不向 Backend 再提交一次模型任务。
            const requestKey = loopContext ? `${nodeId}:loop:${loopContext.nodeId}:${loopContext.index}` : nodeId;
            if (isGenerating(requestKey) || (!loopContext && isGeneratingFrom(nodeId))) {
                if (loopContext) throw new Error("下游节点已有生成任务，循环无法继续");
                return;
            }
            const loopOwner = loopContext?.nodeId ? loopContext.initialNodes?.get(loopContext.nodeId) || nodesRef.current.find((node) => node.id === loopContext.nodeId) : undefined;
            const storedSourceNode = nodesRef.current.find((node) => node.id === nodeId);
            const sourceNode = storedSourceNode || (loopContext?.loopOutput && loopOwner ? {
                ...loopOwner,
                id: nodeId,
                type: CanvasNodeType.Config,
                title: `第 ${loopContext.loopOutput.slotIndex + 1} 轮`,
                metadata: { ...loopOwner.metadata, smart: true, generationMode: mode, loopOutputSlot: true, loopSourceId: loopContext.nodeId,
                    loopOutputGroupId: loopContext.loopOutput.outputGroupId, loopSlotIndex: loopContext.loopOutput.slotIndex },
            } : undefined);
            if (sourceNode?.metadata?.sharedAssetHistoricalAlias) {
                const detail=t("productionCanvas.historicalSharedReference");
                if(loopContext)throw new Error(detail);
                message.error(detail);
                return;
            }
            const generationNodes = loopContext?.initialNodes && sourceNode
                ? [...loopContext.initialNodes.values()].filter((node) => node.id !== nodeId).concat({
                    ...sourceNode, type: CanvasNodeType.Config,
                    metadata: { ...sourceNode.metadata, smart: true, generationMode: mode },
                })
                : storedSourceNode || !sourceNode ? nodesRef.current : [...nodesRef.current, sourceNode];
            if (loopContext && !sourceNode) throw new Error("循环下游节点已不存在");
            const initialNode = loopContext?.initialNodes?.get(nodeId) || sourceNode;
            const loopNode = loopOwner;
            const configSource = loopContext?.loopOutput ? loopNode || sourceNode : sourceNode;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, configSource, mode), ...(loopContext ? { count: "1" } : {}) };
            if (generationConfig.model !== VIDEO_CONCAT_MODEL && !isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                if (loopContext) throw new Error("下游节点的模型配置不可用");
                return;
            }

            // useBuiltinPanel.writeBackToSelf reuses built-in generation while writing the result back to the plugin node.
            // Image mode currently supports display-only nodes such as panoramas, with a useBuiltinPanel.promptPrefix.
            const builtinPanel = sourceNode ? getNodeDefinition(sourceNode.type)?.useBuiltinPanel : undefined;
            if (sourceNode && builtinPanel?.writeBackToSelf && builtinPanel.mode === "image") {
                const scene = prompt.trim();
                if (!scene) {
                    if (loopContext) throw new Error("下游节点缺少提示词");
                    return;
                }
                if (!loopContext) setRunningNodeId(nodeId);
                const controller = startGenerationRequest(requestKey, nodeId, nodeId);
                const unlinkLoopAbort = linkLoopAbort(loopContext?.signal, controller);
                const nextNodes = nodesRef.current.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt: scene, status: NODE_STATUS_IDLE, errorDetails: undefined } } : node));
                nodesRef.current = nextNodes;
                setNodes(nextNodes);
                updateProject(projectId, { nodes: nextNodes });
                try {
                    const fullPrompt = (builtinPanel.promptPrefix || "") + scene;
                    const context = await hydrateNodeGenerationContext(buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, fullPrompt, undefined, loopContext), { preserveStorageKeys: true });
                    const refs = context.referenceImages;
                    await flushCanvasProjectBeforeGeneration(projectId);
                    const size = resolveComfyImageSize(generationConfig.size);
                    const task = await runCanvasImageTask(
                        {
                            mode: "image",
                            model: generationConfig.model,
                            prompt: context.prompt,
                            references: refs,
                            ...(context.loopInputImages.length ? { loopInputImages: context.loopInputImages } : {}),
                            ...size,
                            size: `${size.width}x${size.height}`,
                            quality: generationConfig.quality,
                            count: 1,
                            params: { ...(sourceNode.metadata?.comfyParams || {}), writeBackToTarget: true },
                            clientTaskId: crypto.randomUUID(),
                            projectId,
                            nodeId,
                            sourceNodeId: nodeId,
                        },
                        controller.signal,
                    );
                    recordLoopGenerationOutput(loopContext, sourceNode, "image", task);
                    setDialogNodeId(null);
                } catch (error) {
                    if (loopContext) throw error;
                    if (!isGenerationCanceled(error)) {
                        const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                        message.error(errorDetails);
                    }
                } finally {
                    unlinkLoopAbort();
                    finishGenerationRequest(requestKey, controller);
                }
                return;
            }

            if (!loopContext) setRunningNodeId(nodeId);
            const runController = startGenerationRequest(requestKey, nodeId, nodeId);
            const unlinkLoopAbort = linkLoopAbort(loopContext?.signal, runController);
            try {
                const outputBinding = loopContext?.loopOutput || singleLoopOutputBinding(sourceNode, nodesRef.current);
                const sourceTextContent = initialNode?.type === CanvasNodeType.Text ? initialNode.metadata?.content?.trim() || "" : "";
                const editingTextNode = !loopContext && mode === "text" && Boolean(sourceTextContent);
                const rawGenerationContext = buildNodeGenerationContext(nodeId, generationNodes, loopContext?.initialConnections || connectionsRef.current,
                    editingTextNode ? t("canvas.projectPage.editTextPrompt", { source: sourceTextContent, prompt }) : prompt, undefined, loopContext);
                const activeImageHistory = !loopContext && mode === "image" && sourceNode?.type === CanvasNodeType.Config && sourceNode.metadata?.smart && sourceNode.metadata.activeImageHistoryExplicit === true && sourceNode.metadata.activeImageHistoryId
                    ? sourceNode.metadata.images?.find((image) => image.id === sourceNode.metadata?.activeImageHistoryId)?.generationSnapshot
                    : undefined;
                const generationContext = activeImageHistory ? rawGenerationContext : await hydrateNodeGenerationContext(rawGenerationContext, { preserveStorageKeys: mode === "image" });
                // Generate uses today’s editor text and its explicit inputs. Frozen request text belongs to Retry.
                const effectivePrompt = generationContext.prompt;
                if (runController.signal.aborted) return;
                if (!effectivePrompt.trim() && (mode === "text" || mode === "audio")) {
                    if (loopContext) throw new Error("下游节点缺少提示词");
                    return;
                }
                if (mode === "image") {
                    if (loopContext?.loopOutput && generationContext.referenceVideos.length) throw new Error(t("canvas.loopNode.videoToImageUnsupported"));
                    const count = getGenerationCount(generationConfig.count);
                    const isImageNode = initialNode?.type === CanvasNodeType.Image;
                    const sourceReference =
                        isImageNode && !loopContext && initialNode?.metadata?.content && !productionImageInput(initialNode)
                            ? [{ id: initialNode.id, name: `${initialNode.title || initialNode.id}.png`, type: initialNode.metadata.mimeType || "image/png", dataUrl: initialNode.metadata.storageKey ? "" : initialNode.metadata.content, storageKey: initialNode.metadata.storageKey }]
                            : [];
                    const referenceImages = activeImageHistory
                        ? resolveImageGenerationReferences(activeImageHistory.references)
                        : [...new Map([...sourceReference, ...generationContext.referenceImages].map((image) => [image.id, image])).values()];
                    // 工作流路由、场景默认参数和渠道凭据由 Backend 统一解析；前端只提交节点手填参数。
                    const comfyParams = configSource?.metadata?.comfyParams;
                    // 稳定请求 ID 同时决定 Backend 创建的结果节点 ID；网页不再自行创建占位节点。
                    const clientTaskId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
                    await flushCanvasProjectBeforeGeneration(projectId);
                    if (!loopContext) {
                        setSelectedNodeIds(new Set([nodeId]));
                        setSelectedConnectionId(null);
                        setDialogNodeId(nodeId);
                    }
                    const size = resolveComfyImageSize(generationConfig.size);
                    const task = await runCanvasImageTask(
                        {
                            mode: "image",
                            ...(configSource?.metadata?.maskEdit ? { maskEdit: true } : {}),
                            model: generationConfig.model,
                            prompt: effectivePrompt,
                            references: referenceImages,
                            ...(generationContext.loopInputImages.length ? { loopInputImages: generationContext.loopInputImages } : {}),
                            ...size,
                            size: `${size.width}x${size.height}`,
                            quality: generationConfig.quality,
                            count: loopContext || outputBinding ? 1 : count,
                            ...(outputBinding ? { loopOutput: outputBinding } : {}),
                            runTarget: configSource?.metadata?.imageRunTarget,
                            // 角色/场景/道具是实体资产节点：生成结果直接回写本节点的权威图字段
                            // （characterImages[选中造型] / sceneImage / propImage），不新建结果节点。
                            params: isEntityAssetNode(sourceNode) ? { ...(comfyParams || {}), writeBackToTarget: true } : comfyParams,
                            ...(sourceNode?.type === CanvasNodeType.Config && sourceNode.metadata?.smart ? {
                                historySnapshot: { prompt, size: generationConfig.size, background: generationConfig.background, maskEdit: configSource?.metadata?.maskEdit },
                            } : {}),
                            clientTaskId,
                            projectId,
                            nodeId,
                            sourceNodeId: nodeId,
                        },
                        runController.signal,
                    );
                    if (sourceNode) recordLoopGenerationOutput(loopContext, sourceNode, "image", task);
                    return;
                }

                if (mode === "video") {
                    if (generationConfig.model === VIDEO_CONCAT_MODEL && generationContext.referenceVideos.length < 2) {
                        throw new Error("视频拼接至少需要连接两个视频");
                    }
                    // 首次生成、结果节点创建与重试统一由 Backend；自定义脚本再由唯一浏览器认领执行。
                    const clientTaskId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : undefined;
                    await flushCanvasProjectBeforeGeneration(projectId);
                    const task = await runCanvasVideoTask(
                        {
                            mode: "video",
                            model: generationConfig.model,
                            prompt: effectivePrompt,
                            references: generationContext.referenceImages,
                            videoReferences: generationContext.referenceVideos.map((item) => ({ id: item.id, name: item.name, url: item.url, storageKey: item.storageKey, mimeType: item.type })),
                            ...(outputBinding ? { loopOutput: outputBinding } : {}),
                            size: generationConfig.size,
                            seconds: generationConfig.videoSeconds,
                            resolution: generationConfig.vquality,
                            runTarget: configSource?.metadata?.videoRunTarget,
                            params: configSource?.metadata?.comfyParams,
                            clientTaskId,
                            projectId,
                            nodeId,
                            sourceNodeId: nodeId,
                        },
                        runController.signal,
                    );
                    if (sourceNode) recordLoopGenerationOutput(loopContext, sourceNode, "video", task);
                    return;
                }

                if (mode === "audio") {
                    const clientTaskId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : undefined;
                    await flushCanvasProjectBeforeGeneration(projectId);
                    const task = await runCanvasAudioTask(
                        {
                            mode: "audio",
                            model: generationConfig.model,
                            prompt: effectivePrompt,
                            audioReferences: generationContext.referenceAudios.map((item) => ({ id: item.id, name: item.name, url: item.url, storageKey: item.storageKey, mimeType: item.type })),
                            ...(outputBinding ? { loopOutput: outputBinding } : {}),
                            params: { voice: generationConfig.audioVoice, format: generationConfig.audioFormat, speed: generationConfig.audioSpeed, instructions: generationConfig.audioInstructions },
                            clientTaskId,
                            projectId,
                            nodeId,
                            sourceNodeId: nodeId,
                        },
                        runController.signal,
                    );
                    if (sourceNode) recordLoopGenerationOutput(loopContext, sourceNode, "audio", task);
                    return;
                }

                if (mode === "text") {
                    await flushCanvasProjectBeforeGeneration(projectId);
                    const task = await runCanvasTextTask(
                        {
                            mode: "text",
                            model: generationConfig.model,
                            prompt: effectivePrompt,
                            count: loopContext || outputBinding ? 1 : getGenerationCount(String(sourceNode?.metadata?.textCount || 1)),
                            references: generationContext.referenceImages,
                            ...(outputBinding ? { loopOutput: outputBinding } : {}),
                            params: { systemPrompt: generationConfig.systemPrompt, reasoningEffort: generationConfig.reasoningEffort, ...(sourceNode?.type === CanvasNodeType.Config && sourceNode.metadata?.smart ? { targetTextNodeId: nodeId } : {}) },
                            projectId,
                            nodeId,
                            sourceNodeId: nodeId,
                            resultPolicy: "replace-active",
                            clientTaskId: typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : undefined,
                        },
                        runController.signal,
                    );
                    if (sourceNode) recordLoopGenerationOutput(loopContext, sourceNode, "text", task);
                    return;
                }
            } catch (error) {
                if (loopContext) throw error;
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
            } finally {
                unlinkLoopAbort();
                finishGenerationRequest(requestKey, runController);
                if (!loopContext) setRunningNodeId(null);
            }
        },
        [connectionsRef, effectiveConfig, finishGenerationRequest, isAiConfigReady, isGenerating, isGeneratingFrom, message,
            nodesRef, openConfigDialog, projectId, setDialogNodeId, setNodes, setRunningNodeId, setSelectedConnectionId,
            setSelectedNodeIds, startGenerationRequest, t, updateProject],
    );

    const loop = useCanvasGenerationLoop(options, handleGenerateNode);
    const { runLoop } = loop;
    const runNodeOrLoop = useCallback(async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => {
        const loop = loopForGenerationCommand(nodeId, nodesRef.current, connectionsRef.current);
        if (loop) return runLoop(loop.id);
        return handleGenerateNode(nodeId, mode, prompt);
    }, [connectionsRef, handleGenerateNode, nodesRef, runLoop]);
    useEffect(() => {
        generateNodeRef.current = runNodeOrLoop;
    }, [runNodeOrLoop]);

    return { ...requests, ...loop, runNodeOrLoop, generateNodeRef, handleRetryNode };
}

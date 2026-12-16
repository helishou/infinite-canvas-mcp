import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { resolveModelChannel, resolveModelWorkflow } from "@/stores/use-config-store";
import { fetchWorkflowDetail, isWorkflowImageField } from "@/services/api/workflows";
import { prepareCanvasLoop, request } from "@/services/backend-api";
import { App } from "antd";
import { buildLoopRunInputPlan, buildLoopSourceInputs, buildNodeGenerationContext, type CanvasLoopRuntimeContext, type NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import { loopInputIssue, resolveLoopInputPlan, runLoopGenerationRounds } from "@/lib/canvas/canvas-loop-execution";
import type { CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import { flushCanvasProjectBeforeGeneration, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import type { CanvasGraphIndex } from "@/lib/canvas/canvas-resource-references";
import { buildGenerationConfig, isGenerationCanceled } from "@/lib/canvas/canvas-generation-helpers";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import type { GenerationGraph } from "./use-canvas-generation";

export function loopImageInputCount(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], graph: CanvasGraphIndex) {
    const target = graph.nodeById.get(nodeId);
    const loop = target?.type === CanvasNodeType.Loop ? target : graph.incomingByNodeId.get(nodeId)?.find((source) => source.type === CanvasNodeType.Loop);
    if (!loop) return 0;
    const inputs = buildLoopSourceInputs(loop.id, nodes, connections, graph);
    const countSlots = (type: NodeGenerationInput["type"]) => new Set(inputs.filter((input) => input.type === type).map((input) => input.nodeId)).size;
    const plan = resolveLoopInputPlan(loop.metadata || {}, countSlots("image"), countSlots("video"), countSlots("audio"), countSlots("text"));
    return plan.mediaKind === "image" ? Math.min(plan.batchSize, Math.max(0, plan.sourceCount - plan.start + 1)) : 0;
}

type GenerateRound = (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, loop: CanvasLoopRuntimeContext) => Promise<void>;

export function useCanvasGenerationLoop(
    { projectId, nodesRef, connectionsRef, effectiveConfig }: Omit<GenerationGraph, "setNodes">,
    handleGenerateNode: GenerateRound,
) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [runningLoopId, setRunningLoopId] = useState<string | null>(null);
    const [loopProgress, setLoopProgress] = useState<{ current: number; total: number } | undefined>();
    const loopAbortRef = useRef<AbortController | null>(null);
    const loopPreparingRef = useRef(false);

    const runLoop = useCallback(
        async (loopNodeId: string) => {
            if (loopAbortRef.current || loopPreparingRef.current) return;
            loopPreparingRef.current = true;
            try {
                await flushCanvasProjectBeforeGeneration(projectId);
                const savedProject = useCanvasStore.getState().projects.find(project => project.id === projectId);
                if (!savedProject) return;
                nodesRef.current = savedProject.nodes;
                connectionsRef.current = savedProject.connections;
                const loopNode = nodesRef.current.find(node => node.id === loopNodeId);
                if (loopNode?.type !== CanvasNodeType.Loop) return;
                const metadata = loopNode.metadata || {};
                const mode = metadata.generationMode || "image";
                const inputs = buildLoopSourceInputs(loopNodeId, nodesRef.current, connectionsRef.current)
                    .flatMap(input => input.type === "group" ? input.children : [input]);
                const plan = buildLoopRunInputPlan(loopNodeId, nodesRef.current, connectionsRef.current);
                const issue = loopInputIssue(metadata, mode, inputs, plan);
                if (issue) {
                    message.warning(t(issue));
                    return;
                }

                const total = plan.rounds;
                const runId = crypto.randomUUID();
                const prompt = metadata.composerContent ?? metadata.prompt ?? "";
                const model = buildGenerationConfig(effectiveConfig, loopNode, mode).model;
                const hasComfy = resolveModelChannel(effectiveConfig, model).kind === "comfyui";
                if (mode === "image" && hasComfy) {
                    const baseContext = { index: 0, total, nodeId: loopNodeId };
                    const context = buildNodeGenerationContext(loopNodeId, nodesRef.current, connectionsRef.current, prompt, undefined, baseContext);
                    const requiredImages = context.referenceImages.length + context.loopInputImages.length;
                    const workflowName = resolveModelWorkflow(effectiveConfig, model, requiredImages);
                    if (workflowName) {
                        const detail = await fetchWorkflowDetail(workflowName);
                        const availableImages = (detail.config?.fields || []).filter((field) => isWorkflowImageField(field, detail.workflow)).length;
                        if (requiredImages > availableImages) {
                            message.error(`工作流「${workflowName}」只有 ${availableImages} 个图片输入槽，本轮需要 ${requiredImages} 张；请配置支持当前参考数量的工作流`);
                            return;
                        }
                    }
                }

                const controller = new AbortController();
                const initialNodes = new Map(nodesRef.current.map(node => [node.id, node]));
                const initialConnections = [...connectionsRef.current];
                loopAbortRef.current = controller;
                setRunningLoopId(loopNodeId);
                setLoopProgress({ current: 0, total });
                const prepared = await prepareCanvasLoop({ projectId, loopNodeId, runId, mode, totalRounds: total, roundInputNodeIds: plan.roundInputNodeIds });
                const parallelRounds = metadata.loopMode === "parallel" && total > 1;
                const configuredInstances = parallelRounds && hasComfy
                    ? await request<{ instances: string[] }>("GET", "/api/comfyui/instances", undefined, { signal: controller.signal }).then((response) => response.instances.filter((value) => value.trim()).length).catch(() => 1)
                    : 6;
                const parallelLimit = parallelRounds ? Math.min(6, Math.max(1, configuredInstances)) : 1;
                let completed = 0;
                const runRound = async (index: number) => {
                    controller.signal.throwIfAborted();
                    const roundIndex = plan.start + index * plan.batchSize;
                    const slotNodeId = prepared.slotNodeIds[index];
                    if (!slotNodeId) throw new Error(`循环结果槽缺失：第 ${index + 1} 轮`);
                    const loopContext: CanvasLoopRuntimeContext = {
                        index, total, nodeId: loopNodeId, signal: controller.signal, initialNodes, initialConnections,
                        loopOutput: { loopNodeId, roundIndex, slotIndex: index, totalRounds: total, slotNodeId, outputGroupId: prepared.outputGroupId },
                    };
                    await handleGenerateNode(slotNodeId, mode, prompt, loopContext);
                    completed += 1;
                    setLoopProgress({ current: completed, total });
                };
                await runLoopGenerationRounds(total, parallelLimit, controller, runRound);
            } catch (error) {
                if (!isGenerationCanceled(error)) message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
            } finally {
                loopPreparingRef.current = false;
                loopAbortRef.current = null;
                setRunningLoopId(null);
                setLoopProgress(undefined);
            }
        },
        [connectionsRef, effectiveConfig, handleGenerateNode, message, nodesRef, projectId, t],
    );

    const stopLoop = useCallback(() => {
        loopAbortRef.current?.abort();
    }, []);

    return { runLoop, stopLoop, runningLoopId, loopProgress };
}

import crypto from "node:crypto";
import { inputHash } from '../drama/canvas-inputs.js';

import type { CanvasGenerationCommand, CanvasLoopPrepare } from "@basketikun/canvas-agent/generation-contract";
import type { CanvasProject, RuntimeTask } from "../db.js";
import type { BackendEventBus } from "../events.js";
import { CanvasImageDispatcher, type CanvasImageGenerationInput } from "./image-dispatcher.js";
import type { BackendDatabase } from "../db.js";
import { resolveProjectArtProfile } from "../drama/art-style.js";
import { withArtStyle } from "@basketikun/canvas-agent/drama/art-style";
import { resolveCanvasExecutor } from "./executor-registry.js";
import {
    isMaskOverlayNode,
    resolveCanvasImageReferences,
    resolveCanvasImageReferencesByIds,
    resolveCanvasSceneNodes,
} from "./image-references.js";
import { resolveCanvasVideoReferences, resolveCanvasVideoReferencesByIds } from "./video-references.js";
import { prepareCanvasLoopRun } from "./generation-target.js";
import { appendScenePalettePrompt, sceneNodesByIds } from "./scene-generation-context.js";
import { CanvasTextDispatcher, type CanvasTextGenerationInput } from "./text-dispatcher.js";
import { CanvasVideoDispatcher } from "./video-dispatcher.js";
import { CanvasAudioDispatcher } from "./audio-dispatcher.js";
import { CanvasBrowserScriptDispatcher } from "./browser-script-dispatcher.js";
import { decodeChannelModel, modelOptionName, resolveModelScript } from "./model-workflow.js";
import type { Stores } from "../stores/types.js";
import { productionImageInput } from "@basketikun/canvas-agent/reference-contract";

/**
 * 画布生成唯一编排入口。
 *
 * 路由层只负责 HTTP，MCP/插件只负责构造 command，具体执行器和任务生命周期
 * 在这里收口。新增能力应注册到 executor-registry 并在本服务增加一次执行器
 * 适配，不再给每个入口各写一套分支。
 */
import { CanvasH3Runner } from "./h3-runner.js";
import type { H3DraftSnapshot } from "./h3-clip-inputs.js";
import { workflowRevisionChanged, type WorkflowRevisionPins } from "./workflow-revision-pin.js";

type H3BatchTarget = { nodeId: string; segmentId: string };

function assertH3BatchTargets(command: CanvasGenerationCommand, project: CanvasProject | null | undefined, targets: readonly H3BatchTarget[]) {
    const key = (nodeId: string, segmentId: string) => JSON.stringify([nodeId, segmentId]);
    const wanted = new Set(targets.map(target => key(target.nodeId, target.segmentId)));
    const nodes = new Set(command.nodeIds);
    const clips = new Set(command.segmentIds);
    const found = new Set<string>();
    for (const node of (project?.nodes || []) as Array<Record<string, any>>) {
        const nodeId = String(node.id || "");
        if (!nodes.has(nodeId) || !String(node.type || "").includes("minimax")) continue;
        const segments = Array.isArray(node.metadata?.segments) ? node.metadata.segments : [];
        for (const segment of segments) {
            const segmentId = String(segment?.id || "");
            if (!clips.has(segmentId)) continue;
            const pair = key(nodeId, segmentId);
            if (!wanted.has(pair) || found.has(pair)) {
                throw Object.assign(new Error("不同 Clip 的身份重复，无法精确批量提交。请按节点分别提交"), { code: "H3_BATCH_SCOPE_MISMATCH" });
            }
            found.add(pair);
        }
    }
    if (found.size !== wanted.size) {
        throw Object.assign(new Error("所选 Clip 已不再存在或已改变归属，请刷新画布再提交"), { code: "H3_BATCH_SCOPE_MISMATCH" });
    }
}

export class CanvasGenerationService {
    private productionObserver?: {
        prepare(command: CanvasGenerationCommand): { command: CanvasGenerationCommand; context?: unknown; executionProject?: CanvasProject; executionDefaults?: Record<string, unknown> };
        submitted(taskId: string, context: unknown): void;
    };
    observeProduction(observer: NonNullable<CanvasGenerationService["productionObserver"]>) { this.productionObserver = observer; }
    constructor(
        private readonly image: CanvasImageDispatcher,
        private readonly stores: Stores,
        private readonly events: BackendEventBus,
        private readonly text?: CanvasTextDispatcher,
        private readonly video?: CanvasVideoDispatcher,
        /** H3 节点执行器：只剩「自选视频模型」分支（引擎 H3 展开流）。 */
        private readonly h3?: CanvasH3Runner,
        private readonly audio?: CanvasAudioDispatcher,
        private readonly browserScript?: CanvasBrowserScriptDispatcher,
        /** 剧目级设置（画风）解析用；未注入时按无画风处理，行为与旧版一致。 */
        private readonly db?: BackendDatabase,
    ) {}

    async start(command: CanvasGenerationCommand, options?: { productionManaged?: boolean; executionProject?: CanvasProject; executionDefaults?: Record<string, unknown>; h3BatchTargets?: readonly H3BatchTarget[];
        /** Verified internally by the episode scheduler, never read from the public command. */
        expectedWorkflowRevisions?: WorkflowRevisionPins; workflowProductionTargets?: Readonly<Record<string, string>> }) {
        const key = command.idempotencyKey || command.clientTaskId;
        const expectedWorkflowRevisions = options?.expectedWorkflowRevisions;
        if (expectedWorkflowRevisions && (command.operation !== "h3-run" || !key || !command.nodeId || !command.segmentIds?.length)) {
            throw new Error("固定工作流只能提交到有明确 Clip 范围和幂等键的 H3 任务");
        }
        const callerHash = inputHash(expectedWorkflowRevisions ? { command, expectedWorkflowRevisions } : command);
        const existing = key ? this.stores.tasks.get(key) : null;
        if (existing?.input.params && (existing.input.params as Record<string, unknown>).canvasCallerHash) {
            if ((existing.input.params as Record<string, unknown>).canvasCallerHash !== callerHash) throw new Error("幂等键已用于不同生成请求");
            const context = (existing.input.params as Record<string, unknown>).canvasProductionTarget;
            if (context) this.productionObserver?.submitted(existing.id, context);
            return { task: existing, taskId: existing.id, executor: 'canvas' };
        }
        if (expectedWorkflowRevisions && options?.workflowProductionTargets) {
            const project = command.projectId ? this.stores.projects.get(command.projectId) : null;
            const node = (project?.nodes as Array<Record<string, unknown>> | undefined)?.find(item => item.id === command.nodeId);
            const segments = recordOf(node?.metadata).segments;
            const clips = Array.isArray(segments) ? segments.map(recordOf) : [];
            for (const [clipId, targetId] of Object.entries(options.workflowProductionTargets)) {
                const matches = clips.filter(clip => clip.id === clipId);
                if (matches.length !== 1 || recordOf(matches[0].productionClipProjection).targetId !== targetId) {
                    throw workflowRevisionChanged("固定版本的 Clip 已改变制作段归属");
                }
            }
        }
        const prepared = options?.productionManaged ? { command } : this.productionObserver?.prepare(command) || { command };
        if (prepared.context || prepared.command.params?.canvasInputHash || options?.executionProject || (key && prepared.command.mode === "audio")) {
            prepared.command = { ...prepared.command, params: { ...prepared.command.params, canvasCallerHash: callerHash, canvasProductionTarget: prepared.context || null } };
        }
        if (prepared.command.mode === "image" && prepared.command.projectId && prepared.command.nodeId && !prepared.command.loopOutput) {
            const active = this.stores.tasks.list({ projectId: prepared.command.projectId, nodeIds: [prepared.command.nodeId] }).find(task => ["queued", "running", "awaiting_confirmation"].includes(task.status) && (task.kind === "canvas-image" || task.input.mode === "image") && (!prepared.command.imageIds?.length || !(task.input.imageIds as string[] | undefined)?.length || prepared.command.imageIds.some(id => (task.input.imageIds as string[]).includes(id))));
            if (active) throw Object.assign(new Error(`图片目标正在由任务 ${active.id} 生成，请使用原任务入口`), { code: "TARGET_OCCUPIED", taskId: active.id });
        }
        // Only the backend can supply a snapshot. Never trust a command flag to select its draft.
        const source = options?.executionProject ? options : prepared;
        const frozen = source.executionProject ? { project: source.executionProject, defaults: source.executionDefaults ?? {} } : undefined;
        const result = (await this.dispatch(prepared.command, frozen, options?.h3BatchTargets, expectedWorkflowRevisions)) as { task?: { id: string }; taskId?: string } | undefined;
        if (!result) throw new Error("画布生成没有返回任务");
        const taskId = result.taskId ?? result.task?.id;
        if (!taskId) throw new Error("画布生成没有返回任务 ID");
        if (prepared.context) this.productionObserver?.submitted(taskId, prepared.context);
        return { ...result, taskId };
    }

    private async dispatch(command: CanvasGenerationCommand, frozen?: H3DraftSnapshot, h3BatchTargets?: readonly H3BatchTarget[], expectedWorkflowRevisions?: WorkflowRevisionPins) {
        const project = command.projectId ? this.stores.projects?.get?.(command.projectId) : undefined;
        const node = (project?.nodes as Array<Record<string, any>> || []).find(item => item.id === command.nodeId);
        if (node?.metadata?.sharedAssetOrigin && command.params?.writeBackToTarget) throw new Error("共享引用不能原位生成，请到源资产画布编辑");
        const operation = command.operation || "generate";
        if (command.inputBasis === "published" && operation === "h3-run" && command.projectId) {
            const requirements = this.stores.projects?.getH3ProductionRequirements?.(command.projectId);
            const ids = command.nodeIds || (command.nodeId ? [command.nodeId] : []);
            const clips = (requirements?.clips || []).filter(clip => ids.includes(clip.nodeId));
            const start = command.segmentId ? clips.findIndex(clip => clip.segmentId === command.segmentId) : 0;
            const end = command.endSegmentId ? clips.findIndex(clip => clip.segmentId === command.endSegmentId) : command.runFromCurrent || command.nodeIds?.length ? clips.length - 1 : start;
        }
        const referenceIds = new Set((command.references || []).map(ref => ref.sourceNodeId).filter(Boolean));
        for (const reference of project?.nodes as Record<string, any>[] || []) {
            const origin = reference.metadata?.sharedAssetOrigin;
            if (command.inputBasis !== "published" || !origin || !referenceIds.has(reference.id)) continue;
            const latest = this.stores.assets.list({ dramaId: origin.dramaId }).find(asset => asset.source === "production-shared" && asset.metadata.assetId === origin.assetId);
            if (!latest || latest.metadata.approvedId !== origin.approvedId) throw Object.assign(new Error("共享引用正在等待素材版本更新"), { code: "SHARED_ASSET_UPDATE" });
        }
        // H3 uses its own runner validation and does not participate in generic loop slots.
        if (operation === "h3-run") {
            // Recheck the concrete pair scope against the execution snapshot, even if the canvas changed after preflight.
            if (h3BatchTargets) assertH3BatchTargets(command, frozen?.project || project, h3BatchTargets);
            const keyedSelection = (command.idempotencyKey || command.clientTaskId) && command.segmentId;
            return this.startH3(command, frozen, Boolean(h3BatchTargets || command.segmentIds?.length || keyedSelection), expectedWorkflowRevisions);
        }
        validateLoopGenerationCommand(command, command.projectId ? this.stores.projects.get(command.projectId) : null);
        const script = command.model ? resolveModelScript(this.stores.settings?.get?.("ai.config"), command.model) : "";
        if (script) {
            if (!this.browserScript) throw new Error("浏览器脚本执行器未初始化");
            const resolved = this.resolveImageReferences(command);
            const result = this.browserScript.start(resolved, script);
            return { ...result, task: this.stores.tasks.get(result.taskId) || undefined };
        }
        if (command.model && requiresBrowserProvider(this.stores.settings?.get?.("ai.config"), command)) {
            if (!this.browserScript) throw new Error("浏览器模型执行器未初始化");
            const resolved = this.resolveImageReferences(command);
            const result = this.browserScript.start(resolved, "", "browser-provider");
            return { ...result, task: this.stores.tasks.get(result.taskId) || undefined };
        }
        if (command.mode === "text") return this.startText(command);
        if (command.mode === "image") return this.startImage(command);
        if (command.mode === "video") return this.startVideo(command);
        if (command.mode === "audio") return this.startAudio(command);
        throw new Error(`画布生成模式暂不支持：${command.mode}`);
    }

    /** Server-only; the caller persisted this complete plan before dispatching any Clip. */
    startHostedH3(taskId: string, input: import("./h3-run-input.js").H3RunInput, plan: import("./h3-run-input.js").H3RunPlan) {
        if (!this.h3) throw new Error("H3 执行器未初始化");
        const task = this.h3.start(input, taskId, plan);
        return { taskId: task.id };
    }

    /** Resolve an exact successful parent event, never today's selected output or another task's take. */
    hostedPredecessorReceipt(projectId: string, source: { taskId: string; nodeId: string; segmentId: string; storageKey: string }) {
        const task = this.stores.tasks.get(source.taskId);
        const events = task?.kind === "canvas-h3-run" && task.status === "succeeded" && task.input.hostedPlanHash && task.input.projectId === projectId
            ? this.stores.tasks.events(source.taskId).filter(e => (e.type === "clip_completed" || (e.type === "clip_reused" && e.payload.hostedInputFingerprint && e.payload.generationLogId)) && e.payload.nodeId === source.nodeId && e.payload.segmentId === source.segmentId)
            : [];
        const event = events.length === 1 ? events[0].payload : null;
        if (!event?.childTaskId || recordOf(event.output).storageKey !== source.storageKey || !this.stores.media.meta(source.storageKey))
            throw new Error("HOSTED_PREDECESSOR_RECEIPT_MISMATCH: 未取得本次前置 Clip 的唯一归档回执");
        return { taskId: String(event.childTaskId), fingerprint: String(event.fingerprint || "") };
    }

    prepareLoopRun(input: CanvasLoopPrepare) {
        return prepareCanvasLoopRun(this.stores, input);
    }

    previewH3(command: CanvasGenerationCommand) {
        if (!this.h3) throw new Error("H3 执行器未初始化");
        return this.h3.preview(command as Parameters<CanvasH3Runner["preview"]>[0]);
    }

    private startH3(command: CanvasGenerationCommand, frozen?: H3DraftSnapshot, requireMatchingOutput = false, expectedWorkflowRevisions?: WorkflowRevisionPins) {
        if (!this.h3) throw new Error("H3 执行器未初始化");
        if (!command.projectId || (!command.nodeId && !command.nodeIds?.length)) throw new Error("H3 生成缺少 projectId 或节点 ID");
        const input = {
            projectId: command.projectId,
            ...(command.nodeId ? { nodeId: command.nodeId } : {}),
            ...(command.nodeIds?.length ? { nodeIds: command.nodeIds } : {}),
            ...(command.endSegmentId ? { endSegmentId: command.endSegmentId } : {}),
            ...(command.segmentId ? { segmentId: command.segmentId } : {}),
            ...(command.segmentIds?.length ? { segmentIds: command.segmentIds } : {}),
            ...(command.segmentIndex !== undefined ? { segmentIndex: command.segmentIndex } : {}),
            ...(command.runFromCurrent !== undefined ? { runFromCurrent: command.runFromCurrent } : {}),
            ...(command.skipCompleted !== undefined ? { skipCompleted: command.skipCompleted } : {}),
            ...(command.forceRegenerate !== undefined ? { forceRegenerate: command.forceRegenerate } : {}),
            ...(requireMatchingOutput ? { requireMatchingOutput: true } : {}),
            ...(command.expectedPlanHash ? { expectedPlanHash: command.expectedPlanHash } : {}),
            ...(expectedWorkflowRevisions ? { expectedWorkflowRevisions } : {}),
            ...(command.params ? { params: command.params } : {}),
        };
        const key = command.idempotencyKey || command.clientTaskId;
        const task = frozen ? this.h3.startFrozen(input, key, frozen.project, frozen.defaults) : this.h3.start(input, key);
        return { task, taskId: task.id, executor: "h3" as const };
    }

    private startImage(command: CanvasGenerationCommand) {
        if (!command.model) throw new Error("画布图片生成缺少 model");
        const referenced = this.resolveImageReferences(command);
        // 画风是剧目级的全剧统一约束（选题页 topic.artStyle）：
        // 所有图片请求在最终提示词上拼一次，资产 / 关键帧 / 分镜图 / 道具图自动沿用。
        const profile = this.db ? resolveProjectArtProfile(this.db, command.projectId) : { artStyle: "", language: "" };
        const resolved = profile.artStyle
            ? { ...referenced, prompt: withArtStyle(String(referenced.prompt || ""), profile.artStyle, profile.language) }
            : referenced;
        // 图片与 H3/视频统一：调用方重试同一个幂等键时复用原任务，
        // 不允许因为图片执行器内部字段名不同而再次触发模型。
        const input = {
            ...resolved,
            prompt: String(resolved.prompt || ""),
            ...(resolved.idempotencyKey && !resolved.clientTaskId ? { clientTaskId: resolved.idempotencyKey } : {}),
        };
        const result = this.image.start(input as CanvasImageGenerationInput);
        const task = this.stores.tasks.get(result.taskId);
        return { ...result, task: task || undefined };
    }

    private startText(command: CanvasGenerationCommand) {
        if (!this.text) throw new Error("画布文本执行器未初始化");
        if (!command.model) throw new Error("画布文本生成缺少 model");
        const resolved = this.resolveImageReferences(command);
        const input = {
            ...resolved,
            prompt: String(resolved.prompt || ""),
            ...(resolved.idempotencyKey && !resolved.clientTaskId ? { clientTaskId: resolved.idempotencyKey } : {}),
        } as CanvasTextGenerationInput;
        const result = this.text.start(input);
        const task = this.stores.tasks.get(result.taskId);
        return { ...result, task: task || undefined };
    }

    private resolveImageReferences(command: CanvasGenerationCommand): CanvasGenerationCommand {
        if (command.params?.canvasFrozenInput === true) return command;
        const resolved = this.resolveImageReferencesOnly(command);
        if (command.mode !== "image" && command.mode !== "video") return resolved;
        if (!command.projectId) return resolved;
        const project = this.stores.projects.get(command.projectId);
        if (!project) return resolved;
        const sourceNodeId = command.sourceNodeId || command.nodeId;
        if (!sourceNodeId) return resolved;
        const explicitReferenceNodeIds = Array.isArray(recordOf(command).referenceNodeIds)
            ? (recordOf(command).referenceNodeIds as unknown[]).map(String)
            : [];
        const scenes = explicitReferenceNodeIds.length
            ? sceneNodesByIds(project as unknown as Record<string, unknown>, explicitReferenceNodeIds)
            : resolveCanvasSceneNodes(project, sourceNodeId);
        if (!scenes.length) return resolved;
        return { ...resolved, prompt: appendScenePalettePrompt(String(resolved.prompt || ""), scenes) };
    }

    private resolveVideoReferences(command: CanvasGenerationCommand): CanvasGenerationCommand {
        // 视频参考只对视频生成有意义；网页端已经整理好 videoReferences 时以它为准。
        if (command.mode !== "video") return command;
        if (command.params?.canvasFrozenInput === true) return command;
        if (!command.projectId) return command;
        const project = this.stores.projects.get(command.projectId);
        if (!project) return command;
        const sourceNodeId = command.sourceNodeId || command.nodeId;
        if (!sourceNodeId) return command;
        const explicitReferenceNodeIds = Array.isArray(recordOf(command).referenceNodeIds)
            ? (recordOf(command).referenceNodeIds as unknown[]).map(String)
            : [];
        // 显式参考节点 id 是调用方（MCP / Agent）声明的选择：按 id 解析，图片由
        // resolveImageReferencesOnly 负责，视频在这里补齐，两边互不覆盖。
        if (explicitReferenceNodeIds.length) {
            const videos = resolveCanvasVideoReferencesByIds(project, sourceNodeId, explicitReferenceNodeIds);
            if (videos.length || !command.videoReferences?.length) return { ...command, videoReferences: videos };
            return command;
        }
        const videos = resolveCanvasVideoReferences(project, sourceNodeId);
        if (videos.length) return { ...command, videoReferences: videos };
        return command;
    }

    private resolveImageReferencesOnly(command: CanvasGenerationCommand): CanvasGenerationCommand {
        // 蒙版局部修改的参考图由调用方按提示词顺序给定（图片1=原图、图片2=蒙版），
        // 必须原样透传：源节点常是智能节点（type=config），图谱回溯会把它上游的
        // 角色/场景/站位图当成参考图，把原图和蒙版一起换掉。
        if (command.mode === "image" && command.maskEdit === true && command.references?.length) return command;
        if (!command.projectId) return command;
        const project = this.stores.projects.get(command.projectId);
        if (!project) throw new Error(`画布不存在: ${command.projectId}`);
        // 循环的引用已由网页按本轮结果快照解析；再次遍历源节点会混入其他轮次的输出。
        if (command.loopOutput) return command;
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
        const sourceNodeId = command.sourceNodeId || command.nodeId;
        if (!sourceNodeId) return command;
        const sourceNode = nodes.find((node) => String(node.id || "") === sourceNodeId);
        if (command.params?.canvasFrozenInput === true) return command;
        const formal = command.mode === "image" && productionImageInput(sourceNode);
        if (formal && command.inputBasis === "published") {
            const frozen = command.params?.productionImageInput;
            if (formal.stale || !frozen || JSON.stringify(frozen) !== JSON.stringify(formal)) throw new Error("正式图像参考清单未验证或已变化，请重新编译并准备节点");
            const expected = formal.references.map(ref => ref.storageKey);
            if (JSON.stringify(command.references?.map(ref => ref.storageKey)) !== JSON.stringify(expected)) throw new Error("正式参考图上传数量或顺序与编译清单不一致");
            return command;
        }
        const sourceMetadata = recordOf(sourceNode?.metadata);
        const commandMetadata = recordOf(command);
        const explicitReferenceNodeIds = Array.isArray(commandMetadata.referenceNodeIds)
            ? commandMetadata.referenceNodeIds.map(String)
            : [];
        if (explicitReferenceNodeIds.length) {
            const explicitReferences = resolveCanvasImageReferencesByIds(project, sourceNodeId, explicitReferenceNodeIds);
            // 先用当前画布快照重新解析，避免调用方传入的旧媒体句柄；若快照尚未
            // 落库，则保留调用方已整理好的 references，不能静默丢掉明确选择。
            if (explicitReferences.length || !command.references?.length) {
                return { ...command, references: explicitReferences };
            }
            return command;
        }
        // 局部修改的参考图挂在目标结果节点上（原图/智能生成节点 + 蒙版标注两条入边），
        // 不在源节点上。调用方未标记 maskEdit 时（旧页面、MCP、Agent）仍按目标节点解析，
        // 否则会拿源节点（常是智能节点）回溯上游角色/场景图，把原图和蒙版一起换掉。
        const targetNodeId = String(command.nodeId || "");
        if (
            command.mode === "image"
            && targetNodeId
            && targetNodeId !== sourceNodeId
            && hasMaskOverlayIncoming(project, targetNodeId)
        ) {
            const maskReferences = resolveCanvasImageReferences(project, targetNodeId);
            if (maskReferences?.length) return { ...command, references: maskReferences };
        }
        if (
            command.mode === "image"
            && String(sourceNode?.type || "") === "image"
            && sourceMetadata.generationType === "edit"
        ) {
            const references = resolveCanvasImageReferences(project, sourceNodeId);
            return references ? { ...command, references } : command;
        }
        const references = resolveCanvasImageReferences(project, sourceNodeId);
        // 无法从画布图谱解析时保留调用方显式参考图；节点落库时序由前端
        // 生成前的强制同步保证，不在这里把运行请求变成卡控错误。
        // 图谱解析到参考图时，以 Backend 的权威结果为准；解析为空时保留调用方
        // 已经整理好的参考图（例如智能节点刚建立的连接尚未出现在本次快照中）。
        // 否则显式参考图会被空数组覆盖，H3 工作流随后只能报“缺少必选图片”。
        if (references?.length) return { ...command, references };
        if (references && Array.isArray(command.references) && command.references.length) return command;
        return references ? { ...command, references } : command;
    }

    private async startVideo(command: CanvasGenerationCommand) {
        if (this.video) {
            if (!command.model) throw new Error("画布视频生成缺少 model");
            const resolved = this.resolveVideoReferences(this.resolveImageReferences(command));
            const result = this.video.start({ ...resolved, model: command.model, prompt: String(resolved.prompt || ""),
                ...(resolved.idempotencyKey && !resolved.clientTaskId ? { clientTaskId: resolved.idempotencyKey } : {}) });
            return { ...result, task: this.stores.tasks.get(result.taskId) || undefined };
        }
        const executor = resolveCanvasExecutor({ mode: "video", model: command.model, preset: command.preset });
        const params: Record<string, unknown> = {
            ...(command.params || {}),
            executor,
            model: command.model,
            projectId: command.projectId,
            nodeId: command.nodeId,
            segmentId: command.segmentId,
        };
        const binding = params.canvasBinding && typeof params.canvasBinding === "object" && !Array.isArray(params.canvasBinding)
            ? params.canvasBinding as Record<string, unknown> : null;
        const clientTaskId = command.idempotencyKey || command.clientTaskId || (binding ? `canvas-${crypto.randomUUID()}` : undefined);
        const engine = String(params.minimaxEngine || params.engine || "").trim().toLowerCase();
        const onCreated = binding && binding.bindOnStart !== false
            ? (created: RuntimeTask) => bindCanvasTask(this.stores, binding, created.id)
            : undefined;
        throw new Error("本地 ComfyUI 预设执行已下线：请改用执行引擎提供的模型");
    }

    private startAudio(command: CanvasGenerationCommand) {
        if (!this.audio) throw new Error("画布音频执行器未初始化");
        if (!command.model) throw new Error("画布音频生成缺少 model");
        const config = recordOf(this.stores.settings?.get?.("ai.config"));
        const channels = Array.isArray(config.channels) ? config.channels.map(recordOf) : [];
        const decoded = decodeChannelModel(command.model);
        const model = modelOptionName(command.model);
        const channel = decoded
            ? channels.find((item) => String(item.id || "") === decoded.channelId)
            : channels.find((item) => (Array.isArray(item.models) ? item.models.map(recordOf) : []).some((entry) => String(entry.name || "") === model));
        const isComfy = String(channel?.kind || "api") === "comfyui";
        const audioReference = Array.isArray(command.audioReferences) ? recordOf(command.audioReferences[0]) : {};
        const storageKey = String(audioReference.storageKey || "");
        const referenceAudio = storageKey ? this.stores.media.meta(storageKey)?.filePath : String(audioReference.path || "");
        // Drama3 用已保存的音色 session，不需要参考音频；IndexTTS 走克隆，必须给参考音频
        const needsReferenceAudio = !/drama3/i.test(String(command.model || ""));
        if (isComfy && needsReferenceAudio && !referenceAudio) throw new Error("IndexTTS 2.5 需要连接一条已保存的参考音频");
        const clientTaskId = command.idempotencyKey || command.clientTaskId;
        const result = this.audio.start({
            projectId: command.projectId,
            nodeId: command.nodeId,
            sourceNodeId: command.sourceNodeId,
            model: command.model,
            prompt: String(command.prompt || ""),
            voice: String(command.params?.voice || ""),
            format: String(command.params?.format || ""),
            speed: String(command.params?.speed || ""),
            instructions: String(command.params?.instructions || ""),
            ...(isComfy ? { executor: "comfyui" as const, referenceAudio, params: command.params || {} } : {}),
            ...(!isComfy && command.params?.canvasCallerHash ? { params: {
                canvasCallerHash: command.params.canvasCallerHash, canvasProductionTarget: command.params.canvasProductionTarget,
            } } : {}),
            ...(clientTaskId ? { clientTaskId } : {}),
        });
        return { ...result, task: this.stores.tasks.get(result.taskId) || undefined };
    }
}

/** Prevent an old page from silently submitting a whole input group as ordinary refs. */
export function validateLoopGenerationCommand(command: CanvasGenerationCommand, project: CanvasProject | null) {
    const binding = command.loopOutput;
    if (binding && (!binding.slotNodeId || !binding.outputGroupId || binding.totalRounds === undefined)) {
        throw new Error("循环协议已更新；请刷新画布页面后从循环节点重新运行，避免整组图片作为普通参考图提交");
    }
    if (!project || !command.nodeId || binding) return;
    const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, any>> : [];
    const connections = Array.isArray(project.connections) ? project.connections as Array<Record<string, any>> : [];
    const byId = new Map(nodes.map((node) => [String(node.id || ""), node]));
    const source = byId.get(command.nodeId);
    if (!source) return;
    const incoming = new Map<string, string[]>();
    for (const connection of connections) {
        const to = String(connection.toNodeId || "");
        const from = String(connection.fromNodeId || "");
        if (to && from) incoming.set(to, [...(incoming.get(to) || []), from]);
    }
    const seen = new Set<string>();
    const pending = [String(source.id || "")];
    let belongsToLoop = source.type === "loop" || source.metadata?.loopOutputSlot === true;
    while (!belongsToLoop && pending.length) {
        const current = pending.pop()!;
        if (seen.has(current)) continue;
        seen.add(current);
        for (const parentId of incoming.get(current) || []) {
            const parent = byId.get(parentId);
            if (parent?.type === "loop") { belongsToLoop = true; break; }
            if (parentId) pending.push(parentId);
        }
    }
    if (belongsToLoop) throw new Error("循环生成缺少 Backend 准备的输出槽；请刷新画布页面后从循环节点重新运行");
}

function bindCanvasTask(stores: Stores, binding: Record<string, unknown>, taskId: string) {
    const projectId = String(binding.projectId || "");
    const nodeId = String(binding.nodeId || "");
    const segmentId = String(binding.segmentId || "");
    if (!projectId || !nodeId || !segmentId) throw new Error("H3 任务缺少 canvasBinding(projectId/nodeId/segmentId)");
    const project = stores.projects.get(projectId);
    if (!project) throw new Error(`画布不存在: ${projectId}`);
    const node = (Array.isArray(project.nodes) ? project.nodes : []).find((item) => String((item as Record<string, unknown>).id || "") === nodeId) as Record<string, unknown> | undefined;
    if (!node) throw new Error(`找不到画布节点: ${nodeId}`);
    const metadata = recordOf(node.metadata);
    const segments = Array.isArray(metadata.segments) ? metadata.segments as Array<Record<string, unknown>> : [];
    if (!segments.some((segment) => String(segment.id || "") === segmentId)) throw new Error(`找不到 H3 片段: ${segmentId}`);
    stores.projects.applyOperations(projectId, Number(project.revision || 0), [
        {
            type: "update_node",
            id: nodeId,
            metadata: { runtimeTaskId: taskId, status: "loading", runProgress: 0 },
            metadataDelete: ["errorDetails"],
        },
        {
            type: "update_h3_segment",
            nodeId,
            segmentId,
            patch: { runtimeTaskId: taskId, status: "loading", progress: 0 },
            patchDelete: ["errorDetails"],
        },
    ], { runtimeWrite: true, source: { clientId: `task:${taskId}`, kind: "task", label: "生成任务" } });
}

/** 目标结果节点是否存在蒙版标注入边，用于识别「添加蒙版层后局部修改」。 */
function hasMaskOverlayIncoming(project: CanvasProject, nodeId: string) {
    const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
    const connections = Array.isArray(project.connections) ? project.connections as Array<Record<string, unknown>> : [];
    const nodeById = new Map(nodes.map((node) => [String(node.id || ""), node]));
    return connections.some((connection) =>
        String(connection.toNodeId || "") === nodeId
        && isMaskOverlayNode(nodeById.get(String(connection.fromNodeId || "")) || {}));
}

function recordOf(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function requiresBrowserProvider(value: unknown, command: CanvasGenerationCommand) {
    const config = recordOf(value);
    const channels = Array.isArray(config.channels) ? config.channels.map(recordOf) : [];
    const selected = String(command.model || "").trim();
    const decoded = decodeChannelModel(selected);
    const model = modelOptionName(selected).trim();
    const channel = decoded
        ? channels.find((item) => String(item.id || "") === decoded.channelId)
        : channels.find((item) => (Array.isArray(item.models) ? item.models.map(recordOf) : []).some((entry) => String(entry.name || "") === model));
    if (!channel) return false;
    const kind = String(channel.kind || "api");
    const apiFormat = String(channel.apiFormat || config.apiFormat || "openai");
    // OpenAI 协议（含本地引擎这种「标准 OpenAI + 额外自定义参数」的变体）走 HTTP 直连，
    // 只有 gemini 和画布需要驱动网页的模型才交给浏览器执行器。
    if (command.mode === "image") return kind !== "comfyui" && apiFormat === "gemini";
    if (command.mode === "text") return kind === "comfyui" || !["openai", "openai-chat"].includes(apiFormat);
    if (command.mode === "audio") return kind !== "comfyui" && apiFormat !== "openai";
    if (command.mode === "video") return kind !== "comfyui" && apiFormat !== "openai";
    return false;
}

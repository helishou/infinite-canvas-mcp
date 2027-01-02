import { FORMAL_CLIP_MAX_SECONDS } from "../drama/clip-timing.js";
import crypto from "node:crypto";
import { mapH3PromptOutsideDialogue } from "@basketikun/canvas-agent/reference-contract";
import { projectTelaPictures, telaRequestSettings } from "./tela-video-input.js";
import { H3_EXPLICIT_WORKFLOW_SIZE, H3_WORKFLOW_RESOLUTION_TIER, H3_WORKFLOW_RESOLUTION_RATIO, isDramaVideoResolutionTier, parseVideoPixelSize, h3TierGridSize } from "@basketikun/canvas-agent/drama/video-resolution";
import type { CanvasGenerationCommand } from "@basketikun/canvas-agent/generation-contract";

import type { CanvasProject, RuntimeTask, RuntimeTaskEvent, WorkflowConfig, WorkflowField } from "../db.js";
import { findComfyuiEngineTarget, findEngineChannel, type EngineChannelTarget } from "./engine-channel.js";
import { validateVideoTrimRange, type VideoConcatBackend } from "../engine-contract/video-concat.js";
import { TELA_VIDEO_CONTINUATION_PREFIX_FRAMES } from "../engine-contract/tela-video-continuation.js";
import { acquireLocalBatchHoldForTarget } from "./engine-batch-hold.js";
import type { Stores, TaskStore } from "../stores/types.js";
import type { WorkflowCatalog } from "../engine-contract/workflow-catalog.js";
import { builtinWorkflowName, decodeChannelModel, findChannelModel, modelOptionName, resolveConfiguredModelIdentity, modelIdentityError, resolveWorkflowBindingForModel, usesWorkflowExecutor, workflowResolutionMessage } from "./model-workflow.js";
import {withBatchChannel} from "./batch-channel-turns.js";
import { beginChannelTask, channelIdOfModel, waitReasonHooks, withChannelSlot } from "./channel-slot.js";
import type { CanvasImageReference } from "./image-dispatcher.js";
import { DirectVideoBackend } from "../engine-contract/direct-video.js";
import { prepareCanvasGenerationTarget, prepareCanvasVideoTrimTarget } from "./generation-target.js";
import { generationSettingsSnapshot } from "../engine-contract/generation-settings.js";
import { bridgeLocalWorkflowValues } from "./workflow-field-bridge.js";
import { injectDurationTarget, parseWorkflowDurationTarget, readDurationSeconds, resolveDurationValue } from "../engine-contract/duration.js";
import { readSubmission, writeSubmission } from "../engine-contract/submission-outcome.js";
import { archivedVideoReceipt, EngineVideoStatusUnverified, VIDEO_NOT_SUBMITTED, VIDEO_RECEIPT_ARCHIVED, successfulEngineVideoObservation, pendingEngineArchiveObservation, videoSubmissionNeedsReconciliation } from "./video-submission-recovery.js";
import { MISSING_RUNNER_NODE, MissingRunnerNode } from "../engine-contract/runner-correction.js";
import { CanvasEngineClient, EngineRequestError, TELA_OBSERVATION_ARCHIVED, ENGINE_ARCHIVE_PENDING, importEngineMedia, type EngineModelInfo } from "./engine-client.js";
import { engineVideoFieldIds, nativeH3RequestTier, resolveEngineTierSize } from "./engine-video-resolution.js";
import { videoCapabilitiesOf } from "./model-video-capability.js";
export { engineVideoFieldIds } from "./engine-video-resolution.js";
import { assertWorkflowRevisionTarget, resolveVideoEngineTarget, sameWorkflowPin, workflowRevisionChanged, type WorkflowRevisionPin } from "./workflow-revision-pin.js";

export const CANVAS_VIDEO_CONCAT_MODEL = "__local_video_concat__";
export const CANVAS_VIDEO_TRIM_MODEL = "__local_video_trim__";

const UNKNOWN_ENGINE_SUBMISSION = "原执行引擎未返回可核实的提交回执";

class EngineVideoCancelled extends Error {
    constructor(readonly taskId: string) { super("执行引擎已取消原视频任务"); }
}

class GatewayObservationArchived extends Error {
    constructor(readonly engineTaskId: string) { super("原引擎已停止核对 Tela 回执，上游是否完成仍未知"); }
}

type EngineVideoObservation = Awaited<ReturnType<CanvasEngineClient["waitVideo"]>>;

async function observeEngineVideo(engine: CanvasEngineClient, taskId: string, signal: AbortSignal, telaReceiptClient?: CanvasEngineClient, requireTaskId = false, terminal?: EngineVideoObservation) {
    try {
        const observed = terminal ?? await engine.waitVideo(taskId, { signal, requireTaskId });
        if (observed.errorCode === TELA_OBSERVATION_ARCHIVED) throw new GatewayObservationArchived(taskId);
        // Archive failure is not a failed inference: retain the exact gateway task.
        if (observed.errorCode === ENGINE_ARCHIVE_PENDING) return observed;
        if (observed.status === "cancelled") throw new EngineVideoCancelled(taskId);
        // The gateway's video compatibility route reports cancelled Tela jobs as failed.
        if (observed.status === "failed" && telaReceiptClient) {
            const status = await telaReceiptClient.exactTaskStatus(taskId, signal);
            if (["cancelled", "canceled"].includes(status)) throw new EngineVideoCancelled(taskId);
        }
        return observed;
    }
    catch (error) {
        if (!(error instanceof EngineRequestError)) throw error;
        // A fetch failure is not the engine's terminal "failed" state. Keep its original ID.
        throw new EngineVideoStatusUnverified(`查询原引擎任务状态失败${error.status ? `（HTTP ${error.status}）` : ""}`);
    }
}

export type CanvasVideoReference = CanvasImageReference & { usage?: "first_frame" | "last_frame" };
export type CanvasVideoGenerationInput = {
    executionOnly?: boolean;
    folderExecution?: {scope:string;attemptId:string;inputHash:string;requiredFirstFrameSha256?:string};
    projectId?: string;
    nodeId?: string;
    sourceNodeId?: string;
    model: string;
    prompt: string;
    references?: CanvasVideoReference[];
    videoReferences?: CanvasVideoReference[];
    audioReferences?: CanvasVideoReference[];
    /** H3 can bind videos/audio as workflow refs; ordinary video calls route by image refs only. */
    workflowReferenceCount?: number;
    /** Optional backend-owned plan pin; never substitute a newly discovered revision. */
    workflowRevisionPin?: WorkflowRevisionPin;
    canvasBatch?: import("./engine-batch-journal.js").EngineBatchBinding;
    fixedLocalPromptQueue?:string;
    folderBatchJournal?: {binding:import("./engine-batch-journal.js").EngineBatchBinding;planId:string};
    continuation?: { saveLatent: boolean; source?: { storageKey?: string; url: string; taskId?: string } };
    size?: string;
    seconds?: string;
    /** Only a source-backed Studio Clip owns its duration over per-model defaults. */
    sourceClipTiming?: boolean;
    resolution?: string;
    runTarget?: "local" | "cloud" | "hybrid";
    width?: number;
    height?: number;
    params?: Record<string, unknown>;
    input?: Record<string, unknown>;
    preset?: string;
    comfyUrl?: string;
    clientTaskId?: string;
    loopOutput?: CanvasGenerationCommand["loopOutput"];
};

type Plan = { input: CanvasVideoGenerationInput; kind: "concat" | "trim" | "workflow" | "preset" | "direct" | "runninghub-workflow" | "engine"; workflow?: string; preset?: string; runninghubProfileId?: string; engine?: EngineChannelTarget };

/** Backend 权威的普通视频任务；H3 连续 Clip 仍由专用 runner 管理。 */
export class CanvasVideoDispatcher {
    private readonly children = new Map<string, Set<string>>();
    /** 本地子任务 id → 引擎任务 id（配置了执行引擎时才有值）。 */
    private readonly videoObservers = new Map<string, AbortController>();
    private readonly cancellingEngine = new Set<string>();
    private readonly reconciling = new Set<string>();
    private readonly restoringResults = new Set<string>();
    constructor(private readonly stores: Stores, private readonly workflows: WorkflowCatalog,
        private readonly concat: VideoConcatBackend, private readonly directVideo?: DirectVideoBackend,
        /** 可选注入：配置了独立执行引擎时，本地工作流视频执行改走 `/v1/videos`。 */
    ) {}

    /** H3 父日志记录自选模型实际工作流输入，沿用执行器字段过滤和显示名映射。 */
    generationSettings(input: CanvasVideoGenerationInput) {
        const plan = this.plan(this.prepare(input));
        const params = { ...(plan.input.params || {}) };
        const workflowConfig = plan.workflow ? this.workflows.getConfig(plan.workflow) : null;
        const workflowFields = workflowConfig?.fields || [];
        const workflow = plan.engine?.model || plan.workflow;
        if (workflow) {
            const configured = recordOf(params.selectedVideoModelFieldValues);
            const selected = selectedWorkflowFieldValues(configured, plan.input.model, workflow);
            Object.assign(params, selected);
        } else if (plan.kind === "direct") {
            const configured = recordOf(params.selectedVideoModelFieldValues);
            Object.assign(params, recordOf(configured[`direct:${plan.input.model}`]));
        }
        if (plan.input.sourceClipTiming) {
            params.duration = Number(plan.input.seconds);
            params.seconds = plan.input.seconds;
        }
        delete params.selectedVideoModelFieldValues;
        delete params[H3_EXPLICIT_WORKFLOW_SIZE];
        delete params[H3_WORKFLOW_RESOLUTION_TIER];
        delete params[H3_WORKFLOW_RESOLUTION_RATIO];
        if (isDramaVideoResolutionTier(plan.input.params?.[H3_WORKFLOW_RESOLUTION_TIER])) {
            for (const id of ["width", "height", "size"]) delete params[id];
            params.resolution = plan.input.params![H3_WORKFLOW_RESOLUTION_TIER];
        }
        // 时长注入的实际解析结果进生成日志，便于核对「制作台秒 → 哪个节点输入 → 最终值」。
        // 只有本地自定义工作流分支会注入时长；RunningHub 走 node::input 字段桥，暂不适配。
        const durationTarget = plan.kind === "workflow" ? parseWorkflowDurationTarget(workflowConfig?.durationTarget) : null;
        const durationSeconds = durationTarget ? readDurationSeconds(params, plan.input) : null;
        const durationResolution = durationTarget && durationSeconds !== null ? {
            source: "clipDuration",
            seconds: durationSeconds,
            unit: durationTarget.unit,
            value: resolveDurationValue(durationSeconds, durationTarget.unit),
            nodeId: durationTarget.nodeId,
            input: durationTarget.input,
        } : null;
        return generationSettingsSnapshot(params, {
            ...(plan.workflow ? { workflow: plan.workflow } : {}),
            executor: plan.kind,
            ...(plan.input.runTarget ? { runTarget: plan.input.runTarget } : {}),
            ...(plan.input.workflowReferenceCount !== undefined ? { workflowReferenceCount: plan.input.workflowReferenceCount } : {}),
            ...(durationResolution ? { durationResolution } : {}),
        }, workflowFields);
    }

    start(raw: CanvasVideoGenerationInput, onCreated?: (task: RuntimeTask) => void) {
        let input = this.prepare(raw);
        let plan = this.plan(input);
        const taskId = input.clientTaskId || `canvas-video-${crypto.randomUUID()}`;
        const existing = this.stores.tasks.get(taskId);
        if (existing && (existing.input.executionOnly === true) !== (input.executionOnly === true)) throw new Error("EXECUTION_ONLY_RECEIPT_MISMATCH: 原任务执行模式不同");
        if (existing && plan.kind === "trim" && (existing.kind !== "canvas-video" || existing.input.model !== input.model || existing.projectId !== input.projectId
            || JSON.stringify(existing.input.params) !== JSON.stringify(input.params) || JSON.stringify(existing.input.videoReferences) !== JSON.stringify(input.videoReferences))) {
            throw new Error("视频裁剪任务 ID 已用于不同输入");
        }
        if (existing && input.workflowRevisionPin && (existing.kind !== "canvas-video"
            || !sameWorkflowPin(input.workflowRevisionPin, (existing.input as CanvasVideoGenerationInput).workflowRevisionPin))) {
            throw workflowRevisionChanged("视频任务身份与固定版本不一致");
        }
        if (existing) return { taskId: existing.id, executor: plan.kind };
        if (this.stores.tasks.getTombstone?.(taskId)) throw Object.assign(new Error(`TASK_HISTORY_PRUNED: ${taskId}`), { code: "TASK_HISTORY_PRUNED", retryable: false });
        const active = this.findActive(input);
        if (active && input.workflowRevisionPin) throw workflowRevisionChanged("视频来源正由另一任务使用");
        if (active && input.executionOnly) throw new Error("EXECUTION_ONLY_OLD_JOB_PENDING: 原视频任务正在执行，请先核对原回执");
        if (active) return { taskId: active.id, executor: String(active.executor || plan.kind) };
        const prepared = (plan.kind === "trim" ? prepareCanvasVideoTrimTarget : prepareCanvasGenerationTarget)(this.stores, { ...input, mode: "video" }, taskId);
        input = prepared.command as CanvasVideoGenerationInput;
        plan = this.plan(input);
        const project = prepared.project;
        const targetNode = project && (project.nodes as Array<Record<string, any>>).find((node) => node.id === input.nodeId);
        const targetSize = targetNode || { width: 340, height: 190 };
        const binding = recordOf(input.params?.canvasBinding);
        const boundNodes = binding.segmentId && !input.params?.parentTaskId
            ? this.stores.projects.get(String(binding.projectId || input.projectId || ""))?.nodes : undefined;
        const boundNode = Array.isArray(boundNodes) ? boundNodes.find(n => n.id === binding.nodeId) : undefined;
        const boundSegments = recordOf(recordOf(boundNode).metadata).segments;
        const historyClip = Array.isArray(boundSegments) ? boundSegments.find(s => s.id === binding.segmentId) : undefined;
        const task = this.stores.tasks.create(taskId, "canvas-video", input, {
            ...(historyClip ? { historySelectionAtStart: String(historyClip.historySelectionId || "") } : {}),
            projectId: input.projectId, nodeId: input.nodeId, executor: plan.kind, model: input.model,
            ...(plan.workflow ? { workflow: plan.workflow } : {}),
            ...(input.runTarget ? { runTarget: input.runTarget } : {}),
            videoTargetSize: project ? { width: targetSize.width, height: targetSize.height } : undefined,
            ...(input.params?.parentTaskId ? { parentTaskId: input.params.parentTaskId } : {}),
            ...(input.params?.canvasBinding ? { canvasBinding: input.params.canvasBinding } : {}),
        });
        try {
            onCreated?.(task);
            if (project) this.stores.projects.applyOperations(input.projectId!, Number(project.revision || 0), [
                ...prepared.createOperations,
                { type: "update_node", id: input.nodeId!, metadata: { runtimeTaskId: task.id, status: "loading", runProgress: 0 }, metadataDelete: ["errorDetails", "recoverableVideoTaskId"] },
                ...(plan.kind === "trim" ? [] : bindSource(project, input, task.id)),
            ], { operationId: `video-task-bind:${task.id}`, runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "视频生成任务" } });
        } catch (error) {
            this.stores.tasks.update(task.id, { status: "failed", error: messageOf(error) });
            throw error;
        }
        const startedAt = Date.now();
        const references = [
            ...(input.references || []).map((reference) => ({ ...reference, type: "image" })),
            ...(input.videoReferences || []).map((reference) => ({ ...reference, type: "video" })),
            ...(input.audioReferences || []).map((reference) => ({ ...reference, type: "audio" })),
        ].map(({ id, name, mimeType, storageKey, type }) => ({ id, name, mimeType, storageKey, type }));
        const logId = input.projectId && !input.params?.parentTaskId ? this.stores.logs.create({
            projectId: input.projectId, nodeId: input.nodeId, status: "running", platform: "canvas-video", workflow: plan.workflow || "",
            model: input.model, taskMode: input.references?.length ? "i2v" : "t2v", prompt: input.prompt, references,
            inputCounts: { image: input.references?.length || 0, video: input.videoReferences?.length || 0, audio: input.audioReferences?.length || 0 },
            runtimeTaskId: task.id, startedAt: new Date(startedAt).toISOString(), durationMs: 0, outputs: [],
            params: { generationSettings: generationSettingsSnapshot(input.params, {
                size: input.size, seconds: input.seconds, resolution: input.resolution, width: input.width, height: input.height,
                executor: plan.kind, ...(input.workflowReferenceCount !== undefined ? { workflowReferenceCount: input.workflowReferenceCount } : {}),
            }, plan.workflow ? this.workflows.getConfig(plan.workflow)?.fields || [] : []) },
        }).id : null;
        // Hybrid selection must inspect the live ComfyUI queue immediately before dispatch.
        // The task already has its authoritative canvas binding at this point; executor is
        // updated to the selected provider before any child job is submitted.
        void withBatchChannel(plan.engine?.baseUrl,plan.input.canvasBatch?.id,()=>withChannelSlot(this.stores, "video", channelIdOfModel(plan.input.model), () => this.execute(plan, task, logId, startedAt, true), waitReasonHooks(this.stores, task.id, logId))).catch((error) => this.fail(task, input, error, logId, startedAt));
        return { taskId: task.id, executor: plan.kind };
    }

    retry(task: RuntimeTask) {
        if (task.input.folderExecution) throw new Error("Folder project: open the original folder and authorize a new attempt");
        if (task.kind !== "canvas-video") throw new Error(`任务类型 ${task.kind} 不是画布视频任务`);
        const events = this.stores.tasks.events(task.id);
        if (videoSubmissionNeedsReconciliation(task, events) || (!archivedVideoReceipt(task) && this.engineReceipt(task, events)?.incomplete)
            || (task.status === "running" && task.executor === "engine")) {
            throw new EngineVideoStatusUnverified(UNKNOWN_ENGINE_SUBMISSION, task.id);
        }
        const previous = task.input as CanvasVideoGenerationInput;
        const result = this.start({ ...previous, ...(previous.loopOutput || previous.model === CANVAS_VIDEO_TRIM_MODEL ? { nodeId: previous.sourceNodeId } : {}), clientTaskId: `canvas-video-retry-${crypto.randomUUID()}` });
        const retried = this.stores.tasks.get(result.taskId)!;
        this.stores.tasks.addEvent(retried.id, "retry", { parentTaskId: task.id });
        return retried;
    }

    /** 引擎任务号只在原地址的命名空间内有效。残缺回执也说明任务可能已发出。 */
    private engineReceipt(task: RuntimeTask, events: RuntimeTaskEvent[]) {
        const event = events.findLast(item => item.type === "engine_submitted");
        if (!event) return null;
        const { engineTaskId, baseUrl, model = task.input.model, workflowRevision } = event.payload;
        const pin = (task.input as CanvasVideoGenerationInput).workflowRevisionPin;
        const expectedRevision = pin?.revision ?? event.payload.expectedWorkflowRevision;
        if (expectedRevision && workflowRevision !== expectedRevision) return { incomplete: true } as const;
        if (typeof engineTaskId !== "string" || !engineTaskId.trim() || typeof baseUrl !== "string" || !baseUrl.trim()
            || typeof model !== "string" || !model.trim() || (task.input.model && task.input.model !== model)) {
            return { incomplete: true } as const;
        }
        return { engineTaskId, baseUrl: baseUrl.trim().replace(/\/+$/, ""), model };
    }

    private originalEngineTarget(model: string, baseUrl: string, channelId?: string) {
        const config = this.stores.settings.get("ai.config");
        const target = [findEngineChannel(config, model), findComfyuiEngineTarget(config, model)]
            .find(item => item?.baseUrl === baseUrl && (!channelId || item.channelId === channelId));
        if (!target) throw new EngineVideoStatusUnverified("原引擎渠道已不在设置里或地址已更改，请还原原渠道地址后回捞");
        return target;
    }

    private recoveryTarget(task: RuntimeTask, events = this.stores.tasks.events(task.id)): { incomplete: true } | { incomplete?: false; engineTaskId: string; target: EngineChannelTarget } | null {
        const receipt = this.engineReceipt(task, events);
        if (!receipt || receipt.incomplete) return receipt;
        const { model, baseUrl, engineTaskId } = receipt;
        const pin = (task.input as CanvasVideoGenerationInput).workflowRevisionPin;
        const acceptance = events.findLast(event => event.type === "engine_submitted")?.payload;
        const request = events.findLast(event => event.type === "engine_video_request" && typeof acceptance?.requestId === "string"
            && event.payload.requestId === acceptance.requestId)?.payload;
        if (pin && pin.baseUrl !== baseUrl || request && (request.baseUrl !== baseUrl || request.canvasModel !== model
            || typeof acceptance?.channelId === "string" && acceptance.channelId !== request.channelId)) return { incomplete: true };
        const channel = acceptance?.channelId ?? request?.channelId;
        return { engineTaskId, target: this.originalEngineTarget(model, baseUrl, typeof channel === "string" ? channel : undefined) };
    }

    /** Reconcile with the original, pre-POST request identity. No lookup miss authorizes a retry. */
    private async lookupOriginalSubmission(task: RuntimeTask, events = this.stores.tasks.events(task.id)) {
        const request = events.findLast(event => event.type === "engine_video_request")?.payload;
        if (!request || typeof request.requestId !== "string" || typeof request.model !== "string"
            || typeof request.canvasModel !== "string" || request.canvasModel !== task.input.model || typeof request.baseUrl !== "string" || typeof request.channelId !== "string") return null;
        const expected = typeof request.workflowRevision === "string" ? request.workflowRevision : undefined;
        const pin = (task.input as CanvasVideoGenerationInput).workflowRevisionPin;
        if (pin && (pin.revision !== expected || pin.baseUrl !== request.baseUrl || pin.model !== request.canvasModel || (pin.engineModel !== undefined && pin.engineModel !== request.model))) return null;
        const target = this.originalEngineTarget(request.canvasModel, request.baseUrl, request.channelId);
        const engine = new CanvasEngineClient(target.baseUrl, target.token, 5_000);
        const receipt = await engine.lookupVideoSubmission(request.requestId, request.model, expected).catch(() => null);
        if (!receipt) return null;
        const previous = events.findLast(event => event.type === "engine_submitted")?.payload.engineTaskId;
        if (typeof previous === "string" && previous.trim() && (receipt.outcome !== "accepted" || receipt.taskId !== previous)) return null;
        return { receipt, target, requestId: request.requestId, expected, engineModel: request.model };
    }

    private recordEngineAcceptance(id: string, target: EngineChannelTarget, model: string, created: { taskId: string; workflowRevision?: string }, expected?: string, extra: { engineModel?: string; [key: string]: unknown } = {}) {
        this.stores.tasks.addEvent(id, "engine_submitted", { engineTaskId: created.taskId, baseUrl: target.baseUrl, channelId: target.channelId, model, engineModel: target.model,
            ...(expected ? { expectedWorkflowRevision: expected } : {}),
            ...(created.workflowRevision ? { workflowRevision: created.workflowRevision } : {}), ...extra });
        if (expected && created.workflowRevision !== expected) {
            throw new EngineVideoStatusUnverified("原引擎任务已返回编号，但未确认固定工作流版本", id);
        }
        writeSubmission(this.stores.tasks, id, { outcome: "accepted", retryClass: "recover_result", provider: "local", providerRequestId: created.taskId });
        const cancelled = this.stores.tasks.get(id);
        if (cancelled?.status === "cancelled" && cancelled.result?.remoteCancellation)
            void this.forwardEngineCancel(id, true).catch(() => {});
    }

    private recordEngineRejection(id: string, requestId: string) {
        this.stores.tasks.addEvent(id, "engine_submission_not_submitted", { requestId });
        writeSubmission(this.stores.tasks, id, { outcome: "not_submitted", retryClass: "correct_input", provider: "local", force: true });
    }

    /** Explicit recovery only observes or reclaims the original job; it never submits a generation request. */
    async reclaim(id: string): Promise<RuntimeTask> {
        const task = this.stores.tasks.get(id);
        if (!task || task.kind !== "canvas-video") throw new Error(`画布视频任务不存在：${id}`);
        if (task.status === "cancelled" && task.result?.remoteCancellation) {
            await this.forwardEngineCancel(id);
            return this.stores.tasks.get(id)!;
        }
        const pending = videoSubmissionNeedsReconciliation(task, this.stores.tasks.events(id));
        if (!["failed", "cancelled"].includes(task.status) && !(task.status === "running" && pending)) throw new Error(`任务状态 ${task.status} 不可回捞`);
        if (this.reconciling.has(id) || this.restoringResults.has(id) || this.videoObservers.has(id)) return task;
        this.reconciling.add(id);
        try {
            if (archivedVideoReceipt(task)) return await this.recoverOriginal(task, false, true);
            return await this.recoverOriginal(task, !pending || (task.status!=="cancelled" && Boolean(pendingEngineArchiveObservation(this.stores.tasks.events(id)))) || (task.status === "cancelled" && task.result?.engineSubmissionPending !== true));
        } finally {
            this.reconciling.delete(id);
        }
    }

    /** Automatic recovery is read-only at the engine. Only the background sweep
     * consumes the finite review budget, never a page refresh or a manual click. */
    async restoreParked(selected: RuntimeTask, countMiss = false): Promise<RuntimeTask | null> {
        const task = this.stores.tasks.get(selected.id);
        const stoppedOnly = task?.status === "cancelled" && countMiss;
        if (stoppedOnly && task.result?.remoteCancellation) {
            await this.forwardEngineCancel(task.id);
            return null; // no local observer, node write or paid replay for a cancelled task
        }
        if (task?.kind !== "canvas-video" || !(stoppedOnly || task.status === "failed" || task.status === "running" && !!task.error)
            || this.reconciling.has(task.id) || this.restoringResults.has(task.id) || this.videoObservers.has(task.id)) return null;
        // Let the cancellation finish propagating. Startup itself never resumes a
        // cancelled observer; a later sweep inspects only the original status.
        if (stoppedOnly && !task.result?.submissionReviewAttempts && Date.now() - Date.parse(task.updatedAt) < 30_000) return null;
        const events = this.stores.tasks.events(task.id);
        if (!videoSubmissionNeedsReconciliation(task, events)) return null;
        this.reconciling.add(task.id);
        try {
            return await this.recoverOriginal(task, false, true, stoppedOnly);
        } catch (error) {
            if (!(error instanceof EngineVideoStatusUnverified)) throw error;
            const live = this.stores.tasks.get(task.id);
            if (!countMiss || !live || live.status !== task.status || archivedVideoReceipt(live)) return null;
            // A known successful original waiting on local archival is not an unknown submission.
            if (successfulEngineVideoObservation(this.stores.tasks.events(task.id)) || pendingEngineArchiveObservation(this.stores.tasks.events(task.id))) return null;
            const attempts = Number(live.result?.submissionReviewAttempts || 0) + 1;
            const review = { ...live.result, submissionReviewAttempts: attempts };
            if (attempts < 3) {
                this.stores.tasks.update(task.id, { result: review });
                return null;
            }
            return this.archiveUnverified(live, "自动核对 3 次仍无有效回执", { attempts, reason: error.message });
        } finally {
            this.reconciling.delete(task.id);
        }
    }

    private archiveUnverified(task: RuntimeTask, reason: string, evidence: { attempts?: number; reason?: string; engineTaskId?: string; code?: string }) {
        if (archivedVideoReceipt(task) && task.status !== "running") return task;
        const message = `${VIDEO_RECEIPT_ARCHIVED}: ${reason}，已归档并释放本段；原请求结果未知，没有重新提交`;
        const archived = this.stores.tasks.update(task.id, { status: task.status === "cancelled" ? "cancelled" : "failed", error: message,
            result: { ...task.result, ...(evidence.attempts ? { submissionReviewAttempts: evidence.attempts } : {}),
                engineSubmissionPending: undefined, submissionReviewDisposition: "archived_unverified" } });
        this.stores.tasks.addEvent(task.id, "submission_review_archived", { ...evidence, outcome: "unknown" });
        if (archived.status !== "cancelled") this.projectFailure(archived, message);
        return archived;
    }

    private async recoverOriginal(task: RuntimeTask, useLegacyReclaim = false, requireTaskId = false, stoppedOnly = false): Promise<RuntimeTask> {
        const id = task.id;
        const events = this.stores.tasks.events(id);
        const provenSuccess = successfulEngineVideoObservation(events);
        const pendingArchive = pendingEngineArchiveObservation(events);
        const submission = this.recoveryTarget(task, events);
        let target: EngineChannelTarget, engineTaskId: string;
        if (submission && !submission.incomplete) {
            ({ target, engineTaskId } = submission);
            const retainedMedia = provenSuccess?.payload.media;
            const hasSavedMedia = Array.isArray(retainedMedia) && new CanvasEngineClient(target.baseUrl, target.token)
                .recoverableVideoMedia(retainedMedia as EngineVideoObservation["media"]).length > 0;
            if (useLegacyReclaim && !hasSavedMedia && (!provenSuccess || pendingArchive)) {
                const outcome = await new CanvasEngineClient(target.baseUrl, target.token).reclaimTask(engineTaskId);
                this.stores.tasks.addEvent(id, "engine_reclaim", { engineTaskId, ...outcome });
            }
        } else {
            const exact = await this.lookupOriginalSubmission(task);
            if (!exact) throw new EngineVideoStatusUnverified(submission ? UNKNOWN_ENGINE_SUBMISSION : "原任务没有记录可核实的引擎任务 id 或请求专属回执（旧引擎可能不支持查回执）", id);
            if (exact.receipt.outcome === "not_submitted") {
                this.recordEngineRejection(id, exact.requestId);
                const current = this.stores.tasks.get(id)!;
                const message = `${VIDEO_NOT_SUBMITTED}: 原引擎已确认本次请求未提交生成任务，可以重新生成`;
                const safe = this.stores.tasks.update(id, { status: current.status === "cancelled" ? "cancelled" : "failed",
                    error: message, result: { ...current.result, engineSubmissionPending: undefined,
                        ...(stoppedOnly ? { submissionReviewDisposition: "released_cancelled" } : {}) } });
                if (safe.status !== "cancelled") this.projectFailure(safe, message);
                return safe;
            }
            target = exact.target;
            engineTaskId = exact.receipt.taskId;
            this.recordEngineAcceptance(id, target, String(task.input.model), exact.receipt, exact.expected, { requestId: exact.requestId, engineModel: exact.engineModel });
        }
        // The ID alone is not evidence that the remote job is active. Inspect it
        // once before reopening a parked task; reuse a terminal response for import.
        let terminal: EngineVideoObservation | undefined;
        const retainedMedia = provenSuccess?.payload.media;
        if (provenSuccess && provenSuccess.payload.engineTaskId === engineTaskId && Array.isArray(retainedMedia)
            && retainedMedia.some(item => item && typeof item === "object" && typeof item.url === "string" && item.url.trim())) {
            const media=new CanvasEngineClient(target.baseUrl,target.token).recoverableVideoMedia(retainedMedia as EngineVideoObservation["media"]);
            if(media.length)terminal={ status: "succeeded", media };
        }
        if (!terminal && (requireTaskId || provenSuccess || pendingArchive)) {
            const probe = new CanvasEngineClient(target.baseUrl, target.token, 5_000);
            try {
                const observation = await probe.waitVideo(engineTaskId, { requireTaskId: true, maxTransient: 0, singleObservation: true });
                if ((provenSuccess || pendingArchive?.payload.engineTaskId === engineTaskId) && observation.status !== "succeeded" && observation.errorCode !== ENGINE_ARCHIVE_PENDING) {
                    // The gateway can expose a live archive worker as running.
                    // Preserve completion evidence and let the next sweep observe it.
                    if (["queued", "pending", "running", "in_progress"].includes(observation.status)) {
                        const current = this.stores.tasks.get(id)!;
                        if (current.status === "running" || current.status === "queued") {
                            this.park(current, "原引擎已确认生成完成，正在恢复归档");
                        }
                        return this.stores.tasks.get(id)!;
                    }
                    throw new EngineVideoStatusUnverified("原引擎曾确认视频完成，当前回执与原成功证据冲突，保留原任务等待产物恢复", id);
                }
                if (["succeeded", "failed", "cancelled"].includes(observation.status)) terminal = observation;
            } catch (error) {
                if (!(error instanceof EngineRequestError)) throw error;
                throw new EngineVideoStatusUnverified(`原视频状态回执无效或不可查询（HTTP ${error.status}）`, id);
            }
        }
        const latest = this.stores.tasks.get(id)!;
        // Cancellation wins before any archive-pending branch changes the state.
        if (latest.status === "cancelled" && task.status !== "cancelled") return latest;
        if(terminal?.errorCode===ENGINE_ARCHIVE_PENDING && !stoppedOnly) {
            if(!pendingEngineArchiveObservation(events)) this.stores.tasks.addEvent(id,"engine_archive_pending",{engineTaskId});
            this.park(latest,"原引擎已确认生成完成，等待归档恢复");
            return this.stores.tasks.get(id)!;
        }
        if (terminal?.errorCode === TELA_OBSERVATION_ARCHIVED) {
            return this.archiveUnverified(latest, new GatewayObservationArchived(engineTaskId).message, { engineTaskId, code: terminal.errorCode });
        }
        if (stoppedOnly) {
            if (latest.status !== "cancelled") return latest;
            if (!terminal) return latest.result?.submissionReviewAttempts
                ? this.stores.tasks.update(id, { result: { ...latest.result, submissionReviewAttempts: undefined } }) : latest;
            // Confirmation releases the old hold; it never publishes a cancelled
            // result or adopts it into the Clip. The remote ID stays in history.
            this.stores.tasks.addEvent(id, "cancelled_receipt_resolved", { engineTaskId, status: terminal.status });
            return this.stores.tasks.update(id, { result: { ...latest.result, engineSubmissionPending: undefined,
                submissionReviewDisposition: "released_cancelled", originalEngineStatus: terminal.status } });
        }
        const log = this.stores.logs.list({ runtimeTaskId: id, limit: 1 })[0];
        const current = this.stores.tasks.update(id, { status: "running", progress: Math.max(latest.progress, 0.05), error: null,
            result: { ...latest.result, submissionReviewAttempts: archivedVideoReceipt(task) ? latest.result?.submissionReviewAttempts : undefined, ...(task.status === "cancelled" ? { recoveredCancelledVideo: true } : {}) } });
        const input = task.input as CanvasVideoGenerationInput;
        const plan: Plan = { input, kind: "engine", engine: target };
        // The poll ends before media import / projection does. Keep the claim
        // for those steps as well so a sweeper cannot race a second import.
        this.restoringResults.add(id);
        void this.waitReclaimed(current, engineTaskId, target, plan, log?.id ?? null, requireTaskId, terminal)
            .catch((error) => this.fail(current, input, error, log?.id ?? null, Date.now()))
            .finally(() => this.restoringResults.delete(id));
        return current;
    }

    private async waitReclaimed(task: RuntimeTask, engineTaskId: string, target: EngineChannelTarget, plan: Plan, logId: string | null, requireTaskId = false, terminal?: EngineVideoObservation) {
        const engine = new CanvasEngineClient(target.baseUrl, target.token);
        const finished = await this.observe(task.id, engine, engineTaskId,
            this.isTelaSubmission(task.id) ? new CanvasEngineClient(target.baseUrl, target.token, 5_000) : undefined, requireTaskId, terminal);
        if (finished.status !== "succeeded") throw new Error(finished.error || `执行引擎返回 ${finished.status}`);
        this.assertActive(task.id);
        const imported = await importEngineMedia(this.stores.media, finished.media, (url) => engine.fetchMedia(url));
        const media = imported.find((item) => String(item.mimeType).startsWith("video/")) || imported[0];
        if (!media) throw new Error("视频工作流回捞完成但没有返回媒体");
        this.finish(task, plan, media, logId, Date.now(), task.result?.recoveredCancelledVideo === true);
    }

    /** An orphan H3 parent may recover observation only. It cannot authorize
     * a fresh POST, even for a queued child with no evidence of dispatch. */
    resumeOriginalObservation(task: RuntimeTask, events = this.stores.tasks.events(task.id)) {
        if (task.kind !== "canvas-video" || !["queued", "running"].includes(task.status)
            || this.reconciling.has(task.id) || this.restoringResults.has(task.id) || this.videoObservers.has(task.id)) return;
        if (task.executor !== "engine" && !events.some(event => event.type === "engine_video_request" || event.type === "engine_submitted")
            && !videoSubmissionNeedsReconciliation(task, events)) return;
        const input = task.input as CanvasVideoGenerationInput;
        this.reconciling.add(task.id);
        void this.recoverOriginal(task, false, archivedVideoReceipt(task)).catch(error => this.fail(task, input, error))
            .finally(() => this.reconciling.delete(task.id));
    }

    resume(task: RuntimeTask) {
        if (task.kind !== "canvas-video" || !["queued", "running"].includes(task.status)
            || this.reconciling.has(task.id) || this.restoringResults.has(task.id) || this.videoObservers.has(task.id)) return;
        const input = task.input as CanvasVideoGenerationInput;
        const events = this.stores.tasks.events(task.id);
        if(input.fixedLocalPromptQueue && task.params.parentTaskId && this.stores.tasks.get(String(task.params.parentTaskId))?.params.h3LocalQueue){
            // The independent H3 parent owns startup recovery, including a
            // queued child with no POST intent. Never replay the paid request here.
            return;
        }
        try {
            const receipt = this.engineReceipt(task, events);
            const hasEngineIntent = events.some(event => event.type === "engine_video_request");
            if (receipt || (hasEngineIntent && unresolvedSubmission(task, events, true)) || videoSubmissionNeedsReconciliation(task, events)) {
                this.resumeOriginalObservation(task, events);
                return;
            }
            const project = this.target(input);
            const node = project && (project.nodes as Array<Record<string, any>>).find((node) => node.id === input.nodeId);
            if (project && node?.metadata?.runtimeTaskId !== task.id) throw new Error("视频任务已失去节点绑定，不恢复旧任务");
            const plan = this.plan(input);
            // A pre-upgrade running task without intent or receipt also cannot be safely replayed.
            if ((task.executor === "engine" || plan.kind === "engine") && unresolvedSubmission(task, events, true)) {
                this.park(task, UNKNOWN_ENGINE_SUBMISSION);
                return;
            }
            const log = this.stores.logs.list({ runtimeTaskId: task.id, limit: 1 })[0];
            const startedAt = log ? Date.parse(log.startedAt) : Date.now();
            void withBatchChannel(plan.engine?.baseUrl,plan.input.canvasBatch?.id,()=>withChannelSlot(this.stores, "video", channelIdOfModel(plan.input.model), () => this.execute(plan, task, log?.id || null, startedAt), waitReasonHooks(this.stores, task.id, log?.id || null))).catch((error) => this.fail(task, input, error, log?.id || null, startedAt));
        } catch (error) { this.fail(task, input, error); }
    }

    isTelaSubmission(id: string) {
        const lastDispatch = this.stores.tasks.events(id).findLast(event => event.type === "tela_submission_started" || event.type === "submission_not_submitted");
        return lastDispatch?.type === "tela_submission_started";
    }

    cancel(id: string): RuntimeTask {
        const task = this.stores.tasks.get(id);
        if (task?.status === "cancelled") return task;
        if (!task || !["queued", "running"].includes(task.status)) throw new Error(`任务状态 ${task?.status || "unknown"} 不可取消`);
        // Routing is determined by the original submission, not the provider label.
        // Both ordinary workflows and Tela POST to the gateway and have the same
        // task-scoped cancel endpoint. Pre-submit/direct jobs must stay local.
        const events = this.stores.tasks.events(id);
        const dispatch = events.findLast(e => ["engine_submitted", "engine_video_request", "tela_submission_started", "submission_not_submitted"].includes(e.type));
        const forward = !!dispatch && dispatch.type !== "submission_not_submitted";
        const cancelled = this.finishCancellation(task, forward);
        if (forward) {
            if (this.engineReceipt(task, events)) void this.forwardEngineCancel(id).catch(() => {});
            else if (!events.some(e => e.type === "engine_video_request")) {
                // A legacy intent without either identity can never be looked up safely.
                // A receipt arriving from the outstanding POST may still deliver it later.
                const remoteCancellation = {state:"unconfirmed", message:"原网关任务号和请求编号均缺失，未向其他任务发送取消", done:true};
                this.stores.tasks.update(id,{result:{...cancelled.result,remoteCancellation,submissionReviewDisposition:"released_cancelled"}});
                this.stores.tasks.addEvent(id,"remote_cancel_observed",remoteCancellation);
            }
        }
        for (const child of this.children.get(id) || []) {
            try { this.concat.cancel(child); } catch {}
            try { this.directVideo?.cancel(child); } catch {}
        }
        return this.stores.tasks.get(id)!;
    }

    /** Only an explicit local stop creates this outbox. The normal stopped-job sweep
     * can deliver it after restart; no cancelled job is revived or projected. */
    private async forwardEngineCancel(id: string, lateReceipt = false) {
        if (this.cancellingEngine.has(id)) return;
        let task = this.stores.tasks.get(id);
        if (task?.status !== "cancelled" || !task.result?.remoteCancellation) return;
        const prior = recordOf(task.result.remoteCancellation);
        if (prior.done === true && !(lateReceipt && !prior.engineTaskId)) return;
        this.cancellingEngine.add(id);
        const write = (state:string, message:string, patch:Record<string,unknown> = {}, done=false) => {
            const current = this.stores.tasks.get(id);
            if (current?.status !== "cancelled") return;
            const prev = recordOf(current.result?.remoteCancellation);
            const next:Record<string,unknown> = {...prev,...patch,state,message,done};
            this.stores.tasks.update(id,{result:{...current.result,remoteCancellation:next,
                ...(done ? {engineSubmissionPending:undefined,submissionReviewDisposition:"released_cancelled",
                    ...(typeof patch.gatewayStatus==="string"?{originalEngineStatus:patch.gatewayStatus}:{})} : {submissionReviewDisposition:undefined})}});
            if (prev.state !== state || prev.done !== done || prev.engineTaskId !== next.engineTaskId)
                this.stores.tasks.addEvent(id,"remote_cancel_observed",{...patch,state,message,done});
        };
        const miss = (message:string,patch:Record<string,unknown>={}) => {
            const misses = Number(prior.misses || 0)+1;
            write("unconfirmed",message,{...patch,misses},misses>=3);
        };
        try {
            let original = this.recoveryTarget(task);
            if (!original || original.incomplete) {
                const exact = await this.lookupOriginalSubmission(task);
                if (exact?.receipt.outcome === "not_submitted") {
                    this.recordEngineRejection(id,exact.requestId);
                    write("not_submitted","原网关确认未提交，无需取消",{},true); return;
                }
                if (exact?.receipt.outcome !== "accepted") {miss("尚未找到原引擎回执，未向其他任务发送取消");return;}
                this.recordEngineAcceptance(id,exact.target,String(task.input.model),exact.receipt,exact.expected,{requestId:exact.requestId,engineModel:exact.engineModel});
                task = this.stores.tasks.get(id)!;
                original = this.recoveryTarget(task);
            }
            if (!original || original.incomplete) {miss("原引擎任务身份不完整，未发送取消");return;}
            const {engineTaskId,target} = original;
            const engine = new CanvasEngineClient(target.baseUrl,target.token,5_000);
            if (prior.engineTaskId && prior.engineTaskId!==engineTaskId) {write("unconfirmed","原任务编号不一致，已停止投递",{},true);return;}
            const pin = this.stores.tasks.events(id).findLast(e=>e.type==="engine_video_request")?.payload;
            if (pin && (pin.baseUrl !== target.baseUrl || typeof pin.channelId === "string" && pin.channelId !== target.channelId)) {
                write("unconfirmed","原引擎渠道已变更，未向其他引擎发送取消",{},true);return;
            }
            // On interrupted POST, check durable gateway intent before deciding to re-deliver.
            let receipt = prior.sent ? await engine.cancellationReceipt(engineTaskId) : undefined;
            const terminal = (s:string)=>["cancelled","canceled","succeeded","completed","failed"].includes(s);
            if (!receipt || (!receipt.gatewayRecorded && !terminal(receipt.gatewayStatus) && !prior.gatewayAcknowledged)) {
                write("sending","正在向原网关转达取消",{engineTaskId,sent:true});
                receipt = await engine.cancellationReceipt(engineTaskId, true);
            }
            const meta = {...receipt,engineTaskId,sent:true,gatewayAcknowledged:receipt.gatewayRecorded || terminal(receipt.gatewayStatus),misses:0};
            if (receipt.state === "unconfirmed" && !terminal(receipt.gatewayStatus) && !receipt.gatewayRecorded) {
                miss(receipt.message,meta); return;
            }
            const done = terminal(receipt.gatewayStatus) || receipt.state==="confirmed";
            write(receipt.state,receipt.message,meta,done);
        } catch {
            miss("未核实原任务的取消回执；画布已经停止，不会补发生成");
        } finally { this.cancellingEngine.delete(id); }
    }

    private async observe(id: string, engine: CanvasEngineClient, remoteId: string, telaReceiptClient?: CanvasEngineClient, requireTaskId = false, terminal?: EngineVideoObservation) {
        this.assertActive(id);
        const controller = new AbortController();
        this.videoObservers.set(id, controller);
        try {
            const observed = await observeEngineVideo(engine, remoteId, controller.signal, telaReceiptClient, requireTaskId, terminal);
            if(observed.errorCode===ENGINE_ARCHIVE_PENDING){
                if(!pendingEngineArchiveObservation(this.stores.tasks.events(id))) this.stores.tasks.addEvent(id,"engine_archive_pending",{engineTaskId:remoteId});
                throw new EngineVideoStatusUnverified("原引擎已确认生成完成，等待归档恢复",id);
            }
            // Retain exact result descriptors before local import. Restart recovery
            // can re-download the original artifact without a new engine submission
            // or depending on a gateway observer that may have expired meanwhile.
            this.stores.tasks.addEvent(id, "engine_terminal_observed", { engineTaskId: remoteId, status: observed.status,
                ...(observed.status === "succeeded" && Array.isArray(observed.media) ? { media: engine.recoverableVideoMedia(observed.media) } : {}) });
            if (observed.errorCode === MISSING_RUNNER_NODE) throw new MissingRunnerNode(observed.error || "执行实例缺少工作流必需节点，请修正后重试");
            return observed;
        } finally {
            if (this.videoObservers.get(id) === controller) this.videoObservers.delete(id);
        }
    }

    private finishCancellation(task: RuntimeTask, forward = false) {
        const id = task.id;
        // The stop and the outbox intent are one SQLite update: a process restart
        // cannot leave a cancelled gateway task with its original cancellation forgotten.
        let cancelled = forward ? this.stores.tasks.update(id, { status: "cancelled", result: { ...task.result,
            remoteCancellation: {state:"awaiting_receipt", message:"画布已停止，正在向原引擎任务转达取消", sent:false, misses:0},
            engineSubmissionPending: undefined } }) : this.stores.tasks.cancel(id);
        if (forward) this.stores.tasks.addEvent(id, "cancelled", {taskId:id});
        if (videoSubmissionNeedsReconciliation(cancelled, this.stores.tasks.events(id))) {
            cancelled = this.stores.tasks.update(id, { result: { ...cancelled.result, engineSubmissionPending: true } });
        }
        this.videoObservers.get(id)?.abort();
        const input = task.input as CanvasVideoGenerationInput;
        const log = this.stores.logs.list({ runtimeTaskId: id, limit: 1 })[0];
        if (log) this.stores.logs.update(log.id, { status: "cancelled", finishedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - Date.parse(log.startedAt)) });
        if (input.projectId && input.nodeId) this.stores.projects.markCanvasVideoTaskFailed(cancelled, input as Required<Pick<CanvasVideoGenerationInput, "projectId" | "nodeId">>, "");
        return cancelled;
    }

    private async execute(plan: Plan, task: RuntimeTask, logId: string | null, startedAt: number, selectHybridProvider = false) {
        if (selectHybridProvider) plan = await this.selectHybridProvider(plan, task.id);
        // “未发出”只证明上次请求安全。重放时原子消费这一证据，防止再次断电后仍按旧结论重投。
        const replay = plan.kind === "engine" && readSubmission(task)?.record.outcome === "not_submitted";
        if (!beginChannelTask(this.stores.tasks, task, {
            progress: 0.02,
            ...(selectHybridProvider && plan.kind !== task.executor ? { executor: plan.kind } : {}),
            ...(replay ? { result: { ...task.result, submission: undefined } } : {}),
        })) return;
        const media = await this.dispatch(plan, task.id);
        this.finish(task, plan, media, logId, startedAt);
    }

    /** 产物落盘与节点回写：正常执行与引擎回捞共用，避免两条路径写出不同状态。 */
    private finish(task: RuntimeTask, plan: Plan, media: Record<string, unknown>, logId: string | null, startedAt: number, recoveredCancelledVideo = false) {
        if (this.stores.tasks.get(task.id)?.status === "cancelled") return;
        if (!archivedVideoReceipt(task) && plan.input.projectId && plan.input.nodeId) {
            const written = this.stores.projects.writeBackCanvasVideoTask({ ...task, status: "succeeded", result: { media: [media], ...(recoveredCancelledVideo ? { recoveredCancelledVideo: true } : {}) } },
                plan.input as Required<Pick<CanvasVideoGenerationInput, "projectId" | "nodeId" | "prompt" | "model">>, media);
            if (!written) throw new Error("视频任务已失去节点绑定，放弃迟到结果");
        }
        if (this.stores.tasks.get(task.id)?.status === "cancelled") return;
        this.stores.tasks.update(task.id, { status: "succeeded", progress: 1, error: null, result: { ...(archivedVideoReceipt(task) ? task.result : {}), media: [media] } });
        this.stores.tasks.addEvent(task.id, "result", { media: [media] });
        if (logId) this.stores.logs.update(logId, { status: "success", outputs: [media], finishedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - startedAt) });
    }

    /** Resolve hybrid routing against both Backend-tracked work and ComfyUI's actual queue. */
    private async selectHybridProvider(plan: Plan, currentTaskId: string): Promise<Plan> {
        if (plan.kind !== "workflow" || !plan.workflow) return plan;
        const workflowConfig = this.workflows.getConfig(plan.workflow);
        const requestedTarget = plan.input.runTarget ?? workflowConfig?.runTarget ?? "local";
        if (requestedTarget !== "hybrid") return plan;

        const trackedLocalBusy = this.stores.tasks.list({ kind: "workflow", limit: 500 })
            .some((task) => task.id !== currentTaskId && ["queued", "running"].includes(task.status))
            || this.stores.tasks.list({ kind: "canvas-video", limit: 500 })
                .some((task) => task.id !== currentTaskId && ["queued", "running"].includes(task.status) && task.executor === "workflow");
        // 本地 ComfyUI 直连已下线：混合路由不再探测本地队列，只看 Backend 自己跟踪的本地任务。
        const comfyBusy = false;
        if (!trackedLocalBusy && !comfyBusy) return plan;

        const profileId = workflowConfig?.runningHubProfileId;
        const profile = undefined; // RunningHub 档案在引擎侧，画布不再本地解析
        if (!profileId || !profile) {
            throw new Error("本地 ComfyUI 正忙，但当前工作流没有绑定有效的 RunningHub 工作流；请先绑定 RH 工作流后重试");
        }
        return { ...plan, kind: "runninghub-workflow", runninghubProfileId: profileId };
    }

    private async dispatch(plan: Plan, taskId: string): Promise<Record<string, unknown>> {
        if (plan.kind === "trim") {
            const reference = plan.input.videoReferences![0];
            const childId = `video-trim-child-${taskId}`;
            this.assertActive(taskId);
            this.track(taskId, childId);
            try {
                const child = await this.concat.trim(reference.storageKey!, Number(plan.input.params!.start), Number(plan.input.params!.end), childId, taskId);
                return firstMedia(await waitForTask(this.stores.tasks, child.id));
            } finally { this.untrack(taskId, childId); }
        }
        if (plan.kind === "concat") {
            const references = await Promise.all((plan.input.videoReferences || []).map((reference) => this.materialize(reference)));
            const childId = `video-concat-child-${taskId}`;
            this.assertActive(taskId);
            this.track(taskId, childId);
            try {
                const child = await this.concat.run(references.map((reference) => reference.storageKey), "", "auto", childId, taskId);
                return firstMedia(await waitForTask(this.stores.tasks, child.id));
            } finally { this.untrack(taskId, childId); }
        }
        if (plan.kind === "direct") {
            if (!this.directVideo) throw new Error("Backend 直连视频执行器未初始化");
            const childId = `video-direct-child-${taskId}`;
            this.assertActive(taskId);
            this.track(taskId, childId);
            try {
                const modelValues = recordOf(recordOf(plan.input.params?.selectedVideoModelFieldValues)[`direct:${plan.input.model}`]);
                const size = plan.input.size ?? plan.input.params?.size;
                const resolution = plan.input.resolution ?? plan.input.params?.resolution;
                const explicitH3Size = Boolean(recordOf(plan.input.params?.canvasBinding).segmentId && parseVideoPixelSize(size));
                const directInput = {
                    ...plan.input,
                    seconds: String((plan.input.sourceClipTiming ? plan.input.seconds : modelValues.seconds ?? plan.input.seconds) ?? "6"),
                    size: String((explicitH3Size ? size : modelValues.size ?? plan.input.size) ?? "1280x720"),
                    resolution: String((explicitH3Size ? resolution ?? modelValues.resolution : modelValues.resolution ?? plan.input.resolution) ?? "720p"),
                };
                await this.directVideo.run(directInput, childId, { parentTaskId: taskId, channelId: decodeChannelModel(plan.input.model)?.channelId, seconds: directInput.seconds, size: directInput.size, resolution: directInput.resolution });
                return firstMedia(await waitForTask(this.stores.tasks, childId));
            } finally { this.untrack(taskId, childId); }
        }
        if (plan.kind === "runninghub-workflow") {
            throw new Error("RunningHub 执行已迁移到执行引擎（comfyui2api），画布不再本地跑云端工作流");
        }
        if (plan.kind === "preset") {
            const childId = `video-comfy-child-${taskId}`;
            this.assertActive(taskId);
            this.track(taskId, childId);
            try {
                throw new Error("本地 ComfyUI 预设执行已下线：请改用执行引擎提供的模型");
            } finally { this.untrack(taskId, childId); }
        }
        if (plan.kind === "engine" && plan.engine) {
            return this.dispatchVideoViaEngine(plan, taskId);
        }
        const detail = await this.workflows.get(plan.workflow!);
        // 引擎已返回 API 格式图，无需再转换。
        const baseConfig = detail.config || emptyWorkflowConfig(plan.workflow!);
        let fields = baseConfig.fields || [];
        let effectiveConfig = baseConfig;
        const values: Record<string, unknown> = { ...(plan.input.params || {}) };
        if (values.seconds === undefined && plan.input.seconds !== undefined) values.seconds = plan.input.seconds;
        const configuredVideoFields = recordOf(plan.input.params?.selectedVideoModelFieldValues);
        const selectedVideoFields = selectedWorkflowFieldValues(configuredVideoFields, plan.input.model, plan.workflow!);
        Object.assign(values, selectedVideoFields);
        for (const field of fields) if (field.type === "text" && (field.isPrompt || field.id.toLowerCase() === "prompt")) values[field.id] = plan.input.prompt;
        // 时长输入节点（与 isPrompt 同构）：声明过就以制作台秒数为准，换算后直接写图，
        // 覆盖同位置的手填字段值，且不让 buildParams 的 Math.round 把小数秒抹成整数。
        const durationTarget = parseWorkflowDurationTarget(baseConfig.durationTarget);
        if (durationTarget) {
            const seconds = readDurationSeconds(values, plan.input);
            if (seconds !== null) {
                const resolved = injectDurationTarget(
                    detail.workflow,
                    durationTarget,
                    resolveDurationValue(seconds, durationTarget.unit),
                );
                if (resolved.injected) {
                    detail.workflow = resolved.workflow;
                    const kept = fields.filter((field) => !(String(field.node) === durationTarget.nodeId && field.input === durationTarget.input));
                    if (kept.length !== fields.length) {
                        fields = kept;
                        effectiveConfig = { ...baseConfig, fields };
                    }
                }
            }
        }
        const imageFields = fields.filter((field) => isImageField(field, detail.workflow));
        const videoFields = fields.filter((field) => isVideoField(field, detail.workflow));
        const audioFields = fields.filter((field) => isAudioField(field, detail.workflow));
        await this.fillMediaFields(values, imageFields, plan.input.references || []);
        await this.fillMediaFields(values, videoFields, plan.input.videoReferences || []);
        await this.fillMediaFields(values, audioFields, plan.input.audioReferences || []);
        // 视频续写守卫：resume_prev 只有真的拿到上一段视频种子才允许打开。种子缺失时
        // 若仍走续段分支，工作流首段迭代会消费空的循环携带值，导致
        // h3_context_noise: expected an IMAGE batch [B,H,W,C], got () 直接崩任务
        // （2026-11-08）。降级为普通分段运行并留痕，保证任务不中断。
        if (values.resume_prev === true && !values.prev_video) {
            values.resume_prev = false;
            console.warn(`[video-dispatcher:${taskId}] resume_prev=true 但 prev_video 种子缺失（工作流未声明/未提供上一段视频加载器），已降级为普通分段运行`);
        }
        for (const [kind, supplied, mapped] of [
            ["图片", plan.input.references || [], imageFields],
            ["视频", plan.input.videoReferences || [], videoFields],
            ["音频", plan.input.audioReferences || [], audioFields],
        ] as const) {
            if (supplied.length > mapped.length) throw new Error(`所选视频模型的工作流没有映射全部${kind}参考（收到 ${supplied.length} 个，映射 ${mapped.length} 个）`);
        }
        const childId = `video-workflow-child-${taskId}`;
        this.assertActive(taskId);
        this.track(taskId, childId);
        try {
            const existing = this.stores.tasks.get(childId);
            if (existing && ["succeeded", "failed", "cancelled"].includes(existing.status)) return firstMedia(await waitForTask(this.stores.tasks, childId));
            void childId;
            throw new Error("画布本地工作流模型已下线：请改用执行引擎（engine-local）里的同名模型");
        } finally { this.untrack(taskId, childId); }
    }

    /** 引擎路径：画布只发协议请求；字段与媒体槽位由 `/v1/models/{id}` 提供，时长由引擎注入。 */
    private async dispatchVideoViaEngine(plan: Plan, taskId: string): Promise<Record<string, unknown>> {
        const pin = plan.input.workflowRevisionPin;
        // Re-resolve the address after queuing. A verified address is an assertion,
        // not permission to submit to an old address or to silently switch routes.
        const configuredTarget = () => plan.input.comfyUrl ? null : resolveVideoEngineTarget(this.stores.settings.get("ai.config"), plan.input.model);
        const target = pin ? configuredTarget() : plan.engine!;
        if (pin) assertWorkflowRevisionTarget(pin, plan.input.model, target);
        const engine = new CanvasEngineClient(target!.baseUrl, target!.token);
        const workflowName = target!.model;
        // Named media fields are still counted by Media2API. Match the real
        // input scenario during discovery instead of always inspecting text.
        let info: EngineModelInfo;
        try {
            const catalog = pin || plan.input.executionOnly ? undefined : await engine.modelInfo(workflowName);
            const count = (plan.input.references?.length || 0) + (plan.input.videoReferences?.length || 0) + (plan.input.audioReferences?.length || 0);
            info = catalog?.dynamicRouting || (catalog && !count && !isDramaVideoResolutionTier(plan.input.params?.[H3_WORKFLOW_RESOLUTION_TIER]))
                ? catalog : await engine.modelInfo(workflowName, { referenceCount: count, ...(plan.input.executionOnly ? { executionOnly: true } : {}) });
        } catch (error) {
            if (pin && error instanceof EngineRequestError && [400, 404, 409, 422].includes(error.status)) {
                throw workflowRevisionChanged("引擎不再提供本次已核对的工作流");
            }
            throw error;
        }
        if(plan.input.fixedLocalPromptQueue && (!plan.input.executionOnly||!pin||!plan.input.canvasBatch||info.fixedLocalPromptQueue!==plan.input.fixedLocalPromptQueue))
            throw workflowRevisionChanged("固定本机队列已变化");
        const dynamic = info.dynamicRouting === true;
        if (dynamic && plan.input.executionOnly) throw new Error("EXECUTION_ONLY_LLM_ROUTE_REQUIRED: 请选择固定工作流");
        if (dynamic && pin) throw workflowRevisionChanged("动态模型必须根据真实素材分析，不能固定工作流版本");
        const provisionalMediaFields = new Set([...info.mediaInputs.images, ...info.mediaInputs.videos, ...info.mediaInputs.audios,
            ...info.fields.filter(field => ["image", "video", "audio"].includes(field.type)).map(field => field.id)]);
        if (dynamic) info = { ...info, fields: [], standardParams: undefined, videoSize: undefined, workflowRevision: undefined };
        const expected = pin?.revision ?? info.workflowRevision;
        if (expected !== undefined && info.workflowRevision !== expected) throw workflowRevisionChanged("工作流版本已变化或引擎不支持版本固定");
        const values = workflowValues(plan.input, workflowName);
        if (dynamic) {
            const modelLevel = recordOf(plan.input.params?.selectedVideoModelFieldValues);
            const ownValues = recordOf(modelLevel[plan.input.model]);
            Object.assign(values, ownValues);
            // Candidate-specific field addresses are not safe until the engine chooses its workflow.
            for (const key of Object.keys(values)) {
                if (key.startsWith("f_") || key.includes("::")) { delete values[key]; continue; }
                // A formal H3 Clip's frozen reference list is the sole media source.
                // Legacy model field snapshots can also contain the same numbered
                // media slots, which the dynamic gateway treats as additional inputs.
                if (plan.input.sourceClipTiming && (provisionalMediaFields.has(key)
                    || /^reference_(?:image|video|audio)(?:_\d+)?$/i.test(key)
                    || /^(?:images?|videos?|audios|refs?|input_reference|audio_reference|first[_-]?frame|last[_-]?frame)$/i.test(key))) {
                    delete values[key];
                }
            }
        }
        if (values.seconds === undefined && plan.input.seconds !== undefined) values.seconds = plan.input.seconds;
        for (const field of info.fields) {
            if (field.type === "text" && (field.isPrompt || field.id.toLowerCase() === "prompt")) values[field.id] = plan.input.prompt;
        }
        const slots = info.mediaInputs;
        const referenceFingerprints: Array<{ slot: string; mimeType: string; bytes: number; sha256: string; storageKey: string; referenceId?: string; expectedSha256?: string }> = [];
        let referenceIndex = 0;
        const wireReference = (slot: string, ref: CanvasVideoReference) => {
            const index = referenceIndex++;
            return this.dataUrl(ref, (bytes, mimeType, storageKey) => {
                referenceFingerprints[index] = { slot, mimeType, bytes: bytes.length, storageKey,
                    ...(ref.id ? { referenceId: ref.id } : {}), ...(ref.sha256 ? { expectedSha256: ref.sha256 } : {}),
                    sha256: crypto.createHash("sha256").update(bytes).digest("hex") };
            });
        };
        const fill = async (ids: string[], references: CanvasVideoReference[], label: string) => {
            if (references.length > ids.length) throw new Error(`所选视频模型的工作流没有映射全部${label}参考（收到 ${references.length} 个，映射 ${ids.length} 个）`);
            for (let index = 0; index < references.length; index++) {
                values[ids[index]] = await wireReference(ids[index], references[index]);
            }
        };
        const tela = info.driver === "tela";
        // Tela 原生视频续写（extend=<video>:39:tail、39 帧 AV 前缀裁剪、5+17k/24fps 帧栅格）是 H3 专用协议；
        // MAGI-2 虽同为 Tela 家族，但没有这套续写语义，提交时忽略续接请求，按普通参考图独立生成。
        const telaFamily = tela && info.family === "magi2" ? "magi2" as const : "h3" as const;
        const requiredFirstFrame=plan.input.folderExecution?.requiredFirstFrameSha256;
        if(requiredFirstFrame){
            const frameRefs=(plan.input.references??[]).filter(ref=>ref.usage==="first_frame");
            if(!tela||dynamic||!pin||!plan.input.executionOnly||frameRefs.length!==1||frameRefs[0].sha256!==requiredFirstFrame)
                throw Error("FOLDER_CONTINUITY_REVIEW_REQUIRED: pinned native first_frame transport unavailable");
        }
        if (!tela && !dynamic) {
            await fill(slots.images, plan.input.references || [], "图片");
            await fill(slots.videos, plan.input.videoReferences || [], "视频");
            await fill(slots.audios, plan.input.audioReferences || [], "音频");
        }

        const binding = recordOf(plan.input.params?.canvasBinding);
        const isH3 = typeof binding.segmentId === "string" && Boolean(binding.segmentId);
        // OpenAI seconds is translated by the engine before it overlays custom
        // fields. Do not let an old Clip preset override that mapped value.
        if (plan.input.sourceClipTiming) applySourceSeconds(info, values, Number(plan.input.seconds));
        const dynamicTier = dynamic && isH3 && isDramaVideoResolutionTier(values[H3_WORKFLOW_RESOLUTION_TIER])
            ? h3TierGridSize(values[H3_WORKFLOW_RESOLUTION_TIER], values[H3_WORKFLOW_RESOLUTION_RATIO]) : null;
        if (dynamicTier) {
            delete values[H3_WORKFLOW_RESOLUTION_TIER]; delete values[H3_WORKFLOW_RESOLUTION_RATIO];
            delete values.width; delete values.height; delete values.size;
        }
        const output = dynamicTier ? { size: `${dynamicTier.width}x${dynamicTier.height}`, dimensions: dynamicTier, firstPassEstimate: undefined }
            : engineVideoOutput(plan.input, info, values, isH3,
                videoCapabilitiesOf(this.stores.settings.get("ai.config"), plan.input.model).videoResolutions);
        const projection = tela ? projectTelaPictures(plan.input.references || [], plan.input.prompt,
            String(values.taskMode ?? values.mode ?? ""), mapH3PromptOutsideDialogue) : null;
        const settings = tela ? telaRequestSettings(values, output.size, plan.input.sourceClipTiming ? plan.input.seconds : undefined, telaFamily) : null;
        const continuation = tela && telaFamily === "magi2" ? undefined : plan.input.continuation;
        let engineContinuation: import("./engine-client.js").EngineVideoRequest["continuation"];
        let telaContinuationSourceSha256: string | undefined;
        let latentSourceSha256: string | undefined;
        if (continuation) {
            const source = continuation.source;
            let sourceId: string | undefined;
            let sourceVideo: string | undefined;
            if (source) {
                if (!source.storageKey || !this.stores.media.meta(source.storageKey)?.mimeType.startsWith("video/"))
                    throw new Error("续接必须使用上一段选中的已归档视频");
                const sourceMeta = this.stores.media.meta(source.storageKey);
                const prefixSeconds = TELA_VIDEO_CONTINUATION_PREFIX_FRAMES / 24;
                if (tela && (!(Number(sourceMeta?.durationMs) > prefixSeconds * 1000) || !/^[a-f0-9]{64}$/i.test(String(sourceMeta?.sha256 || "")))) {
                    throw new Error("Tela continuation requires a verified source SHA-256 and at least 39 source frames");
                }
                if (tela) telaContinuationSourceSha256 = String(sourceMeta?.sha256).toLowerCase();
                const previous = source.taskId ? this.stores.tasks.get(source.taskId) : undefined;
                if (previous?.status === "succeeded") {
                    const receipt = this.engineReceipt(previous, this.stores.tasks.events(previous.id));
                    const media = Array.isArray(previous.result?.media) ? previous.result.media as Array<{storageKey?: string}> : [];
                    if (receipt && !receipt.incomplete && receipt.baseUrl === target!.baseUrl.replace(/\/+$/, "")
                        && media.some(item => item.storageKey === source.storageKey)) sourceId = receipt.engineTaskId;
                }
                // Consecutive ComfyUI submissions use latent format and do not need to upload
                // the predecessor video; isolated submissions pass the video instead.
                // Batch identity is frozen on the authoritative Canvas parent.
                // A failed optional Media2API journal registration must not change
                // the execution route or bring back the short stream timer.
                const parentId = typeof plan.input.params?.parentTaskId === "string" ? plan.input.params.parentTaskId : "";
                const parent = parentId ? this.stores.tasks.get(parentId) : undefined;
                const parentPlans = (parent?.input as import("./h3-run-input.js").H3RunInput | undefined)?.runPlan?.plans;
                const reviewedBatch = parent?.kind === "canvas-h3-run"
                    && parent?.input.projectId === binding.projectId
                    && Array.isArray(parentPlans) && parentPlans.length > 1
                    && parentPlans.some(p => p.nodeId === binding.nodeId && p.segmentId === binding.segmentId);
                const streamMode = tela ? "video" : reviewedBatch || plan.input.canvasBatch ? "latent" : await engine.canvasVideoStreamMode();
                const sha=String(sourceMeta?.sha256||"").toLowerCase();
                // Independently verify the gateway source was actually exported;
                // no timer-based guess and no dependence on whether THIS clip exports.
                const useLatent = !tela && streamMode === "latent" && Boolean(sourceId)
                    && /^[a-f0-9]{64}$/.test(sha)
                    && (await engine.exactContinuationEvidence(sourceId!))?.saved===true;
                if(useLatent)latentSourceSha256=sha;
                if (tela) {
                    // Tela 的 extend=<video>:39:tail 取源视频最后 39 帧 AV 锚点并锁到新输出第 0 帧；
                    // 整段 base64 会撞 Tela 的 16 MiB JSON 上限，所以只裁最后 39 帧上传。
                    // 源 SHA-256 与上传字节同取裁后归档件，避免与上游字节脱钩。
                    const sourceEnd = Number(sourceMeta?.durationMs) / 1000;
                    const tail = await this.trimArchivedRange(taskId, String(source.storageKey),
                        sourceEnd - prefixSeconds, sourceEnd,
                        "tela_video_continuation_source_tail_trim",
                        { sourceStorageKey: String(source.storageKey), prefixFrames: TELA_VIDEO_CONTINUATION_PREFIX_FRAMES,
                            startSeconds: sourceEnd - prefixSeconds, endSeconds: sourceEnd },
                        "Tela continuation source tail trim");
                    const tailMeta = this.stores.media.meta(String(tail.storageKey));
                    if (!tailMeta || !/^[a-f0-9]{64}$/i.test(String(tailMeta.sha256 || ""))) {
                        throw new Error("Tela continuation source tail has no verifiable archived MP4");
                    }
                    telaContinuationSourceSha256 = String(tailMeta.sha256).toLowerCase();
                    sourceVideo = await this.dataUrl({ storageKey: String(tail.storageKey),
                        sha256: String(tailMeta.sha256).toLowerCase() });
                } else if (!useLatent) {
                    sourceVideo = await this.dataUrl({ storageKey: source.storageKey, url: source.url });
                }
            }
            // saveLatent-only（无 source）是 ComfyUI 潜变量链的“首段播种”语义：当前段出边
            // 开启视频续接时，即使入边不是视频续接（例如入边是尾帧参考/硬切），本段仍要存潜变量
            // 供下一段使用。Tela 不使用潜变量，也没有可 extend 的源视频；此时若构造 mode:"video"
            // 的续接请求只会在网关侧因缺源失败。按普通 ref2va 提交即可，尾帧锚点已作为图片参考传入。
            if (tela && !sourceVideo && !continuation.source) {
                engineContinuation = undefined;
            } else {
                if (tela && !sourceVideo) throw new Error("Tela video continuation requires the selected predecessor MP4; no tail-frame or ordinary-reference fallback is allowed");
                const latentMode = !tela && !sourceVideo && Boolean(sourceId) && Boolean(latentSourceSha256);
                engineContinuation = { ...(tela || sourceVideo ? { mode: "video" as const } : { mode: "latent" as const }), save_latent: tela ? false : continuation.saveLatent,
                    ...(sourceVideo ? { source_video: sourceVideo } : {}), ...(sourceId ? { source_task_id: sourceId } : {}),
                    ...(tela && telaContinuationSourceSha256 ? { source_sha256: telaContinuationSourceSha256, source_frames: 39 } : {}),
                    ...(latentMode?{source_sha256:latentSourceSha256}: {}) };
            }
            // Never send relative canvas media URLs or canvas-local task IDs as generic workflow fields.
            for (const key of ["resume_prev", "prev_video", "latent_save", "latent_prev_task", "start_segment", "end_segment"]) delete values[key];
        }
        if (tela && telaFamily === "magi2" && plan.input.continuation) {
            // MAGI-2 忽略 H3 续写时也要清理上一段的续接字段，避免被当作普通模型字段转发。
            for (const key of ["resume_prev", "prev_video", "latent_save", "latent_prev_task", "start_segment", "end_segment"]) delete values[key];
        }
        // latent_save 只给下一段导出潜变量，不是本段输入；只有上一段潜变量
        // (latent_prev_task) 或上一段视频 (prev_video) 才是 Tela 消费不了的输入。
        if (tela && (values.latent_prev_task || values.prev_video)) {
            throw new Error("Tela H3 直连不支持 ComfyUI 潜变量或上一段视频续写，请改用参考图或首帧接续");
        }
        const dynamicFirst = dynamic ? plan.input.references?.find(ref => ref.usage === "first_frame") : undefined;
        const dynamicLast = dynamic ? plan.input.references?.find(ref => ref.usage === "last_frame") : undefined;
        const dynamicMedia = dynamic ? {
            images: await Promise.all((plan.input.references || []).filter(ref=> ref !== dynamicFirst && ref !== dynamicLast).map((ref, index) => wireReference(`images[${index}]`, ref))),
            ...(dynamicFirst ? { firstFrame: await wireReference("first_frame", dynamicFirst) } : {}),
            ...(dynamicLast ? { lastFrame: await wireReference("last_frame", dynamicLast) } : {}),
            videos: await Promise.all((plan.input.videoReferences || []).map((ref, index) => wireReference(`videos[${index}]`, ref))),
            audios: await Promise.all((plan.input.audioReferences || []).map((ref, index) => wireReference(`audios[${index}]`, ref))),
        } : undefined;
        const native = projection && settings ? {
            prompt: projection.prompt,
            fields: {},
            size: settings.size,
            seconds: settings.seconds,
            nativeVideo: settings.options,
            images: await Promise.all(projection.images.map((ref, index) => wireReference(`images[${index}]`, ref))),
            videos: await Promise.all((plan.input.videoReferences || []).map((ref, index) => wireReference(`videos[${index}]`, ref))),
            audios: await Promise.all((plan.input.audioReferences || []).map((ref, index) => wireReference(`audios[${index}]`, ref))),
            firstFrame: projection.firstFrame ? await wireReference("first_frame", projection.firstFrame) : undefined,
            lastFrame: projection.lastFrame ? await wireReference("last_frame", projection.lastFrame) : undefined,
        } : null;
        const childId = `engine-video-child-${taskId}`;
        this.assertActive(taskId);
        this.track(taskId, childId);
        try {
            if (pin) assertWorkflowRevisionTarget(pin, plan.input.model, configuredTarget());
            const requestId = crypto.randomUUID();
            if (referenceFingerprints.length) {
                const diagnostic = { requestId, driver: dynamic ? "pending_route" : tela ? "tela" : "comfyui", references: referenceFingerprints };
                this.stores.tasks.addEvent(taskId, "engine_reference_fingerprints", diagnostic);
                // Save the materialized source alongside the attempt, even if POST
                // fails before a receipt. Never replace another attempt's diagnostics.
                const log = (isH3 && typeof binding.generationLogId === "string")
                    ? this.stores.logs.get(binding.generationLogId)
                    : this.stores.logs.list({ runtimeTaskId: taskId, limit: 1 })[0];
                if (log?.runtimeTaskId === taskId)
                    this.stores.logs.update(log.id, { params: { ...log.params, engineReferenceDiagnostics: diagnostic } });
            }
            if (native) this.stores.tasks.addEvent(taskId, "tela_submission_started", {});
            const wireSize = isH3 ? parseVideoPixelSize(native?.size ?? output.size) : null;
            this.stores.tasks.addEvent(taskId, "engine_video_request", { requestId, baseUrl: target!.baseUrl, driver: dynamic ? "pending_route" : tela ? "tela" : "comfyui",
                channelId: target!.channelId, canvasModel: plan.input.model, model: workflowName,
                ...(wireSize ? { effectiveSize: { ...wireSize, size: `${wireSize.width}x${wireSize.height}` } } : {}),
                ...(expected ? { workflowRevision: expected } : {}) });
            writeSubmission(this.stores.tasks, taskId, { outcome: "unknown", retryClass: "reconcile_submission", provider: "local" });
            let created: Awaited<ReturnType<CanvasEngineClient["createVideo"]>>;
            try {
                created = await engine.createVideo({
                    model: workflowName, requestId,
                    ...(plan.input.canvasBatch ? {canvasBatch:plan.input.canvasBatch}:{}),
                    ...(plan.input.fixedLocalPromptQueue ? {fixedLocalPromptQueue:plan.input.fixedLocalPromptQueue}:{}),
                    ...(plan.input.executionOnly ? { executionOnly: true } : {}),
                    ...(expected ? { expectedWorkflowRevision: expected } : {}),
                    prompt: plan.input.prompt,
                    fields: values,
                    ...(engineContinuation ? { continuation: engineContinuation } : {}),
                    seconds: plan.input.seconds,
                    size: output.size,
                    ...dynamicMedia,
                    ...native,
                });
            } catch (error) {
                if (!(error instanceof EngineRequestError)) throw new EngineVideoStatusUnverified("没有收到可核实的提交回执");
                // This code is emitted by the local-engine launch gate before it forwards
                // /v1/videos. Treat only this explicit proof as safely not submitted; a generic
                // 503 remains uncertain because the provider may already have accepted the job.
                if (error.code === "local_engine_start_failed" && !error.hasTaskRef) {
                    writeSubmission(this.stores.tasks, taskId, { outcome: "not_submitted", retryClass: "recover_result", provider: "local", force: true });
                    throw error;
                }
                const ambiguous = error.status === 0 || [408, 425, 429].includes(error.status) || error.status >= 500;
                const detail = error.status ? `引擎提交返回 HTTP ${error.status}` : "引擎提交响应中断";
                if (ambiguous || error.hasTaskRef || error.code === "video_request_already_registered") {
                    if (ambiguous && error.taskId && (!expected || error.workflowRevision === expected)) {
                        created = { taskId: error.taskId, ...(expected ? { workflowRevision: expected } : {}) };
                    } else {
                        const exact = await this.lookupOriginalSubmission(this.stores.tasks.get(taskId)!);
                        if (exact?.receipt.outcome === "not_submitted" && !error.hasTaskRef) {
                            this.recordEngineRejection(taskId, exact.requestId);
                            throw new Error(`${VIDEO_NOT_SUBMITTED}: 原引擎已确认本次请求未提交生成任务，可以重新生成`);
                        }
                        if (exact?.receipt.outcome === "accepted" && (!error.taskId || error.taskId === exact.receipt.taskId)) {
                            created = exact.receipt;
                        } else {
                            if (error.taskId && expected && error.workflowRevision !== expected) {
                                this.recordEngineAcceptance(taskId, target!, plan.input.model, { taskId: error.taskId }, expected, { requestId });
                            }
                            throw new EngineVideoStatusUnverified(detail, taskId);
                        }
                    }
                } else {
                    writeSubmission(this.stores.tasks, taskId, { outcome: "not_submitted", retryClass: "correct_input", provider: "local", force: true });
                    if (pin && [404, 409].includes(error.status)) throw workflowRevisionChanged("引擎拒绝了原工作流版本");
                    throw error;
                }
            }
            this.recordEngineAcceptance(taskId, target!, plan.input.model, created, expected,
                { requestId, driver: dynamic ? String(created.executionRoute?.engine ?? "unverified") : tela ? "tela" : "comfyui",
                    ...(created.executionRoute ? { executionRoute: created.executionRoute } : {}), ...(isH3 && output.dimensions ? { requestedVideoSize: output.dimensions } : {}),
                    ...(output.firstPassEstimate ? { firstPassVideoSizeEstimate: output.firstPassEstimate } : {}) });
            this.assertActive(taskId);
            // The preflight log records intent; replace that size report only
            // for the exact child which actually got an engine receipt.
            const log = isH3 && typeof binding.generationLogId === "string" ? this.stores.logs.get(binding.generationLogId) : null;
            if (log?.runtimeTaskId === taskId && (output.dimensions || projection || created.executionRoute)) {
                const prior = recordOf(log.params.generationSettings);
                const generationSettings = generationSettingsSnapshot(values, {
                    executor: "engine", workflowReferenceCount: prior.workflowReferenceCount,
                    ...output.dimensions, size: output.size, resolution: plan.input.resolution,
                    ...(plan.input.sourceClipTiming ? { seconds: plan.input.seconds, duration: Number(plan.input.seconds) } : {}),
                }, info.fields);
                this.stores.logs.update(log.id, { params: { ...log.params, generationSettings,
                    ...(created.executionRoute ? { executionRoute: created.executionRoute } : {}),
                    ...(output.dimensions ? { requestedVideoSize: output.dimensions } : {}),
                    ...(output.firstPassEstimate ? { firstPassVideoSizeEstimate: output.firstPassEstimate } : {}),
                    ...(projection && settings ? { providerSubmission: { driver: "tela", prompt: projection.prompt,
                        pictureMap: projection.pictureMap, size: settings.size, seconds: settings.seconds, ...settings.options } } : {}),
                } });
            }
            const finished = await this.observe(taskId, engine, created.taskId,
                native ? new CanvasEngineClient(target!.baseUrl, target!.token, 5_000) : undefined);
            if (finished.status !== "succeeded") throw new Error(finished.error || `执行引擎返回 ${finished.status}`);
            this.assertActive(taskId);
            const imported = await importEngineMedia(this.stores.media, finished.media, (url) => engine.fetchMedia(url));
            const media = imported.find((item) => String(item.mimeType).startsWith("video/")) || imported[0];
            if (!media) throw new Error("视频工作流完成但没有返回媒体");
            if (tela && continuation?.source) {
                // Tela 原生续接返回 39 帧锁定前缀 + 本段生成帧；画布裁掉前缀期间仍属同一连续批次，
                // 向本机网关登记与连续视频提交共用的批次持有，避免裁切耗时触发提前归还 Tela。
                const releaseHold = await acquireLocalBatchHoldForTarget(target!, `tela-continuation-trim-${taskId}`);
                try { return await this.cropTelaContinuationPrefix(taskId, media); }
                finally { await releaseHold(); }
            }
            return media;
        } finally {
            this.untrack(taskId, childId);
        }
    }

    private async cropTelaContinuationPrefix(taskId: string, rawMedia: Record<string, unknown>) {
        const storageKey = String(rawMedia.storageKey || "");
        const meta = storageKey ? this.stores.media.meta(storageKey) : undefined;
        const end = Number(meta?.durationMs ?? rawMedia.durationMs) / 1000;
        const start = TELA_VIDEO_CONTINUATION_PREFIX_FRAMES / 24;
        if (!storageKey || !meta?.mimeType.startsWith("video/") || !/^[a-f0-9]{64}$/i.test(String(meta.sha256 || ""))
            || !Number.isFinite(end) || end <= start) {
            throw new Error("Tela continuation output did not contain a verifiable video long enough to remove its locked AV prefix");
        }
        const trimmed = await this.trimArchivedRange(taskId, storageKey, start, end,
            "tela_video_continuation_prefix_trim",
            { sourceStorageKey: storageKey, sourceSha256: String(meta.sha256).toLowerCase(),
                prefixFrames: TELA_VIDEO_CONTINUATION_PREFIX_FRAMES, prefixSeconds: start,
                rawDurationMs: Math.round(end * 1000) },
            "Tela continuation prefix trim");
        const trimmedKey = String(trimmed.storageKey || "");
        const trimmedMeta = this.stores.media.meta(trimmedKey);
        this.stores.tasks.addEvent(taskId, "tela_video_continuation_ready", {
            rawStorageKey: storageKey, rawSha256: String(meta.sha256).toLowerCase(),
            storageKey: trimmedKey, sha256: String(trimmedMeta?.sha256 || "").toLowerCase(),
            durationMs: trimmedMeta?.durationMs,
        });
        return trimmed;
    }

    /** 归档视频按区间裁切并落回归档：等裁切任务结束，返回带可核验 SHA-256 的归档件。
     *  同一父任务会裁两次不同输入（提交前裁源片尾 39 帧、收片后裁输出锁定前缀），
     *  任务 ID 必须随裁切输入派生：同输入重试仍复用原回执，不同输入不能撞 ID。 */
    private async trimArchivedRange(taskId: string, storageKey: string, start: number, end: number,
        event: string, payload: Record<string, unknown>, failureLabel: string) {
        const trimTaskId = `tela-continuation-trim-${taskId}-${crypto.createHash("sha1")
            .update(`${event}|${storageKey}|${start.toFixed(3)}|${end.toFixed(3)}`).digest("hex").slice(0, 12)}`;
        this.stores.tasks.addEvent(taskId, event, { ...payload, trimTaskId });
        const task = await this.concat.trim(storageKey, start, end, trimTaskId, taskId);
        const deadline = Date.now() + 30 * 60_000;
        for (;;) {
            this.assertActive(taskId);
            const current = this.stores.tasks.get(task.id);
            if (!current) throw new Error(`${failureLabel} task disappeared; the original clip remains archived`);
            if (current.status === "failed" || current.status === "cancelled") {
                throw new Error(`${failureLabel} ${current.status}: ${current.error || "no result"}; the original clip remains archived`);
            }
            if (current.status === "succeeded") {
                const media = (current.result as Record<string, unknown> | undefined)?.media;
                const trimmed = media && typeof media === "object" ? media as Record<string, unknown> : undefined;
                const trimmedKey = String(trimmed?.storageKey || "");
                const trimmedMeta = trimmedKey ? this.stores.media.meta(trimmedKey) : undefined;
                if (!trimmed || !trimmedMeta || !/^[a-f0-9]{64}$/i.test(String(trimmedMeta.sha256 || ""))) {
                    throw new Error(`${failureLabel} completed without a verifiable archived MP4; the original clip remains archived`);
                }
                return trimmed;
            }
            if (Date.now() >= deadline) throw new Error(`${failureLabel} timed out; the original clip remains archived`);
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }

    private plan(input: CanvasVideoGenerationInput): Plan {
        const pin = input.workflowRevisionPin;
        if (pin && (input.model === CANVAS_VIDEO_TRIM_MODEL || input.model === CANVAS_VIDEO_CONCAT_MODEL)) {
            throw workflowRevisionChanged("本地视频工具不能接受工作流固定版本");
        }
        if (input.model === CANVAS_VIDEO_TRIM_MODEL) {
            validateVideoTrimRange(input.params?.start, input.params?.end);
            if (!input.projectId || input.loopOutput || input.videoReferences?.length !== 1 || !input.videoReferences[0].storageKey) throw new Error("视频裁剪需要画布项目和一个已归档视频");
            if (!this.stores.media.meta(input.videoReferences[0].storageKey)?.mimeType.startsWith("video/")) throw new Error("视频裁剪输入不是已归档的视频");
            return { input, kind: "trim" };
        }
        if (input.model === CANVAS_VIDEO_CONCAT_MODEL) return { input, kind: "concat" };
        const config = this.stores.settings.get("ai.config");
        const identity = resolveConfiguredModelIdentity(config, input.model);
        if (identity.status === "ambiguous" || (identity.status === "missing" && decodeChannelModel(input.model))) throw modelIdentityError(input.model, identity.status);
        // 引擎渠道：模型属于 media-engine，执行走 /v1/videos 异步协议（自定义 comfyUrl 仍本地）
        const engineTarget = input.comfyUrl ? null : resolveVideoEngineTarget(config, input.model);
        if (pin) assertWorkflowRevisionTarget(pin, input.model, engineTarget);
        if (engineTarget) {
            // Explicit unsupported legacy scenario must not be bypassed by engine transport.
            const legacy = resolveWorkflowBindingForModel(config, input.model, Number.isSafeInteger(input.workflowReferenceCount) ? Number(input.workflowReferenceCount) : (input.references || []).length);
            if (!legacy.ok && legacy.reason === "unsupported") throw new Error(workflowResolutionMessage(legacy));
            // 引擎渠道提交时读的是顶层 input.size/seconds（见 executeEngine：createVideo({ size: plan.input.size })），
            // 而 H3 runner 把尺寸放进 params.selectedVideoParams → params.size。若不在 plan 阶段提到顶层，
            // 引擎收不到 size，工作流的 megapixels 派生字段算不出值，就会用工作流默认 MP（实测 1.1→800p）。
            // 与 workflowValues 的兜底同口径：顶层为空才用 params 里的值，不覆盖显式传入。
            const lifted: CanvasVideoGenerationInput = { ...input };
            for (const key of ["seconds", "size", "resolution", "width", "height"] as const) {
                if (lifted[key] === undefined && input.params?.[key] !== undefined) {
                    (lifted as Record<string, unknown>)[key] = input.params[key];
                }
            }
            if (lifted.seconds === undefined && input.params?.duration !== undefined) lifted.seconds = String(input.params.duration);
            return { input: lifted, kind: "engine", engine: engineTarget };
        }
        if (input.executionOnly) throw new Error("EXECUTION_ONLY_ROUTE_UNVERIFIED: 请选择支持纯执行的固定引擎工作流");
        if (isDramaVideoResolutionTier(input.params?.[H3_WORKFLOW_RESOLUTION_TIER])) {
            throw new Error("当前视频模型没有可核对的分辨率能力，未提交视频。请选择支持的模型或跟随默认");
        }
        if (usesWorkflowExecutor(config, input.model)) {
            const resolved = resolveWorkflowBindingForModel(config, input.model, Number.isSafeInteger(input.workflowReferenceCount) ? Number(input.workflowReferenceCount) : (input.references || []).length);
            if (!resolved.ok) throw new Error(`${workflowResolutionMessage(resolved)}（模型=${input.model}）`);
            const withParams = { ...input, params: { ...resolved.params, ...(input.params || {}) } };
            if (resolved.binding.provider === "runninghub") throw new Error("RunningHub 执行已迁移到执行引擎（comfyui2api），画布不再本地跑云端工作流");
            const workflowConfig = this.workflows.getConfig(resolved.binding.workflow);
            const profileId = workflowConfig?.runningHubProfileId;
            const requestedTarget = input.runTarget ?? workflowConfig?.runTarget ?? "local";
            const profile = undefined; // RunningHub 档案在引擎侧，画布不再本地解析
            const localBusy = requestedTarget === "hybrid" && (
                this.stores.tasks.list({ kind: "workflow", limit: 500 }).some((task) => ["queued", "running"].includes(task.status))
                || this.stores.tasks.list({ kind: "canvas-video", limit: 500 }).some((task) => ["queued", "running"].includes(task.status) && task.executor === "workflow")
            );
            if ((requestedTarget === "cloud" || localBusy) && profileId && !profile) throw new Error("绑定的 RunningHub 工作流档案不存在，请重新绑定");
            if (profileId && profile && (requestedTarget === "cloud" || localBusy)) {
                return { input: withParams, kind: "runninghub-workflow", runninghubProfileId: profileId, workflow: resolved.binding.workflow };
            }
            return { input: withParams, kind: "workflow", workflow: resolved.binding.workflow };
        }
        const workflow = builtinWorkflowName(input.model);
        if (workflow) return { input, kind: "workflow", workflow };
        if (input.preset) return { input, kind: "preset", preset: input.preset };
        const selected = findChannelModel(this.stores.settings.get("ai.config"), input.model);
        if (this.directVideo && selected && String(selected.channel.kind || "") !== "comfyui" && String((selected.model as Record<string, unknown>).capability || "") === "video") {
            if (input.videoReferences?.length || input.audioReferences?.length) throw new Error("所选直连视频模型目前只接受图片参考；请移除视频/音频参考或选择 ComfyUI 视频工作流模型");
            return { input, kind: "direct" };
        }
        throw new Error(`当前 Backend 没有视频模型执行器：${modelOptionName(input.model)}`);
    }

    private target(input: CanvasVideoGenerationInput) {
        if (!input.nodeId) return null;
        if (!input.projectId) throw new Error("画布视频任务指定 nodeId 时必须提供 projectId");
        const project = this.stores.projects.get(input.projectId);
        const node = project && (project.nodes as Array<Record<string, unknown>>).find((node) => node.id === input.nodeId);
        if (!project || (node?.type !== "video" && !(node?.type === "config" && (node.metadata as Record<string, unknown> | undefined)?.smart === true))) throw new Error("画布视频生成目标不存在，未启动模型");
        return project;
    }

    private findActive(input: CanvasVideoGenerationInput) {
        if (!input.projectId || input.model === CANVAS_VIDEO_TRIM_MODEL) return null;
        const source = input.sourceNodeId || input.nodeId;
        if (!source) return null;
        for (let offset = 0; ; offset += 500) {
            const page = this.stores.tasks.list({ kind: "canvas-video", projectId: input.projectId, limit: 500, offset });
            for (const task of page) {
                const previous = task.input as CanvasVideoGenerationInput;
                if ((previous.sourceNodeId || task.nodeId) !== source) continue;
                const sameSlot = input.loopOutput ? previous.loopOutput?.loopNodeId === input.loopOutput.loopNodeId
                    && previous.loopOutput?.roundIndex === input.loopOutput.roundIndex
                    && previous.loopOutput?.slotIndex === input.loopOutput.slotIndex : !previous.loopOutput;
                if (!sameSlot || archivedVideoReceipt(task)) continue;
                if (["queued", "running"].includes(task.status)) return task;
                if (task.status !== "succeeded" && videoSubmissionNeedsReconciliation(task, this.stores.tasks.events(task.id))) {
                    throw new EngineVideoStatusUnverified(UNKNOWN_ENGINE_SUBMISSION, task.id);
                }
            }
            if (page.length < 500) return null;
        }
    }

    private prepare(input: CanvasVideoGenerationInput): CanvasVideoGenerationInput {
        if (input.sourceClipTiming) {
            const seconds=Number(input.seconds);
            if (!Number.isFinite(seconds)||seconds<=0||seconds>FORMAL_CLIP_MAX_SECONDS)
                throw new Error(`CLIP_DURATION_UNSUPPORTED: 正式 Clip 需要有效时长且不得超过 ${FORMAL_CLIP_MAX_SECONDS} 秒（本次 ${input.seconds ?? "未设置"}）`);
        }
        const keep = (reference: CanvasVideoReference) => {
            if (reference.sha256 && reference.dataUrl) throw new Error("正式参考不能由内联媒体覆盖");
            return reference.dataUrl ? this.storeInline(reference) : reference;
        };
        return { ...input, prompt: String(input.prompt || ""), references: input.references?.map(keep), videoReferences: input.videoReferences?.map(keep), audioReferences: input.audioReferences?.map(keep) };
    }
    private storeInline(reference: CanvasVideoReference) {
        const match = /^data:([^;,]+);base64,(.+)$/s.exec(reference.dataUrl || "");
        if (!match) throw new Error(`参考媒体不是有效 data URL：${reference.name || reference.id || "unknown"}`);
        const stored = this.stores.media.store(Buffer.from(match[2], "base64"), { name: reference.name || "reference", mimeType: reference.mimeType || match[1], category: "input" });
        const { dataUrl: _, ...rest } = reference;
        return { ...rest, storageKey: stored.storageKey, url: this.stores.media.url(stored) };
    }
    private async materialize(reference: CanvasVideoReference) {
        const existing = reference.storageKey && this.stores.media.meta(reference.storageKey);
        if (existing) return existing;
        if (reference.sha256) throw new Error("正式参考必须从对应 Backend 归档读取，不能改取原始 URL");
        if (!reference.url) throw new Error(`参考媒体不存在：${reference.name || reference.id || "unknown"}`);
        const response = await fetch(reference.url);
        if (!response.ok) throw new Error(`读取参考媒体失败（HTTP ${response.status}）`);
        return this.stores.media.store(Buffer.from(await response.arrayBuffer()), { name: reference.name || "reference", mimeType: reference.mimeType || response.headers.get("content-type") || "application/octet-stream", category: "input" });
    }
    private async fillMediaFields(values: Record<string, unknown>, fields: WorkflowField[], references: CanvasVideoReference[]) {
        for (let index = 0; index < fields.length; index++) {
            const field = fields[index];
            const explicit = values[field.id];
            // 没有对应位置的参考时，保留显式注入的字段值（如视频续写的 prev_video URL），
            // 不能按位置冲成 null——否则种子加载器会被 removeEmptyMediaNodes 当空媒体剪掉。
            values[field.id] = references[index]
                ? await this.dataUrl(references[index])
                : (explicit !== undefined && explicit !== null && String(explicit).trim() !== "" ? explicit : null);
        }
    }
    private async dataUrl(reference: CanvasVideoReference, inspect?: (bytes: Buffer, mimeType: string, storageKey: string) => void) {
        const stored = await this.materialize(reference);
        const bytes = await this.stores.media.read(stored.storageKey);
        if (reference.sha256 && crypto.createHash("sha256").update(bytes).digest("hex") !== reference.sha256)
            throw new Error(`参考媒体字节在实际提交前已变化：${reference.name || reference.storageKey || "unknown"}`);
        inspect?.(bytes, stored.mimeType, stored.storageKey);
        return `data:${stored.mimeType};base64,${bytes.toString("base64")}`;
    }
    private assertActive(taskId: string) { if (this.stores.tasks.get(taskId)?.status === "cancelled") throw new Error("视频任务已取消，未启动子执行器"); }
    private track(parent: string, child: string) { const set = this.children.get(parent) || new Set<string>(); set.add(child); this.children.set(parent, set); }
    private untrack(parent: string, child: string) { const set = this.children.get(parent); set?.delete(child); if (!set?.size) this.children.delete(parent); }
    private projectFailure(task: RuntimeTask, message: string) {
        const input = task.input as CanvasVideoGenerationInput;
        if (input.projectId && input.nodeId) this.stores.projects.markCanvasVideoTaskFailed(task,
            input as Required<Pick<CanvasVideoGenerationInput, "projectId" | "nodeId">>, message);
    }

    private park(task: RuntimeTask, detail: string) {
        const message = detail.includes("ENGINE_VIDEO_STATUS_UNVERIFIED") ? detail : new EngineVideoStatusUnverified(detail, task.id).message;
        const events = this.stores.tasks.events(task.id);
        // Persist explicit unknown even for old tasks with no receipt/intention event.
        if (!this.engineReceipt(task, events)) writeSubmission(this.stores.tasks, task.id, { outcome: "unknown", retryClass: "reconcile_submission", provider: "local" });
        const current = this.stores.tasks.get(task.id)!;
        const held = this.stores.tasks.update(task.id, { status: "failed", error: message,
            result: { ...current.result, engineSubmissionPending: true } });
        if (current.result?.engineSubmissionPending !== true) this.stores.tasks.addEvent(task.id, "submission_unknown", { retryClass: "reconcile_submission", error: message });
        this.projectFailure(held, message);
    }

    private fail(task: RuntimeTask, input: CanvasVideoGenerationInput, error: unknown, logId?: string | null, startedAt?: number) {
        const current = this.stores.tasks.get(task.id);
        if (!current || current.status === "cancelled") return;
        if (error instanceof GatewayObservationArchived) {
            if(successfulEngineVideoObservation(this.stores.tasks.events(task.id)) || pendingEngineArchiveObservation(this.stores.tasks.events(task.id))) {
                this.park(current,"原引擎曾确认生成完成，等待原产物归档恢复");return;
            }
            this.archiveUnverified(current, error.message, { engineTaskId: error.engineTaskId, code: TELA_OBSERVATION_ARCHIVED });
            return;
        }
        if (error instanceof EngineVideoCancelled) {
            if (["queued", "running"].includes(current.status)) {
                this.stores.tasks.addEvent(task.id, "engine_cancel_confirmed", { engineTaskId: error.taskId });
                this.finishCancellation(current);
            }
            return;
        }
        if (error instanceof EngineVideoStatusUnverified) {
            this.park(current, error.message);
            return;
        }
        const message = messageOf(error);
        if (successfulEngineVideoObservation(this.stores.tasks.events(task.id)) || pendingEngineArchiveObservation(this.stores.tasks.events(task.id))) {
            this.park(current, `原引擎视频已完成，保存到画布失败：${message}`);
            return;
        }
        const failed = this.stores.tasks.update(task.id, { status: "failed", error: message,
            ...(current.result?.engineSubmissionPending === true || error instanceof MissingRunnerNode ? { result: { ...current.result,
                engineSubmissionPending: undefined, ...(error instanceof MissingRunnerNode ? { engineFailureCode: MISSING_RUNNER_NODE } : {}) } } : {}) });
        const log = logId ? this.stores.logs.get(logId) : this.stores.logs.list({ runtimeTaskId: task.id, limit: 1 })[0];
        if (log) this.stores.logs.update(log.id, { status: "failed", error: message, finishedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - (startedAt || Date.parse(log.startedAt))) });
        if (input.projectId && input.nodeId) this.stores.projects.markCanvasVideoTaskFailed(failed, input as Required<Pick<CanvasVideoGenerationInput, "projectId" | "nodeId">>, message);
    }
}

/** 只认提交记录和对应持久事件，不能仅凭可修改的任务状态把未知请求当作未发出。 */
function unresolvedSubmission(task: RuntimeTask, events: RuntimeTaskEvent[], restarting = false) {
    const outcome = readSubmission(task, events)?.record.outcome;
    const latest = events.findLast(event => ["submission_unknown", "submission_intent", "submission_accepted", "submission_not_submitted", "h3_dispatching"].includes(event.type));
    if (outcome === "not_submitted" && latest?.type === "submission_not_submitted") return false;
    if (outcome || (latest && latest.type !== "submission_not_submitted")) return true;
    return task.status === "running" && (restarting || task.executor === "engine");
}

function bindSource(project: CanvasProject, input: CanvasVideoGenerationInput, taskId: string) {
    if (input.loopOutput) return [];
    if (!input.sourceNodeId || input.sourceNodeId === input.nodeId) return [];
    const source = (project.nodes as Array<Record<string, any>>).find((node) => node.id === input.sourceNodeId);
    return source?.type === "config" ? [{ type: "update_node", id: input.sourceNodeId, metadata: { status: "loading", runtimeTaskId: taskId }, metadataDelete: ["errorDetails"] }] : [];
}
function isImageField(field: WorkflowField, workflow: Record<string, unknown>) { return field.type === "image" || field.node.split(",").some((id) => (workflow[id] as any)?.class_type === "LoadImage"); }
function isVideoField(field: WorkflowField, workflow: Record<string, unknown>) { return field.type === "video" || field.node.split(",").some((id) => /(?:^|_)LoadVideo/.test((workflow[id] as any)?.class_type || "")); }
function isAudioField(field: WorkflowField, workflow: Record<string, unknown>) { return field.type === "audio" || field.node.split(",").some((id) => /(?:^|_)LoadAudio/.test((workflow[id] as any)?.class_type || "")); }
function emptyWorkflowConfig(name: string): WorkflowConfig { return { title: name, backend: "", operation: "", description: "", fields: [] }; }
function recordOf(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
/** 字段值查找：UI 持久化用 `model::workflow`（旧数据用裸 workflow）；H3 运行时的续写注入
 *  在用户从未自定义过字段时只能写裸 model 键（注入点解析不到路由后的工作流名），一并兜底。 */
export function selectedWorkflowFieldValues(configured: Record<string, unknown>, model: string, workflow: string) {
    return recordOf(configured[`${model}::${workflow}`] ?? configured[workflow] ?? configured[model]);
}


export function applySourceSeconds(info: EngineModelInfo, values: Record<string, unknown>, seconds: number) {
    const durationId = engineVideoFieldIds(info, "duration")[0];
    const durationField = info.fields.find(field => field.id === durationId);
    if (durationField && ((durationField.max !== undefined && seconds > durationField.max)
        || (durationField.min !== undefined && seconds < durationField.min))) {
        throw new Error(`Clip 的镜头合计 ${seconds} 秒，超出当前工作流支持范围，请调整镜头分组或更换模型`);
    }
    // Omit explicit aliases so the engine performs its own seconds→frames
    // conversion (including a workflow's declared fps/grid/derive expression).
    const frameId = engineVideoFieldIds(info, "frames")[0];
    for (const key of [durationId, frameId, "seconds", "duration"]) {
        if (!key) continue;
        delete values[key];
    }
}

/** Workflow fields are applied after OpenAI size by the engine. Resolve
 * geometry once so an H3 tier cannot be overwritten by stale field values.
 * Ordinary video generation keeps its explicitly configured field precedence. */
export function engineVideoOutput(input: CanvasVideoGenerationInput, info: EngineModelInfo, values: Record<string, unknown>, isH3: boolean, registered?: string[]) {
    const fieldIds = (role: string) => engineVideoFieldIds(info, role);
    const widths = fieldIds("width"), heights = fieldIds("height");
    // MAGI-2 与 H3 共用剧目级分辨率档位（__canvasH3ResolutionTier 走 h3VideoSettings 的
    // selectedVideoParams 下发），不区分家族会导致 MAGI-2 静默落到引擎默认尺寸（608x352）。
    const magi2 = info.family === "magi2";
    const tier = isH3 || magi2 ? input.params?.[H3_WORKFLOW_RESOLUTION_TIER] : undefined;
    delete values[H3_WORKFLOW_RESOLUTION_TIER];
    delete values[H3_WORKFLOW_RESOLUTION_RATIO];
    const accepted = isDramaVideoResolutionTier(tier)
        ? resolveEngineTierSize(info, tier, input.params?.[H3_WORKFLOW_RESOLUTION_RATIO], registered) : null;
    if (typeof tier === "string" && !accepted) throw new Error(`当前工作流不支持已选分辨率 ${tier}，未提交视频。请选择支持的档位或更换模型`);
    if (tier === null) {
        // The user cleared a saved tier while offline. Remove its stale mapped dimensions
        // now that the actual field IDs are known; other model parameters remain intact.
        for (const id of [...widths, ...heights, ...fieldIds("size_option"), "width", "height", "size"]) delete values[id];
        delete values[H3_EXPLICIT_WORKFLOW_SIZE];
    }
    const width = Number(values[widths[0]] ?? values.width), height = Number(values[heights[0]] ?? values.height);
    const mapped = Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0 ? { width, height } : null;
    const selectedInCanvas = values[H3_EXPLICIT_WORKFLOW_SIZE] === true;
    delete values[H3_EXPLICIT_WORKFLOW_SIZE]; // Internal H3 preference, never sent to an engine.
    const explicitSize = isH3 ? parseVideoPixelSize(input.size ?? input.params?.size) : null;
    const explicit = isH3 || magi2
        ? (accepted ? { width: accepted.width, height: accepted.height } : null)
            ?? explicitSize ?? (selectedInCanvas && widths[0] && heights[0] ? mapped : null)
        : null;
    const legacyTier = tier === undefined ? nativeH3RequestTier(info, explicitSize) : null;
    const legacyAccepted = legacyTier ? resolveEngineTierSize(info, legacyTier.tier, legacyTier.aspectRatio, registered) : null;
    if (legacyTier && !legacyAccepted) throw new Error(`当前工作流不支持已选分辨率 ${legacyTier.tier}，未提交视频。请选择支持的档位或更换模型`);
    const native = accepted?.nativeH3 ?? legacyAccepted?.nativeH3;
    if (native && explicit) {
        // Send exactly the size accepted by the gateway. Do not inject latent
        // pixels or cached MP/ratio overrides into the author's graph.
        const geometryFields = new Set(native.geometryFieldIds);
        const declaredFields = new Set(info.fields.map(field => field.id));
        for (const id of geometryFields) delete values[id];
        // Literal legacy aliases may have been synthesized by H3 planning.
        // A separately declared field can belong to an independent resize pass.
        for (const id of ["width", "height", "size", "aspectRatio", "aspect_ratio", "megapixels"])
            if (!declaredFields.has(id)) delete values[id];
        const requested = legacyAccepted ? { width: legacyAccepted.width, height: legacyAccepted.height } : explicit;
        return { size: `${requested.width}x${requested.height}`, dimensions: requested, firstPassEstimate: native.firstPassEstimate };
    }
    if (explicit) {
        for (const [ids, axis] of [[widths, "width"], [heights, "height"]] as const) {
            // Only bind the authoritative mapped field; a second width
            // node may control an independent resize pass in the workflow.
            if (ids[0]) {
                const field = info.fields.find(item => item.id === ids[0]);
                if (field && ((field.min !== undefined && explicit[axis] < field.min) || (field.max !== undefined && explicit[axis] > field.max))) {
                    throw new Error(`H3 输出尺寸 ${explicit.width}×${explicit.height} 超出当前工作流支持范围，请选择较低档位或更换模型`);
                }
                values[ids[0]] = explicit[axis];
            }
            if (!info.fields.some(field => field.id === axis && axis !== ids[0])) values[axis] = explicit[axis];
        }
        // The gateway applies workflow-specific fields after mapping OpenAI size.
        // Do not let a saved first-pass pixel budget silently override the frozen dimensions.
        for (const role of ["size_option", "aspect_ratio"]) {
            for (const id of fieldIds(role)) delete values[id];
        }
        const gate = info.fields.find(field => field.type === "boolean"
            && /custom|自定义|手动|manual/i.test(`${field.id} ${field.input} ${field.name}`)
            && /resolution|分辨率|尺寸|size/i.test(`${field.id} ${field.input} ${field.name}`));
        if (gate) values[gate.id] = !accepted?.sizeOption;
        if (accepted?.sizeOption) values[accepted.sizeOption.id] = accepted.sizeOption.value;
        // Some workflows call a provider-owned dropdown "size"; the top-level
        // OpenAI size may map it, but a raw pixel string is not its domain value.
        if (info.fields.some(field => field.id === "size")) delete values.size;
    }
    const dimensions = explicit ?? mapped ?? (isH3 ? parseVideoPixelSize(input.size) : null);
    const size = explicit ? `${explicit.width}x${explicit.height}` : input.size
        || (mapped ? `${mapped.width}x${mapped.height}` : undefined);
    return { size, dimensions, firstPassEstimate: undefined };
}

export function workflowValues(input: CanvasVideoGenerationInput, workflow: string) {
    const values = { ...(input.params || {}) };
    const configured = recordOf(values.selectedVideoModelFieldValues);
    Object.assign(values, selectedWorkflowFieldValues(configured, input.model, workflow));
    delete values.selectedVideoModelFieldValues;
    // Keep generic canvas video settings available to RunningHub's node::input
    // bridge. The local WorkflowExecutor applies these same fallback values before
    // injecting its fields; without this, RH keeps profile.fieldValue (often 12s).
    for (const key of ["seconds", "size", "resolution", "width", "height"] as const) {
        if (values[key] === undefined && input[key] !== undefined) values[key] = input[key];
    }
    if (values.seconds === undefined && values.duration !== undefined) values.seconds = values.duration;
    return values;
}
/**
 * 失败原因转可诊断文本（与 h3-runner 的 describeFailure 同一口径）。
 * 引擎回执里的 error 可能是 {code, message} 或 {error:{...}} 对象：
 * 直接 String() 会写成 "[object Object]"，任务历史里只剩这串，无法定位。
 */
function describeFailure(error: unknown, depth = 0): string {
    if (error instanceof Error) return error.message || error.name || "未知错误";
    if (typeof error === "string") {
        const s = error.trim();
        if (s === "[object Object]") return "引擎错误对象未能解析（[object Object]）；请查引擎 :8300 / ComfyUI :8188 日志确认真实失败原因";
        return s || "未知错误";
    }
    if (error && typeof error === "object") {
        if (depth >= 3) {
            try {
                const shallow = JSON.stringify(error);
                return shallow && shallow !== "{}" ? shallow : "未知错误";
            } catch { return "未知错误"; }
        }
        const item = error as { message?: unknown; error?: unknown; code?: unknown; detail?: unknown; reason?: unknown };
        for (const key of ["message", "error", "detail", "reason"] as const) {
            const value = item[key];
            if (typeof value === "string" && value.trim()) return value;
            if (value && typeof value === "object") {
                const nested = describeFailure(value, depth + 1);
                if (nested !== "未知错误" && nested !== "[object Object]") return nested;
            }
        }
        if (typeof item.code === "string" && item.code.trim()) return item.code;
        try {
            const json = JSON.stringify(error, (key, value) => (value && typeof value === "object" && Object.keys(value).includes("self") ? undefined : value));
            if (json && json !== "{}") return json;
        } catch { /* 循环引用等：落到兜底 */ }
    }
    if (error === null || error === undefined) return "未知错误";
    if (typeof error === "object") {
        const name = (error as { constructor?: { name?: string } }).constructor?.name;
        return name && name !== "Object" ? `未知错误（${name}）` : "未知错误";
    }
    return String(error);
}
function messageOf(error: unknown) {
    return describeFailure(error);
}
async function waitForTask(tasks: TaskStore, id: string) { for (;;) { const task = tasks.get(id); if (!task) throw new Error(`生成任务不存在：${id}`); if (task.status === "succeeded") return task; if (["failed", "cancelled"].includes(task.status)) throw new Error(task.error || `生成任务${task.status}`); await new Promise((resolve) => setTimeout(resolve, 500)); } }
function firstMedia(task: RuntimeTask) { const media = task.result?.media; const values = Array.isArray(media) ? media : media && typeof media === "object" ? [media] : []; const output = values.find((item: any) => String(item?.mimeType || "").startsWith("video/")) || values[0]; if (!output || typeof output !== "object") throw new Error("视频任务完成但没有返回媒体"); return output as Record<string, unknown>; }

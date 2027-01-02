import { h3PreviousClip } from "./h3-boundary-source.js";
import { selectedVideoArchiveDigest } from "./archived-media-digest.js";
import { createHash, randomUUID } from "node:crypto";
import { exactH3TailFrameKey, selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import type { CanvasProject, RuntimeTask } from "../db.js";
import type { BackendEventBus } from "../events.js";
import type { CanvasVideoDispatcher } from "./video-dispatcher.js";
import { archivedVideoReceipt, EngineVideoStatusUnverified, VIDEO_NOT_SUBMITTED, VIDEO_RECEIPT_ARCHIVED, VIDEO_RECEIPT_ARCHIVED_PHASE, videoSubmissionNeedsReconciliation } from "./video-submission-recovery.js";
import { assertWorkflowRevisionTarget, resolveVideoEngineTarget, sameWorkflowPin, workflowPinFor, workflowRevisionChanged, type WorkflowRevisionPin } from "./workflow-revision-pin.js";
import { registerEngineBatch,reportEngineBatch,batchSegmentKey,replayEngineBatchJournal,completedBatchState } from "./engine-batch-journal.js";
import { holdEngineBatchQueue } from "./engine-batch-lease.js";
import { acquireLocalBatchHolds } from "./engine-batch-hold.js";
import { holdUnknownSubmission, submissionDecision } from "../engine-contract/submission-outcome.js";
import { waitReasonHooks, withChannelSlot } from "./channel-slot.js";
import type { Stores } from "../stores/types.js";
import { writeBackH3Task, manualSelectionWins, selectionAtStart } from "./h3-task-writeback.js";
import { createLogger } from "../logger.js";
import { h3ConfirmationKind, pickH3PostpassParams, stableH3Fingerprint } from "./h3-cache.js";
import { MISSING_RUNNER_NODE } from "../engine-contract/runner-correction.js";
import { inspectH3LocalQueue, h3LocalQueueCapacity, localQueueDependency, type H3LocalQueue } from "./h3-local-queue.js";
import { H3ChildSubmission } from "./h3-child-submission.js";
import { cleanupStoryboardCompositeDirectory } from "./storyboard-composite.js";
import {
    confirmationOf, extractParams, h3RunIntentFingerprint, normalizeInput, recordOf, withPlannedSeed,
    type H3Confirmation, type H3Plan, type H3RunInput, type H3RunPlan, type H3Segment, type PendingH3,
} from "./h3-run-input.js";
import { H3RunPlanner } from "./h3-run-planner.js";
import { effectiveTargetInput, inputHash, ordinaryH3ControlHash } from "../drama/canvas-inputs.js";
import { diagnoseH3Clips } from "./h3-diagnose.js";
import type { CanvasOperation } from "./project-ops.js";
import { extractLastVideoFrame } from "../engine-contract/tail-frame.js";
import { buildMediaCheckpoint, readCheckpoint, canAutoRecover, markAutoAttempt, nextRecoveryDelay } from "../drama/media-recovery.js";

export { resolveClipContinuation, routeTailFrameInput } from "./h3-child-submission.js";
export { h3SegmentCompleted } from "./h3-run-planner.js";
export { collectH3Refs } from "./h3-clip-compilation.js";

export type H3ConfirmationAction = { action: "confirm" | "keep_first_pass" | "discard"; segmentId: string; expectedRevision: number; postpassParams?: Record<string, unknown> };

const logger = createLogger("h3-runner");

/**
 * 无进展判定权威在引擎侧（comfyui2api/src/comfyui/progress-watchdog.ts）：
 * 默认 30 分钟（DEFAULT_PROGRESS_STALL_MS），设置页 comfy.stallTimeoutMs 或
 * 环境变量 COMFY_STALL_TIMEOUT_MS 可调（1 分钟–4 小时，0 = 关闭），引擎只在
 * running 阶段判 watchdog_stalled 并停掉本次执行、写任务终态。画布 Backend
 * 不许用更短的墙钟先判死——否则引擎还认为「没超时、还在跑」，Backend 已把
 * 父任务收成失败，同一段会被误判失败/重复提交。
 *
 * Backend 只保留兜底收敛（见 waitForTerminal）：
 * - 引擎 effective 阈值 > 0：兜底 = effective + 宽限（引擎没在阈值+宽限内给终态
 *   时才收敛，防引擎进程死了永远没人收口）。
 * - 引擎 effective = 0（关闭）：Backend 也不许据「无进展」先判死，只留孤儿兜底
 *   （子任务行不存在 / 父任务脱离执行循环等与引擎执行无关的情形，见
 *   reconcileOrphanedRunning / reconcileNoChildStale，口径不变）。
 * Backend 读不到引擎设置的存储（引擎 runtime_settings 在 comfyui2api 进程内，
 * Backend 只有 HTTP 客户端且 /api/settings 不在该客户端上；子任务 params 也不
 * 透传有效阈值），故默认从引擎 effective 推导、拿不到时回退到与引擎一致的
 * 默认 30 分钟 + 宽限——不要再引入第三个独立数字。effective 的来源见
 * resolveEngineStallMs（子任务 params.stallTimeoutMs → 引擎侧常量镜像）。
 */
export const H3_PARENT_NO_CHILD_STALE_MS = 5 * 60_000;
/** 与引擎 comfyui2api/src/comfyui/progress-watchdog.ts 的 DEFAULT_PROGRESS_STALL_MS 同步。 */
export const ENGINE_DEFAULT_PROGRESS_STALL_MS = 30 * 60_000;
export const ENGINE_MIN_PROGRESS_STALL_MS = 60_000;
export const ENGINE_MAX_PROGRESS_STALL_MS = 4 * 60 * 60_000;
/** 引擎在阈值内没给终态时，Backend 兜底收敛前额外等待的宽限（覆盖轮询/回写延迟量级）。 */
export const H3_CHILD_NO_PROGRESS_GRACE_MS = 60_000;

/**
 * 从子任务 params 解析引擎 effective 无进展阈值（与引擎 resolveProgressStallMs 同口径）：
 * 未传/空串/null → 引擎默认；0/负数 → 0（引擎关闭）；其余钳制 1 分钟–4 小时。
 * Backend 目前拿不到引擎设置存储里的实时值（见上方常量块说明），子任务 params
 * 里若带显式 stallTimeoutMs 就是权威单任务覆盖；没带则按引擎默认值推导兜底。
 * 引擎侧将来若把 effective 透传进任务查询回执，优先读那个字段（见任务透传）。
 */
export function resolveEngineStallMs(raw: unknown): number {
    if (raw === undefined || raw === null) return ENGINE_DEFAULT_PROGRESS_STALL_MS;
    if (typeof raw === "string" && raw.trim() === "") return ENGINE_DEFAULT_PROGRESS_STALL_MS;
    const value = Number(raw);
    if (!Number.isFinite(value)) return ENGINE_DEFAULT_PROGRESS_STALL_MS;
    if (value <= 0) return 0;
    return Math.max(ENGINE_MIN_PROGRESS_STALL_MS, Math.min(ENGINE_MAX_PROGRESS_STALL_MS, Math.round(value)));
}

/**
 * Backend 无进展兜底收敛阈值：由引擎 effective 推导（effective + 宽限）。
 * effective = 0 表示引擎关了 → 返回 0 = Backend 不据无进展判死（只留孤儿收敛）。
 * 不要再硬编码独立数字：阈值变化只改引擎側 effective / 上面的镜像常量。
 */
export function h3ChildNoProgressFallbackMs(engineStallMs: number): number {
    if (!(engineStallMs > 0)) return 0;
    return engineStallMs + H3_CHILD_NO_PROGRESS_GRACE_MS;
}

/**
 * waitForTerminal 无进展兜底判定（纯函数，便于单测）：
 * - engineStallMs = 0（引擎关闭）→ 永不据无进展判死；
 * - 否则静止时长超过「effective + 宽限」才判死（引擎本应在 effective 内
 *   给 watchdog_stalled + 终态，Backend 只是引擎进程死亡时的最后收口）。
 */
export function isH3ChildNoProgressFallbackExceeded(
    now: number, lastProgressAt: number, lastUpdatedAt: number, engineStallMs: number,
): boolean {
    const fallbackMs = h3ChildNoProgressFallbackMs(engineStallMs);
    if (!(fallbackMs > 0)) return false;
    if (now - lastProgressAt > fallbackMs) return true;
    return Number.isFinite(lastUpdatedAt) && now - lastUpdatedAt > fallbackMs;
}

/** 旧导出别名（兼容既有引用）：值已改为引擎默认 + 宽限，不再是独立 10 分钟。 */
export const H3_CHILD_NO_PROGRESS_STALE_MS = h3ChildNoProgressFallbackMs(ENGINE_DEFAULT_PROGRESS_STALL_MS);

/** 只重放仍被画布节点或 Clip 绑定的父任务；已收口的历史任务不会再改变画布。 */
export function boundH3ParentTaskIds(projects: CanvasProject[]): Set<string> {
    const ids = new Set<string>();
    for (const project of projects) {
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
        for (const node of nodes) {
            const metadata = recordOf(node.metadata);
            const nodeTaskId = String(metadata.runtimeTaskId || "");
            if (nodeTaskId) ids.add(nodeTaskId);
            const segments = Array.isArray(metadata.segments) ? metadata.segments : [];
            for (const segment of segments) {
                const clip = recordOf(segment);
                const parentTaskId = String(clip.parentTaskId || "");
                const status = String(clip.status || "");
                if (parentTaskId && (clip.runtimeTaskId || ["queued", "loading", "awaiting_confirmation"].includes(status))) ids.add(parentTaskId);
            }
        }
    }
    return ids;
}

export class H3IdempotencyConflictError extends Error {
    readonly code = "IDEMPOTENCY_CONFLICT";

    constructor(readonly taskId: string) {
        super(`H3 幂等键 ${taskId} 已用于其他任务或不同运行请求`);
        this.name = "H3IdempotencyConflictError";
    }
}

export class CanvasH3Runner {
    private readonly currentChildren = new Map<string, string>();
    private readonly wakeChildPoll = new Map<string, () => void>();
    private readonly executing = new Set<string>();
    /** 自动恢复调度去重：同一 task 在窗口内只挂一个定时器。 */
    private readonly recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();

    private readonly planner: H3RunPlanner;
    private readonly children: H3ChildSubmission;

    constructor(
        private readonly stores: Stores,
        private readonly events: BackendEventBus,
        // 原生 H3 本地链路已下线：H3 一律走「自选视频模型」，此依赖保留成可选只为兼容旧构造点。
        private readonly videoDispatcher?: CanvasVideoDispatcher,
    ) {
        this.planner = new H3RunPlanner(stores);
        this.children = new H3ChildSubmission(stores, events, videoDispatcher, {
            assertActive: id => this.assertActive(id),
            patchSegment: (...args) => this.patchSegment(...args),
            waitForTailFrameSource: (...args) => this.waitForTailFrameSource(...args),
            captureTailFrame: (...args) => this.captureTailFrame(...args),
        });
    }

    preview(input: H3RunInput, inspectedReferenceDigests?: Map<string, string>) {
        return this.planner.preview(input, inspectedReferenceDigests);
    }

    /** Read-only diagnosis; delegates to the shared module so HTTP and MCP agree. */
    diagnoseClips(input: Parameters<typeof diagnoseH3Clips>[1]) { return diagnoseH3Clips(this.stores, input); }

    previewFrozen(input: H3RunInput, project: CanvasProject, defaults: Record<string, unknown>) {
        return new H3RunPlanner(this.stores, { project, defaults }).preview(input);
    }

    /** Backend-only frozen planning: canonicalization is confined to a private copy. */
    startFrozen(input: H3RunInput, clientTaskId: string | undefined, project: CanvasProject, defaults: Record<string, unknown>) {
        const planner = new H3RunPlanner(this.stores, { project: structuredClone(project), defaults });
        const normalized = normalizeInput(input);
        const plan = planner.prepareFrozen(normalized);
        // A chain shares one parent, but each child must compare its own original
        // input (before seed normalization) against the live Clip at writeback.
        for (const clip of plan.plans) {
            clip.canvasInputHash = inputHash(effectiveTargetInput(project, clip.nodeId, clip.segmentId, defaults));
        }
        return this.start({ ...normalized, expectedPlanHash: undefined }, clientTaskId, plan);
    }

    start(input: H3RunInput, clientTaskId?: string, preparedPlan?: H3RunPlan) {
        const normalized = normalizeInput(input);
        // Replay immutable caller intent before consulting today's draft/defaults.
        // The persisted runPlan is execution history, not part of that intent.
        const existing = clientTaskId ? this.stores.tasks.get(clientTaskId) : null;
        if (existing) {
            if (existing.kind !== "canvas-h3-run" || h3RunIntentFingerprint(normalized) !== h3RunIntentFingerprint(existing.input as H3RunInput)) {
                throw new H3IdempotencyConflictError(existing.id);
            }
            return existing;
        }
        if (clientTaskId && this.stores.tasks.getTombstone?.(clientTaskId)) throw Object.assign(new Error(`TASK_HISTORY_PRUNED: ${clientTaskId}`), { code: "TASK_HISTORY_PRUNED", retryable: false });
        if (normalized.params?.confirmSecondPass === true) throw new Error("请通过 H3 确认接口继续原任务，不能另建二采任务");
        const project = this.stores.projects.get(normalized.projectId);
        if (!project) throw new Error(`画布不存在: ${normalized.projectId}`);
        // Confirm every pinned member before planning (which may canonicalize settings).
        // Replays returned above keep their original plan without consulting live input.
        const pins = normalized.expectedWorkflowRevisions;
        if (pins) {
            if (!normalized.segmentIds?.length || Object.keys(pins).length !== normalized.segmentIds.length
                || new Set(normalized.segmentIds).size !== normalized.segmentIds.length) {
                throw workflowRevisionChanged("固定版本未覆盖全部选中 Clip");
            }
            const validationProject = preparedPlan?.project || project;
            const node = (validationProject.nodes as Array<Record<string, unknown>>).find(item => item.id === normalized.nodeId);
            const metadata = recordOf(node?.metadata);
            const clips = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
            const defaults = this.planner.clips.defaults(preparedPlan?.defaults);
            const aiConfig = this.stores.settings.get("ai.config");
            for (const [segmentId, pin] of Object.entries(pins)) {
                const matches = clips.filter(clip => clip.id === segmentId);
                if (!normalized.segmentIds?.includes(segmentId) || matches.length !== 1) {
                    throw workflowRevisionChanged("固定版本的 Clip 已不在本次运行范围内");
                }
                const model = String(extractParams(matches[0], normalized.params || {}, metadata, defaults).selectedVideoModel || "").trim();
                assertWorkflowRevisionTarget(pin, model, resolveVideoEngineTarget(aiConfig, model));
            }
        }
        // 同一请求的重放必须在参数校验之前认出原任务：随机种子模式会把解析后的种子
        // 写回 Clip，重放请求里记的还是提交时的种子，按当前保存值比较会误判成参数偏差。
        const duplicate = this.planner.findActiveDuplicate(normalized);
        if (duplicate) {
            // 旧投影可能因同节点另一 Clip 占据顶层 taskId 而丢失；即使拒绝新提交，
            // 也恢复原任务的确认入口，不能让用户只看见重新生成按钮。
            if (duplicate.status === "awaiting_confirmation") this.projectAwaiting(duplicate);
            const pending = confirmationOf(duplicate).pending[0];
            const { runPlan: _frozen, ...originalInput } = duplicate.input as H3RunInput;
            const sameInput = stableH3Fingerprint(normalized) === stableH3Fingerprint(originalInput);
            const plan = pending && this.planner.plansForTask(duplicate).find((item) => item.nodeId === pending.nodeId && item.segmentId === pending.segmentId);
            const sameClip = plan && this.planner.clips.cacheState(normalized, plan, normalized.params || {}, new Map()).fingerprint === pending.firstPassFingerprint;
            // A keyed, explicit selection requires an exact receipt. Do not return
            // a different key that could disappear from the active set before replay.
            const requiresExactReceipt = Boolean(clientTaskId && normalized.requireMatchingOutput && (normalized.segmentId || normalized.segmentIds?.length));
            if (requiresExactReceipt || !sameInput || (duplicate.status === "awaiting_confirmation" && !sameClip)) {
                throw Object.assign(
                    new Error(`H3 Clip 正被任务 ${duplicate.id} 占用；请先完成或放弃该任务`),
                    { code: "H3_CLIP_OCCUPIED", taskId: duplicate.id },
                );
            }
            return duplicate;
        }
        const stages: Record<string, number> = {};
        let stageAt = performance.now();
        const mark = (name: string) => { const now = performance.now(); stages[name] = Math.round(now - stageAt); stageAt = now; };
        if (preparedPlan && normalized.expectedPlanHash) {
            throw Object.assign(new Error("生成预检已过期，请重新读取参数与预检"), { code: "STALE_H3_PREVIEW", preview: { diagnostics: [], planHash: "" } });
        }
        const { runPlan, blockedPlans } = preparedPlan
            ? { runPlan: preparedPlan, blockedPlans: [] }
            : this.planner.prepare(normalized, mark);
        if (pins && Object.keys(pins).some(segmentId => !runPlan.plans.some(plan => plan.nodeId === normalized.nodeId && plan.segmentId === segmentId))) {
            throw workflowRevisionChanged("固定版本的 Clip 未进入运行计划");
        }
        // Ordinary batches also need a frozen per-Clip editing baseline. The
        // planner has canonicalized the saved parameters and derived the formal
        // storyboard; use that accepted snapshot rather than the raw canvas row.
        if (!preparedPlan && runPlan.plans.length) {
            const current = { ...runPlan.project, id: normalized.projectId } as CanvasProject;
            for (const clip of runPlan.plans) {
                clip.ordinaryH3ControlHash = ordinaryH3ControlHash(current, clip.nodeId, clip.segmentId, runPlan.defaults);
            }
        }
        mark("buildRunPlan");
        if (blockedPlans.length) logger.warn("H3 批量运行跳过预检未通过的 Clip", { projectId: normalized.projectId, blocked: blockedPlans.map((item) => `${item.segmentId}: ${item.reason}`) });
        const frozenInput = { ...normalized, runPlan };
        const created = clientTaskId
            ? this.stores.tasks.create(clientTaskId, "canvas-h3-run", frozenInput, {})
            : this.stores.tasks.create("canvas-h3-run", frozenInput, {});
        mark("taskCreate");
        const task = this.stores.tasks.update(created.id, { result: { plans: runPlan.plans } });
        this.publish(task, "task.created");
        mark("taskUpdatePublish");
        if (Object.values(stages).reduce((sum, ms) => sum + ms, 0) >= 200) logger.warn("h3-start-stages", { ...stages, plans: runPlan.plans.length });
        this.bindParent(task);
        void this.runWithSlot(task).catch((error) => this.fail(task.id, error));
        return task;
    }

    resume(task: RuntimeTask) {
        if (task.kind === "canvas-h3-run" && task.status === "awaiting_confirmation") {
            this.projectAwaiting(task);
            return task;
        }
        if (task.kind !== "canvas-h3-run" || !["queued", "running"].includes(task.status)) return task;
        void this.runWithSlot(task).catch((error) => this.fail(task.id, error));
        return task;
    }

    /** 用户决议只允许当前待确认的单段；持久 CAS 成功后才唤醒驱动器。 */
    resolveConfirmation(id: string, request: H3ConfirmationAction): RuntimeTask {
        const current = this.stores.tasks.get(id);
        if (!current || current.kind !== "canvas-h3-run") throw new Error("找不到 H3 父任务");
        const confirmation = confirmationOf(current);
        const pending = confirmation.pending[0];
        const previousDecision = [...this.stores.tasks.events(id)].reverse().find((item) => item.type === "h3_decision" && String(item.payload.segmentId) === request.segmentId && Number(item.payload.expectedRevision) === request.expectedRevision);
        if (previousDecision) {
            if (previousDecision.payload.action === request.action) return current;
            throw new Error("H3 决议冲突，请刷新任务");
        }
        if (current.status !== "awaiting_confirmation" || !pending) {
            throw new Error("H3 任务不是待确认状态或决议冲突");
        }
        if (request.segmentId !== pending.segmentId || request.expectedRevision !== confirmation.revision) throw new Error("H3 确认快照已变化，请刷新后重试");
        const input = normalizeInput(current.input as H3RunInput);
        const project = this.stores.projects.get(input.projectId);
        const node = project && (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === pending.nodeId);
        const segment = Array.isArray(recordOf(node?.metadata).segments) ? (recordOf(node?.metadata).segments as H3Segment[]).find((item) => item.id === pending.segmentId) : undefined;
        if (!segment || segment.firstPassReady !== true || String(segment.firstPassFingerprint || "") !== pending.firstPassFingerprint || String(segment.firstPassResult || "") !== pending.firstPassResult || String(segment.runtimeTaskId || "") !== id || (segment.parentTaskId && segment.parentTaskId !== id)) throw new Error("H3 一采或节点绑定已变化，请刷新后重试");
        const plans = this.planner.plansForTask(current);
        const plan = plans.find((item) => item.nodeId === pending.nodeId && item.segmentId === pending.segmentId);
        if (!plan) throw new Error("H3 目标 Clip 已从执行计划中移除");
        const frozenProject = this.planner.clips.projectFor(input);
        const frozenNodes = Array.isArray(frozenProject.nodes) ? frozenProject.nodes as Array<Record<string, unknown>> : [];
        const frozenNode = frozenNodes.find((item) => String(item.id) === pending.nodeId);
        const frozenMetadata = recordOf(frozenNode?.metadata);
        const frozenSegment = (Array.isArray(frozenMetadata.segments) ? frozenMetadata.segments as H3Segment[] : []).find((item) => item.id === pending.segmentId);
        if (!frozenSegment) throw new Error("H3 运行快照缺少目标 Clip");
        let inFlight: H3Confirmation["inFlight"];
        if (request.action === "confirm") {
            const defaults = this.planner.clips.defaults(input.runPlan?.defaults);
            const frozenOverride = withPlannedSeed(input, plan, input.params || {});
            const frozenParams = extractParams(frozenSegment, frozenOverride, frozenMetadata, defaults);
            const kind = h3ConfirmationKind(frozenSegment, frozenParams);
            const firstChild = this.stores.tasks.get(pending.firstPassChildTaskId);
            if (!kind || (kind === "latent") !== (firstChild?.params.latentConfirmationPhase === "first")) throw new Error("待确认一采与生成模式不匹配，不能转为另一种二采；请保留一采或放弃后重新生成");
            const completedFingerprints = new Map(this.stores.tasks.events(id)
                .filter((event) => (event.type === "clip_completed" || event.type === "clip_reused") && event.payload.fingerprint)
                .map((event) => [`${event.payload.nodeId}:${event.payload.segmentId}`, String(event.payload.fingerprint)]));
            const cache = this.planner.clips.cacheState(input, plan, { ...input.params, confirmSecondPass: true }, completedFingerprints);
            if (![cache.fingerprint, cache.historicalFirstPassFingerprint, cache.legacyFingerprint, cache.loggedLegacyFingerprint].includes(pending.firstPassFingerprint)) throw new Error("H3 参数或上游已变化，请重新生成一采");
            const attempt = this.stores.tasks.events(id).filter((item) => item.type === "h3_decision" && item.payload.action === "confirm" && item.payload.segmentId === pending.segmentId).length + 1;
            inFlight = { nodeId: pending.nodeId, segmentId: pending.segmentId, action: "confirm", attempt, childTaskId: h3ChildId(id, pending.nodeId, pending.segmentId, "second_pass", attempt), postpassParams: extractParams(frozenSegment, { ...frozenOverride, ...pickH3PostpassParams(recordOf(request.postpassParams), frozenParams.latentUpscaleEnabled === true), confirmSecondPass: true }, frozenMetadata, defaults) };
        }
        const nextConfirmation: H3Confirmation = { ...confirmation, revision: confirmation.revision + 1, ...(inFlight ? { inFlight } : {}) };
        if (!inFlight) delete nextConfirmation.inFlight;
        const status = request.action === "discard" ? "cancelled" : "running";
        const result = { ...recordOf(current.result), phase: request.action === "discard" ? "complete" : inFlight ? "second_pass" : "remaining", confirmation: nextConfirmation };
        const updated = this.stores.tasks.transitionH3(id, "awaiting_confirmation", confirmation.revision, { status, result, error: null }, { type: "h3_decision", payload: { action: request.action, nodeId: pending.nodeId, segmentId: pending.segmentId, firstPassFingerprint: pending.firstPassFingerprint, expectedRevision: request.expectedRevision, ...(inFlight ? { childTaskId: inFlight.childTaskId } : {}) } });
        if (!updated) throw new Error("H3 决议已被其他请求处理，请刷新任务");
        this.publish(updated, "task.updated");
        if (request.action === "discard") {
            this.restoreDiscardedOutput(updated, pending);
            this.finishParentNode(updated, "cancelled");
        } else {
            void this.runWithSlot(updated).catch((error) => this.fail(id, error));
        }
        return this.stores.tasks.get(id)!;
    }

    private restoreDiscardedOutput(task: RuntimeTask, pending: PendingH3) {
        const projectId = String(task.input.projectId);
        const project = this.stores.projects.get(projectId);
        const node = (project?.nodes as Array<Record<string, unknown>> | undefined)?.find(n => n.id === pending.nodeId);
        const rows = recordOf(node?.metadata).segments;
        const clip = Array.isArray(rows) ? rows.map(recordOf).find(c => c.id === pending.segmentId) : undefined;
        // A terminal decision may replay long after another generation took over.
        // A released Clip also belongs to the current selection, not the old decision.
        if (!project || clip?.runtimeTaskId !== task.id || (clip.parentTaskId && clip.parentTaskId !== task.id)
            || clip.firstPassFingerprint !== pending.firstPassFingerprint || clip.firstPassResult !== pending.firstPassResult) return;
        const keepSelection = manualSelectionWins(clip, selectionAtStart(task, pending.nodeId, pending.segmentId));
        const previous = pending.previousOutput;
        this.stores.projects.applyOperations(projectId, Number(project.revision || 0), [{
            type: "update_h3_segment", nodeId: pending.nodeId, segmentId: pending.segmentId,
            expectedFields: { runtimeTaskId: task.id, parentTaskId: clip.parentTaskId, firstPassFingerprint: pending.firstPassFingerprint, firstPassResult: pending.firstPassResult },
            patch: {
                ...(keepSelection ? {} : { result: previous.result || "", resultStorageKey: previous.resultStorageKey || "", cacheFingerprint: previous.cacheFingerprint || "" }),
                firstPassReady: false, firstPassResult: "", firstPassStorageKey: "", firstPassFingerprint: "", runtimeTaskId: "", parentTaskId: "", status: keepSelection ? "success" : "cancelled",
            },
        }], { runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "H3 放弃一采" } });
    }

    /** Recover only children whose persisted parent, project and frozen Clip all agree. */
    private ownedChild(task: RuntimeTask, id: unknown, intent?: Record<string, unknown>) {
        const child = id ? this.stores.tasks.get(String(id)) : null;
        if (!child || (child.kind !== "canvas-video" && !child.kind.startsWith("comfyui:"))) return null;
        const projectId = task.input.projectId;
        const binding = recordOf(child.params.canvasBinding);
        const plans = (task.input as H3RunInput).runPlan?.plans ?? task.result?.plans;
        if (!Array.isArray(plans) || (child.params.parentTaskId && child.params.parentTaskId !== task.id)
            || (child.input.parentTaskId && child.input.parentTaskId !== task.id)) return null;
        if (child.params.parentTaskId && binding.projectId === projectId && binding.nodeId && binding.segmentId) {
            return plans.some(p => p.nodeId === binding.nodeId && p.segmentId === binding.segmentId)
                && (!intent || (intent.nodeId === binding.nodeId && intent.segmentId === binding.segmentId)) ? child : null;
        }
        // Older children recorded the owner in input only. With no canvasBinding,
        // require independent agreement from the exact live Clip; never infer from its name.
        if (intent || Object.keys(binding).length || child.input.parentTaskId !== task.id || child.input.projectId !== projectId) return null;
        const project = this.stores.projects.get(String(projectId));
        const node = (project?.nodes as Array<Record<string, unknown>> | undefined)?.find(n => n.id === child.input.nodeId);
        const clips = recordOf(node?.metadata).segments;
        return Array.isArray(clips) && clips.some(c => c.runtimeTaskId === child.id && c.parentTaskId === task.id
            && plans.some(p => p.nodeId === node?.id && p.segmentId === c.id)) ? child : null;
    }

    private lastIntendedChild(task: RuntimeTask) {
        const intent = this.stores.tasks.events(task.id).findLast(event => event.type === "child_intent")?.payload;
        return intent ? this.ownedChild(task, intent.childTaskId, intent) : null;
    }

    /** Reconcile a lost execution loop using the persisted child only; never resume a batch here. */
    async reconcileOrphanedRunning(selected: RuntimeTask) {
        if (selected.kind !== "canvas-h3-run" || selected.status !== "running" || this.executing.has(selected.id)) return false;
        let task = this.stores.tasks.get(selected.id);
        if (task?.status !== "running") return false;
        if (task.result?.stopAfterCurrent === true) { await this.cancel(task.id); return true; }
        if (task.params.h3LocalQueue) {
            this.executing.add(task.id);
            const id=task.id;
            void this.runIndependentQueue(task,task.params.h3LocalQueue as H3LocalQueue,true)
                .finally(()=>this.executing.delete(id));
            return true;
        }
        const pointer = task.result?.currentChildTaskId;
        let child = this.ownedChild(task, pointer);
        if (child && ["queued", "running"].includes(child.status) && !this.isHeldVideoChild(child)) {
            this.videoDispatcher?.resumeOriginalObservation?.(child);
            return false;
        }
        // child_intent and child creation precede the parent pointer. If the process
        // died in that gap, reconnect the exact job; never submit the request again.
        const intended = this.lastIntendedChild(task);
        if (intended && intended.id !== child?.id) {
            child = intended;
            task = this.update(task.id, { result: { ...task.result, currentChildTaskId: child.id, currentChildKind: child.kind } });
        }
        if (child && archivedVideoReceipt(child)) {
            await this.adoptReconciledVideo(task, child);
            return true;
        }
        if (child?.status !== "succeeded" && child && this.isHeldVideoChild(child)) {
            this.parkForVideoReconciliation(task, child);
            return true;
        }
        if (child && !["failed", "cancelled", "succeeded"].includes(child.status)) {
            this.videoDispatcher?.resumeOriginalObservation?.(child);
            return Boolean(intended && intended.id !== pointer);
        }
        if (!child) {
            if (!pointer) return false;
            this.fail(task.id, "ENGINE_VIDEO_STATUS_UNVERIFIED: 无法核实原子任务或其归属，未重新提交，请按原任务核对");
            return true;
        }
        if (child.status !== "succeeded") {
            const binding = recordOf(child.params?.canvasBinding);
            if (child.kind === "canvas-video" && child.status === "failed" && child.params?.parentTaskId === task.id
                && child.result?.engineFailureCode === MISSING_RUNNER_NODE && binding.projectId === task.input.projectId && binding.nodeId && binding.segmentId) {
                this.update(task.id, { result: { ...task.result, clipFailures: [{ nodeId: binding.nodeId, segmentId: binding.segmentId,
                    message: child.error, code: MISSING_RUNNER_NODE }] } });
            }
            this.fail(task.id, child.error || "H3 子任务已失败，父任务执行循环已中断");
            return true;
        }
        this.executing.add(task.id);
        try {
            await this.replayArchivedClip(task, child);
        } catch (error) {
            if (this.stores.tasks.get(task.id)?.status === "running") this.fail(task.id, error);
        } finally {
            this.executing.delete(task.id);
        }
        return true;
    }

    private isHeldVideoChild(child: RuntimeTask) {
        return (child.status === "failed" || child.status === "cancelled" || Boolean(child.error))
            && videoSubmissionNeedsReconciliation(child, this.stores.tasks.events(child.id));
    }

    private parkForVideoReconciliation(parent: RuntimeTask, child: RuntimeTask) {
        const diagnostic = child.error?.includes("ENGINE_VIDEO_STATUS_UNVERIFIED") ? child.error
            : new EngineVideoStatusUnverified(child.error || "此 Clip 的引擎状态未确认", parent.id).message;
        const held = this.update(parent.id, { status: "failed", error: diagnostic, result: { ...parent.result,
            currentChildTaskId: child.id, currentChildKind: child.kind, phase: "awaiting_submission_reconciliation",
            submissionReviewChildTaskId: child.id, failureLayer: "submission_reconciliation" } });
        this.finishParentNode(held, "error", diagnostic, "submission_reconciliation", child.id);
    }

    /** Reattach a stopped H3 parent only to its persisted, exact child; no new Clip is dispatched. */
    async reclaim(parentId: string): Promise<RuntimeTask> {
        const parent = this.stores.tasks.get(parentId);
        if (!parent || parent.kind !== "canvas-h3-run" || !this.videoDispatcher) throw new Error("找不到可回捞的 H3 父任务");
        if(parent.params.h3LocalQueue){
            if(parent.status!=="running")throw new Error("该批次已结束，请在具体片段的原任务详情核对回执");
            const held=[...this.independentChildren(parent).values()].filter(child=>this.isHeldVideoChild(child));
            for(const child of held)await this.videoDispatcher.reclaim(child.id);

            if(!this.executing.has(parentId))await this.reconcileOrphanedRunning(parent);
            return this.stores.tasks.get(parentId)!;
        }
        if (this.executing.has(parentId) || !["failed", "cancelled", "running"].includes(parent.status)) throw new Error(`任务状态 ${parent.status} 不可回捞`);
        const child = this.ownedChild(parent, parent.result?.submissionReviewChildTaskId || parent.result?.currentChildTaskId)
            ?? this.lastIntendedChild(parent);
        if (!child || child.kind !== "canvas-video") throw new Error("没有可核实的原视频子任务");
        if (archivedVideoReceipt(parent) || archivedVideoReceipt(child) && parent.status === "cancelled") {
            // A later explicit recovery can populate the original task/log history.
            // Its released Clip and the parent's terminal disposition remain untouched.
            if (archivedVideoReceipt(child) && ["failed", "cancelled"].includes(child.status)) await this.videoDispatcher.reclaim(child.id);
            return parent;
        }
        if (child.status === "running" && !child.error) this.videoDispatcher.resumeOriginalObservation?.(child);
        const adopted = child.status === "succeeded" || (child.status === "running" && !child.error)
            ? this.stores.tasks.get(child.id)! : await this.videoDispatcher.reclaim(child.id);
        if (parent.status === "cancelled" && ["running", "succeeded"].includes(adopted.status)) this.rebindCancelledClip(parent, adopted);
        return this.adoptReconciledVideo(parent, adopted);
    }

    private rebindCancelledClip(parent: RuntimeTask, child: RuntimeTask) {
        const { projectId, nodeId, segmentId } = recordOf(child.params.canvasBinding);
        if (typeof projectId !== "string" || typeof nodeId !== "string" || typeof segmentId !== "string") return;
        const project = this.stores.projects.get(projectId);
        const node = (project?.nodes as Array<Record<string, unknown>> | undefined)?.find(item => item.id === nodeId);
        const clips = recordOf(node?.metadata).segments;
        const clip = Array.isArray(clips) ? clips.find(c => c.id === segmentId) : null;
        if (!project || !clip || clip.status !== "cancelled" || clip.recoverableVideoTaskId !== child.id
            || clip.runtimeTaskId || clip.parentTaskId) return;
        this.stores.projects.applyOperations(projectId, Number(project.revision || 0), [{
            type: "update_h3_segment", nodeId, segmentId,
            expectedFields: { status: "cancelled", recoverableVideoTaskId: child.id, runtimeTaskId: clip.runtimeTaskId, parentTaskId: clip.parentTaskId },
            patch: { runtimeTaskId: child.id, parentTaskId: parent.id }, patchDelete: ["recoverableVideoTaskId"],
        }], { runtimeWrite: true, source: { clientId: `task:${parent.id}`, kind: "task", label: "H3 回捞原视频" } });
    }

    private async adoptReconciledVideo(parent: RuntimeTask, adopted: RuntimeTask) {
        // A current active observer will settle this exact child through the existing
        // orphan sweep; do not re-enter the parent execution loop or restart its batch.
        const parentId = parent.id;
        const latest = this.stores.tasks.get(parentId)!;
        if (latest.status === "succeeded" || latest.status === "awaiting_confirmation"
            || (latest.status === "cancelled" && parent.status !== "cancelled")) return latest;
        if (archivedVideoReceipt(adopted)) {
            const binding = recordOf(adopted.params.canvasBinding);
            const archived = this.update(parentId, { status: "failed", error: adopted.error, result: { ...latest.result,
                phase: VIDEO_RECEIPT_ARCHIVED_PHASE, submissionReviewDisposition: "archived_unverified", failureLayer: "submission_archived",
                submissionReviewChildTaskId: undefined, archivedSubmissionChildTaskId: adopted.id,
                ...(binding.nodeId && binding.segmentId ? { submissionReviewArchivedClip: { nodeId: binding.nodeId, segmentId: binding.segmentId } } : {}) } });
            this.finishParentNode(archived, "error", adopted.error || "", "submission_archived");
            return archived;
        }
        if (this.isHeldVideoChild(adopted)) {
            this.parkForVideoReconciliation(latest, adopted);
            return this.stores.tasks.get(parentId)!;
        }
        const running = this.update(parentId, { status: "running", error: null, result: { ...latest.result,
            phase: "reconciling_submission", submissionReviewChildTaskId: undefined, currentChildTaskId: adopted.id, currentChildKind: adopted.kind } });
        await this.reconcileOrphanedRunning(running);
        return this.stores.tasks.get(parentId)!;
    }

    private async restoreParkedH3(selected: RuntimeTask, countMiss = false) {
        const parent = this.stores.tasks.get(selected.id);
        if (parent?.status !== "failed" || !this.videoDispatcher || this.executing.has(parent.id)) return false;
        const child = this.ownedChild(parent, parent.result?.submissionReviewChildTaskId);
        if (child?.kind !== "canvas-video") {
            // A deleted or foreign child cannot be queried by guessing its remote
            // identity. Count only a scheduled review; never modify the foreign row.
            const pointer = parent.result?.submissionReviewChildTaskId;
            if (!countMiss || typeof pointer !== "string" || !pointer) return false;
            const attempts = Number(parent.result?.submissionReviewAttempts || 0) + 1;
            if (attempts < 3) {
                this.stores.tasks.update(parent.id, { result: { ...parent.result, submissionReviewAttempts: attempts } });
                return false;
            }
            const message = `${VIDEO_RECEIPT_ARCHIVED}: 已连续核对 3 次，原子任务不存在或归属不符，已释放本段；原请求结果未知，没有重新提交`;
            const intent = this.stores.tasks.events(parent.id).findLast(e => e.type === "child_intent" && e.payload.childTaskId === pointer)?.payload;
            const archived = this.update(parent.id, { status: "failed", error: message, result: { ...parent.result,
                phase: VIDEO_RECEIPT_ARCHIVED_PHASE, submissionReviewDisposition: "archived_unverified", failureLayer: "submission_archived",
                submissionReviewChildTaskId: undefined, archivedSubmissionChildTaskId: pointer, submissionReviewAttempts: attempts,
                ...(intent?.nodeId && intent.segmentId ? { submissionReviewArchivedClip: { nodeId: intent.nodeId, segmentId: intent.segmentId } } : {}) } });
            this.finishParentNode(archived, "error", message, "submission_archived");
            return true;
        }
        if (child.status === "cancelled" && !archivedVideoReceipt(child) && child.result?.submissionReviewDisposition !== "released_cancelled") return false;
        if (child.status === "running" && !child.error) {
            this.videoDispatcher.resumeOriginalObservation(child);
        } else if (this.isHeldVideoChild(child)) {
            const recovered = await this.videoDispatcher.restoreParked(child, countMiss);
            if (!recovered) return false;
            await this.adoptReconciledVideo(parent, recovered);
            return true;
        } else if (child.status !== "succeeded" && child.status !== "failed" && child.status !== "cancelled") return false;
        await this.adoptReconciledVideo(parent, this.stores.tasks.get(child.id) ?? child);
        return true;
    }

    private async replayArchivedClip(task: RuntimeTask, child: RuntimeTask) {
        const input = normalizeInput(task.input as H3RunInput);
        const binding = recordOf(child.params.canvasBinding);
        const plans = input.runPlan?.plans || (Array.isArray(task.result?.plans) ? task.result.plans as H3Plan[] : []);
        const index = plans.findIndex(plan => plan.nodeId === binding.nodeId && plan.segmentId === binding.segmentId);
        if (index < 0 || binding.projectId !== input.projectId || child.params.parentTaskId !== task.id || child.kind !== "canvas-video")
            throw new Error("子任务与本次 H3 运行计划不匹配，已停止恢复");
        const plan = plans[index];
        const logId = String(binding.generationLogId || "");
        if (logId) {
            const log = this.stores.logs.get(logId);
            if (!log || log.projectId !== input.projectId || log.nodeId !== plan.nodeId || log.segmentId !== plan.segmentId ||
                (log.runtimeTaskId && log.runtimeTaskId !== child.id)) throw new Error("生成日志与原子任务不匹配，未恢复该视频");
        }
        const output = resultVideo(child);
        const key = String(output?.storageKey || "");
        if (!output || !key || !this.planner.clips.hasSelectedArchive({ resultStorageKey: key }) || !String(output.mimeType || "").startsWith("video/") || !String(this.stores.media.meta(key)?.mimeType || "").startsWith("video/"))
            throw new Error("成功子任务没有可用的本地视频，未重新生成");
        if (recordOf(child.result?.specification).status === "mismatch") throw new Error("恢复的子任务媒体规格不符");
        const target = (p: { nodeId?: unknown; segmentId?: unknown }) => JSON.stringify([p.nodeId, p.segmentId]);
        const events = this.stores.tasks.events(task.id);
        const receipts = events.filter(e => e.type === "clip_completed" || e.type === "clip_reused");
        const done = new Set(receipts.map(e => target(e.payload)));
        const prior = receipts.find(event => target(event.payload) === target(plan));
        if (prior && (prior.payload.childTaskId !== child.id || recordOf(prior.payload.output).storageKey !== key))
            throw new Error("当前子任务与已记录的 Clip 完成回执不一致");
        if (prior) {
            // A receipt can outlive its projection. Reapply only to the exact remaining binding.
            const segment = this.segmentFor(input.projectId, plan);
            if (segment.runtimeTaskId === child.id && (!segment.parentTaskId || segment.parentTaskId === task.id)) {
                if (!await writeBackH3Task(this.stores, this.events, child, { cacheFingerprint: String(prior.payload.fingerprint || ""), firstPassReady: false }))
                    throw new Error("Clip 在恢复期间已解除绑定，已保留原完成回执");
            }
        } else {
            const confirmation = confirmationOf(task);
            const inFlight = confirmation.inFlight;
            if (inFlight && inFlight.childTaskId !== child.id) {
                // Automatic confirmation persisted just before shutdown. Restore
                // the first-pass decision instead of dispatching the second pass.
                if (confirmation.pending[0]?.firstPassChildTaskId !== child.id || this.stores.tasks.get(inFlight.childTaskId))
                    throw new Error("当前子任务与二采回执不一致");
                const waiting = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "awaiting_confirmation",
                    result: { ...task.result, phase: "awaiting_confirmation", confirmation: { ...confirmation, inFlight: undefined, revision: confirmation.revision + 1 } } },
                    { type: "first_pass_ready", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: child.id, output } });
                if (waiting) { this.projectAwaiting(waiting); this.publish(waiting, "task.updated"); }
                return;
            }
            const previous = new Map(receipts.map(e => [`${e.payload.nodeId}:${e.payload.segmentId}`, e.payload]));
            const fingerprints = new Map([...previous].map(([k, v]) => [k, String(v.fingerprint || "")]));
            const override = inFlight?.postpassParams || this.planner.clips.continuationOverride(input, plan, input.params || {});
            const cache = this.planner.clips.cacheState(input, plan, override, fingerprints, previous);
            // A legacy parent without a frozen plan cannot certify today's inputs.
            if (!input.runPlan) cache.outputFingerprint = "";
            const previousMedia = receipts.map(e => recordOf(e.payload.output)).filter(media => media.url);
            const settled = await this.settleSuccessfulClip(task, plan, index, plans.length, child,
                { ...output, url: `/media/${encodeURIComponent(key)}` }, cache, previousMedia, confirmation, !!inFlight, true);
            if (!settled) throw new Error("Clip 已解除绑定或被其他任务接管，原子任务视频仍已保存");
            if (settled.status === "awaiting_confirmation") return;
            task = settled;
        }
        done.add(target(plan));
        const remainingClips = plans.filter(p => !done.has(target(p))).map(p => ({ nodeId: p.nodeId, segmentId: p.segmentId, clipNumber: p.numbering?.clipNumber }));
        if (remainingClips.length) {
            this.update(task.id, { result: { ...task.result, phase: "interrupted", remainingClips } });
            throw new Error(`生成批次已中断；已完成的视频已保存。剩余 ${remainingClips.length} 段未自动提交，请从剩余段重新预检并排队`);
        }
        this.finishSuccessfulRun(task);
    }

    /**
     * 启动时收敛「running 但没有当前子任务」的父任务：执行循环只存在于内存，进程重启后这类任务
     * 不可能再被推进；旧实现只在子任务已终态时收敛，于是 currentChildTaskId 为空（从未派发或已清空）
     * 的僵尸任务会永远 running —— 画布段永远 loading，且开发热重载会一直判定「有任务在跑」而拒绝重载。
     * 只在启动阶段调用；运行期巡检不能据此误杀两帧之间尚未派发子任务的正常任务。
     */
    reconcileOrphanedOnStartup(task: RuntimeTask) {
        if (task.kind !== "canvas-h3-run" || task.status !== "running") return false;
        if (task.params.h3LocalQueue || String(task.result?.currentChildTaskId || "")) return false;
        this.fail(task.id, "后端重启后该生成任务已没有执行循环，也没有在跑的子任务；已收敛为失败，可重新生成这一段");
        return true;
    }

    /**
     * 运行期收敛「父 running + currentChildTaskId 为空 + updated_at 长期不动」的僵尸父任务。
     * 根因：execute 的内存 executing 互斥在 startChild 之前断掉（热重载关停等）时，父任务
     * 永久 running 且从未派发子任务；reconcileOrphanedRunning 要求 childId 非空、
     * reconcileOrphanedOnStartup 只在启动阶段调用（运行期刚创建正派发的任务会被误杀）。
     * 正常派发在秒级内写 currentChildTaskId，阈值（见 H3_PARENT_NO_CHILD_STALE_MS）只针对
     * 「长时间完全不动」，故运行期调用不会误杀正在派发的任务；executing 中的活任务也不收；
     * 确认僵尸后走既有 fail 路径，经 finishParentNode 写回画布段 errorDetails。
     */
    reconcileNoChildStale(task: RuntimeTask, now = Date.now()) {
        if (task.kind !== "canvas-h3-run" || task.status !== "running") return false;
        if (task.params.h3LocalQueue || String(task.result?.currentChildTaskId || "")) return false;
        if (this.executing.has(task.id)) return false;
        const updatedAt = Date.parse(task.updatedAt || "");
        if (!Number.isFinite(updatedAt) || now - updatedAt <= H3_PARENT_NO_CHILD_STALE_MS) return false;
        this.fail(task.id, "父任务长时间无子任务派发，已收敛为失败，可重新生成");
        return true;
    }

    /**
     * 运行期僵尸父任务巡检。启动时的 reconcileOrphanedRunning 只跑一次：若子任务在
     * 巡检之后才超时失败（如本进程重启时子任务还在跑，1 小时后 waitVideo 超时），
     * 父任务与画布段会永远停在 running/loading。定时扫描补上这个窗口，只收敛
     * 「父 running + 当前子任务已有终态」的僵尸，不碰仍在执行的任务。
     * 同时收敛「父 running + 无当前子任务 + updated_at 长期不动」的僵尸（见 reconcileNoChildStale）。
     */
    startOrphanSweep(intervalMs = 30_000): () => void {
        let reviewCursor = "", journalCursor="", sweeping = false;
        const timer = setInterval(async () => {
            if (sweeping) return;
            sweeping = true;
            try {
                // Collect pages before writing any terminal states so later rows
                // cannot shift out of the snapshot during the sweep.
                const running: RuntimeTask[] = [];
                for (let offset = 0; ; offset += 200) {
                    const page = this.stores.tasks.list({ kind: "canvas-h3-run", status: "running", limit: 200, offset });
                    running.push(...page);
                    if (page.length < 200) break;
                }
                for (const task of running) {
                    if (task.status === "running") {
                        if (!await this.reconcileOrphanedRunning(task)) this.reconcileNoChildStale(task);
                    }
                }
                const journalIds=this.stores.tasks.listPendingEngineBatchJournalIds(journalCursor,8);
                journalCursor=journalIds.length===8?journalIds[journalIds.length-1]:"";
                await Promise.allSettled(journalIds.map(async id=>{
                    if(this.executing.has(id))return;
                    const task=this.stores.tasks.get(id);
                    if(task && ["succeeded","failed","cancelled"].includes(task.status)){
                        this.executing.add(id);
                        try{await replayEngineBatchJournal(this.stores,this.planner,task);}finally{this.executing.delete(id);}
                    }
                }));
                if (this.videoDispatcher) {
                    // One small rotating batch per tick, and at most one outstanding
                    // sweep. Only a verified original task can start an observer.
                    const ids = this.stores.tasks.listParkedVideoReviewIds(reviewCursor, 8);
                    reviewCursor = ids.length === 8 ? ids[ids.length - 1] : "";
                    await Promise.allSettled(ids.map(async id => {
                        const selected = this.stores.tasks.get(id);
                        if (!selected || (selected.status !== "failed" && selected.status !== "cancelled")) return;
                        if (selected.kind === "canvas-h3-run") {
                            await this.restoreParkedH3(selected, true);
                        } else if (selected.kind === "canvas-video") {
                            const owner = this.stores.tasks.get(String(selected.params.parentTaskId || ""));
                            // Bound H3 children have exactly one reviewer: their parent.
                            if (selected.status !== "cancelled" && owner && (owner.status === "cancelled" || owner.result?.submissionReviewChildTaskId === id
                                || ["running", "queued", "awaiting_confirmation"].includes(owner.status) && !owner.params.h3LocalQueue)) return;
                            await this.videoDispatcher!.restoreParked(selected, true);
                        }
                    }));
                }
            } catch { /* 巡检失败不影响下一次 */ }
            finally { sweeping = false; }
        }, intervalMs);
        timer.unref?.();
        return () => clearInterval(timer);
    }

    /**
     * 修复已落库的终态父任务：任务事件是权威结果，节点 metadata 只是投影。
     * 后端在写回窗口内重启，或旧版本静默吞掉回写失败时，节点可能长期停在 loading；
     * 启动时重放缺失的 Clip 回写，再按父任务终态收口节点状态。
     */
    async reconcileTerminal(task: RuntimeTask) {
        if (task.kind !== "canvas-h3-run" || !["succeeded", "failed", "cancelled", "awaiting_confirmation"].includes(task.status)) return;
        if (task.status === "awaiting_confirmation") { this.projectAwaiting(task); return; }
        if (task.status === "failed" && !task.params.h3LocalQueue && await this.restoreParkedH3(task)) return;
        const projectId = String((task.input as H3RunInput)?.projectId || "");
        if (!projectId) return;
        const abandoned = task.status === "cancelled" && this.stores.tasks.events(task.id).some((event) => event.type === "h3_decision" && event.payload.action === "discard") ? confirmationOf(task).pending[0] : null;
        if (abandoned) this.restoreDiscardedOutput(task, abandoned);
        else if (task.status === "cancelled") await this.cancelOwnedVideoChild(task);
        const completed = this.stores.tasks.events(task.id).filter((event) => event.type === "clip_completed");
        for (const event of completed) {
            const childId = String(event.payload.childTaskId || "");
            const child = childId ? this.stores.tasks.get(childId) : null;
            if (!child || !["succeeded", "failed", "cancelled"].includes(child.status)) continue;
            const nodeId = String(event.payload.nodeId || "");
            const segmentId = String(event.payload.segmentId || "");
            const project = this.stores.projects.get(projectId);
            const node = project && (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === nodeId);
            const segments = node ? recordOf(node.metadata).segments : undefined;
            const segment = Array.isArray(segments) ? segments.find((item) => String(recordOf(item).id || "") === segmentId) as Record<string, unknown> | undefined : undefined;
            const output = resultVideo(child);
            const expectedStatus = child.status === "succeeded" ? "success" : child.status === "cancelled" ? "cancelled" : "error";
            const alreadyWritten = segment && String(segment.status || "") === expectedStatus && !String(segment.runtimeTaskId || "")
                && (!output || String(segment.resultStorageKey || "") === String(output.storageKey || ""));
            if (alreadyWritten) continue;
            await writeBackH3Task(this.stores, this.events, child);
        }
        const held = this.ownedChild(task, task.result?.submissionReviewChildTaskId);
        this.finishParentNode(task, task.status === "succeeded" ? "success" : task.status === "cancelled" ? "cancelled" : "error",
            task.error || "", held ? "submission_reconciliation" : "", held?.id);
    }

    async cancel(id: string): Promise<RuntimeTask> {
        const current = this.stores.tasks.get(id);
        if (current?.status === "cancelled") return current;
        if (current?.status === "awaiting_confirmation") {
            // Stop also releases an unconfirmed first pass using the existing
            // revision-checked discard, restoring the previously selected output.
            const confirmation = confirmationOf(current);
            const pending = confirmation.pending[0];
            if (!pending) throw new Error("H3 待确认任务缺少一采快照，无法安全恢复原成片");
            return this.resolveConfirmation(id, { action: "discard", segmentId: pending.segmentId, expectedRevision: confirmation.revision });
        }
        if (!current || !["queued", "running"].includes(current.status)) throw new Error(`任务状态 ${current?.status || "missing"} 不可取消`);
        // Commit the local decision before the execution loop can dispatch another Clip.
        let task = this.stores.tasks.cancel(id);
        this.wakeChildPoll.get(id)?.();
        let held: RuntimeTask | undefined;
        try {
            const stopped = await this.cancelOwnedVideoChild(current);
            if (stopped && this.isHeldVideoChild(stopped)) {
                held = stopped;
                task = this.stores.tasks.update(id, { result: { ...task.result, submissionReviewChildTaskId: held.id } });
            }
        } finally {
            this.finishParentNode(task, "cancelled", held
                ? new EngineVideoStatusUnverified("画布已停止等待，但原引擎任务尚未确认停止", id).message : "任务已停止",
                held ? "submission_reconciliation" : "", held?.id);
            this.publish(task, "task.updated");
        }
        return task;
    }

    private async cancelOwnedVideoChild(parent: RuntimeTask) {
        if(parent.params.h3LocalQueue){
            // Cancel every exact admitted/queued child, not just the last pointer.
            for(const child of this.independentChildren(parent).values()){
                const stopped=["queued","running"].includes(child.status)&&this.videoDispatcher?this.videoDispatcher.cancel(child.id):child;
                if(stopped.status==="cancelled"&&!this.isHeldVideoChild(stopped))await writeBackH3Task(this.stores,this.events,stopped);
                if(this.isHeldVideoChild(stopped)){
                    const binding=recordOf(stopped.params.canvasBinding);
                    const project=this.stores.projects.get(String(parent.input.projectId));
                    const node=(project?.nodes as Record<string,unknown>[]|undefined)?.find(n=>n.id===binding.nodeId);
                    const segments=recordOf(node?.metadata).segments;
                    const live=Array.isArray(segments)?segments.find(s=>s.id===binding.segmentId):undefined;
                    if(live?.runtimeTaskId===stopped.id&&live.parentTaskId===parent.id)this.patchSegment(String(parent.input.projectId),String(binding.nodeId),String(binding.segmentId),{
                        status:"cancelled",runtimeTaskId:"",parentTaskId:"",recoverableVideoTaskId:stopped.id,errorDetails:stopped.error||"原任务尚待核对",failureLayer:"submission_reconciliation"});
                }
            }
            return;
        }
        const child = this.ownedChild(parent, this.currentChildren.get(parent.id))
            ?? this.lastIntendedChild(parent) ?? this.ownedChild(parent, parent.result?.currentChildTaskId);
        if (child?.kind !== "canvas-video" || !this.videoDispatcher) return;
        const stopped = ["queued", "running"].includes(child.status) ? this.videoDispatcher.cancel(child.id) : child;
        if (stopped.status === "cancelled" && !stopped.result?.submissionReviewDisposition && !this.isHeldVideoChild(stopped)) await writeBackH3Task(this.stores, this.events, stopped);
        return stopped;
    }

    /**
     * H3 父任务的统一执行入口：和图片/文字/音频一样经过渠道并发闸门。
     * 未配置全局渠道并发上限（0）时完全沿用原路径；超限时任务保持 queued，
     * 拿到槽位才真正执行，父任务进入等待确认或终态后 execute 返回并释放槽位。
     * start/resume/确认决议/竞态重跑全部走这里，避免某条入口绕过配额。
     */
    private runWithSlot(task: RuntimeTask): Promise<void> {
        return withChannelSlot(this.stores, "video", undefined, () => this.execute(task), waitReasonHooks(this.stores, task.id, null));
    }

    private async execute(initial: RuntimeTask) {
        if (this.executing.has(initial.id)) return;
        this.executing.add(initial.id);
        let batchQueue:Awaited<ReturnType<typeof holdEngineBatchQueue>>|undefined;
        let releaseBatchHolds: (() => Promise<void>) | undefined;
        let batchBindings:Awaited<ReturnType<typeof registerEngineBatch>>=new Map();
        let journalPlans:H3Plan[]=[];
        const journalReported=new Set<string>();
        const report=async(plan:H3Plan,state:Parameters<typeof reportEngineBatch>[4],error?:string)=>{
            await reportEngineBatch(this.stores,initial.id,batchBindings,plan,state,error);
            if(state!=="awaiting_confirmation"&&state!=="reconciling")journalReported.add(batchSegmentKey(plan.nodeId,plan.segmentId));
        };
        try {
            const input = normalizeInput(initial.input as H3RunInput);
            let task = this.stores.tasks.get(initial.id)!;
            if (!task || !["queued", "running"].includes(task.status)) return;
            if (task.result?.stopAfterCurrent === true) { await this.cancel(task.id); return; }
            if (task.status === "queued") task = this.update(task.id, { status: "running" });
            const plans = this.planner.plansForTask(task);
            journalPlans=plans;
            try{batchBindings=await registerEngineBatch(this.stores,this.planner,task,input,plans);}catch{/* 日志不改变生成权限 */}
            if(batchBindings.size)batchQueue=await holdEngineBatchQueue(batchBindings.values());
            // skipCompleted 全部完成时计划为空：这是成功空跑，交给下方终态收口
            // （task.completed + finishParentNode success），不生成任何 Clip。
            // 非 skipCompleted 的空计划仍是契约错误，保持原报错。
            if (!plans.length && input.skipCompleted !== true) throw new Error("没有符合条件的 H3 Clip");
            // 持有网关批次标志直到整批结束：避免串行段间短暂空闲被网关误判为整批跑完而停掉本地引擎。
            if (plans.length) {
                try {
                    const models = new Set<string>();
                    for (const plan of plans) {
                        const { segment, metadata, defaults } = this.planner.clips.read(input, plan);
                        const params = extractParams(segment, input.params || {}, metadata, defaults);
                        models.add(String(params.selectedVideoModel || ""));
                    }
                    // Each execution owns its own lease, including overlapping finally/resume.
                    const holdId = `h3-${randomUUID()}`;
                    releaseBatchHolds = await acquireLocalBatchHolds(this.stores.settings.get("ai.config"), holdId, models);
                } catch { /* 批次持有登记是尽力而为，绝不阻塞生成主流程 */ }
            }
            if(task.params.h3LocalQueue){
                await this.runIndependentQueue(task,task.params.h3LocalQueue as H3LocalQueue,true,batchBindings);
                for(const p of plans)journalReported.add(batchSegmentKey(p.nodeId,p.segmentId));
                return;
            }
            const localQueue=await inspectH3LocalQueue(this.stores,this.planner,input,plans,batchBindings);
            this.assertActive(task.id);
            if(localQueue && !this.stores.tasks.events(task.id).some(e=>e.type==="child_intent") && this.claimIndependentClips(task,plans)){
                task=this.stores.tasks.update(task.id,{params:{h3LocalQueue:localQueue}});
                await this.runIndependentQueue(task,localQueue,false,batchBindings);
                // The independent runner owns the individual durable reports.
                for(const p of plans)journalReported.add(batchSegmentKey(p.nodeId,p.segmentId));
                return;
            }
            const effectiveFingerprints = new Map<string, string>();
            const parentEvents = this.stores.tasks.events(task.id);
            const completedByKey = new Map(parentEvents
                .filter((event) => event.type === "clip_completed" || event.type === "clip_reused" || event.type === "specification_mismatch")
                .map((event) => [`${event.payload.nodeId}:${event.payload.segmentId}`, event.payload]));
            const specificationMismatches = new Map(parentEvents
                .filter((event) => event.type === "specification_mismatch")
                .map((event) => [`${event.payload.nodeId}:${event.payload.segmentId}`, event.payload]));
            const completedOutput = () => plans.flatMap((item) => {
                const output = recordOf(completedByKey.get(`${item.nodeId}:${item.segmentId}`)?.output);
                return output.url ? [output] : [];
            });
            const resumeSeed = input.runPlan?.resumeSeed;
            if (resumeSeed) {
                const first = plans[0];
                if (first.nodeId !== resumeSeed.nodeId || first.continuation?.group !== resumeSeed.group
                    || first.continuation.index !== resumeSeed.previousIndex + 1) throw new Error("H3 续跑计划与潜变量种子不匹配");
                const live = this.stores.projects.get(input.projectId);
                const liveNode = (live?.nodes as Array<Record<string, unknown>> | undefined)?.find((node) => String(node.id || "") === first.nodeId);
                const liveSegments = recordOf(liveNode?.metadata).segments as H3Segment[] | undefined;
                const predecessor = liveSegments?.[first.segmentIndex - 1];
                if (predecessor?.id !== resumeSeed.sourceSegmentId || predecessor.resultStorageKey !== resumeSeed.sourceStorageKey) {
                    throw new Error("Clip 续跑前上一段活动成片已改变，请重新提交本次任务");
                }
            }
            const failedSources = new Map<string, { segmentId: string; message: string }>();
            const clipFailures: Array<{ nodeId: string; segmentId: string; message: string; code?: typeof MISSING_RUNNER_NODE }> = [];
            for (let planIndex = 0; planIndex < plans.length; planIndex++) {
                // 每段之间让出事件循环：Clip 投影是整画布同步写入（实测单次 ops 约 430ms），
                // 连续多段不让出会把 Backend 单线程占满，健康检查与其他接口一起卡住。
                if (planIndex > 0) await new Promise<void>((resolve) => setImmediate(resolve));
                this.assertActive(task.id);
                const plan = plans[planIndex];
                const key = `${plan.nodeId}:${plan.segmentId}`;
                const completed = completedByKey.get(key);
                if (completed) {
                    const segment = this.segmentFor(input.projectId, plan);
                    const fingerprint = String(completed.fingerprint || segment.cacheFingerprint || "");
                    if (fingerprint) effectiveFingerprints.set(key, fingerprint);
                    await report(plan,specificationMismatches.has(key)?"failed":parentEvents.some(e=>e.type==="clip_reused"&&e.payload.nodeId===plan.nodeId&&e.payload.segmentId===plan.segmentId)?"reused":"written_back",specificationMismatches.has(key)?String(completed.error||"成片规格不符"):undefined);
                    continue;
                }
                // Never let one failed source abort an unrelated later Clip, or
                // satisfy its dependents with the older selected take.
                const frozenClip = this.planner.clips.read(input, plan);
                const edge = h3PreviousClip(frozenClip.project, plan.nodeId, plan.segmentId, frozenClip.segments[plan.segmentIndex - 1]);
                if (edge.previous?.id && (edge.previous.tailFrameContinuation || edge.previous.videoContinuation)) {
                    const sourceKey = JSON.stringify([edge.nodeId, edge.previous.id]);
                    const failure = failedSources.get(sourceKey);
                    const mismatch = specificationMismatches.get(`${edge.nodeId}:${edge.previous.id}`);
                    const source = failure || (mismatch && { segmentId: edge.previous.id, message: String(mismatch.error || "成片规格不符") });
                    if (source) {
                        const message = `接续链阻塞于 Clip「${source.segmentId}」：${source.message}`;
                        clipFailures.push({ nodeId: plan.nodeId, segmentId: plan.segmentId, message });
                        failedSources.set(JSON.stringify([plan.nodeId, plan.segmentId]), source);
                        await report(plan,"blocked",message);
                        continue;
                    }
                }
                let confirmation = confirmationOf(task);
                const pending = confirmation.pending.find((item) => item.nodeId === plan.nodeId && item.segmentId === plan.segmentId);
                const inFlight = confirmation.inFlight;
                const secondPass = Boolean(pending && inFlight?.nodeId === plan.nodeId && inFlight?.segmentId === plan.segmentId);
                if (pending && !secondPass) {
                    // keep_first_pass 决议已持久化，节点投影与 completed 事件可安全重放。
                    const keptFingerprint = pending.outputFingerprint || pending.firstPassFingerprint;
                    effectiveFingerprints.set(key, keptFingerprint);
                    const keepSelection = manualSelectionWins(this.segmentFor(input.projectId, plan), selectionAtStart(task, plan.nodeId, plan.segmentId));
                    this.patchSegment(input.projectId, plan.nodeId, plan.segmentId, { ...(keepSelection ? {} : { result: pending.firstPassResult, resultStorageKey: pending.firstPassStorageKey || "", cacheFingerprint: keptFingerprint }), firstPassReady: false, status: "success", runtimeTaskId: "", parentTaskId: "" });
                    const output = { url: pending.firstPassResult, storageKey: pending.firstPassStorageKey, mimeType: "video/mp4" };
                    task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "running", progress: Math.min(0.99, (planIndex + 1) / plans.length), result: { ...recordOf(task.result), phase: "remaining", confirmation: { ...confirmation, cursor: planIndex + 1, pending: [], revision: confirmation.revision + 1 }, media: [...completedOutput(), output] } }, { type: "clip_completed", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: pending.firstPassChildTaskId, output, fingerprint: keptFingerprint, batchState: completedBatchState(this.segmentFor(input.projectId, plan), pending.firstPassChildTaskId, output) } })!;
                    if (!task) throw new Error("H3 保留一采决议冲突");
                    completedByKey.set(key, { output, fingerprint: keptFingerprint, childTaskId: pending.firstPassChildTaskId });
                    this.publish(task, "task.updated");
                    await report(plan,"written_back");
                    continue;
                }
                const override = secondPass ? inFlight!.postpassParams : withPlannedSeed(input, plan, this.planner.clips.continuationOverride(input, plan, input.params || {}));
                if (!secondPass && !input.runPlan) this.ensureCanonicalSegmentSubmission(input.projectId, plan, override);
                const cache = this.planner.clips.cacheState(input, plan, override, effectiveFingerprints, completedByKey);
                effectiveFingerprints.set(key, cache.outputFingerprint);
                // Cached MP4 files do not carry the latent context saved under this new run id.
                if (!plan.continuation && !input.forceRegenerate && !secondPass && !confirmation.prepared && !confirmation.pending.length && cache.segment.inputOutdated !== true && cache.output) {
                    const output = cache.output;
                    const reusedFingerprint = output.cacheFingerprint;
                    effectiveFingerprints.set(key, reusedFingerprint);
                    task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "running", progress: Math.min(0.99, (planIndex + 1) / plans.length), result: { ...recordOf(task.result), confirmation: { ...confirmation, cursor: planIndex + 1, revision: confirmation.revision + 1 }, media: [...completedOutput(), output] } }, { type: "clip_reused", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, output, fingerprint: reusedFingerprint } })!;
                    if (!task) throw new Error("H3 缓存复用冲突");
                    completedByKey.set(key, { output, fingerprint: reusedFingerprint });
                    await report(plan,"reused");
                    continue;
                }
                if (!secondPass && h3ConfirmationKind(cache.segment, cache.params) && !confirmation.prepared) {
                    const previousOutput = { result: cache.segment.result, resultStorageKey: cache.segment.resultStorageKey, cacheFingerprint: String(cache.segment.cacheFingerprint || "") };
                    task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "running", result: { ...recordOf(task.result), phase: "first_pass", confirmation: { ...confirmation, cursor: planIndex, prepared: previousOutput, revision: confirmation.revision + 1 } } }, { type: "h3_first_pass_prepared", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId } })!;
                    if (!task) throw new Error("H3 一采快照持久化冲突");
                    confirmation = confirmationOf(task);
                }
                const childId = secondPass ? inFlight!.childTaskId : h3ChildId(task.id, plan.nodeId, plan.segmentId, "first_pass", 1);
                let child = this.stores.tasks.get(childId);
                const pin = workflowPinFor(input.expectedWorkflowRevisions, plan.segmentId);
                if (child && pin && !sameWorkflowPin(pin, child.input.workflowRevisionPin as WorkflowRevisionPin | undefined)) {
                    throw workflowRevisionChanged("历史子任务与当前固定版本不一致");
                }
                if (!child) {
                    if(this.segmentFor(input.projectId,plan).archived===true)throw Error("段已归档，未提交："+plan.segmentId);
                    this.stores.tasks.addEvent(task.id, "child_intent", { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: childId, phase: secondPass ? "second_pass" : "first_pass" });
                    // Routing and input preparation can fail before a child exists.
                    // Own this exact Clip first so parent failure reaches its UI,
                    // while previous output and later, unstarted Clips stay intact.
                    this.patchSegment(input.projectId, plan.nodeId, plan.segmentId, {
                        status: "loading", parentTaskId: task.id, runtimeTaskId: task.id,
                        progress: 0, errorDetails: "", recoverableVideoTaskId: "",
                    });
                    child = await this.children.start(task, plan, override, childId, completedByKey, frozenClip,batchBindings.get(batchSegmentKey(plan.nodeId,plan.segmentId))?.binding);
                } else if (["queued", "running"].includes(child.status)) {
                    const decision = submissionDecision(child, this.stores.tasks.events(child.id));
                    if (child.kind === "canvas-video" && this.videoDispatcher && (decision === "reconcile" || decision === "observe")) this.videoDispatcher.resume(child);
                    else if (decision === "fail") child = this.stores.tasks.update(child.id, { status: "failed", error: "子任务既无远端提交回执，也无可安全重放的排队意图，拒绝重复提交" });
                    else if (decision === "reconcile") holdUnknownSubmission(this.stores.tasks, child.id, "子任务提交状态未确认，请核对远端任务后按原身份恢复");
                    else this.videoDispatcher?.resume(child);
                }
                this.assertActive(task.id);
                this.currentChildren.set(task.id, child.id);
                task = this.update(task.id, { result: { ...recordOf(task.result), currentChildTaskId: child.id, currentChildKind: child.kind } });
                // Equal Clip weights; only confirmation workflows split a Clip
                // into two orchestration phases (generation / confirmed postpass).
                // A native automatic two-pass workflow remains one child: its own
                // reported progress already covers both passes.
                const phaseWeight = h3ConfirmationKind(cache.segment, cache.params) ? 0.5 : 1;
                child = await this.waitForTerminal(task.id, child.id,
                    (planIndex + (secondPass ? 0.5 : 0)) / plans.length,
                    phaseWeight / plans.length);
                // Polling persists progress; never overwrite it with the pre-wait
                // snapshot on pause, failure, retry or Clip completion.
                await cleanupStoryboardCompositeDirectory(recordOf(child.params).storyboardCompositeTempDir);
                this.assertActive(task.id);
                task = this.stores.tasks.get(task.id)!;
                this.currentChildren.delete(task.id);
                if (archivedVideoReceipt(child)) {
                    try { await this.adoptReconciledVideo(task, child); }
                    finally {
                        const settled=this.stores.tasks.events(task.id).some(e=>e.type==="clip_completed"&&e.payload.nodeId===plan.nodeId&&e.payload.segmentId===plan.segmentId&&e.payload.childTaskId===child.id);
                        if(settled)await report(plan,"written_back");
                    }
                    return;
                }
                if (this.isHeldVideoChild(child)) {
                    this.parkForVideoReconciliation(task, child);
                    await report(plan,"reconciling",child.error||undefined);
                    return;
                }
                if (secondPass && child.status !== "succeeded") {
                    const restored = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "awaiting_confirmation", error: child.error || "二采失败，可以重试或保留一采", result: { ...recordOf(task.result), phase: "awaiting_confirmation", confirmation: { ...confirmation, inFlight: undefined, revision: confirmation.revision + 1 } } }, { type: "h3_second_pass_failed", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: child.id, error: child.error || "" } });
                    if (!restored) throw new Error("H3 二采失败状态冲突");
                    this.projectAwaiting(restored);
                    this.publish(restored, "task.updated");
                    await report(plan,"awaiting_confirmation",child.error||undefined);
                    return;
                }
                const output = resultVideo(child);
                if (recordOf(child.result?.specification).status === 'mismatch') {
                    const mismatch = {
                        nodeId: plan.nodeId,
                        segmentId: plan.segmentId,
                        segmentIndex: plan.segmentIndex,
                        childTaskId: child.id,
                        fingerprint: cache.fingerprint,
                        specification: child.result?.specification,
                        error: child.error || '',
                        ...(output ? { output } : {}),
                    };
                    await writeBackH3Task(this.stores, this.events, child);
                    this.stores.tasks.addEvent(task.id, 'specification_mismatch', mismatch);
                    specificationMismatches.set(key, mismatch);
                    completedByKey.set(key, mismatch);
                    effectiveFingerprints.set(key, cache.fingerprint);
                    task = this.update(task.id, {
                        progress: Math.min(0.99, (planIndex + 1) / plans.length),
                        result: { ...recordOf(task.result), phase: 'remaining', specificationMismatches: [...specificationMismatches.values()], media: completedOutput() },
                    });
                    await report(plan,"failed",String(mismatch.error||"成片规格不符"));
                    continue;
                }
                if (child.status !== "succeeded" || !output) {
                    const message = String(child.error || `Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 生成失败或缺少视频`);
                    const correction = child.status === "failed" && child.kind === "canvas-video" && child.result?.engineFailureCode === MISSING_RUNNER_NODE;
                    failedSources.set(JSON.stringify([plan.nodeId, plan.segmentId]), { segmentId: plan.segmentId, message });
                    clipFailures.push({ nodeId: plan.nodeId, segmentId: plan.segmentId, message, ...(correction ? { code: MISSING_RUNNER_NODE } : {}) });
                    const live = this.segmentFor(input.projectId, plan);
                    if ((!live.runtimeTaskId || live.runtimeTaskId === child.id) && (!live.parentTaskId || live.parentTaskId === task.id)) {
                        const keepSelection = manualSelectionWins(live, selectionAtStart(task, plan.nodeId, plan.segmentId));
                        this.patchSegment(input.projectId, plan.nodeId, plan.segmentId, { ...(keepSelection ? { status: "success", progress: 1, errorDetails: "", failureLayer: "" }
                            : { status: "error", errorDetails: message, failureLayer: correction ? "validation" : classifyH3Failure(message) }), runtimeTaskId: "", parentTaskId: "" });
                    }
                    await report(plan,"failed",message);
                    continue;
                }
                const settled = await this.settleSuccessfulClip(task, plan, planIndex, plans.length, child, output, cache, completedOutput(), confirmation, secondPass);
                if (!settled) {
                    const message = "终态回写失败";
                    failedSources.set(JSON.stringify([plan.nodeId, plan.segmentId]), { segmentId: plan.segmentId, message });
                    clipFailures.push({ nodeId: plan.nodeId, segmentId: plan.segmentId, message });
                    await report(plan,"failed",message);
                    continue;
                }
                task = settled;
                if (task.status === "awaiting_confirmation") {await report(plan,"awaiting_confirmation");return;}
                if (task.result?.phase === "second_pass") { planIndex--; continue; }
                completedByKey.set(key, { output, fingerprint: cache.outputFingerprint, childTaskId: child.id });
                await report(plan,"written_back");
            }
            const finished = this.stores.tasks.get(initial.id)!;
            if (finished.status !== "running") return;
            if (confirmationOf(finished).pending.length) return;
            const result = recordOf(finished.result);
            // 一次任务覆盖多段时，单段失败不能让后面的段不再执行：失败逐段记录，跑完再统一收口。
            if (clipFailures.length) {
                const failureSummary = clipFailures.map(item => `Clip「${item.segmentId}」：${item.message}`).join('；');
                const completedCount = Math.max(0, plans.length - clipFailures.length - specificationMismatches.size);
                const error = completedCount
                    ? `${failureSummary}；其余 ${completedCount} 个 Clip 已继续完成。`
                    : `${failureSummary}。`;
                task = this.stores.tasks.transitionH3(finished.id, "running", confirmationOf(finished).revision, {
                    status: "failed",
                    progress: 1,
                    error,
                    result: { ...result, phase: "complete_with_clip_failures", clipFailures, media: completedOutput() },
                }, { type: "h3_completed_with_clip_failures", payload: { taskId: finished.id, clipFailures } })!;
                if (!task) throw new Error("H3 分段失败收口状态冲突");
                this.publish(task, "task.failed");
                this.finishParentNode(task, "error", error, "clip");
                return;
            }
            // 空计划的成功空跑没有本轮 Clip，历史事件里的规格不符不能把它误判成失败。
            if (specificationMismatches.size && plans.length) {
                const mismatches = [...specificationMismatches.values()];
                const mismatchSummary = mismatches.map((item) => `Clip ${Number(item.segmentIndex || 0) + 1} ${String(item.error || '媒体规格不符')}`).join('；');
                const completedCount = Math.max(0, plans.length - mismatches.length);
                const error = completedCount
                    ? `${mismatchSummary}；其余 ${completedCount} 个 Clip 已继续完成。`
                    : `${mismatchSummary}。`;
                task = this.stores.tasks.transitionH3(finished.id, "running", confirmationOf(finished).revision, {
                    status: "failed",
                    progress: 1,
                    error,
                    result: { ...result, phase: "complete_with_specification_mismatches", specificationMismatches: mismatches, media: completedOutput() },
                }, { type: "h3_completed_with_specification_mismatches", payload: { taskId: finished.id, specificationMismatches: mismatches.map(({ output: _output, ...item }) => item) } })!;
                if (!task) throw new Error("H3 规格不符收口状态冲突");
                this.publish(task, "task.failed");
                this.finishParentNode(task, "error", error, "specification");
                return;
            }
            this.finishSuccessfulRun(finished);
        } catch(error) {
            const active=this.stores.tasks.get(initial.id);
            if(active?.status!=="cancelled"&&!active?.params.h3LocalQueue){
                const message=describeFailure(error);
                for(const plan of journalPlans)if(!journalReported.has(batchSegmentKey(plan.nodeId,plan.segmentId)))
                    await report(plan,"blocked",message);
            }
            throw error;
        } finally {
            this.currentChildren.delete(initial.id);
            const latest = this.stores.tasks.get(initial.id);
            if((latest?.status==="cancelled"||latest?.status==="failed")&&!latest.params.h3LocalQueue){
                for(const plan of journalPlans)if(!journalReported.has(batchSegmentKey(plan.nodeId,plan.segmentId)))
                    await report(plan,latest.status==="cancelled"?"cancelled":"blocked",latest.error||undefined);
            }
            await batchQueue?.release();
            this.executing.delete(initial.id);
            if (latest?.status === "running" && ["second_pass", "remaining"].includes(String(latest.result?.phase || "")) && latest.updatedAt !== initial.updatedAt && confirmationOf(latest).pending.length) {
                // 决议与上一轮执行退出竞态：上一轮释放互斥后再次唤醒。
                queueMicrotask(() => void this.runWithSlot(latest).catch((error) => this.fail(latest.id, error)));
            }
            await releaseBatchHolds?.();
        }
    }


    private claimIndependentClips(task:RuntimeTask,plans:H3Plan[]){
        const projectId=String(task.input.projectId),project=this.stores.projects.get(projectId);
        if(!project)return false;
        const ops:CanvasOperation[]=[];
        for(const p of plans){
            const live=this.segmentFor(projectId,p);
            if(live.parentTaskId&&live.parentTaskId!==task.id||live.runtimeTaskId&&live.runtimeTaskId!==task.id)return false;
            ops.push({type:"update_h3_segment",nodeId:p.nodeId,segmentId:p.segmentId,
                expectedFields:{runtimeTaskId:live.runtimeTaskId,parentTaskId:live.parentTaskId},
                patch:{status:"queued",parentTaskId:task.id,runtimeTaskId:task.id,progress:0,errorDetails:""}});
        }
        this.stores.projects.applyOperations(projectId,Number(project.revision||0),ops,{runtimeWrite:true,source:{clientId:`task:${task.id}`,kind:"task",label:"H3 批次登记"}});
        return true;
    }

    private independentChildren(parent:RuntimeTask){
        const children=new Map<string,RuntimeTask>();
        for(const event of this.stores.tasks.events(parent.id)){
            if(event.type!=="child_intent")continue;
            const child=this.ownedChild(parent,event.payload.childTaskId,event.payload);
            if(child?.kind==="canvas-video"&&event.payload.childTaskId===h3ChildId(parent.id,String(event.payload.nodeId),String(event.payload.segmentId),"first_pass",1)
                &&child.input.fixedLocalPromptQueue===recordOf(parent.params.h3LocalQueue).id)
                children.set(batchSegmentKey(String(event.payload.nodeId),String(event.payload.segmentId)),child);
        }
        return children;
    }

    private async runIndependentQueue(task:RuntimeTask,queue:H3LocalQueue,recovering:boolean,bindings?:Awaited<ReturnType<typeof registerEngineBatch>>){
        try{await this.executeIndependentQueue(task,queue,recovering,bindings);}
        catch(error){
            // Keep original bindings and receipts live if settlement itself fails.
            // The next orphan sweep observes only, never dispatches new work.
            const live=this.stores.tasks.get(task.id);
            if(live?.status==="running")this.update(task.id,{error:`批次回写待恢复：${describeFailure(error)}`});
        }
    }

    /** All members use the same attested local queue
     * proof. Keep at most the existing queue window active; settle each original
     * child as it finishes. After a restart, reconcile existing intents only. */
    private async executeIndependentQueue(initial:RuntimeTask,queue:H3LocalQueue,recovering:boolean,
        bindings:Awaited<ReturnType<typeof registerEngineBatch>>=new Map()){
        const input=normalizeInput(initial.input as H3RunInput),plans=this.planner.plansForTask(initial);
        const key=(p:H3Plan)=>batchSegmentKey(p.nodeId,p.segmentId);
        const byKey=new Map(plans.map(p=>[key(p),p]));
        const dependencies=new Map(plans.map(p=>[key(p),localQueueDependency(this.planner,input,p)]));
        const sourceKey=(p:H3Plan)=>{const source=dependencies.get(key(p));return source?batchSegmentKey(source.nodeId,source.segmentId):undefined;};
        let task=initial;
        if(recovering&&!bindings.size){
            try{bindings=await registerEngineBatch(this.stores,this.planner,task,input,plans);}catch{/* durable report replay */}
        }
        const inflight=new Set<string>();
        const errors=new Map<string,string>();
        const done=new Map<string,Record<string,unknown>>();
        const completedByKey=new Map<string,Record<string,unknown>>();
        const fingerprints=new Map<string,string>();
        const retainCompletion=(p:H3Plan,payload:Record<string,unknown>)=>{
            const id=`${p.nodeId}:${p.segmentId}`;
            completedByKey.set(id,payload);
            fingerprints.set(id,String(payload.fingerprint||""));
            done.set(key(p),recordOf(payload.output));
        };
        const completionInputs=(p:H3Plan)=>{
            const source=dependencies.get(key(p));
            const id=source?`${source.nodeId}:${source.segmentId}`:"";
            return {completed:new Map(id&&completedByKey.has(id)?[[id,completedByKey.get(id)!]]:[]),
                fingerprints:new Map(id&&fingerprints.has(id)?[[id,fingerprints.get(id)!]]:[])};
        };
        const assertSelectedSource=(p:H3Plan)=>{
            const source=dependencies.get(key(p));if(!source)return;
            const receipt=completedByKey.get(`${source.nodeId}:${source.segmentId}`);
            const output=recordOf(receipt?.output),storageKey=String(output.storageKey||"");
            const live=this.segmentFor(input.projectId,{nodeId:source.nodeId,segmentId:source.segmentId} as H3Plan);
            if(!storageKey||live.resultStorageKey!==storageKey||selectedH3Take(live)?.taskId!==receipt?.childTaskId
                ||!selectedVideoArchiveDigest(this.stores.media.meta(storageKey)))
                throw Error("接续链前置片段已改选或归档无法核实，保留现有选片，本段未提交");
        };
        const refresh=()=>{
            for(const e of this.stores.tasks.events(task.id)){
                const k=batchSegmentKey(String(e.payload.nodeId),String(e.payload.segmentId));
                if(e.type==="clip_completed"){const p=byKey.get(k);if(p)retainCompletion(p,e.payload);}
                if(e.type==="h3_independent_failed")errors.set(k,String(e.payload.message||"生成失败"));
            }
        };
        const report=async(p:H3Plan,state:Parameters<typeof reportEngineBatch>[4],error?:string)=>{
            await reportEngineBatch(this.stores,task.id,bindings,p,state,error);
        };
        const failClip=async(p:H3Plan,message:string,child?:RuntimeTask,state:"failed"|"blocked"="failed")=>{
            if(this.stores.tasks.get(task.id)?.status!=="running")return;
            if(child&&child.status!=="succeeded")await writeBackH3Task(this.stores,this.events,child);
            else{
                const live=(this.stores.projects.get(input.projectId)?.nodes as Record<string,unknown>[]|undefined)?.find(n=>n.id===p.nodeId);
                const segment=Array.isArray(recordOf(live?.metadata).segments)?(recordOf(live?.metadata).segments as H3Segment[]).find(s=>s.id===p.segmentId):undefined;
                if(segment&&(segment.parentTaskId===task.id||child&&segment.runtimeTaskId===child.id))this.patchSegment(input.projectId,p.nodeId,p.segmentId,{
                    ...(manualSelectionWins(segment,selectionAtStart(task,p.nodeId,p.segmentId))?{status:"success",errorDetails:""}:{status:"error",errorDetails:message,failureLayer:classifyH3Failure(message)}),
                    runtimeTaskId:"",parentTaskId:""});
            }
            this.stores.tasks.addEvent(task.id,"h3_independent_failed",{nodeId:p.nodeId,segmentId:p.segmentId,childTaskId:child?.id,message,state});
            errors.set(key(p),message);await report(p,state,message);
        };
        refresh();
        while(this.stores.tasks.get(task.id)?.status==="running"){
            let children=this.independentChildren(task);
            const intended=new Set(this.stores.tasks.events(task.id).filter(e=>e.type==="child_intent").map(e=>batchSegmentKey(String(e.payload.nodeId),String(e.payload.segmentId))));
            for(const p of plans){
                if(this.stores.tasks.get(task.id)?.status!=="running")return;
                const k=key(p);if(done.has(k)||errors.has(k))continue;
                const child=children.get(k);
                if(!child){
                    const dependency=sourceKey(p);
                    if(dependency&&errors.has(dependency)){
                        await failClip(p,`接续链阻塞：前置片段未成功（${errors.get(dependency)}）`,undefined,"blocked");continue;
                    }
                    if(recovering||intended.has(k))await failClip(p,"批次已中断，本段没有可核实的原子任务，未重新提交");
                    continue;
                }
                if(this.isHeldVideoChild(child)){
                    if(!inflight.has(`held:${k}`)){
                        inflight.add(`held:${k}`);await report(p,"reconciling",child.error||undefined);
                        if(child.status==="running")this.videoDispatcher?.resumeOriginalObservation?.(child);
                    }
                    continue; // the existing stopped-video sweep reconciles each original receipt
                }
                if(["queued","running"].includes(child.status)){
                    if(recovering&&!inflight.has(k)){
                        inflight.add(k);
                        const events=this.stores.tasks.events(child.id);
                        if(!events.some(e=>e.type==="engine_video_request"||e.type==="engine_submitted"||e.type==="submission_intent")){
                            const failed=this.stores.tasks.update(child.id,{status:"failed",error:"后端重启前尚未请求引擎，未重新提交"});
                            await failClip(p,failed.error!,failed);
                        }else this.videoDispatcher?.resumeOriginalObservation?.(child);
                    }
                    continue;
                }
                await cleanupStoryboardCompositeDirectory(recordOf(child.params).storyboardCompositeTempDir);
                if(this.stores.tasks.get(task.id)?.status!=="running")return;
                const rawOutput=resultVideo(child),storageKey=String(rawOutput?.storageKey||""),binding=recordOf(child.params.canvasBinding);
                const output=rawOutput&&storageKey?{...rawOutput,url:`/media/${encodeURIComponent(storageKey)}`}:undefined;
                const mismatch=recordOf(child.result?.specification).status==="mismatch";
                if(child.status!=="succeeded"||!output||!storageKey||mismatch||!this.planner.clips.hasSelectedArchive({resultStorageKey:storageKey})
                    ||!String(this.stores.media.meta(storageKey)?.mimeType||"").startsWith("video/")){
                    // A specification mismatch still keeps its candidate video and log.
                    if(mismatch)await writeBackH3Task(this.stores,this.events,child);
                    await failClip(p,child.error||"原视频失败或缺少有效归档",child);continue;
                }
                const log=this.stores.logs.get(String(binding.generationLogId||""));
                if(!log||log.projectId!==input.projectId||log.nodeId!==p.nodeId||log.segmentId!==p.segmentId||log.runtimeTaskId!==child.id){
                    await failClip(p,"原视频日志归属无法核实",child);continue;
                }
                const override=withPlannedSeed(input,p,this.planner.clips.continuationOverride(input,p,input.params||{}));
                const basis=completionInputs(p);
                const cache=this.planner.clips.cacheState(input,p,override,basis.fingerprints,basis.completed);
                task=this.stores.tasks.get(task.id)!;
                let live:H3Segment;
                try{live=this.segmentFor(input.projectId,p);}catch{await failClip(p,"原 Clip 已不存在，视频保留在原任务归档",child);continue;}
                const exactHistory=Array.isArray(live.results)&&live.results.some(r=>r.taskId===child.id&&r.generationLogId===log.id&&r.storageKey===storageKey);
                // If a crash happened after releasing the exact Clip, the history
                // receipt already proves writeback. Never reselect it over an edit.
                if(exactHistory&&live.runtimeTaskId!==child.id){
                    const c=confirmationOf(task);
                    const settled=this.stores.tasks.transitionH3(task.id,"running",c.revision,{status:"running",progress:Math.max(task.progress,Math.min(.99,(done.size+errors.size+1)/plans.length)),result:{...task.result,phase:"remaining",confirmation:{...c,revision:c.revision+1,cursor:done.size+errors.size+1},media:[...done.values(),output]}},{type:"clip_completed",payload:{nodeId:p.nodeId,segmentId:p.segmentId,childTaskId:child.id,output,fingerprint:cache.outputFingerprint,batchState:completedBatchState(live,child.id,output)}});
                    if(!settled)return;task=settled;
                }else{
                    const settled=await this.settleSuccessfulClip(task,p,done.size+errors.size,plans.length,child,output,cache,[...done.values()],confirmationOf(task),false,true);
                    if(!settled){if(this.stores.tasks.get(task.id)?.status!=="running")return;await failClip(p,"终态回写失败，原视频已归档",child);continue;}
                    task=settled;
                }
                retainCompletion(p,{output,fingerprint:cache.outputFingerprint,childTaskId:child.id});await report(p,"written_back");
            }
            if(this.stores.tasks.get(task.id)?.status!=="running")return;
            if(done.size+errors.size===plans.length)break;
            children=this.independentChildren(task);
            const pendingChildren=[...children.entries()].filter(([k,c])=>!done.has(k)&&!errors.has(k));
            const nextActive=pendingChildren.find(([,c])=>this.isHeldVideoChild(c))??pendingChildren.find(([,c])=>["queued","running"].includes(c.status));
            task=this.stores.tasks.get(task.id)!;
            const progress=Math.min(.99,(done.size+errors.size+pendingChildren.reduce((sum,[,child])=>sum+Math.max(0,Math.min(1,Number(child.progress)||0)),0))/plans.length);
            const currentChild=nextActive?.[1];
            if(task.result?.currentChildTaskId!==currentChild?.id||progress>task.progress)
                task=this.update(task.id,{progress:Math.max(task.progress,progress),result:{...task.result,currentChildTaskId:currentChild?.id,currentChildKind:currentChild?.kind}});
            if(!recovering){
                const active=[...children.entries()].filter(([k])=>!done.has(k)&&!errors.has(k)).map(([,child])=>child);
                // Do not put the next request on a gateway whose original receipt
                // is unknown, or whose actual workflow version has not been accepted.
                const accepted=active.every(child=>["queued","running"].includes(child.status)&&!child.error&&this.stores.tasks.events(child.id).some(e=>
                    e.type==="engine_submitted"&&typeof e.payload.engineTaskId==="string"&&e.payload.workflowRevision===queue.pin.revision&&e.payload.channelId===queue.channelId));
                if(accepted&&active.length<h3LocalQueueCapacity(this.stores,queue)){
                    const p=plans.find(p=>!intended.has(key(p))&&!done.has(key(p))&&!errors.has(key(p))&&(!sourceKey(p)||done.has(sourceKey(p)!)));
                    if(p){
                        const row=bindings.get(key(p));
                        const childId=h3ChildId(task.id,p.nodeId,p.segmentId,"first_pass",1);
                        try{
                            // Same persistent child identity, binding, compiler and dispatcher as serial runs.
                            if(!row)throw Error("批次登记已不可用，未提交本段");
                            const live=this.segmentFor(input.projectId,p);
                            if(live.archived===true)throw Error("段已归档，未提交："+p.segmentId);
                            if(live.parentTaskId!==task.id||live.runtimeTaskId&&live.runtimeTaskId!==task.id)throw Error("本段已解除任务绑定，未提交");
                            task=this.stores.tasks.get(task.id)!;
                            const frozen=this.planner.clips.read(input,p);
                            assertSelectedSource(p);
                            const override=withPlannedSeed(input,p,this.planner.clips.continuationOverride(input,p,input.params||{}));
                            this.stores.tasks.addEvent(task.id,"child_intent",{nodeId:p.nodeId,segmentId:p.segmentId,childTaskId:childId,phase:"first_pass"});
                            this.patchSegment(input.projectId,p.nodeId,p.segmentId,{status:"loading",parentTaskId:task.id,runtimeTaskId:task.id,progress:0,errorDetails:"",recoverableVideoTaskId:""});
                            await this.children.start(task,p,override,childId,completionInputs(p).completed,frozen,row.binding,queue,()=>assertSelectedSource(p));
                        }catch(error){
                            if(this.stores.tasks.get(task.id)?.status!=="running")return;
                            if(!this.independentChildren(task).has(key(p)))await failClip(p,describeFailure(error),undefined,sourceKey(p)?"blocked":"failed");
                        }
                        continue;
                    }
                }
            }
            await new Promise<void>(resolve=>{
                const wake=()=>{clearTimeout(timer);if(this.wakeChildPoll.get(task.id)===wake)this.wakeChildPoll.delete(task.id);resolve();};
                const timer=setTimeout(wake,500);this.wakeChildPoll.set(task.id,wake);
            });
        }
        task=this.stores.tasks.get(task.id)!;
        if(task.status!=="running")return;
        const media=plans.flatMap(p=>done.has(key(p))?[done.get(key(p))!]:[]);
        if(errors.size){
            const failures=plans.filter(p=>errors.has(key(p))).map(p=>({nodeId:p.nodeId,segmentId:p.segmentId,message:errors.get(key(p))!}));
            const message=failures.map(f=>`Clip「${f.segmentId}」：${f.message}`).join("；");
            const result=this.stores.tasks.transitionH3(task.id,"running",confirmationOf(task).revision,{status:"failed",progress:1,error:message,result:{...task.result,media,currentChildTaskId:undefined,currentChildKind:undefined,clipFailures:failures,phase:"complete_with_clip_failures"}},{type:"h3_completed_with_clip_failures",payload:{taskId:task.id,clipFailures:failures}});
            if(result){this.publish(result,"task.failed");this.finishParentNode(result,"error",message,"clip");}
        }else{
            task=this.stores.tasks.update(task.id,{error:null,result:{...task.result,media,currentChildTaskId:undefined,currentChildKind:undefined}});
            this.finishSuccessfulRun(task);
        }
    }

    private finishSuccessfulRun(finished: RuntimeTask) {
        const task = this.stores.tasks.transitionH3(finished.id, "running", confirmationOf(finished).revision, { status: "succeeded", progress: 1, result: { ...recordOf(finished.result), phase: "complete" } }, { type: "h3_completed", payload: { taskId: finished.id } })!;
        if (!task) throw new Error("H3 终态决议冲突");
        this.publish(task, "task.completed");
        this.finishParentNode(task, "success");
    }

    /** Apply one existing child receipt. This path never schedules or observes an engine job. */
    private async settleSuccessfulClip(task: RuntimeTask, plan: H3Plan, planIndex: number, count: number,
        child: RuntimeTask, output: Record<string, unknown>, cache: ReturnType<H3RunPlanner["clips"]["cacheState"]>,
        previousMedia: Record<string, unknown>[], confirmation: H3Confirmation, secondPass: boolean, replay = false) {
        const projectId = String(task.input.projectId);
        const segment = this.segmentFor(projectId, plan);
        const completedFingerprint = h3ConfirmationKind(cache.segment, cache.params) && !secondPass ? "" : cache.outputFingerprint;
        // Same bytes can belong to two different generations. During replay, only the
        // exact child receipt can stand in for the CAS that already released the Clip.
        const historyOnly = manualSelectionWins(segment, selectionAtStart(task, plan.nodeId, plan.segmentId));
        const archived = historyOnly && Array.isArray(segment.results) && segment.results.some(r => r.taskId === child.id
            && r.generationLogId === recordOf(child.params.canvasBinding).generationLogId && r.storageKey === output.storageKey);
        const alreadyWritten = archived || !historyOnly && (!replay || (!segment.runtimeTaskId && !segment.parentTaskId && selectedH3Take(segment)?.taskId === child.id)) && String(segment.resultStorageKey || "") === String(output.storageKey || "") && segment.status === "success";
        if (replay && !historyOnly && !alreadyWritten && (segment.runtimeTaskId !== child.id || segment.parentTaskId && segment.parentTaskId !== task.id)) return null;
        if (!alreadyWritten && !await writeBackH3Task(this.stores, this.events, child, { cacheFingerprint: completedFingerprint, firstPassReady: false })) {
            return null;
        }
        if (!historyOnly && alreadyWritten && (segment.cacheFingerprint !== completedFingerprint || segment.firstPassReady !== false)) {
            this.patchSegment(projectId, plan.nodeId, plan.segmentId, { cacheFingerprint: completedFingerprint, firstPassReady: false });
        }
        const media = [...previousMedia, output];
        // Cancellation can arrive while the captured media is being written back.
        task = this.stores.tasks.get(task.id) ?? task;
        if (task.status !== "running") return null;
        if (h3ConfirmationKind(cache.segment, cache.params) && !secondPass) {
            const snapshot = confirmation.prepared || {};
            const waiting: PendingH3 = { nodeId: plan.nodeId, segmentId: plan.segmentId, firstPassFingerprint: cache.fingerprint, outputFingerprint: cache.outputFingerprint, firstPassResult: String(output.url || ""), firstPassStorageKey: String(output.storageKey || ""), firstPassChildTaskId: child.id, previousOutput: snapshot };
            if (!replay && cache.params.autoAcceptConfirmation === true) {
                const autoInFlight: NonNullable<H3Confirmation["inFlight"]> = { nodeId: plan.nodeId, segmentId: plan.segmentId, action: "confirm", attempt: 1, childTaskId: h3ChildId(task.id, plan.nodeId, plan.segmentId, "second_pass", 1), postpassParams: { ...cache.params, confirmSecondPass: true } };
                task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "running", progress: Math.min(0.99, (planIndex + 0.5) / count), result: { ...recordOf(task.result), phase: "second_pass", confirmation: { ...confirmation, pending: [waiting], inFlight: autoInFlight, cursor: planIndex, prepared: undefined, revision: confirmation.revision + 1 }, media: previousMedia } }, { type: "h3_auto_accepted", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: autoInFlight.childTaskId, fingerprint: cache.fingerprint } })!;
                if (!task) throw new Error("H3 自动验收状态冲突");
                return task;
            }
            task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "awaiting_confirmation", progress: Math.min(0.99, (planIndex + 0.5) / count), result: { ...recordOf(task.result), phase: "awaiting_confirmation", confirmation: { ...confirmation, pending: [waiting], cursor: planIndex, prepared: undefined, revision: confirmation.revision + 1 }, media: previousMedia } }, { type: "first_pass_ready", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: child.id, fingerprint: cache.fingerprint, output } })!;
            if (!task) throw new Error("H3 一采暂停状态冲突");
            this.projectAwaiting(task);
            this.publish(task, "task.updated");
            return task;
        }
        task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "running", progress: Math.min(0.99, (planIndex + 1) / count), result: { ...recordOf(task.result), phase: "remaining", confirmation: { ...confirmation, pending: [], inFlight: undefined, cursor: planIndex + 1, revision: confirmation.revision + 1 }, media, ...output } }, { type: "clip_completed", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: child.id, output, fingerprint: cache.outputFingerprint, batchState: completedBatchState(this.segmentFor(projectId, plan), child.id, output) } })!;
        if (!task) throw new Error("H3 Clip 收口状态冲突");
        return task;
    }

    private patchSegment(projectId: string, nodeId: string, segmentId: string, patch: Record<string, unknown>, expectedResultStorageKey?: string) {
        const project = this.stores.projects.get(projectId)!;
        if (expectedResultStorageKey) {
            // A frozen plan may still use its own source take. Cache on the live segment only
            // while it selects that same take, and don't displace a concurrent worker's anchor.
            const node = Array.isArray(project?.nodes) ? project.nodes.map(recordOf).find(row => row.id === nodeId) : undefined;
            const segments = recordOf(node?.metadata).segments;
            const segment = Array.isArray(segments) ? segments.map(recordOf).find(row => row.id === segmentId) : undefined;
            if (segment?.resultStorageKey !== expectedResultStorageKey) return;
            const currentTail = recordOf(segment.tailFrameAnchor);
            // Only enrich the exact existing anchor; never replace one produced by
            // a concurrent extractor or overwrite its quality receipt.
            if (exactH3TailFrameKey(segment)) {
                const proposed = recordOf(patch.tailFrameAnchor);
                if (currentTail.storageKey !== proposed.storageKey || currentTail.visualEvidence || !proposed.visualEvidence) return;
                patch = { tailFrameAnchor: { ...currentTail, visualEvidence: proposed.visualEvidence } };
            }
        }
        this.stores.projects.applyOperations(projectId, Number(project.revision || 0), [
            { type: "update_h3_segment", nodeId, segmentId, patch, ...(expectedResultStorageKey ? { expectedFields: { resultStorageKey: expectedResultStorageKey } } : {}) },
        ], { runtimeWrite: true, source: { clientId: "task:h3-cache", kind: "task", label: "H3 Clip 缓存" } });
    }

    /**
     * Persist the values that the UI actually means before fingerprinting or
     * submitting a clip. This migrates legacy seed/LoRA aliases in-place so
     * the canvas, task snapshot and Comfy prompt cannot disagree.
     */
    private ensureCanonicalSegmentSubmission(projectId: string, plan: H3Plan, override: Record<string, unknown>) {
        const project = this.stores.projects.get(projectId);
        if (!project) return;
        const patch = this.planner.canonicalSegmentPatch(project, plan, override);
        if (Object.keys(patch).length) this.patchSegment(projectId, plan.nodeId, plan.segmentId, patch);
    }

    private bindParent(task: RuntimeTask) {
        const input = normalizeInput(task.input as H3RunInput);
        const project = this.stores.projects.get(input.projectId);
        if (!project) throw new Error(`画布不存在: ${input.projectId}`);
        const ids = new Set(input.nodeIds?.length ? input.nodeIds : input.nodeId ? [input.nodeId] : []);
        for (const node of project.nodes as Array<Record<string, unknown>>) {
            if (ids.size && !ids.has(String(node.id || ""))) continue;
            if (!String(node.type || "").includes("minimax")) continue;
            this.updateNode(input.projectId, String(node.id), { runtimeTaskId: task.id, status: "loading", runProgress: 0, errorDetails: "", cancelRequested: false });
        }
    }

    private segmentFor(projectId: string, plan: H3Plan): H3Segment {
        const project = this.stores.projects.get(projectId);
        const node = project && (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId);
        const segment = Array.isArray(recordOf(node?.metadata).segments)
            ? (recordOf(node?.metadata).segments as H3Segment[]).find((item) => item.id === plan.segmentId) : undefined;
        if (!segment) throw new Error(`Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 已不存在，请刷新画布后重试`);
        return segment;
    }

    private projectAwaiting(task: RuntimeTask) {
        const input = normalizeInput(task.input as H3RunInput);
        const pending = confirmationOf(task).pending[0];
        if (!pending) return;
        const node = (this.stores.projects.get(input.projectId)?.nodes as Array<Record<string, unknown>> | undefined)?.find((item) => item.id === pending.nodeId);
        const segment = this.segmentFor(input.projectId, { ...pending, segmentIndex: 0 });
        if (segment.parentTaskId && segment.parentTaskId !== task.id) return;
        const boundTaskId = String(segment.runtimeTaskId || "");
        const boundTask = boundTaskId ? this.stores.tasks.get(boundTaskId) : null;
        const binding = recordOf(boundTask?.params?.canvasBinding);
        const ownedChild = String(boundTask?.params?.parentTaskId || "") === task.id
            && String(binding.projectId || "") === input.projectId
            && String(binding.nodeId || "") === pending.nodeId
            && String(binding.segmentId || "") === pending.segmentId;
        if (boundTaskId && ![task.id, pending.firstPassChildTaskId, confirmationOf(task).inFlight?.childTaskId].includes(boundTaskId) && !ownedChild) return;
        const operations: CanvasOperation[] = [{
            type: "update_h3_segment",
            nodeId: pending.nodeId,
            segmentId: pending.segmentId,
            patch: {
                status: "awaiting_confirmation", parentTaskId: task.id, runtimeTaskId: task.id, firstPassReady: true,
                firstPassResult: pending.firstPassResult, firstPassStorageKey: pending.firstPassStorageKey || "", firstPassFingerprint: pending.firstPassFingerprint,
                ...(manualSelectionWins(segment, selectionAtStart(task, pending.nodeId, pending.segmentId)) ? {}
                    : { result: pending.firstPassResult, resultStorageKey: pending.firstPassStorageKey || "" }),
            },
        }];
        // 顶层由 Clip 状态聚合，不能作为单段确认归属；另一任务占据顶层时，
        // 只恢复本段投影，不额外写入该任务的进度与错误。
        const nodeTaskId = String(recordOf(node?.metadata).runtimeTaskId || "");
        if (!nodeTaskId || nodeTaskId === task.id) operations.push({
            type: "update_node",
            id: pending.nodeId,
            metadata: { runtimeTaskId: task.id, status: "awaiting_confirmation", runProgress: Math.min(0.99, task.progress), errorDetails: task.error || "" },
        });
        const current = this.stores.projects.get(input.projectId);
        if (!current) return;
        this.stores.projects.applyOperations(input.projectId, Number(current.revision || 0), operations, {
            runtimeWrite: true,
            source: { clientId: `task:${task.id}`, kind: "task", label: "H3 待确认" },
        });
    }

    private finishParentNode(task: RuntimeTask, status: string, error = "", failureLayer = "", heldChildId?: string) {
        const input = normalizeInput(task.input as H3RunInput);
        const project = this.stores.projects.get(input.projectId);
        if (!project) return;
        const ids = new Set(input.nodeIds?.length ? input.nodeIds : input.nodeId ? [input.nodeId] : []);
        for (const node of project.nodes as Array<Record<string, unknown>>) {
            if (ids.size && !ids.has(String(node.id || ""))) continue;
            const metadata = recordOf(node.metadata);
            const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
            const owned = status === "error" || status === "cancelled"
                ? segments.filter((segment) => segment.id && String(segment.parentTaskId || "") === task.id
                    && (["queued", "loading"].includes(String(segment.status || "")) || segment.failureLayer === "submission_reconciliation"))
                : [];
            const otherActive = segments.find((segment) => String(segment.parentTaskId || "") !== task.id
                && ["queued", "loading", "awaiting_confirmation"].includes(String(segment.status || ""))
                && (segment.parentTaskId || segment.status === "awaiting_confirmation" && segment.runtimeTaskId));
            const operations: CanvasOperation[] = owned.map((segment) => ({
                type: "update_h3_segment", nodeId: String(node.id), segmentId: String(segment.id),
                patch: { status: manualSelectionWins(segment, selectionAtStart(task, String(node.id), String(segment.id))) && !heldChildId ? "success" : status, progress: task.progress, ...(heldChildId && segment.runtimeTaskId === heldChildId
                    ? status === "cancelled" ? { runtimeTaskId: "", parentTaskId: "", recoverableVideoTaskId: heldChildId }
                        : { runtimeTaskId: heldChildId, parentTaskId: task.id } : { runtimeTaskId: "", parentTaskId: "", recoverableVideoTaskId: "" }),
                    ...(status === "error" || heldChildId && segment.runtimeTaskId === heldChildId
                        ? { errorDetails: error || segment.errorDetails, failureLayer: segment.runtimeTaskId === heldChildId ? failureLayer
                            : failureLayer === "submission_reconciliation" ? "" : failureLayer } : {}) },
                ...(status === "cancelled" && !(heldChildId && segment.runtimeTaskId === heldChildId) ? { patchDelete: ["errorDetails", "failureLayer"] } : {}),
                expectedFields: { parentTaskId: task.id },
            }));
            if (String(metadata.runtimeTaskId || "") === task.id) operations.push({
                type: "update_node", id: String(node.id), metadata: {
                    runtimeTaskId: String(otherActive?.parentTaskId || (otherActive?.status === "awaiting_confirmation" ? otherActive.runtimeTaskId : "") || ""),
                    runtimeRunId: "", runRequestId: "", runRequestConsumedId: "",
                    status: String(otherActive?.status || status), runProgress: Number(otherActive?.progress ?? task.progress),
                    errorDetails: otherActive ? "" : error, cancelRequested: false,
                },
            });
            if (!operations.length) continue;
            const current = this.stores.projects.get(input.projectId)!;
            this.stores.projects.applyOperations(input.projectId, Number(current.revision || 0), operations, { runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "H3 任务收口" } });
        }
    }

    private updateNode(projectId: string, nodeId: string, metadata: Record<string, unknown>) {
        const project = this.stores.projects.get(projectId)!;
        this.stores.projects.applyOperations(projectId, Number(project.revision || 0), [{ type: "update_node", id: nodeId, metadata }], { runtimeWrite: true, source: { clientId: "task:h3", kind: "task", label: "H3 任务" } });
    }

    private async waitForTerminal(parentId: string, childId: string, base: number, weight: number) {
        // 无进展兜底（权威在引擎，见常量块）：引擎在 effective 阈值内判
        // watchdog_stalled 并写终态，Backend 本轮只在「远超 effective + 宽限
        // 仍无终态」或子任务行不存在（孤儿）时收敛；引擎关闭（effective=0）
        // 时永不据无进展判死。子任务行不存在仍立即抛错（孤儿情形，与
        // 引擎执行无关，保留原口径）。
        let lastProgress = Number.NaN;
        let lastUpdatedAt = Number.NaN;
        let lastProgressAt = Date.now();
        // 引擎 effective 阈值：子任务 params 的单任务覆盖优先，未带时按
        // 引擎默认值推导（Backend 读不到引擎设置存储，见常量块说明）。
        // 每轮重读：params 若被后续写回修正，兜底口径随之更新。
        let engineStallMs = ENGINE_DEFAULT_PROGRESS_STALL_MS;
        while (true) {
            this.assertActive(parentId);
            const child = this.stores.tasks.get(childId);
            if (!child) throw new Error(`H3 子任务不存在: ${childId}`);
            const parent = this.stores.tasks.get(parentId);
            // Read only this execution's selected child, never sum historical
            // children/retry attempts. Failure/cancellation is not completion.
            if (parent?.status === "running" && parent.result?.currentChildTaskId === childId) {
                const raw = Number(child.progress);
                const fraction = child.status === "succeeded" ? 1 : Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
                const progress = Math.max(parent.progress, Math.min(0.99, base + weight * fraction));
                if (progress > parent.progress) this.update(parentId, { progress });
            }
            if (["succeeded", "failed", "cancelled"].includes(child.status) || this.isHeldVideoChild(child)) return child;
            if (child.params && "stallTimeoutMs" in child.params) engineStallMs = resolveEngineStallMs(child.params.stallTimeoutMs);
            const childProgress = Number(child.progress);
            const childUpdatedAt = Date.parse(child.updatedAt || "");
            // updated_at 解析失败时用墙钟兜底：仍按「本轮进度基线时刻」判断无进展时长。
            // 若 DB 里的 updated_at 自本轮首读起就从未变化（基线未刷新），
            // 已静止的时长比「本轮已等待时长」更长，直接据此判超时——这样能立即收口
            // 已在等待前冻住的子任务，而不是再等一个完整的阈值窗口。
            const effectiveUpdatedAt = Number.isFinite(childUpdatedAt) ? childUpdatedAt : lastProgressAt;
            if (childProgress !== lastProgress || effectiveUpdatedAt !== lastUpdatedAt) {
                lastProgress = childProgress;
                lastUpdatedAt = effectiveUpdatedAt;
                lastProgressAt = Date.now();
            }
            if (isH3ChildNoProgressFallbackExceeded(Date.now(), lastProgressAt, lastUpdatedAt, engineStallMs)) {
                // A stalled observer cannot convert an ambiguous engine POST into a retryable failure.
                if (child.error?.includes("ENGINE_VIDEO_STATUS_UNVERIFIED") ||
                    (child.kind === "canvas-video" && submissionDecision(child, this.stores.tasks.events(child.id)) === "reconcile")) {
                    throw new Error(`ENGINE_VIDEO_STATUS_UNVERIFIED: 原视频任务尚无可核实的终态（${childId}），请按原任务核对，不自动重提`);
                }
                throw new Error(`H3 子任务长时间无进展且引擎侧已超过无进展阈值仍无终态（${childId}），已停止等待并收敛为失败，不重复提交生成`);
            }
            await new Promise<void>(resolve => {
                const wake = () => {
                    clearTimeout(timer);
                    if (this.wakeChildPoll.get(parentId) === wake) this.wakeChildPoll.delete(parentId);
                    resolve();
                };
                const timer = setTimeout(wake, 500);
                this.wakeChildPoll.set(parentId, wake);
            });
        }
    }

    private assertActive(id: string) {
        if (this.stores.tasks.get(id)?.status === "cancelled") throw Object.assign(new Error("任务已取消"), { name: "AbortError" });
    }

    private update(id: string, patch: Parameters<Stores["tasks"]["update"]>[1]) {
        const task = this.stores.tasks.update(id, patch);
        this.publish(task, task.status === "succeeded" ? "task.completed" : task.status === "failed" ? "task.failed" : "task.updated");
        return task;
    }

    private publish(task: RuntimeTask, type: string) { this.events.publish({ type, entityId: task.id, payload: task }); }

    /**
     * 影策自动 requeue：结果已落凭证但回写失败的 task，按 4 档退避延时自动重放保存（不新建/不调模型/不扣费）。
     * 递增 attempts 写回 checkpoint（防无限循环），超预算/超窗则停止、留给用户手动「重试保存」。
     */
    private scheduleAutoRecovery(id: string): void {
        if (this.recoveryTimers.has(id)) return;
        const current = this.stores.tasks.get(id);
        if (!current || current.status !== "failed") return;
        const cp = readCheckpoint(current.params);
        if (!canAutoRecover(cp, current.status)) return;
        const attempts = cp!.attempts;
        // 先把本次尝试计数写回，进程重启后启动时扫描据此判断剩余预算。
        this.stores.tasks.update(id, { params: { mediaRecovery: markAutoAttempt(cp!) } });
        const delay = nextRecoveryDelay(attempts);
        const timer = setTimeout(() => {
            this.recoveryTimers.delete(id);
            void this.recoverTaskMedia(id).then((ok) => {
                if (!ok) return; // 恢复失败（如绑定已变），不再自动重试，交由用户判断
                const done = this.stores.tasks.get(id);
                if (done?.status === "failed") this.scheduleAutoRecovery(id);
            }).catch(() => undefined);
        }, delay);
        // 定时器不阻塞进程退出（dev 热重载/关停）。
        if (typeof timer.unref === "function") timer.unref();
        this.recoveryTimers.set(id, timer);
    }

    /** 启动扫描：进程重启后内存定时器丢失，对仍 failed 且可恢复的 task 重新挂调度。 */
    reconcileRecovery(): number {
        let scheduled = 0;
        for (const task of this.stores.tasks.list({ status: "failed" })) {
            if (!readCheckpoint(task.params)) continue;
            const before = this.recoveryTimers.size;
            this.scheduleAutoRecovery(task.id);
            if (this.recoveryTimers.size > before) scheduled += 1;
        }
        return scheduled;
    }

    /**
     * 影策媒体恢复的本地等价：结果凭证已在 params.mediaRecovery，只重放「保存/回写」这一动作。
     * 不新建 task、不重新调用模型、不重复扣费——同一 task 从 failed 直接收敛。
     * 返回是否确已恢复；无凭证/无画布绑定时返回 false（交给调用方走常规重试）。
     */
    async recoverTaskMedia(id: string): Promise<boolean> {
        const current = this.stores.tasks.get(id);
        if (!current || current.status !== "failed") return false;
        const cp = readCheckpoint(current.params);
        if (!cp) return false;
        // 用 checkpoint 里已落盘的本地凭证重建 result.media（结果身份不变），再走统一写回。
        const media = cp.items.map(item => ({
            storageKey: item.storageKey, mimeType: item.mimeType, name: item.name,
            bytes: item.size, url: `/media/${encodeURIComponent(item.storageKey)}`, status: "success",
        }));
        const restored: RuntimeTask = { ...current, status: "succeeded", result: { ...recordOf(current.result), media }, error: null };
        const written = await writeBackH3Task(this.stores, this.events, restored, { firstPassReady: false });
        if (!written) return false;
        const succeeded = this.update(id, { status: "succeeded", error: null,
            result: { ...recordOf(restored.result), failureLayer: "", recoveredFromCheckpoint: cp.fingerprint },
            params: { mediaRecovery: { ...cp, stage: "completed" } } });
        this.finishParentNode(succeeded, "success");
        return true;
    }

    private fail(id: string, error: unknown) {
        if (this.stores.tasks.get(id)?.status === "cancelled") return;
        const message = describeFailure(error);
        const failureLayer = classifyH3Failure(message);
        const current = this.stores.tasks.get(id);
        // 影策媒体恢复：结果已拿到但保存/回写失败（archive 层）时，先把结果凭证落 checkpoint，
        // 使后续「重试保存」能只重放回写、不重新生成/扣费。checkpoint 只存本地 storageKey（脱敏）。
        let recoveryParams: Record<string, unknown> | undefined;
        if (failureLayer === "archive") {
            const existing = readCheckpoint(current?.params);
            const cp = existing || buildMediaCheckpoint(current?.result, "archive");
            if (cp) recoveryParams = { mediaRecovery: cp };
        }
        const task = this.update(id, { status: "failed", error: message, result: { ...recordOf(current?.result), failureLayer,
            ...(message.includes(VIDEO_NOT_SUBMITTED) ? { phase: "submission_not_submitted" }
                : current?.result?.phase === "reconciling_submission" ? { phase: "interrupted" } : {}) },
            ...(recoveryParams ? { params: recoveryParams } : {}) });
        this.finishParentNode(task, "error", message, failureLayer);
        this.currentChildren.delete(id);
        // 影策自动 requeue：可恢复的归档失败按退避延时自动重放保存。
        if (recoveryParams) this.scheduleAutoRecovery(id);
    }

    /** Do not let a separately started next Clip race its predecessor's canvas writeback. */
    private async waitForTailFrameSource(parentId: string, projectId: string, nodeId: string, snapshot: H3Segment) {
        const segmentId = String(snapshot.id || "");
        const plan = { nodeId, segmentId, segmentIndex: 0 };
        const sourceParentId = String(snapshot.parentTaskId || "");
        if (!sourceParentId || sourceParentId === parentId) throw new Error("尾帧依赖未绑定独立的前置任务，请重新预检");
        while (true) {
            this.assertActive(parentId);
            const current = this.segmentFor(projectId, plan);
            const sourceTask = this.stores.tasks.get(sourceParentId);
            if (sourceTask?.kind !== "canvas-h3-run" || sourceTask.input.projectId !== projectId) throw new Error("上一段固定任务不存在或不属于当前画布");
            if (current.parentTaskId && current.parentTaskId !== sourceParentId) throw new Error("上一段所选任务已变化，请重新预检，避免错用其他版本的尾帧");
            if (!current.parentTaskId && current.status === "success" && current.resultStorageKey && !current.inputOutdated && !current.firstPassReady) {
                // Successful writeback clears parentTaskId. Prove the released binding
                // against this exact Clip receipt AND the currently selected take.
                const selected = selectedH3Take(current);
                const receipt = this.stores.tasks.events(sourceParentId).findLast(event =>
                    (event.type === "clip_completed" || event.type === "clip_reused") && event.payload.nodeId === nodeId && event.payload.segmentId === segmentId);
                if (receipt && recordOf(receipt.payload.output).storageKey === current.resultStorageKey &&
                    (receipt.type === "clip_completed"
                        ? !!selected?.taskId && receipt.payload.childTaskId === selected.taskId
                        : !!current.generationLogId && current.generationLogId === snapshot.generationLogId && current.resultStorageKey === snapshot.resultStorageKey &&
                            !!current.cacheFingerprint && current.cacheFingerprint === receipt.payload.fingerprint)) {
                    return { ...snapshot, result: current.result || `/media/${encodeURIComponent(current.resultStorageKey)}`,
                        resultStorageKey: current.resultStorageKey, tailFrameAnchor: current.tailFrameAnchor };
                }
                if (receipt) throw new Error("上一段当前选片不属于固定任务，请重新预检");
            }
            if (!["queued", "running"].includes(sourceTask.status)) throw new Error("上一段固定任务没有可用的已归档成片，请重新预检");
            await new Promise(resolve => setTimeout(resolve, 250));
        }
    }

    private async captureTailFrame(videoPath: string, name: string) {
        return this.stores.media.store(await extractLastVideoFrame(videoPath), { name, mimeType: "image/png", category: "input" });
    }
}

/** 把上一段成品追加到参考视频列表尾部；不注入时原样返回。超过 3 段上限直接报错，不静默丢弃。 */
/** Historical helper retained for callers; automatic previous-video input is disabled. */
export function appendPreviousReference(videos: readonly string[], _previousPath: string): string[] {
    return [...videos];
}

/** V15 会用 ComfyUI unique_id 校验 node；原生提交图中的主节点 ID 固定为 nf_v15。 */
export function buildH3ContinuationTask(workflow: string, group: string, run: string, index: number): string {
    return JSON.stringify({ workflow, node: "nf_v15", group, run, index });
}

/**
 * 失败原因转可诊断文本。
 * 引擎/工作流的 error 常是 {code, message, ...} 或 {error: {...}} 对象；直接 String() 会写成
 * "[object Object]"，任务历史里只剩这一串，无法定位（真实发生过：整段生成失败只留一行 [object Object]）。
 * 顺序：Error.message > message > error 字段 > code > JSON 序列化 > 兜底文案。
 */
export function describeFailure(error: unknown, depth = 0): string {
    if (error instanceof Error) return error.message || error.name || "未知错误";
    if (typeof error === "string") {
        const s = error.trim();
        if (s === "[object Object]") return "引擎错误对象未能解析（[object Object]）；请查引擎 :8300 / ComfyUI :8188 日志确认真实失败原因";
        return s || "未知错误";
    }
    if (error && typeof error === "object") {
        // 嵌套过深直接收口：自引用/环形结构不能让失败路径自己栈溢出。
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
        // 走到这里说明前面所有取值都落空：给可读类型名，绝不返回 "[object Object]"。
        const name = (error as { constructor?: { name?: string } }).constructor?.name;
        return name && name !== "Object" ? `未知错误（${name}）` : "未知错误";
    }
    return String(error);
}

function classifyH3Failure(message: string): string {
    if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up|连接.*失败|ComfyUI.*不可达|网络/i.test(message)) return "connection";
    if (/媒体不存在|回写失败|归档|storage|storeStream|filePath/i.test(message)) return "archive";
    if (/规格不符|specification|分辨率.*不匹配|尺寸.*不符/i.test(message)) return "specification";
    if (/验证|validation|参考.*缺少|编译|参数.*不匹配|不匹配.*模式|prompt_outputs|invalid/i.test(message)) return "validation";
    if (/生成失败|execution|采样|sampling|OOM|CUDA|out of memory/i.test(message)) return "generation";
    return "unknown";
}

function h3ChildId(parentId: string, nodeId: string, segmentId: string, phase: string, attempt: number): string {
    return `h3-${createHash("sha256").update(JSON.stringify([parentId, nodeId, segmentId, phase, attempt])).digest("hex").slice(0, 32)}`;
}

function resultVideo(task: RuntimeTask) {
    const media = task.result && Array.isArray(task.result.media) ? task.result.media as Record<string, unknown>[] : [];
    return media.find((item) => String(item.mimeType || "").startsWith("video/")) || media[0];
}

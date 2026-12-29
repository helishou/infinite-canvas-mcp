import { MISSING_RUNNER_NODE, MissingRunnerNode } from "../../engine-contract/runner-correction.js";
import { archivedVideoFailure } from "./video-submission.js";
import { WORKFLOW_REVISION_CHANGED } from "../../canvas/workflow-revision-pin.js";
import type { JobRow, PipelineStore } from "../pipeline-store.js";
import { DEFAULT_STAGE_STALL_MS, STAGE_STALL_MS, MAX_ATTEMPTS, MAX_ATTEMPTS_HARD } from "./stages.js";

/**
 * C6 依赖未就绪类错误码：这些不是作业本身失败，而是上游（本体参考图/素材/前置产物）还没就绪。
 * 对齐影策「本体未 ready 不排队」：这类失败不消耗 attempt，只延长退避等下一轮，避免 busy-loop。
 */
const DEPENDENCY_NOT_READY_CODES = [
    "RESCRIPT_DOWNSTREAM_ACTIVE", // Wait before splitting while the original episode still has active work.
    "RENDER_NO_VIDEO",          // 成片作业：画布还没有分镜视频
    "RENDER_SEGMENTS_NOT_READY",// 成片作业：还有段没出片或产物已过期，不合成半成品
    "EPISODE_CANVAS_MISSING",   // 提示词/视频：分集还没有画布
    "H3_NODE_MISSING",          // 视频：还没拆镜编译
    "PROMPTS_NO_SEGMENTS",      // 提示词：制作稿还没有段
    "ASSETS_NO_SYNOPSIS",       // 资产：分集还没有剧本
    "SEGMENT_VIDEO_WAITING_FOR_CLIP",
    "SEGMENT_VIDEO_PREFLIGHT_UNAVAILABLE", // descriptor offline: no submitted task, retry only the read-only gate
    "VIDEO_WORKFLOW_UNVERIFIED", // No fresh submission; preserve the selected take and periodically verify.
    "SEGMENT_PROMPT_WRITER_ACTIVE", // another exact writer already owns the current segment
    "SEGMENT_PROMPT_EMPTY",     // 段视频：本段提示词还没写好，等 prompts 阶段
    "SEGMENT_UNKNOWN_REFERENCES", // 段视频：无效参考绑定，等资产/提示词阶段修正
    "SHARED_IMAGE_RECEIPT_PENDING", // wait for the durable first-image intent; no new submission
    "REFERENCE_BINDINGS_MISSING", // formal required image is not ready yet
] as const;
const DEPENDENCY_RETRY_MS = 30_000;
/**
 * 资源占用类错误：视频/图片作业撞到「同一 clip 正被别的任务占用」。
 * 这类不是作业本身失败——重排无意义（占用任务还在跑/卡住），只会秒失败再重排形成死循环
 * （实测 EP1 video attempt 1→4，每次启动即 HTTP 400「H3 Clip 正被任务…占用」）。
 * 命中即熔断：顶到硬上限终态，等占用任务结束或人工介入，不再 requeue/retryFailed 捞起。
 */
const RESOURCE_BUSY_PATTERN = /H3 Clip 正被任务|H3_CLIP_OCCUPIED|正被任务 .* 占用|Clip.*占用.*请先完成|resource.*busy|HERMES_POOL_BUSY/i;
/** 旧执行令牌被显式重置时留下的可恢复错误码（暂停本身不再用它中断作业）。 */
export const PAUSED_BY_USER = "paused_by_user";
export const RENDER_SUBMISSION_UNKNOWN = "RENDER_SUBMISSION_UNKNOWN: 成片合成提交结果未知，请核对任务中心，不自动重提";

/** Transport and observer expiry are not terminal task receipts. */
export class TaskObservationPending extends Error {
    constructor(readonly taskId: string) { super("TASK_OBSERVATION_PENDING"); }
}

/** Older runtimes stored an observer error as a failure. Such text only
 * establishes uncertainty; it authorizes neither re-submission nor recovery. */
export function isLegacyTaskObservationError(error: unknown): boolean {
    return /ENGINE_VIDEO_STATUS_UNVERIFIED|TASK_(?:TIMEOUT|OBSERVATION_PENDING)|查询\s*ComfyUI\s*任务状态失败|ComfyUI\s*(?:任务)?状态查询失败/i.test(String(error || ""));
}

/** Lost the claim before submission, or while awaiting its exact task. */
export class ScriptProposalReviewRequired extends Error {
    constructor(readonly operationId: string) { super("SCRIPT_PROPOSAL_REVIEW_REQUIRED"); }
}

export class StaleClaimError extends Error {}
export class RejectedVideoSubmission extends Error {}

export class StaleRetryError extends Error {
    constructor() { super("作业状态或失败记录已变化，请刷新后核对"); }
}

/** Display-only cast jobs can only requeue the exact episode's assets executor. */
export function retryTarget(job: JobRow, lookup: (id: string) => JobRow | undefined) {
    if (job.kind !== "cast_image") return job;
    const parent = job.episode_id ? lookup(`${job.drama_id}:${job.episode_id}:assets`) : undefined;
    return parent && parent.drama_id === job.drama_id && parent.episode_id === job.episode_id
        && parent.kind === "assets" && parent.stage === "assets" ? parent : undefined;
}

/** Historical workflow lookup errors prove no new submission, not a failed generation. */
export function isWorkflowVerificationFailure(job: Pick<JobRow, "kind" | "error" | "status">): boolean {
    return job.status === "failed" && job.kind === "segment_video" && String(job.error || "").startsWith("VIDEO_WORKFLOW_UNVERIFIED:");
}

export function jobRetryBlockReason(job: Pick<JobRow, "kind" | "error" | "task_id">): string | null {
    if (job.kind === "segment_prompt" && /^(PROMPT_SUBMISSION_UNVERIFIED|PROMPT_RECOVERY_WRITEBACK_FAILED):/.test(job.error || ""))
        return "原撰写请求未核实或已返回正文；请在当前段核对结果，明确重新撰写";
    if (job.kind === "segment_prompt" && job.error?.startsWith("DIRECT_WRITE_NOT_COMMITTED:")) {
        return "请在制作台当前 Clip 重新撰写或手动保存提示词";
    }
    if (job.kind === "render" && job.error?.startsWith("EPISODE_RUN_INVALIDATED:")) return "请按当前制作稿重新登记整集，原批次不能混用新版成片";
    if (job.kind === "render" && job.error?.startsWith("RENDER_SUBMISSION_UNKNOWN:")) return "合成提交结果未知，请先核对任务中心";
    if (!["video", "segment_video"].includes(job.kind)) return null;
    if (job.kind === "segment_video" && String(job.error || "").startsWith("VIDEO_WORKFLOW_UNVERIFIED:"))
        return "旧成片工作流待核验；系统自动对账，明确选择重新生成前不会重拍";
    return isLegacyTaskObservationError(job.error) || (job.task_id && /fetch failed/i.test(String(job.error || "")))
        ? "原任务状态未核验；请先检查原任务回执，不会重新派发" : null;
}

export function jobObservationWait(job: Pick<JobRow, "status" | "task_id">, payload: Record<string, unknown>) {
    if (job.status === "running" && job.task_id && payload.submissionReviewForTaskId === job.task_id) {
        return "原生成请求等待对账；不占调度位，不重新提交";
    }
    if (job.status === "running" && job.task_id && payload.receiptMissingForTaskId === job.task_id) {
        return "原任务已不可查，本段不占调度位；正在自动核对旧任务与成片，不会重发";
    }
    return job.status === "running" && job.task_id && payload.awaitingObservationForTaskId === job.task_id
        ? "原任务状态暂不可核验，等待重新查询" : null;
}

/**
 * 阶段卡死判定的唯一裁决点：超时到点先问引擎侧的任务状态，而不是由流水线自己判死。
 *
 * - 任务仍 queued/running/claimed → 引擎没判失败，延长一档（上限 maxExtensions 档）；
 * - 任务已终态 / 任务 id 丢了 → 作业却还挂着，是真卡住，立即失败；
 * - 延长次数用完仍无终态 → 失败（兜底，避免无限占用池槽位）。
 */
export function stallWatchdogDecision(input: {
    taskState: string;
    deadlineMs: number;
    stallMs: number;
    maxExtensions?: number;
}): { action: "extend" | "fail"; reason: string } {
    const alive = ["queued", "running", "claimed"].includes(input.taskState);
    const maxExtensions = input.maxExtensions ?? 3;
    if (alive) {
        const used = Math.round(input.deadlineMs / Math.max(1, input.stallMs)) - 1;
        if (used < maxExtensions) return { action: "extend", reason: `任务仍在 ${input.taskState}` };
        return { action: "fail", reason: `任务仍是 ${input.taskState}，但已延长 ${used} 档（约 ${Math.round(input.deadlineMs / 60_000)} 分钟）仍无终态` };
    }
    if (!input.taskState) {
        return { action: "fail", reason: `超过 ${Math.round(input.deadlineMs / 60_000)} 分钟没有终态，且作业没有可核对的 canvas 任务` };
    }
    return { action: "fail", reason: `任务已是 ${input.taskState}，作业却仍未收尾；按卡住处理，可重试` };
}

export function backoffMs(attempt: number) {
    if (attempt <= 1) return 5_000;
    if (attempt === 2) return 30_000;
    return 2 * 60 * 1000;
}

type Outcome =
    | { action: "done"; result: Record<string, unknown> }
    | { action: "observe"; taskId: string }
    | { action: "script_review"; operationId: string }
    | { action: "deleted" | "exhausted" }
    | { action: "reset" | "circuit"; message: string }
    | { action: "dependency" | "failed"; message: string; delay?: number };

export function classifyFailure(message: string, attempt: number): Outcome {
    if (archivedVideoFailure(message) || message.includes("TASK_HISTORY_PRUNED") || /^TASK_CANCEL(?:L)?ED:/.test(message)) return { action: "failed", message };
    if (/^(?:RENDER_(?:OWNER_MISMATCH|SUBMISSION_UNKNOWN|RECOVERY_WRITEBACK_FAILED|RECOVERY_NO_TASK)|SEGMENT_VIDEO_(?:SNAPSHOT|TARGET)_MISMATCH|SEGMENT_PROMPT_TARGET_MISMATCH):/.test(message)) {
        return { action: "failed", message };
    }
    if (message.startsWith("SEGMENT_REVIEW_CHANGED:")) return { action: "dependency", message, delay: DEPENDENCY_RETRY_MS };
    if (/^(?:EXECUTION_ONLY_|SEGMENT_VIDEO_PREFLIGHT_REJECTED:)/.test(message)) return { action: "failed", message };
    if (message.startsWith("PROMPT_SUBMISSION_UNVERIFIED:")) return { action: "failed", message };
    if (message.startsWith("ASSET_SCAN_REVIEW_REQUIRED:") || message.startsWith("SHARED_IMAGE_REVIEW_REQUIRED:") || message.startsWith("STORYBOARD_DEMAND_INVALID:") || message.startsWith("REFERENCE_BINDINGS_OVER_LIMIT:") || message.startsWith("STORYBOARD_REFERENCE_LIMIT:")) return { action: "failed", message };
    if (/(?:^|HTTP 409 [^\n]*: )(?:ASSET_COVERAGE_(?:AMBIGUOUS|UNRESOLVED|INCOMPLETE)|SHARED_SOURCE_(?:AMBIGUOUS|CONFLICT|UNVERIFIED|SELECTION_STALE)):/u.test(message)) return { action: "failed", message };
    if (message.startsWith("RESCRIPT_DOWNSTREAM_CHANGED:")) return { action: "failed", message };
    if (message === PAUSED_BY_USER) return { action: "reset", message };
    if ((DEPENDENCY_NOT_READY_CODES as readonly string[]).includes(message.split(":")[0].trim())) {
        return { action: "dependency", message, delay: DEPENDENCY_RETRY_MS };
    }
    if (RESOURCE_BUSY_PATTERN.test(message)) return { action: "circuit", message };
    return { action: "failed", message, delay: attempt < MAX_ATTEMPTS ? backoffMs(attempt) : undefined };
}

interface ClaimPorts {
    store: Pick<PipelineStore, "liveEpisodeIdsOrNull" | "cancelById" | "log" | "job" | "jobPayload" | "taskStatus"
        | "succeed" | "fail" | "markPaused" | "deferDependency" | "failCircuit" | "setRetryAfter"
        | "awaitScriptProposalReview" | "finishManualRescript" | "finishManualRescriptFailure" | "requeue" | "commitCurrentJob" | "setJobRecovery" | "markRunning">;
    execute(): Promise<Record<string, unknown>>;
    ownsClaim(): boolean;
    afterCommit(retryAt?: number): void;
}

type Store = ClaimPorts["store"];

/** 看门狗判 fail 后的处置分流（纯函数；不碰 DB、不做写回）。
 * - media-observe：视频/成片沿用 TaskObservationPending，交 recovery 核对原任务/原成片，绝不重提；
 * - prompt-reclaim：无画布绑定的后台段提示词任务已 succeeded、recoveryTaskId 严格等于当前 taskId、
 *   且非制作台直写时，同样交 TaskObservationPending→observe→recoverTasks，用已成功结果幂等补写并
 *   settle（recovery.ts planRecovery 的 succeed+repair），不再 JOB_STALLED→fail+requeue 重派烧 LLM；
 * - stall：其余一切（制作台直写 directWrite、recoveryTaskId 缺失/不符、任务 failed/cancelled、
 *   真无终态、延长耗尽仍 running、无 taskId）维持原 JOB_STALLED 硬失败与 classifyFailure 重试语义。
 * 直写制作台的 CAS/版本守卫/CHARACTER 查重门禁不在此放行（recovery.ts directWrite fail-closed 原样保留）。 */
export type StallFailDisposition = "media-observe" | "prompt-reclaim" | "stall";
export function stallFailDisposition(input: {
    kind: string;
    taskState: string;
    taskId: string;
    directWrite: unknown;
    recoveryTaskId: unknown;
}): StallFailDisposition {
    const { kind, taskState, taskId, directWrite, recoveryTaskId } = input;
    // 视频/成片：任何看门狗 fail 都交 observation/recovery 核对原任务，保持既有不重提语义。
    if (taskId && (kind === "segment_video" || kind === "render")) return "media-observe";
    // 仅当 recovery 一定能幂等回收时才接管：非直写、终态成功、recoveryTaskId 严格匹配（对齐 recovery.ts:97）。
    const recoveryMatches = recoveryTaskId != null && String(recoveryTaskId) === taskId;
    if (taskId && kind === "segment_prompt" && !directWrite
        && recoveryMatches && !["failed", "error", "canceled", "cancelled", "interrupted"].includes(taskState)) {
        return "prompt-reclaim";
    }
    return "stall";
}

async function withWatchdog(job: JobRow, ports: ClaimPorts) {
    const { store } = ports;
    const stallMs = STAGE_STALL_MS[job.stage] || DEFAULT_STAGE_STALL_MS;
    let deadline = stallMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<never>((_, reject) => {
        const check = () => {
            try {
                const taskId = ports.ownsClaim() ? String(store.job(job.id)?.task_id || "") : "";
                const taskState = taskId ? String(store.taskStatus(taskId) || "") : "";
                const decision = stallWatchdogDecision({ taskState, deadlineMs: deadline, stallMs });
                if (decision.action === "fail") {
                    // jobPayload 接收最新 JobRow（jobPayload(row) 解析 row.payload_json）；claim 时的旧 job
                    // 不含执行期 markRunning 写回的 recoveryTaskId，必须 store.job(id) 取当前行（同 persistOutcome）。
                    const payload = store.jobPayload(store.job(job.id)!);
                    const disposition = stallFailDisposition({
                        kind: job.kind,
                        taskState,
                        taskId,
                        directWrite: payload?.directWrite,
                        recoveryTaskId: payload?.recoveryTaskId,
                    });
                    if (disposition === "media-observe" || disposition === "prompt-reclaim") {
                        reject(new TaskObservationPending(taskId));
                        return;
                    }
                    reject(new Error(`${job.kind === "segment_prompt" && !taskId ? "PROMPT_SUBMISSION_UNVERIFIED" : "JOB_STALLED"}: ${job.stage}/${job.kind} ${decision.reason}`));
                    return;
                }
                deadline += stallMs;
                store.log(job.drama_id,
                    `${job.stage}/${job.kind} 已等待 ${Math.round(deadline / 60_000)} 分钟：任务 ${taskId.slice(0, 8)} 仍是 ${taskState}，引擎未判失败，继续等`,
                    "info", job.episode_id, job.id);
                timer = setTimeout(check, stallMs);
                timer.unref?.();
            } catch (error) { reject(error); }
        };
        timer = setTimeout(check, stallMs);
        timer.unref?.();
    });
    try { return await Promise.race([ports.execute(), stalled]); }
    finally { if (timer) clearTimeout(timer); }
}

function persistOutcome(store: Store, job: JobRow, outcome: Outcome, retryAt?: number) {
    const label = `${job.stage}/${job.kind} (${job.id})`;
    const log = (message: string, level: "info" | "warn" | "error") =>
        store.log(job.drama_id, message, level, job.episode_id, job.id);
    switch (outcome.action) {
        case "script_review":
            store.awaitScriptProposalReview(job.id, outcome.operationId);
            log(`改编候选待确认 ${label}：保留本集原稿、手动剧情节点和分镜`, "info");
            break;
        case "observe":
            store.setJobRecovery(job.id, { awaitingObservationForTaskId: outcome.taskId });
            log(`暂停本轮观察 ${label}：原任务 ${outcome.taskId} 状态尚不可核验，不重新提交`, "warn");
            break;
        case "done":
            store.succeed(job.id, outcome.result);
            log(`完成 ${label}`, "info");
            break;
        case "deleted":
            store.cancelById(job.id);
            log(`取消已删除分集的作业 ${label}：分集已不存在`, "warn");
            break;
        case "exhausted":
            store.fail(job.id, `ATTEMPT_LIMIT_EXCEEDED: ${job.stage}/${job.kind} attempt=${job.attempt} 超过硬上限 ${MAX_ATTEMPTS_HARD}`);
            log(`作业超过硬上限，强制终态 ${label} attempt=${job.attempt}`, "error");
            break;
        case "reset":
            store.markPaused(job.id, PAUSED_BY_USER);
            log(`旧执行被重置：${label} 退回排队`, "warn");
            break;
        case "dependency":
            store.deferDependency(job.id);
            store.setJobRecovery(job.id, { lastDependencyWait: outcome.message });
            log(`等待上游依赖就绪 ${label}：${outcome.message}`, "warn");
            break;
        case "circuit":
            store.failCircuit(job.id, `RESOURCE_BUSY_CIRCUIT: ${outcome.message}`, MAX_ATTEMPTS_HARD);
            log(`资源占用熔断 ${label}：${outcome.message}；已停整集，等占用任务结束或人工介入`, "error");
            break;
        case "failed":
            store.fail(job.id, outcome.message);
            log(`失败 ${label}：${outcome.message}`, "error");
            if (retryAt !== undefined) store.requeue(job.id);
            break;
    }
    if (retryAt !== undefined) store.setRetryAfter(job.id, retryAt);
    if (outcome.action !== "dependency" && store.jobPayload(store.job(job.id)!).lastDependencyWait) store.setJobRecovery(job.id, { lastDependencyWait: undefined });
}

/** A pause leaves running work intact. Only the execution that still owns this claim may finalize it. */
export async function executeClaim(job: JobRow, ports: ClaimPorts) {
    const { store } = ports;
    const live = store.liveEpisodeIdsOrNull(job.drama_id);
    let outcome: Outcome;
    let retireVideoSubmission = false;
    let runnerCorrection = false;
    if (job.episode_id && live?.size && !live.has(job.episode_id)) outcome = { action: "deleted" };
    else if (job.attempt > MAX_ATTEMPTS_HARD) outcome = { action: "exhausted" };
    else {
        store.log(job.drama_id, `开始 ${job.stage}/${job.kind} (${job.id}) attempt=${job.attempt}`, "info", job.episode_id, job.id);
        try {
            outcome = { action: "done", result: (await withWatchdog(job, ports)) || {} };
        } catch (error) {
            if (error instanceof StaleClaimError) return;
            runnerCorrection = job.kind === "segment_video" && error instanceof MissingRunnerNode;
            retireVideoSubmission = runnerCorrection || error instanceof RejectedVideoSubmission;
            outcome = error instanceof TaskObservationPending
                ? { action: "observe", taskId: error.taskId }
                : job.kind === "script" && error instanceof ScriptProposalReviewRequired ? { action: "script_review", operationId: error.operationId }
                : runnerCorrection ? { action: "failed", message: (error as Error).message }
                : classifyFailure(error instanceof Error ? error.message : String(error), job.attempt);
        }
    }
    // 执行中 markRunning 可更新 task_id 与恢复凭证，所以先识别同一次领取，再用当前行做 CAS。
    const current = store.job(job.id);
    // Exact pre-existing final was verified and its job atomically settled by
    // the render service; don't append another success or report a late result.
    if (ports.ownsClaim() && job.kind === "render" && outcome.action === "done" && outcome.result.reusedFinal === true
        && current?.status === "succeeded" && current.task_id === outcome.result.taskId
        && current.attempt === job.attempt && current.started_at === job.started_at) {
        ports.afterCommit();
        return;
    }
    if (!ports.ownsClaim() || !current || current.status !== "running" || current.attempt !== job.attempt
        || current.started_at !== job.started_at || current.drama_id !== job.drama_id
        || current.episode_id !== job.episode_id || current.kind !== job.kind
        || (job.kind === "script" && store.jobPayload(job).manualRescriptId !== store.jobPayload(current).manualRescriptId)
        || store.jobPayload(current).directWrite
        || (outcome.action === "observe" && current.task_id !== outcome.taskId)
        || (["render", "segment_video"].includes(job.kind) && outcome.action === "done" && current.task_id !== outcome.result.taskId)) {
        store.log(job.drama_id, `忽略已重置作业的迟到结果 ${job.stage}/${job.kind} (${job.id})`, "warn", job.episode_id, job.id);
        return;
    }
    const retryAt = "delay" in outcome && outcome.delay !== undefined ? Date.now() + outcome.delay : undefined;
    if (store.commitCurrentJob(current, () => {
        if (job.kind === "segment_video") {
            if (retireVideoSubmission) {
                if (!runnerCorrection && !(outcome.action === "failed" && archivedVideoFailure(outcome.message))) store.markRunning(job.id, null);
                store.setJobRecovery(job.id, {
                    videoSubmission: undefined, awaitingObservationForTaskId: undefined,
                    ...(runnerCorrection ? { runnerCorrection: MISSING_RUNNER_NODE } : {}),
                    // Only a definitive engine rejection invalidates the pending pin.
                    // Timeouts still recover the frozen request with its original version.
                    ...(outcome.action === "failed" && outcome.message.includes(WORKFLOW_REVISION_CHANGED)
                        ? { expectedWorkflowRevisions: undefined } : {}),
                });
            }
            if (outcome.action === "done") store.setJobRecovery(job.id, {
                videoSubmission: undefined, manualForceRegenerate: false, awaitingObservationForTaskId: undefined, expectedWorkflowRevisions: undefined,
            });
        }
        if (current.kind === "script" && outcome.action === "done" && store.jobPayload(current).manualRescriptId) {
            if (!store.finishManualRescript(current)) {
                persistOutcome(store, current, { action: "failed",
                    message: "SCRIPT_RESET_NOT_APPLIED: 下游任务状态已变化，保留原作业和回执，未重置流水线。" });
                store.finishManualRescriptFailure(store.job(job.id)!);
                return true;
            }
        }
        persistOutcome(store, job, outcome, retryAt);
        if (current.kind === "script" && store.jobPayload(current).manualRescriptId && retryAt === undefined) {
            const after = store.job(job.id);
            if (after?.status === "failed" || after?.status === "canceled") store.finishManualRescriptFailure(after);
        }
        return true;
    })) ports.afterCommit(retryAt);
}

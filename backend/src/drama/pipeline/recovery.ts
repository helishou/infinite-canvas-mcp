import { uncommittedSegmentPromptError } from "../../segment-prompt-events.js";
import type { PromptInput } from "./prompt-input.js";
import { PIPELINE_LEASE_TTL_MS, type JobRow, type PipelineStore } from "../pipeline-store.js";
import { isLegacyTaskObservationError, RENDER_SUBMISSION_UNKNOWN, StaleClaimError, TaskObservationPending } from "./execution.js";
import { MISSING_RUNNER_NODE } from "../../engine-contract/runner-correction.js";
import { archivedParentFailure, archivedVideoFailure, runnerCorrection, readVideoSubmission, standaloneVideoOutput } from "./video-submission.js";
import { MAX_ATTEMPTS } from "./stages.js";
import { WORKFLOW_REVISION_CHANGED } from "../../canvas/workflow-revision-pin.js";

type Payload = Record<string, unknown>;
type Task = { id?: string; kind?: string; status: string; projectId?: string; segmentId?: string; clipEvents?: unknown; input?: Record<string, unknown>; error?: unknown; result?: unknown; result_json?: unknown };
type Observation =
    | { state: "succeeded" | "failed" | "active"; task: Task }
    | { state: "missing"; authoritative: boolean }
    | { state: "unknown" };
type Recovery =
    | { action: "ignore" }
    | { action: "attach" }
    | { action: "succeed"; repair?: Task }
    | { action: "fail"; message: string; retry: boolean; correction?: true };

export interface RecoveryPorts {
    store: Pick<PipelineStore, "listJobs" | "jobPayload" | "markRunning" | "succeed" | "fail" | "log"
        | "requeue" | "markPaused" | "setRetryAfter" | "hasNewerSegmentPeer" | "cancelQueuedById" | "appendAttemptRecord" | "retireSupersededSegmentJobs"
        | "settlePendingDirectPrompt" | "isCurrentJob" | "commitCurrentJob" | "backfillTaskId" | "setJobRecovery" | "settleAbsentStandaloneVideo" | "holdMissingTaskReceipt" | "holdUnverifiedVideoReceipt" | "settleDirectPromptFailure" | "finishManualRescriptFailure" | "job">;
    episodeIds(dramaId: string): Promise<string[]>;
    segmentIds(episodeId: string): Promise<Set<string> | undefined>;
    // null means the exact ID is absent from the authoritative local ledger;
    // undefined, a network error, and remote HTTP 404 are not that proof.
    readTask(taskId: string): Promise<Task | null | undefined>;
    readPromptInput?(episodeId: string, targetId: string): PromptInput | undefined;
    locallyRunning(jobId: string): boolean;
    repairResult(job: JobRow, task: Task): Promise<unknown>;
    matchVideo?(job: JobRow, payload: Payload, task: Task): Promise<boolean>;
    settleVideoGroup?(job: JobRow, payload: Payload, task: Task): Promise<{
        result?: Record<string, unknown>; ambiguous?: boolean; incurredCost: boolean;
    } | undefined>;
    prepareVideo?(job: JobRow, payload: Payload, task: Task): Promise<Record<string, unknown> | undefined>;
    accountVideo?(job: JobRow, task: Task): void;
    retryTime(attempt: number): number;
    afterCommit(job: JobRow, retryAt?: number): void;
}

const success = new Set(["succeeded", "success", "completed", "done"]);
const failed = new Set(["failed", "error", "canceled", "cancelled", "interrupted"]);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

/** 网络故障、缺失状态和任务号不匹配都不能作为取消或重试的依据。 */
async function observe(ports: RecoveryPorts, taskId: string): Promise<Observation> {
    try {
        const task = await ports.readTask(taskId);
        if (task === null) return { state: "missing", authoritative: true };
        if (!task?.status || (task.id && task.id !== taskId)) return { state: "unknown" };
        if (success.has(task.status)) return { state: "succeeded", task };
        if (failed.has(task.status)) return { state: "failed", task };
        return { state: "active", task };
    } catch (error) {
        return /^HTTP 404\b/.test(errorText(error)) ? { state: "missing", authoritative: false } : { state: "unknown" };
    }
}

/** 直写由任务中心负责，不能重提；旧视频按原协议可无凭证收敛，段提示词与成片必须补写后才算成功。 */
function planRecovery(job: JobRow, payload: Payload, taskId: string, observation: Observation): Recovery {
    if (observation.state === "active" && (payload.directWrite || (job.kind === "segment_video" && payload.videoSubmission)) && job.task_id !== taskId) return { action: "attach" };
    if (observation.state !== "succeeded" && observation.state !== "failed") return { action: "ignore" };
    if (job.kind === "render" && (observation.task.id !== taskId || observation.task.kind !== "video-concat"
        || payload.recoveryTaskId !== taskId)) return { action: "ignore" };
    if (job.kind === "render" && observation.state === "failed"
        && (payload.renderInput as Payload | undefined)?.taskId !== taskId) return { action: "ignore" };
    const videoSubmission = job.kind === "segment_video" ? readVideoSubmission(payload) : undefined;
    const archived = ["segment_video", "video"].includes(job.kind) && archivedParentFailure(taskId, observation.task);
    if (archived) return { action: "fail", message: archived, retry: false };
    const correction = videoSubmission && runnerCorrection(videoSubmission, observation.task);
    if (correction) return { action: "fail", message: correction, retry: false, correction: true };
    if ((job.kind === "segment_video" || job.kind === "render") && observation.state === "failed" && isLegacyTaskObservationError(observation.task.error))
        return { action: "ignore" };
    if (videoSubmission?.command.expectedWorkflowRevisions) {
        if (observation.state === "failed" && String(observation.task.error).includes(WORKFLOW_REVISION_CHANGED)) {
            return { action: "fail", message: `SEGMENT_VIDEO_SNAPSHOT_MISMATCH: ${String(observation.task.error)}`, retry: false };
        }
        if (observation.state === "succeeded" && standaloneVideoOutput(videoSubmission, observation.task).reused) {
            return { action: "fail", message: "SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 固定工作流的生成没有执行计划，未采用旧结果", retry: false };
        }
    }
    if (job.kind === "segment_video" && observation.state === "failed"
        && observation.task.kind === "canvas-h3-run" && observation.task.id === taskId
        && (observation.task.result as Payload | undefined)?.phase === "submission_not_submitted") {
        return { action: "fail", message: String(observation.task.error || "ENGINE_VIDEO_NOT_SUBMITTED: 原引擎确认未提交，可以手动重试"), retry: false };
    }
    if (observation.state === "succeeded") {
        // A manual rewrite invalidates the downstream schedule only after its split is
        // actually written and projected. A model task alone proves neither of those.
        if (job.kind === "script" && payload.manualRescriptId) return { action: "fail", retry: false,
            message: "SCRIPT_PROJECTION_UNVERIFIED: 拆镜模型已返回，但无法核实镜头和画布已经同步，原下游作业已保留。" };
        if (payload.directWrite) {
            // Direct writes close in the canvas transaction, never by polling
            // a model task. Historical orphan rows without a commit stay failed.
            return { action: "fail", message: uncommittedSegmentPromptError(observation.task.result), retry: false };
        }
        if (job.kind === "segment_video") return { action: "succeed" };
        if (payload.recoveryTaskId === taskId) {
            if (job.kind === "segment_prompt" && payload.promptRecoveryKind === "dialogue")
                return {action:"fail",message:"PROMPT_RECOVERY_WRITEBACK_FAILED: 原对白辅助任务已返回，保留原结果；尚未完成段提示词，不重复调用",retry:false};
            if (job.kind === "segment_prompt" && payload.promptSubmissionId === taskId
                && (!["canvas-text", "canvas-browser-script"].includes(String(observation.task.kind)) || observation.task.id !== taskId))
                return {action:"fail",message:"PROMPT_SUBMISSION_UNVERIFIED: 原文本任务归属无法核对，保留原凭证",retry:false};
            return job.kind === "segment_prompt" || job.kind === "render" ? { action: "succeed", repair: observation.task } : { action: "succeed" };
        }
    }
    const { status, error } = observation.task;
    const message = observation.state === "succeeded"
        ? `JOB_RESULT_LOST_AFTER_RELOAD: 任务 ${taskId} 已完成，但本轮写回上下文丢失；重跑以落产物`
        : `TASK_${status.toUpperCase()}: ${String(error || status)}`;
    return { action: "fail", message, retry: !payload.directWrite && !(job.kind === "segment_prompt" && observation.state === "succeeded")
        && !((job.kind === "segment_video" || job.kind === "segment_prompt") && (status === "cancelled" || status === "canceled")) && job.attempt < MAX_ATTEMPTS };
}

function matchesEpisode(job: JobRow, payload: Payload) {
    return !job.episode_id || !payload.episodeId || String(payload.episodeId) === job.episode_id;
}

/** 仅对仍归本剧目且有可验证段清单的分集作废孤儿；不让无法读取制作稿的情况变成空清单。 */
export async function retireOrphans(dramaId: string, ports: RecoveryPorts) {
    const { store } = ports;
    store.retireSupersededSegmentJobs(dramaId);
    const candidates = new Map<string, Array<{ job: JobRow; segmentId: string; taskId: string }>>();
    for (const job of store.listJobs(dramaId, ["queued"])) {
        if (job.kind !== "segment_prompt" && job.kind !== "segment_video") continue;
        const payload = store.jobPayload(job);
        // The direct-write path checks current owners (including writers without
        // a job-side receipt), target and output together under the commit guard.
        if (payload.directWrite && ports.readPromptInput) continue;
        const episodeId = String(job.episode_id || payload.episodeId || "");
        const segmentId = String(payload.segmentId || "");
        if (!episodeId || !segmentId || !matchesEpisode(job, payload)) continue;
        const rows = candidates.get(episodeId) ?? [];
        rows.push({ job, segmentId, taskId: String(job.task_id || readVideoSubmission(payload)?.command.idempotencyKey || payload.recoveryTaskId || "") });
        candidates.set(episodeId, rows);
    }
    if (!candidates.size) return;
    const episodes = await ports.episodeIds(dramaId).catch(() => []);
    for (const episodeId of episodes) {
        const rows = candidates.get(episodeId);
        if (!rows) continue;
        const live = await ports.segmentIds(episodeId).catch(() => undefined);
        if (!live) continue;
        for (const { job, segmentId, taskId } of rows) {
            if (live.has(segmentId)) continue;
            let tail = "；从未派发真实任务";
            if (taskId) {
                const result = await observe(ports, taskId);
                if (result.state === "missing") tail = `；原任务 ${taskId} 已不可查`;
                else if (result.state === "succeeded" || result.state === "failed") {
                    const { status, error } = result.task;
                    tail = `；原任务 ${taskId} 已终态 ${status}${error ? "：" + String(error).slice(0, 120) : ""}`;
                } else continue;
            }
            const reason = `ORPHAN_SEGMENT_CANCELED: 该段已不在当前制作稿（已重拆/重排），作业行作废不再计入排队${tail}`;
            store.commitCurrentJob(job, () => {
                // 重拆后旧 index 键与新键可同时存在，同段被较新的作业接管时保留旧行。
                if (store.hasNewerSegmentPeer(dramaId, episodeId, job.kind, segmentId, job.id, job.updated_at)) return false;
                if (!store.cancelQueuedById(job.id)) return false;
                store.appendAttemptRecord(job.id, { at: new Date().toISOString(), attempt: job.attempt, error: reason });
                store.log(dramaId, `孤儿作业对账作废：${job.id} ${reason}`, "warn", episodeId, job.id);
                return true;
            });
        }
    }
}

/** 收敛任务中心的直写行与本地 Promise 已丢失的 running 行。所有等候都在事务外。 */
export async function recoverTasks(dramaId: string, ports: RecoveryPorts, parkedOnly = false) {
    const { store } = ports;
    for (const job of store.listJobs(dramaId, ["queued", "running"])) {
        const payload = store.jobPayload(job);
        // Assets is a fanout, not a single provider task. Its newest task cannot
        // establish completion of the entire episode. Re-enter the idempotent
        // executor after losing the in-process claim; durable shared image
        // intents independently observe original tasks and preserve charges.
        if ((job.kind === "assets" && payload.sharedImageRecovery === true || job.kind === "plan" && payload.sharedScanRecovery === true)
            && job.status === "running" && !parkedOnly && !ports.locallyRunning(job.id)) {
            const committed=store.commitCurrentJob(job,()=>{
                if (ports.locallyRunning(job.id)) return false;
                return store.markPaused(job.id,"SHARED_IMAGE_RECOVERY: 重新核对本集全部资产");
            });
            if (committed) ports.afterCommit(job);
            continue;
        }
        const direct = Boolean(payload.directWrite);
        if (parkedOnly && !direct && (!job.task_id || job.status !== "running")) continue;
        if (direct ? job.kind !== "segment_prompt" : job.status !== "running") continue;
        if (!matchesEpisode(job, payload) || ports.locallyRunning(job.id)) continue;
        // ensureSegmentPromptJobRow can reuse a scheduler row without replacing its old
        // recoveryTaskId. Only a missing live binding permits that historical fallback.
        const submission = job.kind === "segment_video" ? payload.videoSubmission as { command?: { idempotencyKey?: string } } | undefined : undefined;
        const pendingTaskId = !job.task_id ? submission?.command?.idempotencyKey : undefined;
        const taskId = String(job.task_id || pendingTaskId || (direct ? payload.recoveryTaskId : "") || "");
        const checkDirect = direct && (job.status === "queued" || job.task_id) && ports.readPromptInput;
        if (!taskId && !checkDirect && !(job.kind === "render" && payload.renderSubmissionPending)) continue;
        const observation: Observation = taskId ? await observe(ports, taskId) : { state: "unknown" };
        // A display row has no executor of its own. Reconcile only once no real
        // writer remains. A transient read failure/HTTP 404 is not that proof.
        if (checkDirect && ((observation.state === "missing" && observation.authoritative)
            || (job.status === "queued" && (!taskId || observation.state === "succeeded" || observation.state === "failed")))) {
            const receipt = "task" in observation ? observation.task : undefined;
            const id = String(payload.segmentId || "");
            if (!job.episode_id || !id || (receipt && (receipt.id !== taskId || (receipt.segmentId && receipt.segmentId !== id)
                || (receipt.kind !== "canvas-text" && !(receipt.kind === "canvas-browser-script" && receipt.input?.mode === "text"))))) continue;
            store.commitCurrentJob(job, () => {
                if (ports.locallyRunning(job.id)) return false;
                let input;
                try { input = checkDirect(job.episode_id!, id); } catch { return false; }
                if (!input || input.activeWriter || (receipt?.projectId && receipt.projectId !== input.projectId)) return false;
                const marker = (receipt?.input?.params as Payload | undefined)?.studioPromptTarget as Payload | undefined;
                const exact = input.clipId && (!payload.canvasSegmentId || payload.canvasSegmentId === input.clipId)
                    && (!marker || (marker.nodeId === input.nodeId && marker.clipId === input.clipId));
                // Unresolved references block video generation, not an already
                // saved prompt. The job records current input, not provider success.
                const ready = exact && input.issue?.code !== "SEGMENT_PROMPT_EMPTY";
                const message = ready ? "" : "DIRECT_WRITE_NOT_COMMITTED: " + (exact ? input.issue?.message : "该任务缺少匹配的正式 Clip，请同步分镜并在当前段重新撰写");
                if (!store.settlePendingDirectPrompt(job, taskId, ready ? null : message)) return false;
                if (ready) store.succeed(job.id, { directWriteReconciled: true, source: "saved_clip", segmentId: id, canvasSegmentId: input.clipId });
                else store.fail(job.id, message);
                store.log(dramaId, ready ? "直写记录已核对本段已保存的提示词，未重新提交" : message, ready ? "info" : "warn", job.episode_id, job.id);
                return true;
            });
            continue;
        }
        // When parked, a direct writer still belongs to the canvas task
        // center. Reconcile only its exact terminal receipt; do not claim it.
        if (direct && (parkedOnly || job.status === "running")) {
            if (observation.state !== "succeeded" && observation.state !== "failed") continue;
            if (observation.task.id !== taskId || (observation.task.kind !== "canvas-text"
                && !(observation.task.kind === "canvas-browser-script" && observation.task.input?.mode === "text"))) continue;
        }
        if (pendingTaskId && ("task" in observation)
            && (observation.task.id !== pendingTaskId || observation.task.kind !== "canvas-h3-run")) continue;
        // Never turn a lost receipt into an automatic resubmit. Only a bound
        // task (not merely a pre-submit idempotency key) can release occupancy.
        if (job.kind === "segment_prompt" && !direct && job.task_id === taskId
            && (observation.state === "missing" || observation.state === "unknown")
            && Date.now() - Date.parse(job.started_at || job.updated_at) >= PIPELINE_LEASE_TTL_MS) {
            const held = payload.receiptMissingForTaskId === taskId;
            const expired = held && Date.now() - Date.parse(job.updated_at) >= PIPELINE_LEASE_TTL_MS;
            const committed = store.commitCurrentJob(job, () => {
                if (ports.locallyRunning(job.id)) return false;
                if (expired) {
                    store.fail(job.id, `PROMPT_SUBMISSION_UNVERIFIED: 原任务 ${taskId} 未能核实，保留凭证，不重复提交`);
                    return true;
                }
                if (held) return false;
                return store.holdMissingTaskReceipt(job, taskId);
            });
            if (committed) ports.afterCommit(job);
            continue;
        }
        if (observation.state === "missing" && observation.authoritative && !direct && job.task_id === taskId) {
            const held = payload.receiptMissingForTaskId === taskId;
            const frozen = job.kind === "segment_video" && readVideoSubmission(payload);
            // Give a previous scheduler its full existing lease window from the first durable absence.
            // Repeated status reads cannot shorten it; an exact pruned ID cannot reappear.
            const expired = held && Date.now() - Date.parse(job.updated_at) >= PIPELINE_LEASE_TTL_MS;
            if (held && (!frozen || frozen.groupMembers || !expired)) continue;
            const committed = store.commitCurrentJob(job, () => {
                if (ports.locallyRunning(job.id)) return false;
                if (frozen && store.settleAbsentStandaloneVideo(job, taskId, expired)) return true;
                if (held || !store.holdMissingTaskReceipt(job, taskId)) return false;
                store.log(dramaId, `原任务 ${taskId} 暂不可查；保留作业 ${job.id} 原凭证，释放空占的调度位，不重新派发`, "warn", job.episode_id, job.id);
                return true;
            });
            if (committed) ports.afterCommit(job);
            continue;
        }
        if (job.kind === "segment_video" && job.task_id === taskId && observation.state === "failed"
            && observation.task.id === taskId && observation.task.kind === "canvas-h3-run"
            && (observation.task.result as Payload | undefined)?.phase === "awaiting_submission_reconciliation") {
            if (payload.submissionReviewForTaskId === taskId) continue;
            if (submission && ports.matchVideo && !await ports.matchVideo(job, payload, observation.task)) continue;
            const committed = store.commitCurrentJob(job, () => {
                if (ports.locallyRunning(job.id) || !store.holdUnverifiedVideoReceipt(job, taskId)) return false;
                store.log(dramaId, `原任务 ${taskId} 等待提交对账；释放画布调度位，保留原凭证，不重新派发`, "warn", job.episode_id, job.id);
                return true;
            });
            if (committed) ports.afterCommit(job);
            continue;
        }
        // A receipt that reappears resumes the same attempt. Unknown/legacy
        // failures keep waiting for a real terminal result by that exact ID.
        const restored = (payload.receiptMissingForTaskId === taskId || payload.submissionReviewForTaskId === taskId) && "task" in observation;
        let plan: Recovery = taskId ? planRecovery(job, payload, taskId, observation)
            : { action: "fail", message: RENDER_SUBMISSION_UNKNOWN, retry: false };
        if (plan.action === "ignore" && !(restored && observation.state === "active")) continue;
        let videoResult: Record<string, unknown> | undefined;
        let videoCost = false;
        if (submission && "task" in observation) {
            if (ports.matchVideo && !await ports.matchVideo(job, payload, observation.task)) continue;
            if (observation.state !== "active" && ports.settleVideoGroup) {
                if (ports.locallyRunning(job.id) || !store.isCurrentJob(job)) continue;
                let reconciled;
                try { reconciled = await ports.settleVideoGroup(job, payload, observation.task); }
                catch (error) {
                    if (error instanceof StaleClaimError || error instanceof TaskObservationPending) continue;
                    throw error;
                }
                if (reconciled?.ambiguous && !(plan.action === "fail" && (plan.correction || archivedVideoFailure(plan.message)))) {
                    plan = { action: "fail", message: "SEGMENT_VIDEO_GROUP_RECEIPT_MISSING: 连续组已产生结果，但组首没有可核对的成片回执，未重提", retry: false };
                } else if (reconciled?.result) {
                    videoResult = reconciled.result;
                    plan = { action: "succeed" };
                }
                videoCost = reconciled?.incurredCost ?? false;
            }
            const snapshot = readVideoSubmission(payload);
            if (snapshot && !snapshot.groupMembers && plan.action === "succeed" && ports.prepareVideo) {
                if (ports.locallyRunning(job.id) || !store.isCurrentJob(job)) continue;
                try {
                    videoResult = await ports.prepareVideo(job, payload, observation.task);
                    videoCost = Boolean(videoResult?.storageKey && !videoResult.reused);
                } catch (error) {
                    if (error instanceof StaleClaimError || error instanceof TaskObservationPending) continue;
                    throw error;
                }
            }
        }
        if (plan.action === "succeed" && plan.repair) {
            if (ports.locallyRunning(job.id) || !store.isCurrentJob(job)) continue;
            try {
                await ports.repairResult(job, plan.repair);
            } catch (error) {
                if (error instanceof TaskObservationPending) continue;
                const message = job.kind === "render" ? errorText(error) : `PROMPT_RECOVERY_WRITEBACK_FAILED: ${errorText(error)}`;
                plan = { action: "fail", message, retry: false };
            }
        }
        const retryAt = !parkedOnly && plan.action === "fail" && plan.retry ? ports.retryTime(job.attempt) : undefined;
        const committed = store.commitCurrentJob(job, () => {
            if (ports.locallyRunning(job.id)) return false;
            if (job.kind === "render" && observation.state === "succeeded") {
                // 写回失败后即使用户再次重试，也只能补写这次任务，不能再次合成。
                const key = (observation.task.result as { media?: { storageKey?: unknown } } | undefined)?.media?.storageKey;
                store.setJobRecovery(job.id, { renderRecoveryTaskId: taskId,
                    renderRecoveryStorageKey: payload.renderRecoveryStorageKey || (typeof key === "string" ? key : undefined) });
            }
            if (restored) store.setJobRecovery(job.id, {
                receiptMissingForTaskId: undefined, awaitingObservationForTaskId: undefined, submissionReviewForTaskId: undefined,
            });
            if (plan.action === "attach") {
                if (pendingTaskId) store.markRunning(job.id, taskId);
                else store.backfillTaskId(job.id, taskId);
            } else if (plan.action === "succeed") {
                if (!direct && job.kind !== "render") store.markRunning(job.id, taskId);
                store.succeed(job.id, direct
                    ? { recoveredFromTask: taskId, directWriteReconciled: true }
                    : { recoveredFromTask: taskId, recoveryFingerprint: String(payload.recoveryFingerprint || ""),
                        segmentId: String(payload.segmentId || ""), ...videoResult });
                if (job.kind === "segment_video") {
                    store.setJobRecovery(job.id, { videoSubmission: undefined, manualForceRegenerate: false, awaitingObservationForTaskId: undefined, expectedWorkflowRevisions: undefined });
                }
                const message = direct
                    ? `直写队列对账：${job.id} 的撰写任务 ${taskId} 已成功，作业行收敛为 succeeded（不重复调用）`
                    : `付费结果回收：${job.stage}/${job.kind} (${job.id}) 的任务 ${taskId} 已成功、产物已写回，直接收敛为成功（不重复调用、不重复扣费）`;
                store.log(dramaId, message, "info", job.episode_id, job.id);
            } else if (plan.action === "fail") {
                // 先清理旧任务号再 fail，否则后续重试仍指向已终态的旧任务。
                const preserveVideoReceipt = plan.message.startsWith("SEGMENT_VIDEO_GROUP_RECEIPT_MISSING:");
                const retainedSplitTask = job.kind === "script" && Boolean(payload.manualRescriptId) && plan.message.startsWith("SCRIPT_PROJECTION_UNVERIFIED:");
                if (!direct && !preserveVideoReceipt && !retainedSplitTask && !(job.kind === "segment_prompt" && observation.state === "succeeded") && (job.kind !== "render" || plan.retry)) store.markRunning(job.id, plan.correction || archivedVideoFailure(plan.message) ? taskId : null);
                if (job.kind === "segment_video" && !preserveVideoReceipt) store.setJobRecovery(job.id, {
                    videoSubmission: undefined, awaitingObservationForTaskId: undefined,
                    ...(plan.correction ? { runnerCorrection: MISSING_RUNNER_NODE } : {}),
                    ...(plan.message.startsWith("SEGMENT_VIDEO_SNAPSHOT_MISMATCH:") && plan.message.includes(WORKFLOW_REVISION_CHANGED)
                        ? { expectedWorkflowRevisions: undefined } : {}),
                });
                if (direct && "task" in observation && !store.settleDirectPromptFailure(job, observation.task, plan.message)) return false;
                store.fail(job.id, plan.message);
                const context = direct ? "直写队列对账" : "任务终态对账";
                store.log(dramaId, `${context}：${job.stage}/${job.kind} (${job.id}) ${plan.message}`,
                    plan.message.includes("_RECOVERY_WRITEBACK_FAILED") ? "error" : "warn", job.episode_id, job.id);
                if (retryAt !== undefined) {
                    store.requeue(job.id);
                    store.setRetryAfter(job.id, retryAt);
                } else if (job.kind === "script" && payload.manualRescriptId) {
                    store.finishManualRescriptFailure(store.job(job.id)!);
                }
            } else if (!restored || observation.state !== "active") return false;
            return true;
        });
        if (committed && !direct) {
            if (videoCost && "task" in observation) ports.accountVideo?.(job, observation.task);
            ports.afterCommit(job, retryAt);
        }
    }
}

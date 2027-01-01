import { MISSING_RUNNER_NODE } from "../../engine-contract/runner-correction.js";
import { retryVersion, type PipelineRow, type JobRow, type PoolOccupant } from "../pipeline-store.js";
import { jobObservationWait, jobRetryBlockReason, retryTarget, isWorkflowVerificationFailure } from "./execution.js";
import { archivedVideoFailure, readVideoSubmission } from "./video-submission.js";
import { currentSegmentJobs, segmentJobIdentity, segmentRetryConflict } from "./segment-job-identity.js";
import { segmentStopVersion } from "./segment-stop.js";
import type { ReviewProjection } from "./episode-readiness.js";
import { QueueIndex, type GateState, needsReview, episodeOf } from "./gates.js";
import { MAX_ATTEMPTS_HARD, STAGE_LABEL, STAGE_SHORT_LABEL, POOL_OF_KIND, POOL_LABEL, type PoolName, type JobKind } from "./stages.js";

/**
 * 作业真实耗时（毫秒）。DB 只存 started_at/finished_at（ISO 串），不落 duration，故在此计算：
 * 任一端缺失、时间不可解析或 finished < started 一律 null（前端显示 —），不猜、不用整集聚合值。
 */
export function jobDurationMs(startedAt: unknown, finishedAt: unknown): number | null {
    if (typeof startedAt !== "string" || typeof finishedAt !== "string" || !startedAt || !finishedAt) return null;
    const started = Date.parse(startedAt);
    const finished = Date.parse(finishedAt);
    if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) return null;
    return finished - started;
}

/**
 * attempts_json → 逐次尝试数组 [{ at, attempt?, error?, result? }]（按写入顺序，最旧在前）。
 * 旧作业/脏数据解析失败给 []，前端据此显示「历史数据未采集」，不猜也不伪造。
 */
export function jobAttempts(attemptsJson: unknown): Array<Record<string, unknown>> {
    if (typeof attemptsJson !== "string" || !attemptsJson) return [];
    try {
        const rows: unknown = JSON.parse(attemptsJson);
        return Array.isArray(rows) ? rows.filter(item => item && typeof item === "object") : [];
    } catch { return []; }
}

interface StatusInput {
    pipeline: PipelineRow | null;
    queue: QueueIndex;
    gates: GateState;
    episodeReadiness?: Record<string, ReviewProjection>;
    accountFull: boolean;
    poolRunning: Readonly<Record<PoolName, number>>;
    poolOwners: Readonly<Record<PoolName, ReadonlyArray<PoolOccupant>>>;
    /** 当前剧目：占用者归属文案区分「本剧」与跨剧占用。 */
    dramaId: string;
    poolLimit(pool: PoolName): number;
    retryAt: ReadonlyMap<string, number>;
    dispatchBlock?(job: JobRow): ReturnType<typeof wait> | undefined;
    isRestoring?(job: JobRow): boolean;
    now: number;
}

/** Equal creation timestamps share the same position, regardless of priority order in SQL. */
function jobsAhead(jobs: JobRow[]) {
    const byPool = new Map<PoolName, JobRow[]>();
    for (const job of jobs) {
        if (job.status !== "queued") continue;
        const pool = POOL_OF_KIND[job.kind as JobKind];
        if (!pool) continue;
        const group = byPool.get(pool) || [];
        group.push(job);
        byPool.set(pool, group);
    }
    const ahead = new Map<string, number>();
    for (const group of byPool.values()) {
        group.sort((a, b) => a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);
        let rank = 0;
        group.forEach((job, index) => {
            if (index && job.created_at !== group[index - 1].created_at) rank = index;
            ahead.set(job.id, rank);
        });
    }
    return ahead;
}

type WaitKind = "resource" | "upstream" | "input" | "verification" | "restoring" | "retry" | "dispatch" | "paused" | "scope";
function wait(waitKind: WaitKind, waitReason: string) { return { waitKind, waitReason }; }

/** 池等待的占用者归属：共享池槽位被谁占着（本剧/哪部剧、第几集、哪个作业、起于何时）。 */
function occupantSuffix(input: StatusInput, pool: PoolName) {
    const occupants = input.poolOwners[pool] || [];
    if (!occupants.length) return "";
    const describe = (item: PoolOccupant) => {
        const who = item.dramaId === input.dramaId ? "本剧" : `《${item.dramaName || item.dramaId}》`;
        const episode = item.episodeNumber ? ` 第${item.episodeNumber}集` : "";
        // waitReason is shared text: never guess a viewer's zone from the backend host.
        const at = item.startedAt && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(item.startedAt) ? Date.parse(item.startedAt) : NaN;
        const started = Number.isFinite(at) ? ` · ${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC 起` : "";
        return `${who}${episode} ${item.label || item.kind}${started}`;
    };
    const shown = occupants.slice(0, 3).map(describe).join("；");
    return `（占用：${shown}${occupants.length > 3 ? ` 等 ${occupants.length} 个` : ""}）`;
}

// Display evidence only; status, dispatch, retry and accounting still use the lifecycle row.
function queueWait(job: JobRow, input: StatusInput, ahead: number) {
    const { pipeline, queue, gates } = input;
    const payload = queue.payload(job);
    const observing = jobObservationWait(job, payload);
    if (job.status === "running" && input.isRestoring?.(job)) return wait("restoring", "已取得原任务结果，正在补写制作记录，不会重新生成");
    if (observing) return wait("verification", observing);
    if (isWorkflowVerificationFailure(job)) return wait("verification", "旧成片工作流待核验；保留原片并自动对账，不重复生成");
    if (job.status !== "queued") return null;
    if (!pipeline) return wait("paused", "制作尚未启动；请按当前制作段重新发起任务");
    if (pipeline.status === "paused" && payload.manualPauseRevision !== pipeline.revision) return wait("paused", pipeline.pause_reason === "manual" || !pipeline.pause_reason ? "制作已暂停，继续制作后恢复调度" : pipeline.pause_reason);
    const admission = input.dispatchBlock?.(job);
    if (admission) return admission;
    if (pipeline.status !== "running" && !(pipeline.status === "paused" && payload.manualPauseRevision === pipeline.revision)) return wait("paused", "流水线未运行；重新发起本段生成或继续制作");
    if (job.kind === "segment_prompt" && payload.directWrite) return wait("verification", "等待核对当前 Clip 的提示词写入结果，不会重复提交");
    const episodeId = episodeOf(job, payload);
    // 空位恢复也不能解除缺稿或前段失败。优先显示真实上游原因，避免整集误报同一种排队状态。
    const dependency = queue.dependencyBlock(job);
    if (dependency) return dependency;
    if (String(payload.lastDependencyWait || "").startsWith("VIDEO_WORKFLOW_UNVERIFIED:"))
        return wait("verification", String(payload.lastDependencyWait));
    if (input.accountFull) return wait("resource", "等待账号空位：同时排队或运行的任务已达上限（含画布等其他任务），有任务完成后自动提交");
    const pool = POOL_OF_KIND[job.kind as JobKind];
    if (pool) {
        const limit = input.poolLimit(pool);
        if (input.poolRunning[pool] >= limit) {
            return wait("resource", `等待作品空位：${POOL_LABEL[pool]}同时生成 ${limit} 个已满${occupantSuffix(input, pool)}，${ahead ? `前面还有 ${ahead} 项排队` : "完成一个后提交"}`);
        }
    }
    const progress = queue.progress(episodeId);
    // Identified Clip gates already verify their actual saved prompt and refs.
    // Unrelated image/asset work isn't a prerequisite for a standalone video.
    if (job.stage !== "segment_video" && progress?.lateAssets.length) return wait("upstream", `等待补全后出现角色、道具或场景的外貌：${progress.lateAssets.join("、")}`);
    if (input.now < Math.max(input.retryAt.get(job.id) || 0, Number(payload.retryAfter || 0))) {
        const reason = String(payload.lastDependencyWait || jobAttempts(job.attempts_json).at(-1)?.error || "");
        return wait("retry", reason ? `等待重试：${reason}` : "等待重试");
    }
    const permission = queue.permission(job, pipeline, gates);
    if (permission) return wait("input", permission);
    if (progress && ["video", "prompts", "assets"].includes(job.stage)) {
        const images = progress.pendingImages.filter(image => image.id !== job.id);
        if (images.length) return wait("upstream", `等待参考图生成：${images.map(image => image.label || image.id).join("、")}`);
    }
    if (job.stage !== "segment_video" && pipeline.media_mode !== "auto" && !gates.released.has("all") && !gates.released.has(episodeId)) return wait("input", "本集尚未放行生图");
    return wait("dispatch", "排队中，等待调度提交");
}

function scriptReview(job: JobRow, queue: QueueIndex) {
    if (job.kind !== "script" || job.status !== "awaiting_review") return undefined;
    const review = queue.payload(job).scriptProposalReview as { operationId?: unknown } | undefined;
    return typeof review?.operationId === "string" && review.operationId ? { operationId: review.operationId } : undefined;
}

function inboxOf(queue: QueueIndex, pipeline: PipelineRow | null, gates: GateState, failures: ReadonlyMap<string, Record<string, unknown>>, episodeReadiness?: Record<string, ReviewProjection>) {
    const { approvals, sampleMode, sampleApproved } = gates;
    const jobs = queue.jobs;
    const failedSegments = new Set<string>();
    const items: Array<Record<string, unknown>> = [];
    for (const job of jobs) {
        const review = scriptReview(job, queue);
        if (review) {
            const no = Number(queue.payload(job).episodeNumber || 0);
            items.push({ id: `script-review:${job.id}`, kind: "script_proposal_review", severity: "info", ...review,
                title: no ? `第 ${no} 集改编候选待确认` : "改编候选待确认", detail: "剧情节点已被编辑；现有剧本与分镜已保留",
                episodeId: job.episode_id, jobId: job.id, stage: "script", episodeNumber: no || null });
            continue;
        }
        if (job.status !== "failed") continue;
        // Verification remains visible in the queue, not a red duplicate failure.
        if (isWorkflowVerificationFailure(job) || failures.get(job.id)?.historicalSegmentJob) continue;
        // 影策 inbox 分类：cast_failed / segment_failed / episode_error，前端不再靠 platform+segment_id 猜。
        const payload = queue.payload(job);
        const no = Number(payload.episodeNumber || 0);
        const segmentIndex = payload.segmentIndex === undefined ? null : Number(payload.segmentIndex);
        const kind = job.kind === "cast_image" || job.stage === "assets" ? "cast_failed"
            : job.stage.startsWith("segment_") ? "segment_failed"
                : "episode_error";
        if (kind === "segment_failed") {
            const key = JSON.stringify([job.episode_id || "", String(payload.segmentId || (payload.segmentIndex ?? ""))]);
            if (failedSegments.has(key)) continue;
            failedSegments.add(key);
        }
        items.push({
            id: `failed:${job.id}`, kind, severity: "error",
            title: kind === "cast_failed" ? `第${no || "?"}集 · 参考图生成失败`
                : kind === "segment_failed" ? `第${no || "?"}集 · 第${segmentIndex === null ? "?" : segmentIndex + 1}段失败`
                    : `第${no || "?"}集 · ${STAGE_LABEL[job.stage] || job.stage}失败`,
            detail: job.error || "生成失败",
            ...failures.get(job.id),
            episodeId: job.episode_id || null, jobId: job.id, stage: job.stage,
            episodeNumber: no || null, segmentIndex,
        });
    }
    const seen = new Set<string>();
    for (const job of jobs) {
        if (job.status !== "queued" || (job.stage !== "video" && job.stage !== "segment_video")) continue;
        const payload = queue.payload(job);
        const episodeId = String(payload.episodeId || job.episode_id || "");
        if (!episodeId || seen.has(episodeId)) continue;
        if (episodeReadiness ? episodeReadiness[episodeId]?.review.action !== "approve_content"
            : !needsReview(pipeline?.review_mode || "auto", Number(payload.episodeNumber || 0), approvals, episodeId, sampleMode, sampleApproved)) continue;
        seen.add(episodeId);
        const no = Number(payload.episodeNumber || 0);
        items.push({
            id: `review:${episodeId}`, kind: "review", severity: "info",
            title: no ? `第 ${no} 集待审阅` : "待审阅", detail: "确认后继续生成视频",
            episodeId, jobId: job.id, episodeNumber: no || null,
        });
    }
    // 样片模式：第1集已完成但全局样片未批准时，影策 inbox 会单列一条待确认样片。
    if ((sampleMode || pipeline?.review_mode === "sample") && !sampleApproved) {
        const sampleJob = jobs.find(job => Number(queue.payload(job).episodeNumber || 0) === 1 && job.stage === "render" && job.status === "succeeded");
        const sampleId = episodeReadiness ? Object.values(episodeReadiness).find(item => item.review.action === "approve_sample")?.episodeId : sampleJob?.episode_id;
        if (sampleId) items.push({
            id: "sample", kind: "sample", severity: "info", title: "第 1 集样片待确认",
            detail: "确认样片后继续其余集视频", episodeId: sampleId, episodeNumber: 1,
        });
    }
    // 成片就绪但仍有失败项：影策 media_ready 提醒用户成片可预览/需返修。
    if (jobs.some(job => job.stage === "render" && job.status === "succeeded")) {
        const unresolved = jobs.filter(job => job.status === "failed" && !isWorkflowVerificationFailure(job) && !failures.get(job.id)?.historicalSegmentJob).length;
        if (unresolved) items.push({
            id: "media_ready", kind: "media_ready", severity: "warn", title: "成片已合成，但仍有未完成项",
            detail: `还有 ${unresolved} 个失败作业，建议核查后再交付`,
        });
    }
    if (pipeline?.status === "paused") {
        items.push({
            id: "paused", kind: "paused", severity: "warn", title: "制作已暂停",
            detail: pipeline.pause_reason || "点继续制作后恢复",
        });
    }
    return items;
}

function waitingSummary(queue: QueueIndex) {
    const jobs = queue.jobs;
    const byEpisode = new Map<string, { stages: string[]; firstMissing: string; no: number }>();
    for (const job of jobs) {
        if (job.status !== "queued") continue;
        const payload = queue.payload(job);
        const episodeId = String(payload.episodeId || job.episode_id || "");
        if (!episodeId) continue; // 剧目级 bible/plan 不产生「第?集」等待汇总
        const missing = queue.missingStage(job);
        if (!missing) continue;
        const entry = byEpisode.get(episodeId) || { stages: [], firstMissing: missing, no: Number(payload.episodeNumber || 0) || 0 };
        entry.stages.push(STAGE_SHORT_LABEL[job.stage] || job.stage);
        byEpisode.set(episodeId, entry);
    }
    return [...byEpisode.entries()].map(([episodeId, entry]) => ({
        id: `waiting:${episodeId}`,
        label: `第${entry.no || "?"}集 · 等待${STAGE_SHORT_LABEL[entry.firstMissing] || entry.firstMissing}完成（后续 ${entry.stages.length} 个阶段待跑）`,
        episodeId, status: "queued", kind: "等待汇总", stage: "waiting",
        error: null, waitReason: null, createdAt: null, startedAt: null, finishedAt: null, durationMs: null,
        runtimeTaskId: null, attempt: 0, retryExhausted: false, attempts: [],
    }));
}

/** Project once from the already owner-filtered rows. No per-job SQLite lookups. */
export function projectQueueStatus(input: StatusInput) {
    const { queue, pipeline, gates } = input;
    const ahead = jobsAhead(queue.jobs);
    const executionSummary = { executing: 0, dispatchable: 0, waitingResource: 0, waitingUpstream: 0, waitingInput: 0, needsVerification: 0, outsideScope: 0, waitingRetry: 0, paused: 0, restoring: 0 };
    const episodeExecution: Record<string, typeof executionSummary & { failed: number; awaitingReview: number }> = Object.create(null);
    let historicalVerificationFailures = 0, historicalSegmentFailures = 0, currentFailed = 0;
    let lastProgressAt: string | null = null;
    const byStatus: Record<string, number> = {};
    const stages: Record<string, Record<string, number>> = {};
    const jobs: Record<string, unknown>[] = [], segmentJobs: Record<string, unknown>[] = [];
    const eligible = new Set<string>();
    const byId = new Map(queue.jobs.map(job => [job.id, job]));
    const failures = new Map<string, Record<string, unknown>>();
    const current = currentSegmentJobs(queue.jobs, job => queue.payload(job));
    for (const job of queue.jobs) {
        if (job.status !== "failed") continue;
        const target = retryTarget(job, id => byId.get(id));
        const identity = segmentJobIdentity(job, queue.payload(job));
        const historicalSegmentJob = Boolean(identity && current.get(identity)?.id !== job.id);
        const retryBlockReason = segmentRetryConflict(job, queue.jobs, row => queue.payload(row), current) || jobRetryBlockReason(job)
            || (!target ? "找不到同集参考图作业" : target.status === "queued" || target.status === "running" ? "同集参考图已在排队或运行" : null);
        const retryExhausted = (target ?? job).attempt >= MAX_ATTEMPTS_HARD;
        failures.set(job.id, {
            retryVersion: retryVersion(job, target), retryExhausted, retryBlockReason, historicalSegmentJob,
            ...(target && target !== job ? { retryTargetId: target.id } : {}),
        });
        if (target && !archivedVideoFailure(job.error) && !job.error?.startsWith("EPISODE_RUN_INVALIDATED:") && !retryBlockReason && !retryExhausted && queue.payload(target).runnerCorrection !== MISSING_RUNNER_NODE
            && !String(job.error || "").includes("ORPHAN_SEGMENT_CANCELED")) eligible.add(target.id);
    }
    for (const job of queue.jobs) {
        byStatus[job.status] = (byStatus[job.status] || 0) + 1;
        const stage = stages[job.stage] ??= {};
        stage[job.status] = (stage[job.status] || 0) + 1;
        const waiting = queueWait(job, input, ahead.get(job.id) ?? 0);
        if (job.status === "failed") {
            if (waiting?.waitKind === "verification") historicalVerificationFailures++;
            else if (failures.get(job.id)?.historicalSegmentJob) historicalSegmentFailures++;
            else currentFailed++;
        }
        const episodeId = job.episode_id;
        const episode = episodeId ? (episodeExecution[episodeId] ??= { executing: 0, dispatchable: 0, waitingResource: 0, waitingUpstream: 0, waitingInput: 0, needsVerification: 0, outsideScope: 0, waitingRetry: 0, paused: 0, restoring: 0, failed: 0, awaitingReview: 0 }) : undefined;
        if (job.status === "running" || job.status === "queued" || job.status === "failed" && waiting?.waitKind === "verification") {
            const keys = { resource: "waitingResource", upstream: "waitingUpstream", input: "waitingInput", verification: "needsVerification",
                restoring: "restoring", retry: "waitingRetry", dispatch: "dispatchable", paused: "paused", scope: "outsideScope" } as const;
            const bucket = waiting ? keys[waiting.waitKind] : "executing";
            executionSummary[bucket]++;
            if (episode) episode[bucket]++;
        } else if (episode && job.status === "failed" && !failures.get(job.id)?.historicalSegmentJob) episode.failed++;
        else if (episode && job.status === "awaiting_review") episode.awaitingReview++;
        if (job.status === "succeeded" && job.finished_at && Number.isFinite(Date.parse(job.finished_at))
            && (!lastProgressAt || Date.parse(lastProgressAt) < Date.parse(job.finished_at))) lastProgressAt = job.finished_at;
        const common = {
            status: job.status, label: job.label ?? null, episodeId: job.episode_id, error: job.error, attempt: job.attempt,
            retryExhausted: job.attempt >= MAX_ATTEMPTS_HARD,
            retryBlockReason: null, ...failures.get(job.id),
            createdAt: job.created_at ?? null, startedAt: job.started_at ?? null, finishedAt: job.finished_at ?? null,
            durationMs: jobDurationMs(job.started_at, job.finished_at), runtimeTaskId: job.task_id ?? null,
            attempts: jobAttempts(job.attempts_json), ...(waiting ?? { waitKind: null, waitReason: null }),
        };
        if (!job.stage.startsWith("segment_")) {
            const scriptPayload = job.kind === "script" ? queue.payload(job) : undefined;
            const stored = scriptPayload?.scriptExecution as Record<string, unknown> | undefined;
            const scriptExecution = stored && stored.attempt === job.attempt && stored.startedAt === job.started_at
                && stored.createdAt === job.created_at && typeof stored.phase === "string"
                ? { phase: stored.phase, operationId: typeof stored.operationId === "string" ? stored.operationId : undefined,
                    model: typeof stored.model === "string" ? stored.model : undefined, modelConfirmed: stored.modelConfirmed === true,
                    taskId: typeof stored.taskId === "string" && stored.taskId === job.task_id ? stored.taskId : undefined }
                : undefined;
            const manualRescriptId = scriptPayload?.manualRescriptId || (job.status === "succeeded" ? scriptPayload?.lastManualRescriptId : undefined);
            jobs.push({ id: job.id, stage: job.stage, kind: job.kind, ...common,
                ...(typeof manualRescriptId === "string" ? { manualRescriptId } : {}),
                ...(scriptExecution ? { scriptExecution } : {}),
                ...(job.status === "awaiting_review" ? { scriptProposalReview: scriptReview(job, queue) } : {}) });
        }
        if (job.kind === "segment_video" || job.kind === "segment_prompt") {
            const kind = job.kind === "segment_video" ? "video" : "prompts";
            const payload = queue.payload(job);
            const segmentId = String(payload.segmentId || "");
            const submission = kind === "video" ? readVideoSubmission(payload) : undefined;
            const binding = kind === "video" && job.episode_id && ["running", "queued"].includes(job.status)
                && (!payload.episodeId || payload.episodeId === job.episode_id) ? queue.currentPromptInput(job.episode_id, segmentId) : undefined;
            const exact = binding && binding.nodeId && binding.clipId
                && (!payload.canvasSegmentId || payload.canvasSegmentId === binding.clipId)
                && (!payload.videoSubmission || submission && submission.command.projectId === binding.projectId
                    && submission.command.nodeId === binding.nodeId && submission.command.segmentId === binding.clipId
                    && (!job.task_id || submission.command.idempotencyKey === job.task_id));
            const identity = segmentJobIdentity(job, payload);
            const historical = Boolean(identity && current.get(identity)?.id !== job.id);
            // The current row keeps the established UI key. History has its
            // own stable row key and cannot overwrite current retry/actions.
            const id = `seg:${job.episode_id || ""}:${segmentId || job.id}:${kind}${historical ? ":history:" + job.id : ""}`;
            segmentJobs.push({ jobId: job.id, id, stage: kind, kind, ...common, segmentId, historicalSegmentJob: historical,
                ...(exact && binding ? { canvasProjectId: binding.projectId, canvasNodeId: binding.nodeId, canvasSegmentId: binding.clipId,
                    ...(submission?.groupMembers ? { sharedVideoParent: true } : {}) } : {}),
                stopVersion: segmentStopVersion(job, payload) });
        }
    }
    const inbox = inboxOf(queue, pipeline, gates, failures, input.episodeReadiness);
    return {
        jobs, segmentJobs, stages, totals: byStatus, executionSummary, episodeExecution, lastProgressAt,
        jobCounts: {
            running: byStatus.running || 0, queued: byStatus.queued || 0,
            succeeded: byStatus.succeeded || 0, failed: byStatus.failed || 0, historicalVerificationFailures, historicalSegmentFailures, currentFailed, retryableFailed: eligible.size, byStatus,
        },
        waitingSummary: waitingSummary(queue),
        inbox, inboxCount: inbox.length, inboxFailureCount: inbox.filter(item => item.severity === "error").length,
    };
}

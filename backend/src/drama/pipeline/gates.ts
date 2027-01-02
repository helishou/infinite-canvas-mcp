import type { JobRow, PipelineRow } from "../pipeline-store.js";
import { compareSegmentJobs, readVideoSubmission } from "./video-submission.js";
import { segmentClaimConflict } from "./segment-job-identity.js";
import { isWorkflowVerificationFailure } from "./execution.js";
import { STAGE_REQUIRES } from "./stages.js";
import { projectEpisodeReadiness, matchesReviewSegment, type EpisodeReadiness, type ReviewReceipt } from "./episode-readiness.js";
import type { PromptInputs } from "./prompt-input.js";
import type { SegmentVideoDependencies, SegmentVideoDependency } from "./video-dependencies.js";

/** approve 哨兵：样片（第1集）已批准，放行 sample 模式其余集（对齐影策 production.SampleApproved）。 */
export const SAMPLE_APPROVED_TARGET = "sample";

/**
 * sample 模式跨集闸门（对齐影策 drama_orchestrator.go:631 `sampleBlocked`）：
 * reviewMode=sample 且样片（第1集）尚未批准时，阻断所有非第1集；第1集自身放行。
 * auto / every 不走这条跨集闸门。
 */
export function sampleBlocked(reviewMode: string, episodeNumber: number, sampleApproved: boolean): boolean {
    return reviewMode === "sample" && !sampleApproved && episodeNumber !== 1;
}

/** media 模式非 auto 且未放行目标（assets/all/某集）时挡住对应作业。 */
export function mediaHeld(mediaMode: string, released: Set<string>, target: string): boolean {
    if (mediaMode === "auto") return false;
    return !released.has("all") && !released.has(target);
}

/**
 * 某集的 video 作业是否需要人工 approve 才放行。对齐影策两条闸门：
 * - sample（跨集闸门，对齐影策 needsReview/sampleBlocked）：第1集=样片本身自动出片，
 *   无需本集 approve；非第1集在样片批准前一律阻断，批准后放行；
 * - every（逐集闸门）：每集都要 approve；
 * - auto：全放行。
 * sampleMode 是逐剧目运行期开关（等价于启用样片模式），与 reviewMode=sample 取并集。
 * "all" 是全集放行哨兵。
 */
export function needsReview(
    reviewMode: string,
    episodeNumber: number,
    approved: Set<string>,
    episodeId: string,
    sampleMode = false,
    sampleApproved = false,
): boolean {
    if (approved.has("all")) return false;
    if (sampleMode || reviewMode === "sample") {
        // 影策 sample：第1集是样片，自动出片；用户确认样片只放行其余集。
        if (episodeNumber === 1) return false;
        return sampleBlocked("sample", episodeNumber, sampleApproved);
    }
    if (reviewMode === "auto") return false;
    if (reviewMode === "every") return !approved.has(episodeId);
    return false;
}

export type DependencyBlock = { waitKind: "upstream" | "input" | "verification"; waitReason: string };
function block(waitKind: DependencyBlock["waitKind"], waitReason: string): DependencyBlock { return { waitKind, waitReason }; }

type JobData = Record<string, unknown>;
type Progress = {
    stages: Set<string>;
    writers: Map<string, JobRow>;
    videoJobsById: Map<string, JobRow>;
    segmentJobs: JobRow[];
    pendingVideos: number;
    pendingImages: JobRow[];
    lateAssets: string[];
    pendingScript?: JobRow;
};

export type GateState = {
    approvals: Set<string>;
    released: Set<string>;
    sampleMode: boolean;
    sampleApproved: boolean;
    reviews?: ReadonlyMap<string, ReviewReceipt>;
};

export function episodeOf(job: JobRow, payload: JobData) {
    return String(payload.episodeId || job.episode_id || "");
}

/** Only an explicit sample-specific sentinel can release legacy sample mode.
 * An every-mode content approval plus a later render is not human sample approval. */
export function sampleApprovedFor(approvals: Set<string>, _jobs: JobRow[], _payload: (job: JobRow) => JobData) {
    return approvals.has(SAMPLE_APPROVED_TARGET);
}

/** One short-lived snapshot per scheduling pass or status read. No cross-tick cache. */
export class QueueIndex {
    private readonly payloads = new Map<string, JobData>();
    private readonly episodes = new Map<string, Progress>();

    private readonly depsByEpisode = new Map<string, SegmentVideoDependencies>();

    private readonly promptInputs = new Map<string, PromptInputs | undefined>();
    private readonly readiness = new Map<string, EpisodeReadiness>();
    private readonly selectedRenders = new Map<string, boolean>();

    constructor(readonly jobs: JobRow[], readPayload: (job: JobRow) => JobData,
        private readonly readVideoDependencies?: (episodeId: string) => SegmentVideoDependencies,
        private readonly readPromptInputs?: (episodeId: string) => PromptInputs,
        private readonly readSelectedRenderReady?: (episodeId: string) => boolean) {
        for (const job of jobs) {
            const payload = readPayload(job);
            this.payloads.set(job.id, payload);
            // Drama-level bible/plan jobs use the same empty bucket for a SQL NULL.
            const id = String(job.episode_id || "");
            const state: Progress = this.episodes.get(id) ?? {
                stages: new Set<string>(),
                writers: new Map<string, JobRow>(), videoJobsById: new Map<string, JobRow>(),
                pendingVideos: 0, pendingImages: [], lateAssets: [], segmentJobs: [],
            };
            this.episodes.set(id, state);
            if (job.kind === "script" && payload.agentExecutionHeld !== true && (job.status === "awaiting_review" ||
                (payload.manualRescriptId && ["queued", "running", "failed"].includes(job.status)))) state.pendingScript = job;
            const segmentId = String(payload.segmentId || "");
            if (job.kind === "segment_prompt" || job.kind === "segment_video") state.segmentJobs.push(job);
            if (job.stage === "segment_prompt" && segmentId && !payload.directWrite && payload.agentExecutionHeld !== true) {
                const previous = state.writers.get(segmentId);
                if (!previous || compareSegmentJobs(job, previous) > 0)
                    state.writers.set(segmentId, job);
            }
            if (job.stage === "segment_video" && segmentId) {
                const prior = state.videoJobsById.get(segmentId);
                if (!prior || compareSegmentJobs(job, prior) > 0) state.videoJobsById.set(segmentId, job);
            }
            if (job.status === "succeeded" && !(job.stage === "segment_video" && segmentId)) {
                state.stages.add(job.stage);
            } else if (job.stage === "segment_video" && !segmentId && job.status !== "canceled") {
                state.pendingVideos++;
            }
            if (job.kind === "cast_image" && (job.status === "running" || job.status === "queued")) state.pendingImages.push(job);
            if (job.status === "running" && Array.isArray(payload.lateAssetsPending)) {
                state.lateAssets.push(...payload.lateAssetsPending.map(String));
            }
        }
        // Identified Clip history must not block composition or satisfy an upstream gate.
        for (const state of this.episodes.values()) {
            for (const current of state.videoJobsById.values()) {
                if (current.status === "succeeded") {
                    state.stages.add(current.stage);
                } else if (current.status !== "canceled") {
                    state.pendingVideos++;
                }
            }
        }
    }

    payload(job: JobRow) {
        return this.payloads.get(job.id) ?? {};
    }

    progress(id: string) {
        return this.episodes.get(id);
    }

    gates(approvals: Set<string>, released: Set<string>, sampleMode: boolean,
        sampleApproved = sampleApprovedFor(approvals, this.jobs, job => this.payload(job))): GateState {
        return { approvals, released, sampleMode, sampleApproved };
    }

    private selectedRenderReady(job: JobRow): boolean {
        if (job.stage !== "render" || this.payload(job).episodeRun || !this.readSelectedRenderReady) return false;
        const episodeId = episodeOf(job, this.payload(job));
        if (!this.selectedRenders.has(episodeId)) {
            try { this.selectedRenders.set(episodeId, this.readSelectedRenderReady(episodeId)); }
            catch { this.selectedRenders.set(episodeId, false); }
        }
        return this.selectedRenders.get(episodeId) === true;
    }

    missingStage(job: JobRow) {
        const state = this.progress(episodeOf(job, this.payload(job)));
        // An episode-level fanout receipt says nothing about this Clip. Its
        // current formal inputs below are the prerequisite for an identified run.
        if (job.stage === "segment_video" || (job.stage === "render" && (this.payload(job).episodeRun || this.selectedRenderReady(job)))) return;
        return (STAGE_REQUIRES[job.stage] || []).find(name => !state?.stages.has(name));
    }

    private frozenVideoReplay(job: JobRow): boolean {
        if (job.stage !== "segment_video") return false;
        const snapshot = this.payload(job).videoSubmission as { command?: { idempotencyKey?: unknown } } | undefined;
        const taskId = snapshot?.command?.idempotencyKey;
        // Execution revalidates ownership before replaying the original key.
        // These newer dependencies may gate a fresh job, never its existing receipt.
        return typeof taskId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(taskId);
    }

    /** Dispatch and the queued-row explanation must agree, including per-segment dependencies. */
    dependency(job: JobRow): string | undefined { return this.dependencyBlock(job)?.waitReason; }

    dependencyBlock(job: JobRow): DependencyBlock | undefined {
        const ownerConflict = segmentClaimConflict(job, this.progress(String(job.episode_id || ""))?.segmentJobs || [], row => this.payload(row));
        if (ownerConflict) return block("verification", ownerConflict);
        if (this.frozenVideoReplay(job) || (job.kind === "render" && this.payload(job).renderSubmissionPending === true)) return;
        const pending = this.progress(episodeOf(job, this.payload(job)))?.pendingScript;
        if (job.kind !== "script" && pending) return block("upstream", pending.status === "awaiting_review"
            ? "等待本集改编候选的审阅决定" : pending.status === "failed" ? "本集改编尚未完成，保留原作业"
            : "等待本集改编候选完成");
        const missing = this.missingStage(job);
        if (missing) return block("upstream", `等待上游：${missing}`);
        if (job.stage === "segment_video") return this.videoBlock(job);
        if (job.stage === "render") {
            const state = this.progress(episodeOf(job, this.payload(job)));
            const { renderTargets, episodeRun } = this.payload(job);
            if (episodeRun && Array.isArray(renderTargets)) {
                const pending = renderTargets.filter(id => {
                    const video = state?.videoJobsById.get(id);
                    return !video || video.status !== "succeeded"
                        || (this.payload(video).episodeRun as { operationId?: string } | undefined)?.operationId !== (episodeRun as { operationId: string }).operationId;
                });
                return pending.length ? block("upstream", `等待本轮 ${pending.length} 段视频完成`) : undefined;
            }
            const verificationPending = [...state?.videoJobsById.values() || []].filter(isWorkflowVerificationFailure);
            if (verificationPending.length) return block("verification", `等待本集 ${verificationPending.length} 段旧成片工作流核对（保留原片，不重新生成）`);
            if (this.selectedRenderReady(job) && ![...state?.videoJobsById.values() || []].some(row => ["queued","running"].includes(row.status))) return;
            if (state?.pendingVideos) return block("upstream", `等待本集段视频全部出片（还有 ${state.pendingVideos} 段未完成）`);
        }
    }

    /** Use the same prerequisite that blocked dispatch; display order alone is not an edge. */
    waitsForFailedJob(waiting: JobRow, failed: JobRow): boolean {
        if (waiting.drama_id !== failed.drama_id || waiting.episode_id !== failed.episode_id
            || this.frozenVideoReplay(waiting)) return false;
        if (waiting.stage === "render" && failed.stage === "segment_video") {
            if (this.selectedRenderReady(waiting) && !isWorkflowVerificationFailure(failed)) return false;
            // Composition really does need all scheduled Clip outputs.
            const id = String(this.payload(failed).segmentId || "");
            return !id || this.progress(episodeOf(waiting, this.payload(waiting)))?.videoJobsById.get(id)?.id === failed.id;
        }
        const missingStage = this.missingStage(waiting);
        if (missingStage) return missingStage === failed.stage;
        if (waiting.stage !== "segment_video") return false;
        // A current Clip may need a physical predecessor, never a previous
        // ordinal or a historical (possibly paid) writing task.
        if (failed.stage !== "segment_video") return false;
        let blocker: JobRow | undefined;
        this.videoDependency(waiting, row => { blocker = row; });
        return blocker?.id === failed.id;
    }

    private inputsFor(episodeId: string): PromptInputs | undefined {
        if (!this.promptInputs.has(episodeId)) {
            let inputs: PromptInputs | undefined;
            try { inputs = this.readPromptInputs?.(episodeId); } catch { /* unavailable is not empty */ }
            this.promptInputs.set(episodeId, inputs);
        }
        return this.promptInputs.get(episodeId);
    }

    currentPromptInput(episodeId: string, id: string) {
        return id ? this.inputsFor(episodeId)?.get(id) : undefined;
    }

    episodeReadiness(episodeId: string): EpisodeReadiness {
        let current = this.readiness.get(episodeId);
        if (!current) {
            current = projectEpisodeReadiness(episodeId, this.inputsFor(episodeId), this.progress(episodeId)?.writers);
            this.readiness.set(episodeId, current);
        }
        return current;
    }

    private videoPromptBlock(episodeId: string, state: Progress | undefined, id: string): DependencyBlock | undefined {
        if (!id) return block("input", "该历史作业没有制作段身份，请在当前 Clip 重新发起生成");
        this.currentPromptInput(episodeId, id);
        const inputs = this.promptInputs.get(episodeId);
        if (!inputs) return block("verification", "无法核对本段当前制作稿与画布，请刷新后重试");
        const input = inputs.get(id);
        if (!input?.clipId) return block("input", "本段缺少唯一的正式画布 Clip，请同步本集分镜后重试");
        if (input.issue?.code === "SEGMENT_PROMPT_EMPTY") {
            const writer = state?.writers.get(id);
            if (input.activeWriter || writer?.status === "queued" || writer?.status === "running")
                return block("upstream", "等待本段视频提示词完成");
            if (writer?.status === "failed")
                return block("upstream", "本段提示词撰写失败，请先处理对应的提示词任务，再生成视频");
        }
        // The same per-target readiness used for review also protects automatic
        // execution in auto/sample mode. A valid frozen receipt is recovered
        // separately above; an active rewrite may not race a new video submit.
        if (input.contentFingerprint) {
            const current = this.episodeReadiness(episodeId).segments.find(segment => segment.segmentId === id);
            if (current?.promptState === "writing" || current?.promptState === "queued") return block("upstream", "等待本段视频提示词完成");
            if (current?.promptState === "unverifiable") return block("verification", current.issues[0]?.message || "核对原撰写任务中");
            if (current?.promptState === "stale") return block("input", "本段内容已变化，请核对并保存提示词");
        }
        return input.issue?.message ? block("input", input.issue.message) : undefined;
    }

    /** A scope may be released only when exact physical dependency evidence
     * proves that every still-queued member ultimately needs a failed take.
     * A selected usable archive, another active task, missing owner or cycle
     * is not evidence for retirement. */
    blockedByTerminalVideo(job: JobRow, members: ReadonlyMap<string, JobRow>, failed: ReadonlySet<string>): boolean {
        const episodeId = episodeOf(job, this.payload(job));
        const deps = this.videoDependencies(episodeId);
        const visited = new Set<string>();
        let target = String(this.payload(job).segmentId || "");
        while (target && !visited.has(target)) {
            visited.add(target);
            const edge = deps.get(target);
            if (!edge || edge.previousActive || edge.previousReady) return false;
            const predecessor = members.get(edge.previousSegmentId);
            if (!predecessor || String(this.payload(predecessor).canvasSegmentId || "") !== edge.previousCanvasSegmentId) return false;
            if (failed.has(predecessor.id)) return true;
            if (predecessor.status !== "queued" || predecessor.task_id || this.payload(predecessor).videoSubmission) return false;
            target = edge.previousSegmentId;
        }
        return false;
    }

    private videoDependencies(episodeId: string): SegmentVideoDependencies {
        let dependencies = this.depsByEpisode.get(episodeId);
        if (!dependencies) {
            try { dependencies = this.readVideoDependencies?.(episodeId) ?? new Map(); }
            catch { dependencies = new Map(); }
            this.depsByEpisode.set(episodeId, dependencies);
        }
        return dependencies;
    }

    videoDependency(job: JobRow, onFailedPredecessor?: (row: JobRow) => void): string | undefined {
        return this.videoBlock(job, onFailedPredecessor)?.waitReason;
    }

    private videoBlock(job: JobRow, onFailedPredecessor?: (row: JobRow) => void): DependencyBlock | undefined {
        if (this.frozenVideoReplay(job)) return;
        const payload = this.payload(job);
        const episodeId = episodeOf(job, payload);
        const state = this.progress(episodeId);
        const segmentId = String(payload.segmentId || "");
        if (job.episode_id && payload.episodeId && job.episode_id !== payload.episodeId) {
            return block("input", "作业分集与当前制作段不匹配，请在当前 Clip 重新发起生成");
        }
        const strict = (payload.episodeRun as {executionOnly?:boolean}|undefined)?.executionOnly===true;
        const blocked = strict ? undefined : this.videoPromptBlock(episodeId, state, segmentId);
        if (blocked) return blocked;
        const dependencies = this.videoDependencies(episodeId);
        const dependency = dependencies.get(segmentId);
        if (dependency === undefined) return block("input", "等待本段同步到唯一的画布 Clip");
        if (dependency === null) return;
        const predecessor = (edge: SegmentVideoDependency) => {
            const previous = state?.videoJobsById.get(edge.previousSegmentId);
            const previousPayload = previous ? this.payload(previous) : {};
            const boundClip = String(previousPayload.canvasSegmentId || "");
            const exact = previous && (!boundClip || boundClip === edge.previousCanvasSegmentId) ? previous : undefined;
            const previousIndex = Number(previousPayload.segmentIndex ?? -1);
            return { exact, label: exact && previousIndex >= 0 ? `第 ${previousIndex + 1} 段` : "上一画布 Clip" };
        };
        const pending = (edge: SegmentVideoDependency, job?: JobRow) => edge.previousActive || job?.status === "queued" || job?.status === "running";
        const { exact, label } = predecessor(dependency);
        const waiting = `等待${label}视频完成（尾帧/续接需要它）`;
        if (pending(dependency, exact)) return block("upstream", waiting);
        // The group head can dispatch multiple Clips in one parent. A completed
        // intermediate scheduler row from a previous run is not a free slot.
        if (dependency.motionContext) {
            const visited = new Set([segmentId, dependency.previousSegmentId]);
            let edge = dependencies.get(dependency.previousSegmentId);
            while (edge?.motionContext && !visited.has(edge.previousSegmentId)) {
                const ancestor = predecessor(edge);
                if (pending(edge, ancestor.exact)) return block("upstream", `等待${ancestor.label}的潜空间连续组完成`);
                visited.add(edge.previousSegmentId);
                edge = dependencies.get(edge.previousSegmentId);
            }
        }
        if (!dependency.previousReady) {
            // A failed retry does not invalidate the take it failed to replace: when the
            // predecessor still has a selected archived take, `previousReady` above is true
            // and this Clip proceeds with that take. Only a predecessor without any usable
            // output waits for its retry.
            if (exact?.status === "failed") {
                if (String(this.payload(exact).canvasSegmentId || "") === dependency.previousCanvasSegmentId) onFailedPredecessor?.(exact);
                return block("upstream", `等待${label}重试（续接需要其成片：${String(exact.error || "该段失败").slice(0, 60)}）`);
            }
            return block("upstream", waiting);
        }
    }

    permission(job: JobRow, pipeline: PipelineRow, gates: GateState, freshSubmission = false): string | undefined {
        const payload = this.payload(job);
        if ((job.stage === "video" || job.stage === "segment_video") && (freshSubmission || !(job.stage === "segment_video" && readVideoSubmission(payload)))) {
            const episodeId = episodeOf(job, payload);
            const sample = gates.sampleMode || pipeline.review_mode === "sample";
            if (gates.reviews && !sample && pipeline.review_mode === "every") {
                // Standalone explicit video intent is pinned at admission, not
                // a permission to submit unrelated segments.
                const targetId = String(payload.segmentId || "");
                const content = this.episodeReadiness(episodeId);
                const target = content.segments.find(segment => segment.segmentId === targetId);
                const receipt = gates.reviews.get(episodeId);
                const explicit = job.stage === "segment_video" && typeof payload.standaloneReviewFingerprint === "string"
                    && !!target && target.promptState === "ready" && target.contentFingerprint === payload.standaloneReviewFingerprint;
                const approved = job.stage === "video"
                    ? content.segments.some(segment => matchesReviewSegment(receipt, segment))
                    : matchesReviewSegment(receipt, target) || explicit;
                if (!approved) return content.ready ? "等待审阅" : "等待本集提示词就绪或核对本段制作内容";
            } else if (needsReview(pipeline.review_mode, Number(payload.episodeNumber || 0), gates.approvals,
                episodeId, gates.sampleMode, gates.sampleApproved)) return "等待审阅";
        }
        const target = job.stage === "assets" ? "assets" : job.stage === "render" ? "all" : undefined;
        if (target && !(job.stage === "render" && payload.episodeRun) && mediaHeld(pipeline.media_mode, gates.released, target)) return "等待媒体放行";
    }
}

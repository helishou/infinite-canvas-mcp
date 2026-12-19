import type { JobRow, PipelineRow } from "../pipeline-store.js";
import { STAGE_REQUIRES } from "./stages.js";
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

type JobData = Record<string, unknown>;
type Progress = {
    stages: Set<string>;
    prompts: Set<number>;
    promptsById: Set<string>;
    unidentifiedPrompts: Set<number>;
    videoJobsById: Map<string, JobRow>;
    videos: Set<number>;
    pendingVideos: number;
    pendingImages: JobRow[];
    lateAssets: string[];
};

export type GateState = {
    approvals: Set<string>;
    released: Set<string>;
    sampleMode: boolean;
    sampleApproved: boolean;
};

export function episodeOf(job: JobRow, payload: JobData) {
    return String(payload.episodeId || job.episode_id || "");
}

/** Legacy sample approvals use episode 1's ID; an every-mode prompt approval
 * alone is not evidence of a finished sample. Include archived render receipts. */
export function sampleApprovedFor(approvals: Set<string>, jobs: JobRow[], payload: (job: JobRow) => JobData) {
    if (approvals.has(SAMPLE_APPROVED_TARGET)) return true;
    const rendered = new Set(jobs.filter(job => job.stage === "render" && job.status === "succeeded" && job.episode_id
        && approvals.has(job.episode_id)).map(job => job.episode_id));
    return rendered.size > 0 && jobs.some(job => rendered.has(job.episode_id) && Number(payload(job).episodeNumber) === 1);
}

/** One short-lived snapshot per scheduling pass or status read. No cross-tick cache. */
export class QueueIndex {
    private readonly payloads = new Map<string, JobData>();
    private readonly episodes = new Map<string, Progress>();

    private readonly depsByEpisode = new Map<string, SegmentVideoDependencies>();

    constructor(readonly jobs: JobRow[], readPayload: (job: JobRow) => JobData,
        private readonly readVideoDependencies?: (episodeId: string) => SegmentVideoDependencies) {
        for (const job of jobs) {
            const payload = readPayload(job);
            this.payloads.set(job.id, payload);
            // Drama-level bible/plan jobs use the same empty bucket for a SQL NULL.
            const id = String(job.episode_id || "");
            const state: Progress = this.episodes.get(id) ?? {
                stages: new Set<string>(), prompts: new Set<number>(), videos: new Set<number>(),
                promptsById: new Set<string>(), unidentifiedPrompts: new Set<number>(), videoJobsById: new Map<string, JobRow>(),
                pendingVideos: 0, pendingImages: [], lateAssets: [],
            };
            this.episodes.set(id, state);
            const segmentId = String(payload.segmentId || "");
            if (job.stage === "segment_video" && segmentId) {
                const prior = state.videoJobsById.get(segmentId);
                if (!prior || job.updated_at > prior.updated_at) state.videoJobsById.set(segmentId, job);
            }
            if (job.status === "succeeded" && !(job.stage === "segment_video" && segmentId)) {
                state.stages.add(job.stage);
                const segment = Number(payload.segmentIndex ?? -1);
                if (job.stage === "segment_prompt" && id && Number.isFinite(segment)) {
                    state.prompts.add(segment);
                    if (segmentId) state.promptsById.add(segmentId);
                    else state.unidentifiedPrompts.add(segment);
                }
                if (job.stage === "segment_video") state.videos.add(segment);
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
                    state.videos.add(Number(this.payload(current).segmentIndex ?? -1));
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

    missingStage(job: JobRow) {
        const state = this.progress(episodeOf(job, this.payload(job)));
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
    dependency(job: JobRow): string | undefined {
        if (this.frozenVideoReplay(job)) return;
        const missing = this.missingStage(job);
        if (missing) return `等待上游：${missing}`;
        if (job.stage === "segment_video") return this.videoDependency(job);
        if (job.stage === "render") {
            const state = this.progress(episodeOf(job, this.payload(job)));
            if (state?.pendingVideos) return `等待本集段视频全部出片（还有 ${state.pendingVideos} 段未完成）`;
        }
    }

    /** Use the same prerequisite that blocked dispatch; display order alone is not an edge. */
    waitsForFailedJob(waiting: JobRow, failed: JobRow): boolean {
        if (waiting.drama_id !== failed.drama_id || waiting.episode_id !== failed.episode_id
            || this.frozenVideoReplay(waiting)) return false;
        if (waiting.stage === "render" && failed.stage === "segment_video") {
            // Composition really does need all scheduled Clip outputs.
            const id = String(this.payload(failed).segmentId || "");
            return !id || this.progress(episodeOf(waiting, this.payload(waiting)))?.videoJobsById.get(id)?.id === failed.id;
        }
        const missingStage = this.missingStage(waiting);
        if (missingStage) return missingStage === failed.stage;
        if (waiting.stage !== "segment_video") return false;
        const payload = this.payload(waiting);
        const failedPayload = this.payload(failed);
        const id = String(payload.segmentId || "");
        const failedId = String(failedPayload.segmentId || "");
        const index = Number(payload.segmentIndex ?? -1);
        const state = this.progress(episodeOf(waiting, payload));
        const promptsReady = this.videoPromptReady(state, id, index);
        if (failed.stage === "segment_prompt") {
            return !promptsReady
                && (id ? id === failedId : !failedId && index >= 0 && index === Number(failedPayload.segmentIndex));
        }
        if (failed.stage !== "segment_video" || !promptsReady) return false;
        if (!id || !this.readVideoDependencies) {
            // A known stable target without a graph must not fall back to index guessing.
            return !id && !failedId && index > 0 && Number(failedPayload.segmentIndex) === index - 1
                && !state?.videos.has(index - 1);
        }
        let blocker: JobRow | undefined;
        this.videoDependency(waiting, row => { blocker = row; });
        return blocker?.id === failed.id;
    }

    private videoPromptReady(state: Progress | undefined, segmentId: string, index: number) {
        return segmentId ? state?.promptsById.has(segmentId) || state?.unidentifiedPrompts.has(index)
            : state?.prompts.has(index);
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
        if (this.frozenVideoReplay(job)) return;
        const payload = this.payload(job);
        const episodeId = episodeOf(job, payload);
        const state = this.progress(episodeId);
        const index = Number(payload.segmentIndex ?? -1);
        const segmentId = String(payload.segmentId || "");
        if (!this.videoPromptReady(state, segmentId, index)) return "等待本段视频提示词完成";
        // Recovery for old rows without a stable target identity retains
        // the old conservative ordering; never guess the physical edge.
        if (!segmentId || !this.readVideoDependencies) {
            if (index > 0 && !state?.videos.has(index - 1)) return `等待上一段（第 ${index} 段）视频完成（续接关系待核对）`;
            return;
        }
        const dependencies = this.videoDependencies(episodeId);
        const dependency = dependencies.get(segmentId);
        if (dependency === undefined) return "等待本段同步到唯一的画布 Clip";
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
        if (pending(dependency, exact)) return waiting;
        // The group head can dispatch multiple Clips in one parent. A completed
        // intermediate scheduler row from a previous run is not a free slot.
        if (dependency.motionContext) {
            const visited = new Set([segmentId, dependency.previousSegmentId]);
            let edge = dependencies.get(dependency.previousSegmentId);
            while (edge?.motionContext && !visited.has(edge.previousSegmentId)) {
                const ancestor = predecessor(edge);
                if (pending(edge, ancestor.exact)) return `等待${ancestor.label}的潜空间连续组完成`;
                visited.add(edge.previousSegmentId);
                edge = dependencies.get(edge.previousSegmentId);
            }
        }
        if (exact?.status === "failed") {
            const failedAt = Date.parse(exact.finished_at || exact.updated_at);
            const recoveredAt = dependency.previousReady ? dependency.previousCompletionTime?.() : undefined;
            // Keep the failure in history, but stop blocking when a newer
            // manual take was actually committed and selected on this Clip.
            if (recoveredAt === undefined || !(recoveredAt > failedAt)) {
                if (String(this.payload(exact).canvasSegmentId || "") === dependency.previousCanvasSegmentId) onFailedPredecessor?.(exact);
                return `等待${label}重试（续接需要其成片：${String(exact.error || "该段失败").slice(0, 60)}）`;
            }
        }
        if (!dependency.previousReady) return waiting;
    }

    permission(job: JobRow, pipeline: PipelineRow, gates: GateState): string | undefined {
        const payload = this.payload(job);
        if ((job.stage === "video" || job.stage === "segment_video") && needsReview(pipeline.review_mode,
            Number(payload.episodeNumber || 0), gates.approvals, episodeOf(job, payload), gates.sampleMode, gates.sampleApproved)) {
            return "等待审阅";
        }
        const target = job.stage === "assets" ? "assets" : job.stage === "render" ? "all" : undefined;
        if (target && mediaHeld(pipeline.media_mode, gates.released, target)) return "等待媒体放行";
    }
}

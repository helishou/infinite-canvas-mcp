import type { JobRow } from "../pipeline-store.js";
import { compareSegmentJobs, readVideoSubmission } from "./video-submission.js";

type ReadPayload = (job: JobRow) => Record<string, unknown>;

/** Scheduler identity is a stable formal Clip target, not its old ordinal key. */
export function segmentJobIdentity(job: JobRow, data: Record<string, unknown>): string | undefined {
    if (!["segment_prompt", "segment_video"].includes(job.kind) || job.stage !== job.kind || !job.episode_id
        || (data.episodeId && data.episodeId !== job.episode_id)
        || typeof data.segmentId !== "string" || !data.segmentId) return;
    return JSON.stringify([job.drama_id, job.episode_id, job.kind, data.segmentId]);
}


export function currentSegmentJobs(jobs: readonly JobRow[], read: ReadPayload) {
    const current = new Map<string, JobRow>();
    for (const job of jobs) {
        const key = segmentJobIdentity(job, read(job));
        if (!key) continue;
        const prior = current.get(key);
        if (!prior || compareSegmentJobs(job, prior) > 0) current.set(key, job);
    }
    return current;
}

/** Read-only lookup reused at the write boundary, where the peer set is read
 * under the SQLite writer lock. Original receipt rows are never changed here. */
export function segmentRetryConflict(job: JobRow, jobs: readonly JobRow[], read: ReadPayload,
    current = currentSegmentJobs(jobs, read)): string | null {
    if (!["segment_prompt", "segment_video"].includes(job.kind)) return null;
    const data = read(job);
    const key = segmentJobIdentity(job, data);
    // Missing identity is a historical format; do not guess its target. The
    // existing legacy retry contract remains intact, but a conflicting explicit
    // episode owner is never admitted.
    if (!key) return data.episodeId && data.episodeId !== job.episode_id ? "段作业的分集身份不一致，不能重试" : null;
    if (current.get(key)?.id !== job.id) return "本段已由其他作业接管；此失败仅保留历史记录";
    if (job.kind === "segment_video" && jobs.some(peer => peer.id !== job.id && peer.drama_id === job.drama_id
        && peer.episode_id === job.episode_id && peer.kind === "segment_video" && ["queued", "running"].includes(peer.status)
        && readVideoSubmission(read(peer))?.groupMembers?.some(member => member.targetId === data.segmentId))) {
        return "本段已有多 Clip 生成凭证，等待原任务核对，不重新派发";
    }
    return null;
}

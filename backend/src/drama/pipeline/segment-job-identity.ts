import type { JobRow } from "../pipeline-store.js";
import { compareSegmentJobs, isSupersededQueueRow, readVideoSubmission, type VideoSubmission } from "./video-submission.js";

type ReadPayload = (job: JobRow) => Record<string, unknown>;

/** Scheduler identity is a stable formal Clip target, not its old ordinal key. */
export function segmentJobIdentity(job: JobRow, data: Record<string, unknown>): string | undefined {
    if (!["segment_prompt", "segment_video"].includes(job.kind) || job.stage !== job.kind || !job.episode_id
        || (data.episodeId && data.episodeId !== job.episode_id)
        || typeof data.segmentId !== "string" || !data.segmentId) return;
    return JSON.stringify([job.drama_id, job.episode_id, job.kind, data.segmentId]);
}


/** Payload evidence is deliberately broader than readVideoSubmission: a malformed
 * or legacy receipt is a reason for caution, not proof that nothing was sent. */
function receiptBearing(job: JobRow, data: Record<string, unknown>) {
    return Boolean(job.task_id || data.directWrite || data.videoSubmission || data.promptSubmissionId
        || data.recoveryTaskId || data.awaitingObservationForTaskId || data.receiptMissingForTaskId
        || data.submissionReviewForTaskId);
}

function automatic(job: JobRow, data: Record<string, unknown>) {
    return !receiptBearing(job, data) && !data.manualForceRegenerate && !data.standaloneRequestedAt
        && data.manualPauseRevision === undefined && !data.episodeRun && !data.standaloneReviewFingerprint && !data.expectedWorkflowRevisions;
}

function sameKindScope(a: JobRow, b: JobRow) {
    return a.drama_id === b.drama_id && a.episode_id === b.episode_id && a.kind === b.kind && b.kind === b.stage;
}

/** A later admission supersedes only an unsubmitted automatic queue entry.
 * Never retire a manual/approved run or an uncertain durable receipt. A late
 * callback changes updated_at, not created_at (the admission/retry clock).
 * Same-millisecond ties are only resolved for two never-dispatched queued
 * automatic rows; no historical terminal callback establishes that tie. */
export function supersedingSegmentAdmission(job: JobRow, jobs: readonly JobRow[], read: ReadPayload): JobRow | undefined {
    if (job.status !== "queued") return;
    const data = read(job), key = segmentJobIdentity(job, data);
    if (!key || !automatic(job, data)) return;
    let newest: JobRow | undefined;
    for (const peer of jobs) {
        if (peer.id === job.id || !sameKindScope(job, peer)) continue;
        const other = read(peer);
        if (segmentJobIdentity(peer, other) !== key) continue;
        const newer = peer.created_at > job.created_at || peer.created_at === job.created_at && peer.id > job.id
            && peer.status === "queued" && peer.attempt === 0 && job.attempt === 0 && automatic(peer, other);
        if (!newer || !["queued", "running", "succeeded", "failed", "canceled"].includes(peer.status)) continue;
        // A previously retired duplicate is historical evidence, not a new
        // owner. In particular, the retirement cannot displace a valid row
        // merely by acquiring a later updated_at.
        if (isSupersededQueueRow(peer)) continue;
        if (!newest || peer.created_at > newest.created_at || peer.created_at === newest.created_at && peer.id > newest.id) newest = peer;
    }
    return newest;
}

/** Shared read-only gate for scheduling previews and the SQL writer-lock claim.
 * A known frozen command may observe/replay its original request id; a fresh
 * peer must wait, including when the old receipt is parked outside pool usage. */
export function segmentClaimConflict(job: JobRow, jobs: readonly JobRow[], read: ReadPayload): string | undefined {
    if (job.status !== "queued" || !["segment_prompt", "segment_video"].includes(job.kind)) return;
    const data = read(job), key = segmentJobIdentity(job, data);
    if (data.directWrite) return "等待原直写任务核对，不重复提交";
    if (!key) return data.episodeId && data.episodeId !== job.episode_id ? "段作业的分集身份不一致，未派发" : undefined;
    const frozen = job.kind === "segment_video" ? readVideoSubmission(data) : undefined;
    const targets = new Set([data.segmentId, ...(frozen?.groupMembers?.map(m => m.targetId) || [])]);
    for (const peer of jobs) {
        if (peer.id === job.id || !sameKindScope(job, peer) || !["queued", "running"].includes(peer.status)) continue;
        const other = read(peer);
        if (!segmentJobIdentity(peer, other)) continue;
        const peerFrozen = job.kind === "segment_video" ? readVideoSubmission(other) : undefined;
        const overlaps = targets.has(other.segmentId) || peerFrozen?.groupMembers?.some(m => targets.has(m.targetId));
        if (!overlaps) continue;
        // Only the exact existing command can be replayed, and not while a
        // distinct overlapping claim is running. Two queued frozen commands
        // may reconcile one at a time by their own request IDs.
        if (peer.status === "running" || (!frozen && receiptBearing(peer, other)))
            return "本段已有原作业或生成凭证，先核对原任务，不重复派发";
    }
    if (supersedingSegmentAdmission(job, jobs, read)) return "本段旧排队作业已由后续登记接管，等待队列对账，不重新派发";
}

/** The group expands a head claim into a set of Clip targets. Check under the
 * same writer lock used to persist its frozen command, since a sibling may
 * acquire an independent claim or store a receipt while the head awaits I/O. */
export function videoGroupFreezeConflict(job: JobRow, submission: VideoSubmission, jobs: readonly JobRow[], read: ReadPayload): string | undefined {
    if (!submission.groupMembers || job.kind !== "segment_video") return;
    const members = new Set(submission.groupMembers.map(member => member.targetId));
    const expected = new Map(submission.groupMembers.map(member => [member.targetId, member.canvasSegmentId]));
    for (const peer of jobs) {
        if (peer.id === job.id || !sameKindScope(job, peer)) continue;
        const data = read(peer);
        if (!segmentJobIdentity(peer, data)) continue;
        const frozen = readVideoSubmission(data);
        const target = String(data.segmentId);
        const overlaps = members.has(target) || frozen?.groupMembers?.some(member => members.has(member.targetId));
        if (!overlaps) continue;
        if (peer.status === "running" || peer.status === "queued" && receiptBearing(peer, data)) return "连续组成员已有独立作业或原生成凭证，等待原任务核对";
        if (peer.status === "queued" && members.has(target) && data.canvasSegmentId && data.canvasSegmentId !== expected.get(target))
            return "连续组成员当前画布 Clip 已改变，等待重新核对";
    }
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

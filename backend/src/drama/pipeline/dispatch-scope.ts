import type { JobRow } from "../pipeline-store.js";
import { readVideoSubmission } from "./video-submission.js";

/** A paused/draft drama may temporarily run only an explicitly registered episode.
 * A later explicit segment request is a separate admission, not a mutation of that
 * episode's frozen render plan. Historical rows are never implicit admissions. */
type Payload = Record<string, unknown>;
type ReadPayload = (job: JobRow) => Payload;
export function runOperation(payload: Payload): string {
    return String((payload.episodeRun as { operationId?: string } | undefined)?.operationId || "");
}
export const isActive = (job: JobRow) => job.status === "queued" || job.status === "running";
export function hasSubmission(job: JobRow, payload: Payload) {
    return Boolean(job.task_id || payload.videoSubmission || payload.renderSubmissionPending
        || payload.renderRecoveryStorageKey || payload.renderRecoveryTaskId
        || job.kind === "render" && (payload.renderKey || payload.renderInput || payload.recoveryTaskId));
}

export function dispatchScope(renders: readonly JobRow[], read: ReadPayload) {
    const scopes = renders.filter(job => read(job).episodeOnly === true);
    const operations = new Set(scopes.map(row => runOperation(read(row))).filter(Boolean));
    const pending = new Set(scopes.filter(isActive).map(row => runOperation(read(row))).filter(Boolean));
    const standalone = (job: JobRow) => {
        if (job.kind !== "segment_video" || !isActive(job) || !job.episode_id) return false;
        const data = read(job);
        if (runOperation(data) || scopes.some(scope => (read(scope).episodeRun as {executionOnly?:boolean} | undefined)?.executionOnly === true && isActive(scope))) return false;
        // The explicit admission survives a restart. Legacy manual rows are
        // admissible only if they were written during this scope, target a member,
        // and the original run is no longer attached.
        return scopes.some(scope => {
            const render = read(scope);
            const admittedAt = typeof render.episodeScopeStartedAt === "string" ? render.episodeScopeStartedAt : scope.created_at;
            if (typeof data.standaloneRequestedAt === "string" && data.standaloneRequestedAt >= admittedAt) return true;
            return typeof data.standaloneRequestedAt !== "string" && data.manualForceRegenerate === true && job.episode_id === scope.episode_id
                && Array.isArray(render.renderTargets) && render.renderTargets.includes(data.segmentId)
                && job.updated_at >= admittedAt;
        });
    };
    const allows = (job: JobRow) => !scopes.length || pending.has(runOperation(read(job)))
        || standalone(job)
        // A known submission may only recover with its original frozen command,
        // even after its render plan becomes impossible.
        || (operations.has(runOperation(read(job))) && job.kind === "segment_video" && Boolean(readVideoSubmission(read(job))));
    const outstanding = (jobs: readonly JobRow[]) => jobs.some(job => isActive(job)
        && (pending.has(runOperation(read(job))) || standalone(job)
            || operations.has(runOperation(read(job))) && (job.status === "running" || hasSubmission(job, read(job)))));
    return { scopes, operations, pending, allows, outstanding, standalone };
}

export function activeEpisodeIds(jobs: readonly JobRow[], read: ReadPayload, episodeId: (job: JobRow, payload: Payload) => string) {
    return new Set(jobs.filter(job => job.status === "running" && (!job.task_id
        || (read(job).receiptMissingForTaskId !== job.task_id && read(job).submissionReviewForTaskId !== job.task_id)))
        .map(job => episodeId(job, read(job))).filter(Boolean));
}

/** Current graph edits can hide a predecessor edge, but they cannot revoke
 * an original in-flight submission's target identity. */
export function activeVideoOwner(job: JobRow, jobs: readonly JobRow[], read: ReadPayload) {
    if (job.kind !== "segment_video") return;
    const payload = read(job), target = String(payload.segmentId || "");
    if (!target || !job.episode_id) return;
    return jobs.find(peer => {
        if (peer.id === job.id || peer.episode_id !== job.episode_id || peer.kind !== "segment_video" || !isActive(peer)) return false;
        const other = read(peer);
        const frozen = readVideoSubmission(other);
        if (job.status !== "running" && peer.status === "running" && other.segmentId === target) return true;
        // A queued head may be recovering an earlier submitted group only.
        return frozen?.targetId !== target && Boolean(frozen?.groupMembers?.some(member => member.targetId === target));
    });
}

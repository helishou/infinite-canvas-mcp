import type { DramaPipelineStatus, DramaScriptProposalReview } from "@/services/backend-api";

export type ScriptReviewTarget = { episodeId: string; jobId: string; operationId: string };
const nonempty = (value: unknown): value is string => typeof value === "string" && Boolean(value.trim());

export function scriptReviewTarget(job: Record<string, unknown> | undefined): ScriptReviewTarget | undefined {
    if (job?.stage !== "script" || job.status !== "awaiting_review") return undefined;
    const operationId = (job.scriptProposalReview as { operationId?: unknown } | undefined)?.operationId;
    if (!nonempty(job.episodeId) || !nonempty(job.id) || !nonempty(operationId)) return undefined;
    return { episodeId: job.episodeId, jobId: job.id, operationId };
}

// The stored job is authoritative, even when a stale inbox projection still advertises an earlier candidate.
export function pendingScriptReviews(pipeline: DramaPipelineStatus | null | undefined): ScriptReviewTarget[] {
    const jobs = pipeline?.jobs || [];
    const found = new Map<string, ScriptReviewTarget>();
    for (const job of jobs) {
        const target = scriptReviewTarget(job);
        if (target) found.set(target.jobId, target);
    }
    for (const row of pipeline?.inbox || []) {
        if (row.kind !== "script_proposal_review" || !nonempty(row.jobId) || !nonempty(row.episodeId) || !nonempty(row.operationId)) continue;
        if (!jobs.some(job => job.id === row.jobId)) {
            found.set(row.jobId, { episodeId: row.episodeId, jobId: row.jobId, operationId: row.operationId });
        }
    }
    return [...found.values()];
}

export function matchesScriptReview(target: ScriptReviewTarget, review: Pick<DramaScriptProposalReview, "episodeId" | "jobId" | "operationId">) {
    return target.episodeId === review.episodeId && target.jobId === review.jobId && target.operationId === review.operationId;
}

export function rescriptPollResult(job: Record<string, unknown> | undefined, admittedId?: string): "review" | "done" | "ended" | undefined {
    // A decision can restore the previous successful row before the submitter polls.
    // Never describe that old success (or another tab's new job) as a newly completed split.
    if (admittedId && job?.manualRescriptId !== admittedId) return "ended";
    if (scriptReviewTarget(job)) return "review";
    if (job?.status === "succeeded") return "done";
    if (job?.status === "canceled" || job?.status === "cancelled") return "ended";
    return undefined;
}

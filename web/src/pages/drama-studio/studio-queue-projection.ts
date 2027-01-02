import { studioQueueWaitKind } from "./studio-queue-wait";
/** Queue filters and counters consume the same rows. Never use a log id as a retry target. */
export type StudioQueueRowIdentity = {
    id: string;
    status: string;
    waitKind?: string;
    error?: string;
    episodeId?: string;
    segmentId?: string;
    titleTargetId?: string;
    stage?: string;
    isSegment?: boolean;
    jobId?: string;
    runtimeTaskId?: string;
    logOnly?: boolean;
    historicalSegmentJob?: boolean;
    batchTargetIds?: readonly string[];
    batchSubmitted?: readonly { id: string; taskId: string; status?: string }[];
};

export const studioQueueFailure = (row: Pick<StudioQueueRowIdentity, "status" | "waitKind">) =>
    ["failed", "error", "retry", "rejected"].includes(row.status) && !studioQueueWaitKind(row);

const slot = (row: StudioQueueRowIdentity) => {
    const target = row.titleTargetId || row.segmentId;
    return row.isSegment && row.episodeId && target ? JSON.stringify([row.episodeId, target, /prompt/.test(row.stage || "") ? "prompt" : "video"]) : undefined;
};

/** The row list is a full projection, not its paginated 'all' view. Prefer an exact
 * formal job to a historical log or a state projection of the same Clip operation.
 * Distinct known receipts are not collapsed merely because labels/ordinals match. */
export function studioQueueProjection<T extends StudioQueueRowIdentity>(rows: readonly T[]) {
    const byId = new Set<string>();
    const byJob = new Set<string>();
    const bySlot = new Map<string, T[]>();
    const byReceipt = new Map<string, T[]>();
    const selected: T[] = [];
    const register = (row: T) => {
        const key = slot(row);
        if (key) bySlot.set(key, [...(bySlot.get(key) || []), row]);
        if (row.runtimeTaskId) byReceipt.set(row.runtimeTaskId, [...(byReceipt.get(row.runtimeTaskId) || []), row]);
        byId.add(row.id);
        if (row.jobId) byJob.add(row.jobId);
        selected.push(row);
    };
    // The caller filters formal inbox fallbacks against actual job ids first.
    for (const row of rows.filter(row => !row.logOnly)) {
        if (byId.has(row.id) || (row.jobId && byJob.has(row.jobId))) continue;
        register(row);
    }
    for (const row of rows.filter(row => row.logOnly)) {
        if (byId.has(row.id)) continue;
        const key = slot(row);
        const matches = (key && bySlot.get(key)) || [];
        if (matches.some(existing => {
            if (!existing.jobId && !studioQueueFailure(existing)) return false;
            if (existing.runtimeTaskId && row.runtimeTaskId) return existing.runtimeTaskId === row.runtimeTaskId;
            // An identity-less duplicate cannot override a real/active job with the same stable slot.
            return studioQueueFailure(existing) || studioQueueMatches(existing,"active");
        })) continue;
        register(row);
    }
    const summarized = new Set<string>();
    for (const row of selected) {
        if (!studioQueueFailure(row) || !row.batchTargetIds?.length || !row.batchSubmitted?.length) continue;
        const submitted = new Map(row.batchSubmitted.map(entry => [entry.id, entry]));
        if (!row.batchTargetIds.every(id => submitted.has(id))) continue; // unsubmitted target: keep an independent batch failure
        const failed = row.batchSubmitted.filter(entry => entry.status === "failed");
        if (failed.length && failed.every(entry => entry.taskId && row.error?.includes(`${entry.id}:`)
            && byReceipt.get(entry.taskId)?.some(child => child.episodeId === row.episodeId && studioQueueFailure(child)))) summarized.add(row.id);
    }
    return selected.map(row => ({ ...row, aggregateFailure: summarized.has(row.id) }));
}

export function studioQueueMatches(row: Pick<StudioQueueRowIdentity, "status" | "waitKind"> & { aggregateFailure?: boolean; historicalSegmentJob?: boolean }, filter: "all" | "active" | "failed") {
    if (filter === "all") return true;
    if (filter === "failed") return studioQueueFailure(row) && !row.aggregateFailure && !row.historicalSegmentJob;
    return ["running", "checking", "compiling", "applying", "queued"].includes(row.status) || Boolean(studioQueueWaitKind(row));
}

/** A truncated response can still advertise a whole-project number. Count only
 * real identified jobs here; state/log/batch rows are not backend pipeline jobs. */
export function unlistedStudioFailures(total: number | undefined, confirmed: readonly { jobId?: string }[]) {
    return Math.max(0, (total || 0) - new Set(confirmed.map(row => row.jobId).filter(Boolean)).size);
}

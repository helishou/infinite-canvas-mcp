// A display projection only. Lifecycle states remain the authority for actions and polling.
const kinds = ["resource", "upstream", "input", "restoring", "verification", "dispatch", "retry", "channel", "paused", "scope"] as const;
export type QueueWaitKind = typeof kinds[number];

export function studioQueueWaitKind(job: { status?: unknown; waitKind?: unknown }): QueueWaitKind | undefined {
    if (job.status === "failed" && job.waitKind === "verification") return "verification";
    if (job.status !== "queued" && job.status !== "running") return undefined;
    return kinds.find(kind => kind === job.waitKind);
}

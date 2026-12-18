import type { JobRow } from "../pipeline-store.js";

type Member = { targetId: string; canvasSegmentId: string };
export type VideoSubmission = {
    targetId?: string;
    groupMembers?: Member[];
    command: Record<string, unknown> & { idempotencyKey: string; projectId: string; nodeId: string; segmentId: string };
    requestedMs: number;
    storageKey: string;
};
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};

export function videoJobsByTarget(jobs: JobRow[], payload: (job: JobRow) => Record<string, unknown>) {
    const rank = (job: JobRow) => job.status === "running" ? 2 : job.status === "queued" ? 1 : 0;
    const byTarget = new Map<string, JobRow>();
    for (const job of jobs) {
        if (job.kind !== "segment_video") continue;
        const targetId = payload(job).segmentId;
        if (typeof targetId !== "string" || !targetId) continue;
        const prior = byTarget.get(targetId);
        if (!prior || (rank(job) - rank(prior) || job.updated_at.localeCompare(prior.updated_at)
            || job.id.localeCompare(prior.id)) > 0) byTarget.set(targetId, job);
    }
    return byTarget;
}

export function readVideoSubmission(payload: Record<string, unknown>): VideoSubmission | undefined {
    const snapshot = record(payload.videoSubmission);
    const command = record(snapshot.command);
    if (command.operation !== "h3-run" || command.mode !== "video" || typeof command.idempotencyKey !== "string"
        || !command.idempotencyKey || !command.projectId || !command.nodeId || !command.segmentId
        || command.segmentId !== payload.canvasSegmentId || (snapshot.targetId !== undefined && snapshot.targetId !== payload.segmentId)) return;
    if (snapshot.groupMembers !== undefined) {
        if (!Array.isArray(snapshot.groupMembers) || snapshot.groupMembers.length < 2) return;
        const members = snapshot.groupMembers.map(record);
        if (!snapshot.targetId || members[0]?.targetId !== snapshot.targetId || members[0]?.canvasSegmentId !== command.segmentId
            || members.some(member => typeof member.targetId !== "string" || !member.targetId
                || typeof member.canvasSegmentId !== "string" || !member.canvasSegmentId)
            || new Set(members.map(member => member.targetId)).size !== members.length
            || new Set(members.map(member => member.canvasSegmentId)).size !== members.length
            || JSON.stringify(command.segmentIds) !== JSON.stringify(members.map(member => member.canvasSegmentId))) return;
    }
    return snapshot as VideoSubmission;
}

export function matchesVideoTask(submission: VideoSubmission, task: unknown): boolean {
    const row = record(task), input = record(row.input), command = submission.command;
    return row.id === command.idempotencyKey && row.kind === "canvas-h3-run"
        && input.projectId === command.projectId && input.nodeId === command.nodeId
        && input.segmentId === command.segmentId
        && (!submission.groupMembers || JSON.stringify(input.segmentIds) === JSON.stringify(command.segmentIds));
}

export function videoGroupReceipts(submission: VideoSubmission, events: unknown) {
    const byClip = new Map<string, Record<string, unknown>>();
    for (const item of Array.isArray(events) ? events : []) {
        const event = record(item), payload = record(event.payload);
        if (payload.nodeId !== submission.command.nodeId || typeof payload.segmentId !== "string") continue;
        if (event.type === "clip_completed" || event.type === "clip_reused") byClip.set(payload.segmentId, { ...payload, reused: event.type === "clip_reused" });
        if (event.type === "specification_mismatch") byClip.delete(payload.segmentId);
    }
    return (submission.groupMembers ?? []).flatMap(member => {
        const receipt = byClip.get(member.canvasSegmentId);
        const output = record(receipt?.output);
        const storageKey = typeof output.storageKey === "string" ? output.storageKey : "";
        const childTaskId = typeof receipt?.childTaskId === "string" ? receipt.childTaskId : "";
        const reused = receipt?.reused === true;
        if (!storageKey || (!reused && !childTaskId)) return [];
        const ms = Number(output.durationMs);
        return [{ ...member, storageKey, childTaskId, reused, durationMs: Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null }];
    });
}

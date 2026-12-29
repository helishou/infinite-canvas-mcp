import { MISSING_RUNNER_NODE } from "../../engine-contract/runner-correction.js";
import type { JobRow } from "../pipeline-store.js";
import { normalizeWorkflowEngineUrl, sameWorkflowPin, workflowPinFor, type WorkflowRevisionPin, type WorkflowRevisionPins } from "../../canvas/workflow-revision-pin.js";

import { VIDEO_RECEIPT_ARCHIVED, VIDEO_RECEIPT_ARCHIVED_PHASE } from "../../canvas/video-submission-recovery.js";

/** An archived receipt is a finished local attempt; the engine outcome is still unknown. */
export function archivedVideoFailure(error: unknown): boolean {
    return typeof error === "string" && (error === VIDEO_RECEIPT_ARCHIVED || error.startsWith(VIDEO_RECEIPT_ARCHIVED + ":"));
}

export function archivedParentFailure(taskId: string, task: { id?: unknown; kind?: unknown; status?: unknown; error?: unknown; result?: unknown }) {
    if (task.status !== "failed" || task.kind !== "canvas-h3-run" || task.id !== taskId
        || (record(task.result).phase !== VIDEO_RECEIPT_ARCHIVED_PHASE && !archivedVideoFailure(task.error))) return;
    return `${VIDEO_RECEIPT_ARCHIVED}: 原任务 ${taskId} 的引擎回执无法核实，已归档；未自动重提，可在本段重新生成`;
}

type Member = { targetId: string; canvasSegmentId: string };
export type VideoSubmission = {
    targetId?: string;
    groupMembers?: Member[];
    command: Record<string, unknown> & { idempotencyKey: string; projectId: string; nodeId: string; segmentId: string; expectedWorkflowRevisions?: WorkflowRevisionPins };
    requestedMs: number;
    storageKey: string;
    /** Exact content authorized before the first dispatch; never inferred for historical work. */
    reviewFingerprints?: Record<string, string>;
};
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};

/** Retiring a duplicate queue row must not make its late cancellation
 * timestamp the current target in fanout, status or retry. */
export function isSupersededQueueRow(job: Pick<JobRow, "status" | "attempts_json">) {
    return job.status === "canceled" && job.attempts_json.includes("SUPERSEDED_SEGMENT_QUEUE:");
}

/** An active owner cannot be displaced by a later terminal event. Tie-break
 * deterministically like the scheduler's existing per-target lookup. */
export function compareSegmentJobs(a: JobRow, b: JobRow) {
    const rank = (row: JobRow) => row.status === "running" ? 2 : row.status === "queued" ? 1 : isSupersededQueueRow(row) ? -1 : 0;
    // created_at is reset on every legitimate retry. A terminal callback
    // can update an older row after its successor was admitted; its later
    // updated_at must not make that old attempt a fresh retry target.
    return rank(a) - rank(b) || a.created_at.localeCompare(b.created_at)
        || a.updated_at.localeCompare(b.updated_at) || a.id.localeCompare(b.id);
}


export function videoJobsByTarget(jobs: JobRow[], payload: (job: JobRow) => Record<string, unknown>) {
    const byTarget = new Map<string, JobRow>();
    for (const job of jobs) {
        if (job.kind !== "segment_video") continue;
        const targetId = payload(job).segmentId;
        if (typeof targetId !== "string" || !targetId) continue;
        const prior = byTarget.get(targetId);
        if (!prior || compareSegmentJobs(job, prior) > 0) byTarget.set(targetId, job);
    }
    return byTarget;
}

/** Parse internal persisted intent. An invalid/stale pin must never become an ordinary unpinned run. */
export function readWorkflowRevisionPins(value: unknown, selected: readonly string[]): WorkflowRevisionPins | undefined {
    if (value === undefined) return undefined;
    const entries = Object.entries(record(value));
    if (!entries.length || Array.isArray(value) || entries.length !== selected.length || new Set(selected).size !== selected.length) {
        throw new Error("工作流固定记录无效或未覆盖全部选中 Clip");
    }
    return Object.fromEntries(entries.map(([clipId, raw]) => {
        const { model, baseUrl, engineModel, revision } = record(raw);
        if (!selected.includes(clipId) || typeof model !== "string" || !model.trim() || model !== model.trim()
            || typeof baseUrl !== "string" || !baseUrl || baseUrl !== normalizeWorkflowEngineUrl(baseUrl)
            || (engineModel !== undefined && (typeof engineModel !== "string" || !engineModel || engineModel !== engineModel.trim()))
            || typeof revision !== "string" || !/^v1:[a-f0-9]{64}$/.test(revision)) throw new Error("工作流固定记录与原 Clip 范围不一致或无效");
        return [clipId, { model, baseUrl, ...(typeof engineModel === "string" ? { engineModel } : {}), revision } satisfies WorkflowRevisionPin];
    }));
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
    if (typeof command.segmentId !== "string") return;
    try {
        readWorkflowRevisionPins(command.expectedWorkflowRevisions, Array.isArray(snapshot.groupMembers)
            ? snapshot.groupMembers.map(member => String(record(member).canvasSegmentId)) : [command.segmentId]);
    } catch { return; }
    return snapshot as VideoSubmission;
}

export function matchesVideoTask(submission: VideoSubmission, task: unknown): boolean {
    const row = record(task), input = record(row.input), command = submission.command;
    return row.id === command.idempotencyKey && row.kind === "canvas-h3-run"
        && input.projectId === command.projectId && input.nodeId === command.nodeId
        && input.segmentId === command.segmentId
        && (input.executionOnly === true) === (command.executionOnly === true)
        && (!submission.groupMembers || JSON.stringify(input.segmentIds) === JSON.stringify(command.segmentIds))
        && matchesExpectedWorkflowRevisions(command.expectedWorkflowRevisions, input.expectedWorkflowRevisions);
}

/** Only consume the structured failure for the selected Clip of the exact, terminal H3 receipt. */
export function runnerCorrection(submission: VideoSubmission, task: unknown, clipId = submission.command.segmentId): string | undefined {
    const row = record(task), failures = record(row.result).clipFailures;
    if (row.status !== "failed" || !matchesVideoTask(submission, row) || !Array.isArray(failures)) return;
    const matches = failures.map(record).filter(item => item.nodeId === submission.command.nodeId && item.segmentId === clipId);
    if (matches.length === 1 && matches[0].code === MISSING_RUNNER_NODE) {
        return typeof matches[0].message === "string" && matches[0].message.trim() ? matches[0].message : "执行实例缺少工作流必需节点，请修正后重试";
    }
}

function matchesExpectedWorkflowRevisions(expected: WorkflowRevisionPins | undefined, value: unknown) {
    if (!expected) return value === undefined;
    const ids = Object.keys(expected);
    try {
        const observed = readWorkflowRevisionPins(value, ids);
        return observed !== undefined && Object.keys(observed).length === ids.length
            && ids.every(id => sameWorkflowPin(workflowPinFor(expected, id), workflowPinFor(observed, id)));
    } catch { return false; }
}

/** Read the original output of an exact standalone H3 receipt; do not use it as a fresh canvas selection. */
export function standaloneVideoOutput(submission: VideoSubmission, task: { result?: unknown; clipEvents?: unknown }) {
    const result = record(task.result);
    const terminal = (Array.isArray(task.clipEvents) ? task.clipEvents : []).map(record).findLast(event => {
        const payload = record(event.payload);
        return (event.type === "clip_completed" || event.type === "clip_reused")
            && payload.nodeId === submission.command.nodeId && payload.segmentId === submission.command.segmentId;
    });
    const output = record(record(terminal?.payload).output);
    const media = record(Array.isArray(result.media) ? result.media[0] : result.media);
    const reused = terminal?.type === "clip_reused" || (Array.isArray(result.plans) && result.plans.length === 0);
    const key = output.storageKey || (reused ? submission.storageKey : (media.storageKey || result.storageKey));
    const measured = Number(output.durationMs ?? media.durationMs ?? result.durationMs ?? media.duration_ms);
    return {
        reused,
        storageKey: typeof key === "string" && key.trim() ? key : (reused ? submission.storageKey : ""),
        durationMs: Number.isFinite(measured) && measured > 0 ? Math.round(measured) : null,
    };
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
        if (!storageKey || (!reused && !childTaskId) || (reused && workflowPinFor(submission.command.expectedWorkflowRevisions, member.canvasSegmentId))) return [];
        const ms = Number(output.durationMs);
        return [{ ...member, storageKey, childTaskId, reused, durationMs: Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null }];
    });
}

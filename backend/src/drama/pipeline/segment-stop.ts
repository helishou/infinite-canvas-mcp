import { createHash } from "node:crypto";
import type { JobRow } from "../pipeline-store.js";
import { matchesVideoTask, readVideoSubmission, type VideoSubmission } from "./video-submission.js";

type Fields = Record<string, unknown>;
const object = (v: unknown): Fields => typeof v === "object" && v !== null ? v as Fields : {};
const active = new Set(["queued", "running", "awaiting_confirmation"]);

export class StaleSegmentStop extends Error {
    constructor() { super("本段作业已变更，请刷新后停止当前任务；未影响其他任务"); }
}

/** Stable across the first claim, but not across a retry, direct-writer takeover or target change. */
export function segmentStopVersion(job: JobRow, data: Fields): string | undefined {
    if (!["segment_video", "segment_prompt"].includes(job.kind) || job.stage !== job.kind || !job.episode_id
        || typeof data.segmentId !== "string" || !data.segmentId || (data.episodeId && data.episodeId !== job.episode_id)
        || !["queued", "running"].includes(job.status)) return;
    const direct = data.directWrite === true;
    return createHash("sha256").update(JSON.stringify([job.drama_id, job.episode_id, job.id, job.kind,
        data.segmentId, data.runId ?? null, job.created_at, job.attempts_json,
        direct ? ["direct", job.task_id] : ["scheduled", job.attempt + Number(job.status === "queued")]])).digest("hex");
}

function singleSelector(input: Fields, node: string, segment: string) {
    const containsOnly = (v: unknown, id: string) => v === undefined || (Array.isArray(v) && v.length === 1 && v[0] === id);
    if (!containsOnly(input.nodeIds, node) || !containsOnly(input.segmentIds, segment)
        || input.runFromCurrent === true || input.endSegmentId && input.endSegmentId !== segment) return false;
    if (input.runPlan !== undefined) {
        const plans = object(input.runPlan).plans;
        if (!Array.isArray(plans) || plans.some(p => object(p).nodeId !== node || object(p).segmentId !== segment)) return false;
    }
    return true;
}

/** Scope the original parent, never a log's taskId, never a multi-Clip H3 parent. */
export function stopVideoReceipt(job: JobRow, data: Fields): VideoSubmission | undefined {
    const s = readVideoSubmission(data);
    return s && !s.groupMembers && s.targetId === data.segmentId
        && (!job.task_id || job.task_id === s.command.idempotencyKey)
        && singleSelector(s.command, s.command.nodeId, s.command.segmentId) ? s : undefined;
}

export function matchesStopReceipt(s: VideoSubmission, raw: unknown) {
    const task = object(raw);
    return active.has(String(task.status)) && matchesVideoTask(s, task)
        && singleSelector(object(task.input), s.command.nodeId, s.command.segmentId);
}

export function activeSegmentTextReceipt(job: JobRow, data: Fields, raw: unknown, projectId: string, returnedTextTaskId = "") {
    const task = object(raw), input = object(task.input);
    if (!job.task_id || task.id !== job.task_id || !active.has(String(task.status)) || (task.kind !== "canvas-text"
        && !(task.kind === "canvas-browser-script" && input.mode === "text"))) return false;
    return data.directWrite === true ? !!projectId && task.projectId === projectId && task.segmentId === data.segmentId
        : !task.projectId && !task.segmentId && (returnedTextTaskId === task.id || (data.recoveryTaskId === job.task_id && data.recoveryStage === job.stage && !!data.recoveryFingerprint));
}

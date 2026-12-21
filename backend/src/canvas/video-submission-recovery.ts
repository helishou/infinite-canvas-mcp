import type { RuntimeTask, RuntimeTaskEvent } from "../db.js";
import { readSubmission } from "../engine-contract/submission-outcome.js";

export const VIDEO_NOT_SUBMITTED = "ENGINE_VIDEO_NOT_SUBMITTED";
export const VIDEO_SUBMISSION_UNVERIFIED = "ENGINE_VIDEO_STATUS_UNVERIFIED";

export class EngineVideoStatusUnverified extends Error {
    readonly code = VIDEO_SUBMISSION_UNVERIFIED;
    constructor(detail: string, readonly taskId?: string) {
        super(`${VIDEO_SUBMISSION_UNVERIFIED}: ${detail}；请按原任务回捞，不要重新生成`);
    }
}

/** A stopped local observer is not proof that the original remote job stopped. */
export function videoSubmissionNeedsReconciliation(task: RuntimeTask, events: RuntimeTaskEvent[] = []) {
    if (task.kind !== "canvas-video" || task.status === "succeeded") return false;
    const lastBoundary = events.findLast(event => [
        "submission_not_submitted", "submission_unknown", "submission_intent", "engine_terminal_observed", "engine_cancel_confirmed", "result",
    ].includes(event.type));
    if (lastBoundary?.type === "submission_not_submitted" || lastBoundary?.type === "engine_cancel_confirmed" || lastBoundary?.type === "result") return false;
    if (lastBoundary?.type === "engine_terminal_observed" && lastBoundary.payload.status === "failed") return false;
    if (task.result?.engineSubmissionPending === true || task.error?.includes(VIDEO_SUBMISSION_UNVERIFIED)
        || lastBoundary?.type === "submission_unknown") return true;
    // Legacy cancellation only aborted the Canvas observer, not the engine.
    if (task.status === "cancelled" && events.some(event => event.type === "engine_submitted" || event.type === "engine_video_request")) return true;
    return readSubmission(task, events)?.record.outcome === "unknown";
}

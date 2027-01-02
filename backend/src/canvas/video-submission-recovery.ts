import type { RuntimeTask, RuntimeTaskEvent } from "../db.js";
import { readSubmission } from "../engine-contract/submission-outcome.js";

export const VIDEO_NOT_SUBMITTED = "ENGINE_VIDEO_NOT_SUBMITTED";
export const VIDEO_SUBMISSION_UNVERIFIED = "ENGINE_VIDEO_STATUS_UNVERIFIED";

export const VIDEO_RECEIPT_ARCHIVED = "ENGINE_VIDEO_RECEIPT_ARCHIVED";
export const VIDEO_RECEIPT_ARCHIVED_PHASE = "submission_archived_unverified";
export const archivedVideoReceipt = (task: RuntimeTask) => task.result?.submissionReviewDisposition === "archived_unverified";

/** A matching successful remote terminal observation is monotonic evidence
 * until the Canvas artifact has been published, even if the gateway later
 * expires its observer or the process crashes between observation and import. */
export function successfulEngineVideoObservation(events: RuntimeTaskEvent[]) {
    const receipt = events.findLast(event => event.type === "engine_submitted");
    const id = receipt?.payload.engineTaskId;
    if (typeof id !== "string" || !id.trim()) return undefined;
    return events.findLast(event => event.type === "engine_terminal_observed"
        && event.id > receipt!.id && event.payload.engineTaskId === id && event.payload.status === "succeeded");
}

/** A gateway can prove completion before the artifact is archived. Match the
 * current accepted ID and only an event later than that receipt. */
export function pendingEngineArchiveObservation(events:RuntimeTaskEvent[]) {
    const receipt=events.findLast(event=>event.type==="engine_submitted");
    if(!receipt || typeof receipt.payload.engineTaskId!=="string")return;
    return events.findLast(event=>event.type==="engine_archive_pending" && event.payload.engineTaskId===receipt.payload.engineTaskId && event.id>receipt.id);
}
export class EngineVideoStatusUnverified extends Error {
    readonly code = VIDEO_SUBMISSION_UNVERIFIED;
    constructor(detail: string, readonly taskId?: string) {
        super(`${VIDEO_SUBMISSION_UNVERIFIED}: ${detail}；系统会按原回执自动核对，不会重新提交`);
    }
}

/** A stopped local observer is not proof that the original remote job stopped. */
export function videoSubmissionNeedsReconciliation(task: RuntimeTask, events: RuntimeTaskEvent[] = []) {
    if (task.kind !== "canvas-video" || task.status === "succeeded" || archivedVideoReceipt(task) || task.result?.submissionReviewDisposition === "released_cancelled") return false;
    // An explicitly stopped Tela task is tracked separately; its remote job must not lock the Clip.
    if (task.status === "cancelled" && task.result?.remoteCancellation) return false;
    const lastBoundary = events.findLast(event => [
        "submission_not_submitted", "submission_unknown", "submission_intent", "engine_terminal_observed", "engine_cancel_confirmed", "result",
    ].includes(event.type));
    if (successfulEngineVideoObservation(events) || pendingEngineArchiveObservation(events)) return true;
    if (lastBoundary?.type === "submission_not_submitted" || lastBoundary?.type === "engine_cancel_confirmed" || lastBoundary?.type === "result") return false;
    if (lastBoundary?.type === "engine_terminal_observed" && lastBoundary.payload.status === "failed") return false;
    if (task.result?.engineSubmissionPending === true || task.error?.includes(VIDEO_SUBMISSION_UNVERIFIED)
        || lastBoundary?.type === "submission_unknown") return true;
    // Legacy cancellation only aborted the Canvas observer, not the engine.
    if (task.status === "cancelled" && events.some(event => event.type === "engine_submitted" || event.type === "engine_video_request")) return true;
    return readSubmission(task, events)?.record.outcome === "unknown";
}

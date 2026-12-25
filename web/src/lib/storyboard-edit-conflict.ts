import { BackendApiError } from "@/services/backend-api";

/** A deterministic optimistic-lock rejection proves that the first write did not
 * commit. Never reissue an ambiguous timeout, receipt failure or generic 409. */
export function isStoryboardRevisionConflict(error: unknown): error is BackendApiError {
    return error instanceof BackendApiError && error.status === 409 && error.details.committed !== true
        && ["CLIP_CANVAS_REVISION_CHANGED", "REVISION_CONFLICT"].includes(String(error.details.code || ""));
}

/** The callback must reconstruct the edit from the original intent against the
 * latest authoritative state and compare the changed target before posting. */
export async function retryStoryboardRevisionOnce<T>(attempt: (retry: boolean) => Promise<T>, canRetry: () => boolean = () => true): Promise<T> {
    try { return await attempt(false); }
    catch (error) {
        if (!canRetry() || !isStoryboardRevisionConflict(error)) throw error;
        return attempt(true);
    }
}

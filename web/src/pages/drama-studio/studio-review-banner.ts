/** The backend owns content readiness and approval. Fanout success is not a
 * promise that a single target has a saved prompt. */
export type EpisodeReviewReadiness = {
    total: number;
    counts: Record<string, number>;
    segments: Array<{ segmentId: string; number: number; promptState: string; issues: Array<{code: string; message: string; severity: string}> }>;
    review: { state: string; required: boolean; action: "none" | "approve_content" | "approve_sample";
        expectedFingerprint?: string; sampleWaiting?: boolean; blockingSegmentIds: string[] };
};
export type BannerPipelineStatus = {
    pipeline?: { status?: string; review_mode?: string; media_mode?: string } | null;
    approvals?: string[];
    releasedMedia?: string[];
    sampleMode?: boolean;
    jobs?: Array<Record<string, unknown>>;
    segmentJobs?: Array<Record<string, unknown>>;
    episodeReadiness?: Record<string, EpisodeReviewReadiness>;
};
export type BannerEpisode = { id: string; no: number; status: string };
export type ReviewBanners = {
    awaitingMedia: boolean; reviewing: boolean; sampleReview: boolean; sampleWaiting: boolean;
    progress?: EpisodeReviewReadiness; action?: "approve_content" | "approve_sample";
    expectedFingerprint?: string;
};
export function mediaHeld(mediaMode: string, released: string[], target: string): boolean {
    return mediaMode !== "auto" && !released.includes("all") && !released.includes(target);
}
export function reviewNeededFor(reviewMode: string, episodeNo: number): boolean {
    return reviewMode === "every" || reviewMode === "sample" && episodeNo !== 1;
}
export function deriveReviewBanners(
    status: BannerPipelineStatus | null | undefined, _episodes: BannerEpisode[], current: BannerEpisode | undefined,
): ReviewBanners {
    const empty: ReviewBanners = { awaitingMedia: false, reviewing: false, sampleReview: false, sampleWaiting: false };
    if (!status?.pipeline || status.pipeline.status !== "running" || !current) return empty;
    const jobAt = (stage: string) => (status.jobs || []).find(j => String(j.episodeId) === current.id && String(j.stage) === stage);
    const awaitingMedia = current.status === "待生成" && jobAt("script")?.status === "succeeded"
        && jobAt("assets")?.status === "queued" && mediaHeld(String(status.pipeline.media_mode || "auto"), status.releasedMedia || [], "assets");
    const progress = status.episodeReadiness?.[current.id];
    const action = progress?.review.action;
    const reviewing = action === "approve_content" || action === "approve_sample";
    return { awaitingMedia, reviewing, sampleReview: action === "approve_sample",
        sampleWaiting: progress?.review.sampleWaiting === true,
        ...(progress ? { progress } : {}), ...(reviewing ? { action, expectedFingerprint: progress?.review.expectedFingerprint } : {}) };
}

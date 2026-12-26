import { createHash } from "node:crypto";
import { canonicalProduction } from "@basketikun/canvas-agent/drama/production-contract";
import type { JobRow } from "../pipeline-store.js";
import type { PromptInputs } from "./prompt-input.js";

const hash = (value: unknown) => createHash("sha256").update(canonicalProduction(value ?? null)).digest("hex");
const record = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const rows = (value: unknown): Record<string, any>[] => Array.isArray(value) ? value.map(record) : [];
const pick = (row: Record<string, any>, keys: string[]) => Object.fromEntries(keys.filter(k => row[k] !== undefined).map(k => [k, row[k]]));

// Ignore transport/observation fields; a stable archived key is the reference,
// not the expiring signed URL used to display it.
function contentMedia(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(contentMedia);
    if (!value || typeof value !== "object") return value;
    const row = record(value);
    return Object.fromEntries(Object.entries(row).filter(([k]) =>
        !["createdAt", "updatedAt", "analysis", "progress", "status", "resolved", "previewUrl", "thumbnailUrl", "runtimeTaskId", "errorDetails"].includes(k)
        && !(k === "url" && (row.storageKey || row.sha256))).map(([k, v]) => [k, contentMedia(v)]));
}

export function reviewSegmentFingerprint(source: Record<string, any>, segment: Record<string, any>,
    target: { projectId: string; nodeId: string; segmentId: string; clip: Record<string, any> }, predecessor?: string,
    authoritativeReferences?: unknown, editGeneration?: number): string {
    const shotIds = Array.isArray(segment.shot_ids) ? segment.shot_ids.map(String) : [];
    const byShot = new Map(rows(source.shots).map(shot => [String(shot.id), shot]));
    const shots = shotIds.map(id => byShot.get(id) ?? { id, missing: true });
    const used = new Set(shots.flatMap(shot => rows(shot.subject_usages).map(use => String(use.subjectId || ""))));
    const subjects = rows(source.subject_registry).filter(subject => used.has(String(subject.id)));
    const utteranceIds = new Set(shots.flatMap(shot => Array.isArray(shot.utterance_refs)
        ? shot.utterance_refs.map((ref: any) => String(typeof ref === "string" ? ref : ref?.utterance_id ?? ref?.utteranceId ?? ref?.id ?? "")) : []));
    const utterances = rows(source.utterances).filter(row => utteranceIds.has(String(row.id ?? row.utterance_id ?? ""))
        || shotIds.includes(String(row.shot_id ?? row.shotId ?? "")));
    const clip = target.clip;
    return hash(["episode-review-v1", target.projectId, target.nodeId, target.segmentId, contentMedia(segment),
        contentMedia(shots), contentMedia(utterances), contentMedia(subjects), predecessor ?? null,
        contentMedia(pick(clip, ["prompt", "duration", "taskMode", "referenceOrder", "referenceOverrides", "h3CharacterGroups",
            "storyboardShots", "storyboardDurations", "storyboardCompositeEnabled", "tailFrameContinuation",
            "motionContextEnabled", "videoContinuation", "styleTemplateId", "voiceOverrides", "audioReferenceMode", "autoVoiceGroupIds"])),
        contentMedia(rows(clip.referenceBindings).filter(ref => ref.enabled !== false)),
        // Legacy references are executable when no formal binding array exists.
        ...(Array.isArray(clip.referenceBindings) ? [] : [contentMedia(clip.refItems), contentMedia(clip.refs)]),
        contentMedia(authoritativeReferences), editGeneration ?? 0,
    ]);
}

export type PromptReadiness = "ready" | "writing" | "queued" | "missing" | "stale" | "failed" | "unverifiable";
export type ReviewSegment = {
    segmentId: string; number: number; clipId?: string; nodeId?: string;
    promptState: PromptReadiness; hasSavedPrompt: boolean; contentFingerprint?: string;
    issues: Array<{ code: string; message: string; severity: "blocking" | "warning" }>;
};
export type EpisodeReadiness = {
    episodeId: string; contentFingerprint: string | null; total: number;
    counts: Record<PromptReadiness, number>; segments: ReviewSegment[];
    ready: boolean;
};
export type ReviewReceipt = { operationId: string; dramaId: string; episodeId: string; kind: "content" | "sample";
    fingerprint: string; segments: Record<string, string>; approvedAt: string; revokedAt?: string | null };
export type ReviewProjection = EpisodeReadiness & {
    review: { state: "not_required" | "not_ready" | "pending" | "approved" | "changed" | "unverifiable";
        required: boolean; action: "none" | "approve_content" | "approve_sample"; approvedFingerprint?: string;
        sampleWaiting?: boolean; blockingSegmentIds: string[]; expectedFingerprint?: string };
};

export function projectEpisodeReadiness(episodeId: string, inputs: PromptInputs | undefined,
    writers: ReadonlyMap<string, JobRow> = new Map()): EpisodeReadiness {
    const counts: EpisodeReadiness["counts"] = { ready: 0, writing: 0, queued: 0, missing: 0, stale: 0, failed: 0, unverifiable: 0 };
    const segments: ReviewSegment[] = [];
    for (const [segmentId, input] of inputs ?? []) {
        const writer = writers.get(segmentId), issue = input.issue;
        const hasSavedPrompt = input.hasSavedPrompt ?? (Boolean(input.clipId) && issue?.code !== "SEGMENT_PROMPT_EMPTY");
        const status = !input.activeWriter && (writer?.status === "failed" || writer?.status === "canceled")
            && ["queued","running"].includes(input.promptStatus || "") ? writer.status === "failed" ? "failed" : "none" : input.promptStatus;
        // The current writer evidence outranks an old body; terminal history
        // cannot hide a valid manually saved body. A displaced scheduler row
        // is not authority to replace the current state.
        const writerParked = writer?.status === "running" && writer.task_id
            && (() => { try { const p = JSON.parse(writer.payload_json); return p.receiptMissingForTaskId === writer.task_id || p.submissionReviewForTaskId === writer.task_id; } catch { return false; } })();
        const writing = !writerParked && (input.activeWriter || status === "running" || writer?.status === "running");
        const queued = status === "queued" || writer?.status === "queued";
        let promptState: PromptReadiness = !input.clipId || !input.contentFingerprint ? "unverifiable"
            : writing ? "writing" : queued ? "queued"
            : status === "stale" ? "stale"
            : status === "failed" && issue?.code === "SEGMENT_PROMPT_EMPTY" ? "failed"
            : !hasSavedPrompt || issue?.code === "SEGMENT_PROMPT_EMPTY" ? (writer?.status === "failed" ? "failed" : "missing")
            : "ready";
        // A writer row can be active before its runtime task/state row exists.
        if (writerParked) promptState = "unverifiable";
        const issues: ReviewSegment["issues"] = [];
        if (issue) issues.push({ ...issue, severity: issue.code === "SEGMENT_PROMPT_EMPTY" ? "blocking" : "warning" });
        if (promptState === "unverifiable") issues.push({ code: "REVIEW_TARGET_UNVERIFIED", message: writerParked ? "原撰写任务正在核对，未重复提交" : "缺少唯一的正式画布 Clip 或内容凭证", severity: "blocking" });
        if (promptState === "stale") issues.push({ code: "REVIEW_PROMPT_STALE", message: "本段内容发生变化，请核对并保存当前提示词", severity: "blocking" });
        if (promptState === "failed" && writer?.error) issues.push({ code: "PROMPT_WRITER_FAILED", message: writer.error, severity: "blocking" });
        counts[promptState]++;
        segments.push({ segmentId, number: segments.length + 1, clipId: input.clipId, nodeId: input.nodeId,
            promptState, hasSavedPrompt, contentFingerprint: input.contentFingerprint, issues });
    }
    const total = segments.length;
    const contentFingerprint = total && segments.every(segment => segment.contentFingerprint) ?
        hash(["episode-content-v1", episodeId, segments.map(segment => [segment.segmentId, segment.contentFingerprint])]) : null;
    return { episodeId, total, counts, segments, contentFingerprint, ready: !!contentFingerprint && counts.ready === total };
}

export function matchesReviewSegment(receipt: ReviewReceipt | undefined, segment: ReviewSegment | undefined) {
    return !!receipt && !receipt.revokedAt && !!segment?.contentFingerprint
        && segment.promptState === "ready" && Object.hasOwn(receipt.segments, segment.segmentId)
        && receipt.segments[segment.segmentId] === segment.contentFingerprint;
}

export function reviewProjection(content: EpisodeReadiness, options: {
    mode: string; sampleMode: boolean; episodeNumber: number; receipt?: ReviewReceipt; sampleApproved: boolean;
    sampleFingerprint?: string; hasQueuedVideo: boolean;
}): ReviewProjection {
    const { mode, sampleMode, episodeNumber, receipt, sampleApproved, sampleFingerprint, hasQueuedVideo } = options;
    const sample = sampleMode || mode === "sample";
    const sampleReview = sample && episodeNumber === 1;
    const required = sampleReview || (!sample && mode === "every");
    const approved = sampleReview ? sampleApproved : !!receipt && !receipt.revokedAt && content.ready && receipt.fingerprint === content.contentFingerprint;
    const canApprove = sampleReview ? !!sampleFingerprint : content.ready;
    const activeReview = required && (sampleReview ? !!sampleFingerprint : hasQueuedVideo);
    const state = !required ? "not_required" : approved ? "approved"
        : !canApprove ? (content.contentFingerprint || sampleReview ? "not_ready" : "unverifiable")
        : receipt && !receipt.revokedAt ? "changed" : "pending";
    return { ...content, review: { state, required, action: activeReview && canApprove && !approved ? sampleReview ? "approve_sample" : "approve_content" : "none",
        ...(receipt ? { approvedFingerprint: receipt.fingerprint } : {}),
        ...(sampleReview ? { expectedFingerprint: sampleFingerprint } : content.contentFingerprint ? { expectedFingerprint: content.contentFingerprint } : {}),
        ...(sample && episodeNumber !== 1 && !sampleApproved && hasQueuedVideo ? { sampleWaiting: true } : {}),
        blockingSegmentIds: content.segments.filter(segment => segment.promptState !== "ready").map(segment => segment.segmentId) } };
}

export function sampleReviewFingerprint(episodeId: string, final: unknown) {
    const row = record(final);
    if (!row.storageKey || row.stale === true) return undefined;
    return hash(["sample-review-v1", episodeId, row.storageKey, row.taskId ?? null, row.clipManifest ?? null]);
}

export class ReviewConflict extends Error {
    constructor(readonly code: string, message: string, readonly readiness?: EpisodeReadiness) { super(message); }
}

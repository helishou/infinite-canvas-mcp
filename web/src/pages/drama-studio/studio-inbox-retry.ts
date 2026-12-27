import type { BackendRuntimeTask, DramaPipelineStatus } from "@/services/backend-api";
import type { InboxEpisode, StudioInboxItem } from "./studio-inbox-failures";

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
export const isVideoObservationFailure = (reason: string) =>
    /fetch failed|failed to fetch|network error|socket hang up|连接中断|连接断开|查询.*任务状态.*失败|(?:status|poll(?:ing)?).*(?:network|timeout|failed)|原任务状态暂不可核验/i.test(reason);

type RetryEpisode = InboxEpisode & { archived?: boolean };
const labelOf: Record<string, string> = { bible: "作品圣经", plan: "分集规划", script: "剧本", storyboard: "分镜", assets: "参考图", prompts: "提示词", video: "视频", render: "成片" };

/** Job IDs come from Backend's failed inbox or confirmed job rows, never the synthetic segment queue id. */
export function pipelineRecoveryItems(pipeline: DramaPipelineStatus | null | undefined, episodes: readonly RetryEpisode[]): StudioInboxItem[] {
    const byEpisode = new Map(episodes.map(episode => [episode.id, episode]));
    const byJob = new Map<string, Record<string, unknown>>();
    const knownStatus = new Map<string, string>();
    for (const row of pipeline?.jobs || []) {
        const id = text(row.id);
        if (id && text(row.status)) knownStatus.set(id, row.historicalSegmentJob ? "historical" : row.status === "failed" && row.waitKind === "verification" ? "verification" : text(row.status));
        if (id && row.status === "failed" && row.waitKind !== "verification" && !row.historicalSegmentJob) byJob.set(id, { ...row, jobId: id });
    }
    for (const row of pipeline?.segmentJobs || []) {
        const id = text(row.jobId);
        if (id && text(row.status)) knownStatus.set(id, row.historicalSegmentJob ? "historical" : row.status === "failed" && row.waitKind === "verification" ? "verification" : text(row.status));
        if (id && row.status === "failed" && row.waitKind !== "verification" && !row.historicalSegmentJob) byJob.set(id, { ...row, jobId: id });
    }
    for (const row of pipeline?.inbox || []) {
        const id = text(row.jobId);
        if (!id || row.historicalSegmentJob || (knownStatus.has(id) && knownStatus.get(id) !== "failed") || row.severity !== "error" || !["cast_failed", "segment_failed", "episode_error"].includes(text(row.kind))) continue;
        // Keep formal stage/title and merge the concrete segment/task information supplied by the detail row.
        byJob.set(id, { ...byJob.get(id), ...row, jobId: id });
    }
    return [...byJob].map(([jobId, row]) => {
        const episodeId = text(row.episodeId);
        const episode = byEpisode.get(episodeId);
        const stage = text(row.stage);
        const segmentId = text(row.segmentId);
        const segment = row.kind === "segment_failed" || stage.startsWith("segment_") || Boolean(segmentId && ["video", "prompts"].includes(stage));
        const prompt = /prompt/.test(stage);
        const cast = row.kind === "cast_failed" || row.kind === "cast_image" || stage === "assets";
        const detail = text(row.error) || text(row.detail) || "生成失败";
        const backendBlock = text(row.retryBlockReason);
        const observationOnly = !prompt && (segment || stage === "video") && (Boolean(row.engineObservationBlocked) || isVideoObservationFailure(detail));
        const retired = Boolean(episode?.archived || (episodeId && !episode) || detail.includes("ORPHAN_SEGMENT_CANCELED"));
        const label = segment ? (prompt ? "段提示词" : "段视频") : (labelOf[stage] || stage || "作业");
        const seriesJob = !episodeId && (stage === "bible" || stage === "plan");
        return {
            id: `pipeline:${jobId}`,
            kind: segment ? "segment_failed" : cast ? "cast_failed" : "job_failed",
            severity: "error", title: seriesJob ? `剧目 · ${label}失败` : text(row.title) || `${episode ? `第 ${episode.no} 集` : "剧目"} · ${label}失败`,
            detail, episodeId: episodeId || undefined, episodeNo: episode?.no, canvasId: episode?.canvasId || undefined,
            segmentId: segmentId || undefined, segmentStep: segment ? (prompt ? "prompt" : "video") : undefined,
            currentSegmentId: segmentId || undefined, runtimeTaskId: text(row.runtimeTaskId) || undefined,
            retryExhausted: Boolean(row.retryExhausted), jobId,
            retryVersion: text(row.retryVersion) || undefined, retryTargetId: text(row.retryTargetId) || undefined,
            retryBlocked: backendBlock || (observationOnly ? "原任务状态待核对，不能重新提交" : retired ? "分集或制作段已变更，只保留历史" : undefined),
            observationOnly,
        };
    });
}

export function studioRetryCandidates(items: readonly StudioInboxItem[], includeExhausted = false) {
    const byId = new Map<string, StudioInboxItem>();
    for (const item of items) {
        if (item.jobId && !item.logOnly && !item.retryBlocked && (includeExhausted || !item.retryExhausted)) byId.set(item.jobId, item);
    }
    return byId;
}

/** Several failed reference images can share one assets executor. Submit it once. */
export function studioBulkRetryTargets(items: readonly StudioInboxItem[]) {
    const targets = new Map<string, StudioInboxItem>();
    for (const [id, item] of studioRetryCandidates(items)) {
        const target = item.retryTargetId || id;
        if (!targets.has(target) || id === target) targets.set(target, item);
    }
    return targets;
}

export function sameRetryFailure(item: StudioInboxItem, current?: StudioInboxItem): boolean {
    return Boolean(current && item.jobId === current.jobId && item.episodeId === current.episodeId
        && item.segmentId === current.segmentId && item.retryTargetId === current.retryTargetId
        && item.retryVersion === current.retryVersion
        && (item.retryVersion || (item.runtimeTaskId === current.runtimeTaskId && item.detail === current.detail
            && item.retryExhausted === current.retryExhausted)));
}

/** Historical tasks are only read after the item identifies an exact, verified owner. */
export function matchesStudioOriginalTask(task: BackendRuntimeTask, item: StudioInboxItem, dramaId: string): boolean {
    if (!item.runtimeTaskId || item.runtimeTaskId !== task.id || !item.episodeId) return false;
    const input = task.input || {};
    if (task.kind === "drama-hermes-author") return input.dramaId === dramaId && input.episodeId === item.episodeId;
    const binding = task.params?.canvasBinding && typeof task.params.canvasBinding === "object"
        ? task.params.canvasBinding as Record<string, unknown> : {};
    const projectId = task.projectId || text(input.projectId) || text(binding.projectId);
    if (!item.canvasId || projectId !== item.canvasId) return false;
    const nodeId = task.nodeId || text(input.nodeId) || text(binding.nodeId);
    const segmentId = task.segmentId || text(input.segmentId) || text(binding.segmentId);
    if (item.nodeId && nodeId !== item.nodeId) return false;
    const expectedSegments = [item.segmentId, item.currentSegmentId].map(text).filter(Boolean);
    if (expectedSegments.length && !expectedSegments.includes(segmentId)) return false;
    return Boolean(item.nodeId || item.segmentId);
}

/** A failed observer is not a failed provider. Saved media takes precedence over retry. */
export function describeStudioOriginalTask(task: BackendRuntimeTask, item: StudioInboxItem) {
    const reason = text(task.error) || text(task.params?.waitReason);
    if (task.status === "succeeded") return { state: "succeeded", reason } as const;
    if (task.canRecoverMedia) return { state: "recover_media", reason } as const;
    if (task.params?.engineObservationBlocked || (task.status !== "cancelled" && (
        isVideoObservationFailure(reason) || (item.observationOnly && (task.status !== "failed" || !reason))
    ))) return { state: "unknown", reason } as const;
    if (task.status === "failed" || task.status === "cancelled") return { state: "ended", reason } as const;
    return { state: "active", reason } as const;
}

/** A status read provides context, not proof that our particular POST succeeded. */
export function studioRetryObservation(snapshot: DramaPipelineStatus | null, jobId: string): string {
    const unknown = "未确认是否受理，未自动重发；请稍后刷新队列核对";
    if (!snapshot?.ok || !jobId) return unknown;
    const status = (snapshot.jobs || []).find(row => row.id === jobId)?.status
        || (snapshot.segmentJobs || []).find(row => row.jobId === jobId)?.status;
    switch (status) {
        case "queued": return "该作业当前已在队列，请勿重复提交";
        case "running": return "该作业当前正在运行，请勿重复提交";
        case "succeeded":
        case "success": return "该作业当前已成功，请查看结果";
        case "failed": return "该作业当前仍显示失败；请刷新核对最新记录后再决定是否重试";
        default: return unknown;
    }
}

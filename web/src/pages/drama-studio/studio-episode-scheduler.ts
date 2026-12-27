import type { DramaPipelineStatus } from "@/services/backend-api";
import type { StudioEpisode } from "./use-studio-data";

type EpisodeExecution = NonNullable<DramaPipelineStatus["episodeExecution"]>[string];

/** Display only: selected output and runtime blockers are independent facts. */
export function episodeSchedulerLabel(ep: StudioEpisode, state?: EpisodeExecution): { text: string; tone: "done" | "working" | "pending" | "review" | "failed" | "ready" } | undefined {
    if (ep.archived) return {text:"已归档 · 视为已完成", tone:"done"};
    const existing = typeof ep.videoReady === "number" ? Math.min(ep.segmentCount, ep.videoReady + (ep.videoReview ?? 0)) : undefined;
    const count = ep.segmentCount > 0 && existing !== undefined ? ` · 已有 ${existing}/${ep.segmentCount}` : "";
    if (!state) return ep.episodeFinalStorageKey && !ep.finalStale ? {text:"成片已生成",tone:"done"} : undefined;
    if (state.executing) return { text: `${state.executing} 项制作中${count}`, tone:"working" };
    if (state.failed) return { text: `${state.failed} 项需要处理${count}`, tone:"failed" };
    if (state.needsVerification) return { text: `${state.needsVerification} 项待核验${count}`, tone:"review" };
    if (ep.episodeFinalStorageKey && !ep.finalStale) return {text:"成片已生成",tone:"done"};
    if (state.restoring) return { text: "正在恢复已有结果", tone:"pending" };
    if (state.awaitingReview) return {text:"等待审阅",tone:"review"};
    if (state.paused) return {text:"已暂停 · 等待继续",tone:"pending"};
    if (ep.finalStale && ep.episodeFinalStorageKey) return {text:"已修改 · 待重新合成",tone:"pending"};
    if (state.waitingResource) return {text:"等待算力或并发空位"+count,tone:"pending"};
    if (state.outsideScope) return {text:"等待继续制作"+count,tone:"pending"};
    if (state.waitingInput || state.waitingUpstream || state.dispatchable || state.waitingRetry) {
        if (ep.segmentCount > 0 && typeof ep.promptReady === "number" && ep.promptReady < ep.segmentCount)
            return {text:`提示词 ${ep.promptReady}/${ep.segmentCount} · 等待继续`,tone:"pending"};
        if (ep.segmentCount > 0 && ep.videoReady === ep.segmentCount) return {text:"视频已齐 · 等待合成",tone:"pending"};
        if (state.waitingInput || state.waitingUpstream) return {text:"等待准备素材或前置作业",tone:"ready"};
        return {text:"排队等待"+count,tone:"pending"};
    }
    return undefined;
}

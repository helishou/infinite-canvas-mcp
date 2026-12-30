import type { DramaPipelineStatus } from "@/services/backend-api";
import type { StudioEpisode } from "./use-studio-data";
import { studioQueueWaitKind } from "./studio-queue-wait";

type EpisodeExecution = NonNullable<DramaPipelineStatus["episodeExecution"]>[string];
type Tone = "done" | "working" | "pending" | "review" | "failed" | "ready";
export type EpisodeSchedulerStatus = { text: string; tone: Tone; detail?: string; action?: "final" | "shots" | "queue" | "assets" | "review" };
type VideoEvidence = { targetId?: string; storageKey: string; generationLogId?: string | null; inputOutdated?: boolean; outputState?: string };
/** Read-only membership/count projection. Local newer selections invalidate stale summary evidence;
 * a local storage key alone is never proof that its archived file still exists. */
export function authoritativeEpisodeOutputs(targets: ReadonlySet<string>, summary: readonly VideoEvidence[] | undefined, live?: readonly VideoEvidence[]) {
    const unique = (rows: readonly VideoEvidence[]) => {
        const index = new Map<string, VideoEvidence | null>();
        for (const row of rows) if (row.targetId && targets.has(row.targetId))
            index.set(row.targetId, index.has(row.targetId) ? null : row);
        return index;
    };
    const authoritative = unique(summary ?? []), local = live ? unique(live) : undefined;
    let current = 0, review = 0, pending = 0;
    for (const id of targets) {
        const evidence = authoritative.get(id);
        const fresh = local?.get(id);
        const liveChanged = !!local && (!evidence ? !!fresh?.storageKey : !fresh || fresh.storageKey !== evidence.storageKey
            || (fresh.generationLogId || "") !== (evidence.generationLogId || "") || fresh.inputOutdated === true);
        if (liveChanged || authoritative.get(id) === null || local?.get(id) === null) {
            if (fresh?.storageKey || evidence?.storageKey || authoritative.get(id) === null || local?.get(id) === null) pending++;
            continue;
        }
        if (!evidence?.storageKey.startsWith("video:") || evidence.inputOutdated) continue;
        if (fresh?.outputState === "archive_missing" || fresh?.outputState === "outdated") { pending++; continue; }
        if (evidence.outputState === "current") current++;
        if (evidence.outputState === "unverified") review++;
    }
    return { current: summary ? current : undefined, review: summary ? review : undefined, pending };
}
type StatusJob = NonNullable<DramaPipelineStatus["jobs"]>[number];

const permission = (row: StatusJob) => studioQueueWaitKind(row) === "input"
    && ["等待审阅", "等待媒体放行", "本集尚未放行生图"].includes(String(row.waitReason));
const validCount = (n: unknown, total: number): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= total;

/** Display only: selected output and runtime blockers are independent facts. */
export function episodeSchedulerLabel(ep: StudioEpisode, state?: EpisodeExecution, jobs: readonly StatusJob[] = []): EpisodeSchedulerStatus | undefined {
    if (ep.archived) return { text: "已归档 · 视为已完成", tone: "done", action: "final" };
    const total = ep.segmentCount;
    const ready = validCount(ep.videoReady, total) ? ep.videoReady : undefined;
    const review = validCount(ep.videoReview, total) ? ep.videoReview : undefined;
    // Both counts are exclusive classifications of current, non-outdated adopted segments.
    // Never call unknown or stale video current and do not add counts if either is unavailable.
    const existing = ready !== undefined && review !== undefined && ready + review <= total ? ready + review : undefined;
    const count = total > 0 && existing !== undefined ? ` · 已有 ${existing}/${total}` : "";
    const promptsMissing = total > 0 && validCount(ep.promptReady, total) && ep.promptReady < total;
    const outputDetail = (count ? `当前段已有 ${existing}/${total} 个成片（${ready} 段已核实、${review} 段未核实）。` : "")
        + (ep.videoSyncPending ? `另有 ${ep.videoSyncPending} 段采用状态待同步，未计入已核实或已有成片。` : "");
    const local = jobs.filter(row => row.episodeId === ep.id);
    const reason = (kind: string) => local.find(row => studioQueueWaitKind(row) === kind && row.waitReason)?.waitReason;
    const literal = (value: unknown) => typeof value === "string" ? value : "";
    const complete = ep.episodeFinalStorageKey && ep.finalStale === false;
    if (state?.executing) return { text: `${state.executing} 项制作中${count}`, tone: "working", detail: outputDetail, action: "queue" };
    if (complete) return { text: "成片已生成", tone: "done", detail: outputDetail, action: "final" };
    if (state?.failed) return { text: `${state.failed} 项需要处理${count}`, tone: "failed", detail: [outputDetail, literal(local.find(row => row.status === "failed" && !studioQueueWaitKind(row))?.error)].filter(Boolean).join(" "), action: "queue" };
    if (state?.restoring) return { text: "正在恢复已有结果" + count, tone: "pending", detail: outputDetail + " 正在补写已有任务结果，不会重复生成。", action: "queue" };
    if (state?.needsVerification) return { text: `${String(reason("verification") || "").includes("工作流") ? "工作流待核验" : "任务待核验"} ${state.needsVerification} 项${count}`, tone: "review",
        detail: outputDetail + " " + (literal(reason("verification")) || "原任务或工作流待核验；保留已有结果。"), action: "queue" };
    if (state?.awaitingReview || local.some(permission)) return { text: "等待人工授权", tone: "review",
        detail: literal(local.find(permission)?.waitReason) || "等待审阅确认", action: local.some(row => permission(row) && String(row.waitReason).includes("放行")) ? "assets" : "review" };
    if (state?.paused) return { text: "已暂停 · 等待继续", tone: "pending", detail: literal(reason("paused")), action: "queue" };
    if (ep.finalStale && ep.episodeFinalStorageKey) return { text: "已修改 · 待重新合成", tone: "pending", detail: outputDetail, action: "final" };
    if (state?.outsideScope) {
        const materialsPending = total > 0 && ep.promptReady === 0 && !ep.doneStages?.includes("assets")
            && local.some(row => row.stage === "assets" && (row.status === "queued" || row.status === "running"));
        return { text: (materialsPending ? "等待准备素材" : "等待继续制作") + (promptsMissing && !materialsPending ? ` · 提示词 ${ep.promptReady}/${total}` : count), tone: "pending",
            detail: "不在本轮授权范围，未自动派发。" + outputDetail, action: materialsPending ? "assets" : promptsMissing ? "shots" : "queue" };
    }
    if (state?.waitingResource) return { text: "等待算力或并发空位" + count, tone: "pending", detail: literal(reason("resource")), action: "queue" };
    if (state?.waitingInput || state?.waitingUpstream) {
        if (promptsMissing && (ep.promptReady! > 0 || ep.doneStages?.includes("assets"))) return { text: `提示词 ${ep.promptReady}/${total} · 等待继续`, tone: "pending", detail: literal(reason("upstream") || reason("input")), action: "shots" };
        return { text: "等待准备素材或前置作业", tone: "ready", detail: literal(reason("upstream") || reason("input")) || "等待前置作业完成。", action: "queue" };
    }
    if (total > 0 && ready === total) return { text: "视频已齐 · 等待合成", tone: "pending", detail: outputDetail, action: "final" };
    if (ep.videoSyncPending) return {text:"视频核实状态待同步" + count, tone:"review", detail:outputDetail,action:"shots"};
    if (review) return { text: `视频待核实${count}`, tone: "review", detail: outputDetail + " 当前输入或版本尚未核实，不代表执行失败。", action: "shots" };
    if (state?.dispatchable || state?.waitingRetry) {
        if (promptsMissing) return { text: `提示词 ${ep.promptReady}/${total} · 等待继续`, tone: "pending", detail: literal(reason("retry") || reason("dispatch")), action: "shots" };
        return { text: "排队等待" + count, tone: "pending", detail: literal(reason("retry") || reason("dispatch")), action: "queue" };
    }
    return undefined;
}

export type StudioBlocker = { episode: StudioEpisode; status: EpisodeSchedulerStatus; count: number };
/** Prefer real current obstacles over healthy waiting jobs. No extrapolated reuse estimate. */
export function currentStudioBlocker(episodes: readonly StudioEpisode[], statuses: ReadonlyMap<string, EpisodeSchedulerStatus | undefined>, pipeline?: DramaPipelineStatus | null): StudioBlocker | undefined {
    if (!pipeline?.ok) return;
    const candidates = episodes.flatMap(episode => {
        const status = statuses.get(episode.id);
        return status && (status.tone === "failed" || status.tone === "review" || status.tone === "ready" || (status.tone === "pending" && Boolean(status.detail) && !status.text.startsWith("排队等待") && !status.text.startsWith("正在恢复"))) ? [{ episode, status }] : [];
    });
    const first = candidates.find(item => item.status.tone === "failed")
        ?? candidates.find(item => item.status.tone === "review")
        ?? candidates.find(item => item.status.detail && item.status.tone === "ready")
        ?? candidates.find(item => item.status.detail && item.status.tone === "pending");
    return first ? { ...first, count: candidates.length } : undefined;
}


/** Single presentation projection for rail, grid and header. Historical selected media
 * and changes to current inputs are separate from the composition and execution states. */
export function episodeDisplayStatus(ep: StudioEpisode, observed?: EpisodeSchedulerStatus, hint?: { reviewing?: boolean; rendering?: boolean; failed?: boolean; awaitingMedia?: boolean }): EpisodeSchedulerStatus & { changedCount?: number } {
    const total = ep.segmentCount;
    const ready = validCount(ep.videoReady, total) ? ep.videoReady : undefined;
    const changed = validCount(ep.inputOutdatedCount, total) ? ep.inputOutdatedCount : undefined;
    let status = observed;
    if (!status) {
        if (ep.archived) status = { text: "已归档 · 视为已完成", tone: "done" };
        else if (ep.error || hint?.failed) status = { text: "需要处理", tone: "failed" };
        else if (hint?.rendering) status = { text: "合成成片", tone: "working" };
        else if (ep.episodeFinalStorageKey && ep.finalStale === false) status = { text: "成片已生成", tone: "done", action: "final" };
        else if (ep.episodeFinalStorageKey && ep.finalStale) status = { text: "已修改 · 待重新合成", tone: "pending", action: "final" };
        else if (hint?.awaitingMedia) status = { text: "等待媒体放行", tone: "ready", action: "assets" };
        else if (hint?.reviewing) status = { text: "等待审阅", tone: "review" };
        else if (total > 0 && ready === total) status = { text: "视频已齐 · 等待合成", tone: "pending", action: "final" };
        else if (ep.jobs?.running > 0) status = { text: "制作中", tone: "working", action: "queue" };
        else if (validCount(ep.videoReview,total) && ep.videoReview > 0) status = { text: `${ep.videoReview} 段视频待核实`, tone: "review", action: "shots" };
        else if (total > 0 && validCount(ep.promptReady,total) && ep.promptReady < total) status = { text: `提示词 ${ep.promptReady}/${total} · 待继续`, tone: "pending", action: "shots" };
        else if (total > 0 && validCount(ready,total)) status = { text: `视频 ${ready}/${total} · 待生成`, tone: "pending", action: "shots" };
        else if (total > 0) status = { text: `${total} 段 · 状态待核对`, tone: "pending", action: "shots" };
        else if (ep.shotCount > 0) status = { text: `${ep.shotCount} 镜 · 待生成画面`, tone: "pending" };
        else status = { text: "尚未制作分镜", tone: "pending" };
    }
    if (!changed || ep.archived) return status;
    return {
        ...status,
        changedCount: changed,
        detail: [status.detail, `${changed} 段现有视频为修改前版本，输入变化不等于成片过期或需要重新生成。`].filter(Boolean).join(" "),
    };
}

/** Explicit imported episode admissions; never use an empty selection as a whole-drama fallback. */
export function studioMediaAdmissionTargets(episodes: readonly StudioEpisode[]) {
    return episodes.filter(ep => !ep.archived && !ep.error && ep.status === "待生成"
        && !ep.episodeFinalStorageKey && ep.publishedVersion === 0 && (ep.shotCount > 0 || ep.segmentCount > 0));
}

import { App } from "antd";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ScriptReviewTarget } from "./studio-script-review";
import {
    CircleAlert, CheckCheck, Eye, Play, Sparkles, TriangleAlert, Inbox, RotateCcw, Settings, Unlock,
    UserRound, Film,
} from "lucide-react";
import type { StudioInboxItem, StudioEpisode } from "./use-studio-data";
import { groupInboxFailures, inboxBulkRetryableCount, inboxSectionOf, type InboxGroup, type InboxSection } from "./studio-inbox-failures";

/**
 * 影策「待处理」页原生复刻（对照 project studio/inbox）。
 * 按真实语义分组为可操作卡片：剧本与分镜已就绪 / 视频提示词待审阅 / 失败 / 阶段缺口。
 * 顶部统计条显示「N 项失败 · M 集待审阅 · 共 K 类」。
 * 所有分组与计数都从真实 episode / inbox 字段派生，动作绑真实导航，不造假生成。
 *
 * 第五轮对照核查（只读实证）：影策 panels.tsx 的 six categories 中，本地只对
 * media_ready/review/episode_error/stage_gap 有真值；paused 本地无全局 production 记录。
 *
 * 第六轮（本次）真拆分 cast_failed/segment_failed：不再编造「无信号」结论。实测本地
 * generation_logs 有两个写入时即落库的真实字段可区分两类失败——platform（图片=canvas-image；
 * 段视频=selected-video-model/comfyui/local/canvas-video）与 segment_id（段视频有真实 Clip 段 id）。
 * 分类逻辑在 studio-inbox-failures.ts，操作为真实导航：参考图失败→项目资产页，段视频失败→跳段。
 * 无法归类者（文本/音频/未知平台）仍归 episode_error，不伪造空分类。
 *
 * 两类「待审阅」的真实字段判定（见 use-studio-data.ts / deriveStageFromProduction）：
 * - 剧本与分镜已就绪：制作稿 shots>0 但 clipGroups(segments)=0、publishedVersion=0
 *   → episode.shotCount>0 && segmentCount===0 && publishedVersion===0（stage=shots）。
 * - 视频提示词待审阅：制作稿 clipGroups(segments)>0 但尚未发布成片（publishedVersion=0）
 *   → episode.segmentCount>0 && publishedVersion===0（stage 已到 video，但只是提示词就绪，尚未成片）。
 */

import { studioRetryCandidates } from "./studio-inbox-retry";
import { TextModelQuickSwap } from "./text-model-quick-swap";

type Group = InboxGroup;
type GroupKind = Group["kind"];


export function StudioInboxTab({ inbox, scriptReviews = [], onScriptReview, episodes, busy, loading, unavailable, paused = false, pauseReason = "", onOpenEpisode, onReview, onOpenSettings, onStartVideo, onRetryAll, onRetryJob, onInspectTask, unlistedRetryJobs = 0, onReleaseMedia, onOpenAssets, onOpenSegment, bulkRetryableCount, onOpenChanged, onOpenFinal, folderMode = false }: {
    inbox: StudioInboxItem[];
    scriptReviews?: readonly ScriptReviewTarget[];
    onScriptReview?: (episodeId: string) => void;
    episodes: StudioEpisode[];
    busy: boolean;
    /** 只等待与待处理项有关的首读；已有事项照常显示。 */
    loading: boolean;
    unavailable: boolean;
    /** 影策 paused 分组：后端暂停时给「去设置」，不给「继续制作」。 */
    paused?: boolean;
    pauseReason?: string;
    onOpenEpisode: (episodeId: string) => void;
    onReview: (episodeId: string) => void;
    onOpenSettings: () => void;
    onStartVideo: () => void;
    onRetryAll: () => void;
    /** 人工确认的单作业重试：绕过自动熔断上限，重置 attempt 后重新入队。 */
    onRetryJob: (item: StudioInboxItem) => void;
    onInspectTask?: (item: StudioInboxItem) => void;
    unlistedRetryJobs?: number;
    onReleaseMedia?: () => void;
    /** 参考图生成失败 → 跳项目资产页（带出错的集） */
    onOpenAssets?: (episodeId?: string) => void;
    /** 历史失败仅定位，下一步由段卡现有入口处理。 */
    onOpenSegment?: (item: StudioInboxItem) => void;
    bulkRetryableCount?: number;
    onOpenChanged?: (episodeId:string) => void;
    onOpenFinal?: (episodeId:string) => void;
    folderMode?: boolean;
}) {
    const { modal } = App.useApp();
    const { t } = useTranslation();
    const [section, setSection] = useState<"all" | InboxSection>("all");
    const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
    const byEpisode = useMemo(() => new Map(episodes.map(ep => [ep.id, ep])), [episodes]);
    const reviewEpisodeIds = useMemo(() => new Set(scriptReviews.map(review => review.episodeId)), [scriptReviews]);
    const groups = useMemo<Group[]>(() => {
        const out: Group[] = scriptReviews.map(review => ({
            key: `script-review:${review.jobId}`, kind: "review", severity: "info",
            title: t("studioScriptReview.inboxTitle", { no: episodes.find(ep => ep.id === review.episodeId)?.no ?? "?" }),
            detail: t("studioScriptReview.inboxDetail"), items: [], episodeId: review.episodeId,
        }));
        // 影策 panels.tsx:624 paused 分组：制作停派发时进「待处理」，给「去设置」而不是继续按钮。
        if (paused) {
            out.push({
                key: "paused", kind: "stage_gap" as GroupKind, severity: "warning",
                title: "制作已暂停",
                detail: pauseReason || "不会再派发新的生成任务；请检查设置或点顶栏「继续制作」。",
                items: [],
            });
        }
        // 1) 剧本与分镜已就绪（stage=shots）：有分镜、无视频提示词、未发布成片 → 去画布开始生成画面
        // 归档集一律不提示：用户已认定这集做完，不再要求审阅（与状态派生、待处理过滤同一口径）。
        const readyEps = episodes.filter((ep) => !reviewEpisodeIds.has(ep.id) && !ep.archived && !ep.error && ep.shotCount > 0 && ep.segmentCount === 0 && ep.publishedVersion === 0);
        if (readyEps.length) {
            out.push({
                key: "media_ready", kind: "review" as GroupKind, severity: "info",
                title: `${readyEps.length} 集剧本与分镜已就绪`,
                detail: "核对分镜及素材后选择本次允许生成的分集。",
                items: [], episodeId: readyEps[0].id,
            });
        }
        // 2) 视频提示词待审阅：segments 已生成但还没发布成片 → 去审阅各段提示词与参考图
        const reviewEps = episodes.filter((ep) => !reviewEpisodeIds.has(ep.id) && !ep.archived && !ep.error && ep.segmentCount > 0 && ep.publishedVersion === 0 && (!folderMode || (ep.videoReady??0)<ep.segmentCount));
        if (reviewEps.length) {
            for (const ep of reviewEps) out.push({
                key: `review:${ep.id}`, kind: "review" as GroupKind, severity: "info",
                title: ep.promptReady !== undefined && ep.promptReady < ep.segmentCount
                    ? `第 ${ep.no} 集 · 提示词 ${ep.promptReady}/${ep.segmentCount}`
                    : `第 ${ep.no} 集视频提示词待审阅`,
                detail: "核对本集提示词与参考图，是否开始生成由你决定。",
                items: [], episodeId: ep.id,
            });
        }
        // 3) 失败：对齐影策 groupInbox，按「kind + 具体原因」拆卡（纯函数在 studio-inbox-failures.ts）
        out.push(...groupInboxFailures(inbox));
        for (const ep of episodes) {
            if (ep.archived) continue;
            if (ep.inputOutdatedCount) out.push({
                key: `changed:${ep.id}`, kind: "review", severity: "warning", episodeId: ep.id, items: [],
                title: t("studioInbox.changedTitle", { no: ep.no, count: ep.inputOutdatedCount }),
                detail: t("studioInbox.changedDetail"),
            });
            if (ep.episodeFinalStorageKey && ep.finalStale) out.push({
                key: `quality:composition:${ep.id}`, kind: "review", severity: "warning", episodeId: ep.id, items: [],
                title: t("studioInbox.composeTitle", { no: ep.no }),
                detail: t("studioInbox.composeDetail"),
            });
            if (ep.videoReview) out.push({
                key: `quality:selection:${ep.id}`, kind: "review", severity: "info", episodeId: ep.id, items: [],
                title: t("studioInbox.selectionTitle", { no: ep.no, count: ep.videoReview }),
                detail: t("studioInbox.selectionDetail"),
            });
        }
        return out;
    }, [inbox, episodes, paused, pauseReason, scriptReviews, reviewEpisodeIds, t, folderMode]);

    const failCount = unlistedRetryJobs + inbox.filter((i) => ["episode_error", "job_failed", "cast_failed", "segment_failed"].includes(i.kind)).length;
    // 可重试口径与按钮入参同一集合：仅真作业行（job_failed 或带 jobId 且非 logOnly）；
    // 日志派生项单独报数，不并入「将重试全部」提示（2026-12-12 实证：标题5项与实际重排集合不一致）。
    const retryableCount = inboxBulkRetryableCount(inbox, bulkRetryableCount);
    const logOnlyCount = inbox.filter((i) => Boolean(i.logOnly) && ["episode_error", "job_failed", "cast_failed", "segment_failed"].includes(i.kind)).length;
    // 影策 panels.tsx:699：列出上限 8，总失败多于已列出时提示「将重试全部失败项，不只是下列已列出的」。
    // 同口径取失败组（episode_error/cast_failed/segment_failed）的 items，不用 inbox.kind 计数，避免两处打架。
    const listedRetryableCount = inboxBulkRetryableCount(groups.flatMap(g=>expanded.has(g.key)?g.items:g.items.slice(0,8)));
    // 对齐影策统计头「M 集待审阅」：仅计视频提示词待审阅（已就绪待开始生成的单列一类）
    const reviewCount = episodes.filter((ep) => !reviewEpisodeIds.has(ep.id) && !ep.archived && !ep.error && ep.segmentCount > 0 && ep.publishedVersion === 0 && (!folderMode || (ep.videoReady??0)<ep.segmentCount)).length;
    const sections: InboxSection[] = ["decision", "generation", "review"];
    const sectionGroups = sections.map(kind => ({ kind, groups: groups.filter(group => inboxSectionOf(group) === kind) }));

    const isRefreshing = busy || loading;
    const statsPending = loading || unavailable;

    // 骨架屏：待处理数据未就绪时绝不误报「全部就绪」。
    if (loading && groups.length === 0 && !unavailable) {
        return (
            <div className="flex min-h-0 flex-1 flex-col" data-studio-inbox data-studio-inbox-loading aria-busy="true">
                <div className="flex min-h-14 shrink-0 items-center gap-3 border-b border-border px-5 py-2">
                    <h2 className="text-base font-semibold">待处理</h2>
                    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground" data-studio-inbox-loading-hint>
                        <RotateCcw className="size-3.5 animate-spin" /> 正在加载待处理项…
                    </span>
                </div>
                <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-7">
                    <div className="grid items-start gap-4" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 460px), 1fr))" }}>
                        {[0, 1].map((i) => (
                            <div key={i} data-studio-skeleton className="animate-pulse rounded-xl border border-border bg-card p-4">
                                <div className="flex items-start gap-3">
                                    <div className="mt-0.5 size-4 shrink-0 rounded bg-muted" />
                                    <div className="min-w-0 flex-1 space-y-2">
                                        <div className="h-4 w-2/3 rounded bg-muted" />
                                        <div className="h-3 w-full rounded bg-muted/70" />
                                        <div className="h-3 w-4/5 rounded bg-muted/70" />
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            </div>
        );
    }

    if (!groups.length && unlistedRetryJobs === 0) {
        // 对齐影策 .drama-empty.is-tall：裸图标 + 加粗标题 + 一句说明，不用粗边框圆圈。
        // 仅明确非加载态才展示成功空态；刷新/重试期间只给轻量提示，不伪造「已就绪」。
        return (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 py-[18vh] text-center text-xs text-muted-foreground" data-studio-inbox aria-busy={isRefreshing || undefined}>
                <Inbox className="size-8 opacity-50" />
                <strong className="text-base font-semibold text-foreground">{unavailable ? "暂时无法确认待处理项" : isRefreshing ? "正在刷新待处理项" : "一切顺利"}</strong>
                <span>{unavailable ? "部分制作数据没能读取。请检查后端连接，再重新加载制作台。" : isRefreshing ? "数据重新拉取中，请稍候…" : "没有需要你处理的事项，流水线会在需要确认或出错时提醒你。"}</span>
                {isRefreshing && !unavailable ? <RotateCcw className="mt-1 size-4 animate-spin opacity-60" /> : null}
            </div>
        );
    }

    const iconFor = (g: Group) => {
        if (g.kind === "cast_failed") return <UserRound className="size-4" />;
        if (g.kind === "segment_failed") return <Film className="size-4" />;
        if (g.kind === "episode_error") return <CircleAlert className="size-4" />;
        if (g.kind === "stage_gap") return <TriangleAlert className="size-4" />;
        if (g.key === "media_ready") return <Sparkles className="size-4" />;
        return <Eye className="size-4" />;
    };
    const actionFor = (g: Group) => {
        if (g.key.startsWith("script-review:")) return { label: t("studioScriptReview.inspect"), fn: () => g.episodeId && onScriptReview?.(g.episodeId) };
        if (g.key.startsWith("changed:")) return { label: t(onOpenChanged ? "studioInbox.openChanged" : "studioInbox.openShots"), fn: () => g.episodeId && (onOpenChanged || onReview)(g.episodeId) };
        if (g.key.startsWith("quality:")) return { label: t("studioInbox.openReview"), fn: () => g.episodeId && (onOpenFinal || onReview)(g.episodeId) };
        const single = g.items.length === 1 ? g.items[0] : undefined;
        if (single?.episodeId && onOpenAssets && /CHARACTER_SHARED_SOURCE_AMBIGUOUS|SHARED_SOURCE_CONFLICT|SHARED_SOURCE_AMBIGUOUS/.test(single.detail)) {
            return { label: t("studioSource.openAssets"), fn: () => onOpenAssets(single.episodeId) };
        }
        if (single?.observationOnly && single.runtimeTaskId && onInspectTask) {
            return { label: "检查原任务", fn: () => onInspectTask(single), primaryTaskId: single.id };
        }
        if (g.kind === "episode_error") {
            // 已删除分集的作业没有可跳转的存活集：展示本组全部受影响 ID，而不是跳到空白页。
            if (g.reason?.includes("分集不存在")) return {
                label: "查看原因",
                fn: () => modal.info({
                    title: g.title,
                    content: (
                        <div className="space-y-1">
                            <div>{g.reason}</div>
                            {g.items.map((it) => (
                                <div key={it.id} className="font-mono text-[11px]">
                                    {it.detail.match(/episode-[A-Za-z0-9_-]+/)?.[0] || it.title}
                                </div>
                            ))}
                        </div>
                    ),
                    width: 640,
                }),
            };
            return {
                label: "查看原因",
                fn: () => single?.episodeId
                    ? onOpenEpisode(single.episodeId)
                    : modal.info({ title: g.title, content: g.reason || g.detail, width: 560 }),
            };
        }
        // 参考图失败：跳项目资产页（真实导航，带出错集），与影策 cast_failed「查看/改外观」对齐。
        if (g.kind === "cast_failed" && single && onOpenAssets) return { label: "去资产页", fn: () => onOpenAssets(single.episodeId) };
        if (g.kind === "cast_failed") return { label: "查看原因", fn: () => modal.info({ title: g.title, content: g.reason || g.detail }) };
        // 段视频失败：跳到对应集的对应段（真实定位），与影策 segment_failed「查看」对齐。
        if (g.kind === "segment_failed") {
            if (g.items.length !== 1 || !g.items[0]?.segmentId || !g.items[0].episodeId || !onOpenSegment) return {
                label: "查看原因", fn: () => modal.info({ title: g.title, content: g.reason || g.detail, width: 560 }),
            };
            const item = g.items[0];
            return { label: item.segmentStep === "prompt" ? "去本段撰写提示词" : "查看本段视频与任务", fn: () => onOpenSegment(item) };
        }
        if (g.kind === "stage_gap") return { label: "去设置", fn: onOpenSettings };
        // Scope confirmation lives in the existing production controller, not this Inbox card.
        if (g.key === "media_ready") return { label: t("studioInbox.chooseGeneration"), fn: onStartVideo };
        // 「去审阅」：接 openEpisodeWorkspace(id,"shots")（分镜/提示词审阅台）
        return { label: "去审阅", fn: () => g.episodeId && onReview(g.episodeId) };
    };
    const openChip = (it: StudioInboxItem) => {
        if (it.episodeId && onOpenAssets && /CHARACTER_SHARED_SOURCE_AMBIGUOUS|SHARED_SOURCE_CONFLICT|SHARED_SOURCE_AMBIGUOUS/.test(it.detail)) { onOpenAssets(it.episodeId); return; }
        if (it.kind === "cast_failed" && onOpenAssets) { onOpenAssets(it.episodeId); return; }
        if (it.kind === "segment_failed" && it.episodeId && it.segmentId && onOpenSegment) { onOpenSegment(it); return; }
        if (it.episodeId) onOpenEpisode(it.episodeId);
        else modal.info({ title: it.title, content: it.detail || "暂无更多原因", width: 560 });
    };
    const itemTitle = (it: StudioInboxItem, index?: number) => {
        const ep = it.episodeId ? byEpisode.get(it.episodeId) : undefined;
        const prefix = it.episodeNo ? `第${it.episodeNo}集` : ep ? `第${ep.no}集` : "剧目";
        const number = ep?.segmentNumbers?.[it.currentSegmentId || it.segmentId || ""];
        if (it.folderState) return it.title;
        if (it.kind === "segment_failed") return `${prefix} · ${number ? `第${number}段` : "段落" + (index === undefined ? "" : "记录 " + (index + 1))}${it.segmentStep === "prompt" ? "提示词撰写失败" : it.observationOnly ? "视频任务待核对" : "视频生成失败"}`;
        if (it.kind === "cast_failed") return `${prefix} · 参考图生成失败${index === undefined ? "" : "（" + (index + 1) + "）"}`;
        return it.title;
    };
    const chipLabel = (it: StudioInboxItem, index: number) => {
        // 日志派生项无段归属时用节点/日志身份区分（5 个同名「第4集」挤成一排不可定位）：
        // 有 segmentId 显示段 id；无段归属显示 nodeId（预设下线 5 条各有独立节点名）。
        if (it.kind === "segment_failed" || it.kind === "cast_failed") return itemTitle(it, index);
        if (it.logOnly) return it.nodeId ? `第${it.episodeNo ?? "?"}集 · ${it.nodeId}` : `第${it.episodeNo ?? "?"}集 · 日志 ${it.logId ? String(it.logId).slice(0, 8) : ""}`;
        // 已删除的分集没有 episodeNo，用错误串里的分集 ID 末段区分，避免 6 个一样的 chip。
        const goneId = it.detail.match(/episode-[A-Za-z0-9_-]+/)?.[0];
        return it.episodeNo ? `第${it.episodeNo}集` : goneId ? `分集 ${goneId.slice(-8)}` : it.title.replace("阶段缺口 · ", "");
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col" data-studio-inbox aria-busy={isRefreshing || undefined}>
            {/* 视图头：对齐影策 .drama-view-head——移出滚动容器吸顶，标题放大，统计为 24px 胶囊 chip（is-err / is-info 用 token 色） */}
            <div className="flex min-h-14 shrink-0 flex-wrap items-center gap-3 border-b border-border px-5 py-2">
                <h2 className="text-base font-semibold">待处理</h2>
                <div className="flex flex-wrap items-center gap-2" data-studio-inbox-summary>
                    {statsPending ? (
                        <span className="inline-flex h-6 items-center rounded-full border border-border bg-muted px-2 text-xs text-muted-foreground">{unavailable ? "部分制作数据暂不可用" : "统计中…"}</span>
                    ) : null}
                    {!statsPending && failCount ? (
                        <span className="inline-flex h-6 items-center gap-1 rounded-full border border-transparent bg-destructive/10 px-2 text-xs text-destructive">
                            <CircleAlert className="size-3.5" /> {folderMode ? `${failCount} 项生产异常待处理` : <>{retryableCount} 项失败可重试{logOnlyCount ? ` · ${logOnlyCount} 项历史日志不可重试` : ""}</>}
                        </span>
                    ) : null}
                    {scriptReviews.length ? <span className="inline-flex h-6 items-center gap-1 rounded-full bg-amber-500/10 px-2 text-xs text-foreground"><Eye className="size-3.5" />{t("studioScriptReview.inboxCount", { count: reviewEpisodeIds.size })}</span> : null}
                    {!statsPending && reviewCount ? (
                        <span className="inline-flex h-6 items-center gap-1 rounded-full border border-transparent bg-accent px-2 text-xs text-primary">
                            {/* 影策 panels.tsx:694 审阅用 CheckCheck（不是 Clock3）。 */}
                            <CheckCheck className="size-3.5" /> {reviewCount} 集待审阅
                        </span>
                    ) : null}
                    {!statsPending ? <span className="inline-flex h-6 items-center rounded-full border border-border bg-muted px-2 text-xs text-muted-foreground">共 {groups.length} 类</span> : null}
                    {/* 影策 panels.tsx:699：总失败多于列出上限时提示会重试全部失败项。 */}
                    {!statsPending && (retryableCount > listedRetryableCount || unlistedRetryJobs > 0) ? (
                        <span className="text-[11px] text-muted-foreground" data-studio-inbox-retry-all-hint>
                            {listedRetryableCount} 项已列出{retryableCount > listedRetryableCount ? ` · ${retryableCount - listedRetryableCount} 项已确认但折叠，纳入批量` : ""}
                            {unlistedRetryJobs > 0 ? ` · ${unlistedRetryJobs} 项未列出身份，不会重试` : ""}
                        </span>
                    ) : null}
                </div>
                {isRefreshing ? (
                    <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground" data-studio-inbox-busy-hint>
                        <RotateCcw className="size-3 animate-spin" /> 刷新中…
                    </span>
                ) : null}
                {onReleaseMedia ? (
                    <button type="button" disabled={busy} onClick={onReleaseMedia}
                        title="放行流水线媒体闸门（manual 媒体模式下，参考图/素材就绪后推进段视频与合成）"
                        className="ml-auto flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50">
                        <Unlock className="size-3" /> 放行媒体
                    </button>
                ) : null}
                {!folderMode&&<button type="button" disabled={isRefreshing || retryableCount === 0} onClick={onRetryAll}
                    title={retryableCount ? "重试后端可重排的失败作业" : "没有可批量重试的作业"}
                    className={`flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50 ${onReleaseMedia ? "" : "ml-auto"}`}>
                    <RotateCcw className="size-3" /> {unlistedRetryJobs > 0 ? "重试已确认项" : "全部重试"}
                </button>}
            </div>

            <div className="flex shrink-0 flex-wrap gap-2 border-b border-border px-5 py-2" data-studio-inbox-sections>
                {(["all", ...sections] as const).map(kind => (
                    <button key={kind} type="button" aria-pressed={section===kind}
                        onClick={()=>setSection(kind)}
                        className={`rounded-md px-3 py-1.5 text-xs font-medium ${section===kind?"bg-foreground text-background":"text-muted-foreground hover:bg-muted"}`}>
                        {t("studioInbox.section."+kind)} · {kind==="all" ? groups.length : sectionGroups.find(g=>g.kind===kind)?.groups.length ?? 0}
                    </button>
                ))}
            </div>
            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-7" aria-busy={isRefreshing || undefined}>
                {sectionGroups.filter(row=>section==="all"||section===row.kind).map(row => (
                <section key={row.kind} className="mx-auto mb-5 max-w-6xl" data-studio-inbox-section={row.kind}>
                <h3 className="mb-2 text-sm font-semibold">{t("studioInbox.section."+row.kind)} <span className="ml-1 text-xs font-normal text-muted-foreground">{row.groups.length}</span></h3>
                {!row.groups.length&&<p className="rounded-md bg-muted/30 p-3 text-xs text-muted-foreground">{statsPending ? t("studioInbox.pending") : t("studioInbox.none")}</p>}
                {row.groups.map((g) => {
                    const action = actionFor(g);
                    const visibleItems = expanded.has(g.key) ? g.items : g.items.slice(0, 8);
                    const recoveryItems = visibleItems.filter(item => studioRetryCandidates([item], true).size > 0
                        || item.runtimeTaskId && onInspectTask);
                    return (
                        <article key={g.key} data-studio-group={g.key} className={`mb-2 rounded-xl border bg-card p-4 ${
                            g.severity === "error" ? "border-destructive/30"
                                : g.severity === "warning" ? "border-amber-400/60 dark:border-amber-500/30"
                                    : "border-border"
                        }`}>
                            <div className="flex items-start gap-3">
                                <span className={`mt-0.5 shrink-0 ${
                                    g.severity === "error" ? "text-rose-500" : g.severity === "warning" ? "text-amber-500" : "text-sky-500"
                                }`}>{iconFor(g)}</span>
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2 text-sm font-semibold leading-5">
                                        {g.items.length === 1 ? itemTitle(g.items[0]) : g.title}
                                        {g.items.some((i) => i.retryExhausted && !i.retryBlocked) ? (
                                            <span data-studio-retry-exhausted className="rounded border border-destructive/30 bg-destructive/10 px-1.5 py-0.5 text-[10px] font-medium text-destructive">已达上限 · 可手动重试</span>
                                        ) : null}
                                    </div>
                                    <div className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{g.detail}</div>
                                    {g.reason ? <div className="mt-2">
                                        <p className="line-clamp-1 break-all text-[11px] text-muted-foreground" title={g.reason}>{g.reason}</p>
                                        <details className="mt-1 text-[11px] text-muted-foreground">
                                            <summary className="cursor-pointer">{t("studioInbox.details")}</summary>
                                            <ul className="mt-1 space-y-1 break-all">
                                                {g.items.map(item=><li key={item.id}>{item.title} · {item.detail}</li>)}
                                            </ul>
                                        </details>
                                    </div> : null}
                                    {/* 文字模型缺失（渠道弃用等）就地给换模型入口，省一次去设置页的往返 */}
                                    <TextModelQuickSwap text={g.reason || g.detail} />
                                    {g.items.length > 1 ? (
                                        <div className="mt-2 flex flex-wrap gap-1.5">
                                            {visibleItems.map((it, index) => (
                                                <button key={it.id} type="button" onClick={() => openChip(it)}
                                                    className="rounded border border-border bg-background/60 px-2 py-0.5 text-[10px] text-muted-foreground hover:text-foreground">
                                                    {chipLabel(it, index)}
                                                </button>
                                            ))}
                                            {g.items.length > 8 ? <button type="button" aria-expanded={expanded.has(g.key)}
                                                onClick={()=>setExpanded(previous=>{const next=new Set(previous);if(next.has(g.key))next.delete(g.key);else next.add(g.key);return next;})}
                                                className="rounded border border-border px-2 py-0.5 text-[10px] font-medium hover:bg-muted">{expanded.has(g.key) ? t("studioInbox.collapseItems") : t("studioInbox.moreItems",{count:g.items.length-8})}</button> : null}
                                        </div>
                                    ) : null}
                                </div>
                                <div className="flex shrink-0 flex-col items-end gap-1.5 max-w-[44%]">
                                    <button type="button" disabled={busy || (statsPending && g.key === "media_ready")} onClick={action.fn}
                                        className="min-h-8 rounded-md bg-foreground px-3 text-[11px] font-medium text-background transition hover:opacity-90 disabled:opacity-50">
                                        {g.kind === "review" ? <Play className="mr-1 inline size-3" /> : null}{action.label}
                                    </button>
                                    {"primaryTaskId" in action && g.items.length === 1 && g.items[0].kind === "segment_failed" && onOpenSegment && g.items[0].episodeId && g.items[0].segmentId ?
                                        <button type="button" disabled={busy} className="h-7 rounded-md border border-border px-2 text-[11px] text-muted-foreground hover:bg-muted"
                                            onClick={() => onOpenSegment(g.items[0])}>查看本段视频与任务</button> : null}
                                    {recoveryItems.map(item => {
                                        const canRetry = studioRetryCandidates([item], true).size > 0;
                                        const multi = g.items.length > 1;
                                        return <div key={item.id} className="flex flex-wrap justify-end gap-1">
                                            {multi&&<span className="w-full break-all text-right text-[10px] text-muted-foreground">{itemTitle(item,visibleItems.indexOf(item))}</span>}
                                            {item.runtimeTaskId && onInspectTask && (!("primaryTaskId" in action) || action.primaryTaskId!==item.id) ? <button type="button" disabled={busy} onClick={() => onInspectTask(item)}
                                                className="h-7 rounded-md border border-border px-2 text-[11px] text-muted-foreground hover:bg-muted"
                                                aria-label={multi ? `检查原任务：${item.title}` : undefined}>检查原任务</button> : null}
                                            {canRetry ? <button type="button" disabled={busy} onClick={() => onRetryJob(item)}
                                                title={item.retryExhausted ? "已达上限；确认后重置本作业尝试次数并重新入队" : "确认后仅重新排队这一项"}
                                                aria-label={multi ? `重试此项：${item.title}` : undefined}
                                                data-studio-manual-retry={item.retryExhausted || undefined} data-studio-retry-job={item.jobId}
                                                className="flex h-7 items-center gap-1 rounded-md border border-destructive/40 px-2 text-[11px] font-medium text-destructive transition hover:bg-destructive/10 disabled:opacity-50">
                                                <RotateCcw className="size-3" /> {item.retryExhausted ? "手动重试" : "重试此项"}
                                            </button> : null}
                                        </div>;
                                    })}
                                    {g.items.length > 0 && g.items.every((i) => i.logOnly) ? (
                                        <span data-studio-logonly-hint className="max-w-[180px] text-right text-[10px] leading-tight text-muted-foreground" title={g.items[0]?.retryHint || ""}>
                                            历史记录，不会重新排队
                                        </span>
                                    ) : null}
                                </div>
                            </div>
                        </article>
                    );
                })}
                </section>
                ))}
            </div>
        </div>
    );
}

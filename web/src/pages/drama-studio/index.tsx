import {FolderAuthoringTaskDialog,folderAuthoringTask,type FolderAuthoringScope} from "./folder-authoring-task";
import { FolderAssets } from "./folder-assets";
import { FolderExecutionPanel } from "../folder-project/execution-panel";
import {StudioDirectingRules} from "./studio-directing-rules";
import {FolderProductionSettings} from "./folder-production-settings";
import { authorDurationSeconds } from "@basketikun/canvas-agent/drama/author-timing";
import {FolderProductionPanel} from "@/pages/folder-project/production-panel";
import {folderInboxItems,folderEpisodeQueueStatuses,folderCurrentQueue} from "./folder-studio-queue";
import {folderQueueCounts} from "@/pages/folder-project/queue-model";
import {FolderRecoveryPanel} from "@/pages/folder-project/recovery-panel";
import { lazy, startTransition, Suspense, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type SetStateAction } from "react";
import "./studio-queue-bar.css";
import { useTranslation } from "react-i18next";
import { useBackendStore } from "@/stores/use-backend-store";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { App, Checkbox, Input } from "antd";
import {
    ArrowLeft,
    Search,
    Plus,
    List,
    LayoutGrid,
    Package,
    Pause,
    Play,
    RefreshCw,
    ChevronDown,
    ChevronRight,
    CircleAlert,
    Clock3,
    XCircle,
    LoaderCircle,
    CheckCircle2,
    CheckCheck,
    Clapperboard,
    UsersRound,
    Inbox,
    Settings2,
    ExternalLink,
    MoreHorizontal,
    Pencil,
    BookOpen,
    BookOpenText,
    ListChecks,
    ScrollText,
    Film,
    FolderOpen,
    Scissors,
    Sparkles,
    Wand2,
    Zap,
    Copy,
    Crosshair,
    FileArchive,
    X,
    FileUp,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { WorkspaceViewSwitcher } from "@/components/production/workspace-view-switcher";
import { BackendApiError, backendMediaUrl } from "@/services/backend-api";
import { resolveBackendAgentEndpoint, runVideoConcatTask } from "@/services/api/comfyui";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useConfigStore } from "@/stores/use-config-store";
import { StudioEpisodeIssues } from "./studio-episode-issues";
import { StudioEpisodeSplit } from "./studio-episode-split";
import { useProjectStyleAnchor } from "./use-project-style-anchor";
import { useStudioData, type StudioEpisode, type StudioStatus, type StudioInboxItem } from "./use-studio-data";
import { currentStudioBlocker, episodeSchedulerLabel, episodeDisplayStatus, studioMediaAdmissionTargets } from "./studio-episode-scheduler";
import { composeClipSeconds } from "./studio-final-preview";
import { deriveStudioProgress, studioCanvasQueue, studioProgressCounts, type PipelineRequest } from "./studio-genesis-model";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { studioEpisodeCanvasQuery, studioProductionQuery } from "./studio-queries";
import { requireStudioLiveClip, studioLiveClipIndex } from "./studio-live-clips";
import { Dropdown, Modal, Popover, Tooltip, type MenuProps } from "antd";
import { dramaWorkbenchPath, folderWorkbenchPath, isFolderWorkbench, migrateSeriesLocation } from "@/pages/drama/workbench-entry";
import { WorkbenchCanvas } from "@/pages/drama/workbench-canvas";
import { useWorkbenchCanvas } from "@/lib/canvas/canvas-host";
import { loadStudioSettings, saveStudioVoiceProfiles, type StudioVoiceProfile, type StudioProductionSettings } from "./studio-settings-store";
import { skillInstruction } from "./studio-skill-picker";
import { fetchSkillDetail } from "@/services/api/skill-market";
import { launchPlanningDirector, takePlanningHandoff } from "@/pages/drama/planning-director-launch";
import { planningPrompt } from "@/pages/drama/planning-director-prompt";
import { fetchBackendDramaEpisodes, fetchBackendDramaEpisode, fetchEpisodeProduction, fetchProductionReadiness, previewJianyingDraft, previewJianyingDelivery, exportJianyingDraft, importJianyingDraftLocal, editEpisodeProduction, fetchBackendGenerationLogs, fetchBackendGenerationLog, fetchDramaPlanningState, episodeConfirmRequired, startCanvasGeneration, type BackendGenerationLog, type JianyingLocalImportResult, type DramaJianyingDraftPreview, type DramaSourceFormat } from "@/services/backend-api";
import { exportAchengDeliveryBundle } from "@/lib/acheng-delivery-export";
import { normalizeDraftRoot } from "@/lib/jianying-draft";
import { StudioJianyingDelivery } from "./studio-jianying-delivery";
import { buildPackFromProduction, importDirectorPackIntoEpisode } from "@/pages/drama/director-pack-bar";
import { buildFolderDirectorPack, folderDirectorPackRequest } from "@/lib/folder-director-pack";
import { packToZip, zipToPack } from "@/lib/director-pack-io";
import type { DirectorPack } from "@/lib/director-pack";
import { strFromU8, strToU8, zipSync } from "fflate";
import { collectPackClips, buildPackGroupMedia } from "@/lib/director-pack-canvas";
import { productionCanvasNodes } from "@/pages/drama/production-canvas-nodes";
import {
    startDramaPipeline, updateDramaPipelineOptions, pauseDramaPipeline, resumeDramaPipeline, fetchDramaPipelineStatus,
    fetchBackendTaskReceipt, retryDramaPipelineJob, cancelDramaPipelineJob, approveDramaPipelineEpisode, releaseDramaPipelineMedia, rewriteDramaEpisodeScript, generateDramaPipelineSegments, type DramaPipelineStatus,
} from "@/services/backend-api";
import { StudioDetailPanel, formatTruthOf, type DetailTab } from "./studio-detail-panel";
import { studioFlowSignals } from "@/components/agent/agent-studio-flow";
import { useStudioFlowStore } from "@/stores/use-studio-flow-store";
import type { ProductionStageValue } from "@/pages/drama/production-progress";
import { deriveReviewBanners, mediaHeld } from "./studio-review-banner";
/** 新版制作台工作区标识；连续性页签由 StudioContinuityPanel 原生实现。 */
type DirectorWorkspace = "series" | "overview" | "story" | "assets" | "shots" | "continuity" | "clips" | "production" | "advanced";
import { EPISODE_SOURCE_CHARS } from "@basketikun/canvas-agent/drama/chapter-episodes";
import { studioQueueWaitKind } from "./studio-queue-wait";
import { resolveQueueClip, studioQueueTitle } from "./studio-queue-title";
import { orderStudioQueue } from "./studio-queue-order";
import { studioQueueProjection, studioQueueMatches, unlistedStudioFailures } from "./studio-queue-projection";
import { pickQueueDetailLog, queueDetailCurrentError, normalizeQueueDetailInputs, type QueueDetailInput } from "./studio-queue-detail";
import { updateRescriptingIds } from "./studio-rescript-state";
import { pendingScriptReviews, rescriptPollResult } from "./studio-script-review";
import type { StudioCanvasTarget } from "./studio-canvas-target";
import { studioDirectorAsset, studioNavigationParams } from "./studio-director-asset";
import { FolderCanvasView } from "./folder-canvas-view";
import { StudioProjectProvider, useStudioProjectSource, recentFolderProjects, type RecentFolderProject } from "./studio-project-source";
import { folderQueue, fetchFolderCatalog, openFolder as openFolderApi, previewFolderDelivery, exportFolderDelivery, changeFolderEpisodeMembership, setFolderEpisodeArchived, folderPackPreview, importFolderPack, folderMedia, type FolderCatalogEntry } from "@/services/folder-project-api";
import { defaultStudioSelection, studioWorkspaceSelection, useStudioQueryNavigation } from "./studio-query-navigation";

import { StudioInboxTab } from "./studio-inbox-tab";
import { describeStudioOriginalTask, isVideoObservationFailure, matchesStudioOriginalTask, pipelineRecoveryItems, sameRetryFailure, studioBulkRetryTargets, studioRetryCandidates, studioRetryObservation } from "./studio-inbox-retry";
import { resolveInboxSegmentFocus, type InboxSegmentFocus, type StudioSegmentAddress } from "./studio-inbox-failures";

/**
 * 首屏按需分包：默认 tab=制作/剧本 只需要左栏 + 剧本面板；
 * 资产、设置、空态与各弹窗按需加载。待处理是轻量页面，与顶栏徽标一同就绪，避免点击后再请求一份脚本。
 */
const StudioAssetsTab = lazy(() => import("./studio-assets-tab").then((m) => ({ default: m.StudioAssetsTab })));
const StudioSettingsTab = lazy(() => import("./studio-settings-tab").then((m) => ({ default: m.StudioSettingsTab })));
const StudioContinuityPanel = lazy(() => import("./studio-continuity-panel").then((m) => ({ default: m.StudioContinuityPanel })));
const StudioGenesis = lazy(() => import("./studio-genesis").then((m) => ({ default: m.StudioGenesis })));
const AdaptStoryboardPanel = lazy(() => import("@/pages/drama/adapt-storyboard-panel").then((m) => ({ default: m.AdaptStoryboardPanel })));
const StudioChapterPickerModal = lazy(() => import("./studio-chapter-picker").then((m) => ({ default: m.StudioChapterPickerModal })));
const StudioVersionCompare = lazy(() => import("./studio-version-compare").then((m) => ({ default: m.StudioVersionCompare })));

/** 分块加载占位：与原有「加载制作稿…」同款，不新增布局跳动。 */
function TabChunkFallback() {
    return (
        <div className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-muted-foreground" data-studio-tab-chunk-loading>
            <LoaderCircle className="size-4 animate-spin" /> 加载中…
        </div>
    );
}

/**
 * 影策（open-ai-canvas）短剧制作台的像素级复刻 + 真实数据/逻辑接线。
 * UI 参照 `tmp/oac/studio.png`；数据走 backend-api，不新增第二份真值。
 */

type TopTab = "制作" | "项目资产" | "待处理" | "设置";
type EpisodeFilter = "全部" | StudioStatus;

const TOP_TABS: TopTab[] = ["制作", "项目资产", "待处理", "设置"];
/** 影策 detail.tsx:443-460 的四个视图图标；与本地 TopTab 一一对应。 */
const TOP_TAB_ICONS: Record<TopTab, typeof Clapperboard> = {
    "制作": Clapperboard,
    "项目资产": UsersRound,
    "待处理": Inbox,
    "设置": Settings2,
};
/** 制作台直接打开本集账本；连续性页签由原生 StudioContinuityPanel 渲染。 */
type StudioWorkspaceTab = DetailTab | "continuity";
const WORKSPACE_TABS: Array<{ key: StudioWorkspaceTab; label: string; icon: typeof Clapperboard }> = [
    { key: "story", label: "剧本", icon: ScrollText },
    { key: "continuity", label: "连续性账本", icon: ListChecks },
    { key: "shots", label: "分镜", icon: Clapperboard },
    { key: "clips", label: "审片与交付", icon: Film },
];
/** 未单列为页签的辅助工作区沿用所属页签。 */
const WORKSPACE_PARENT: Partial<Record<DirectorWorkspace, DirectorWorkspace>> = {
    overview: "story",
    assets: "story",
    production: "shots",
    advanced: "clips",
};

/** 影策 episode-delete-modal.tsx:13 的 compact：去所有空白（含空格/换行/全角空格 \u3000）。 */
const compact = (value: string) => value.replace(/\s+/g, "");

/** 影策 AddEpisodeModal：单集原文文件上限 2MB，字数口径与后端（去空白）一致。 */
const EPISODE_FILE_MAX_BYTES = 2 * 1024 * 1024;
const EPISODE_TEXT_FILE = /\.(txt|md|markdown|csv|tsv)$/i;
/** 与后端去空白字数口径一致；逐字符计数，避免长原文每次击键都分配百万级字符数组。 */
const episodeSourceChars = (text: string) => {
    let count = 0;
    for (const char of text) if (!/\s/.test(char)) count += 1;
    return count;
};

/** 建集弹窗状态：add 追加到末尾；insert 插到锚点集前/后。 */
type EpisodeDraft = { mode: "add" | "insert"; no?: number; position?: "before" | "after" };
/** 删集弹窗状态：needsTyped 由客户端初判，serverDriven 表示服务端 409 强制切成输入确认。 */
type EpisodeDeleteDraft = { ep: StudioEpisode; needsTyped: boolean; confirmText: string; reasons: string[]; serverDriven?: boolean };

/** 影策 use-studio.ts:108-112 的 isTypingTarget：输入框/选择器/弹层内不触发全局快捷键。 */
function isTypingTarget(target: EventTarget | null) {
    const element = target as HTMLElement | null;
    if (!element) return false;
    return element.isContentEditable
        || ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName)
        || Boolean(element.closest(".ant-select, .ant-modal, .ant-drawer, .ant-popover, .ant-dropdown, [role='dialog'], [role='listbox'], [aria-haspopup]"));
}

/** 影策 detail.tsx:821 的分集规划门禁文案（planDone=false 时禁止追加/插入）。 */
const PLAN_GATE_TIP_ADD = "分集规划尚未完成，完成后才能追加新的一集。";
const PLAN_GATE_TIP_INSERT = "分集规划尚未完成，完成后才能插入新的一集。";

/** 影策 drama-shared.tsx:106-115 的 episodeTone 六态：完成/制作中/待生成(条纹)/待审阅/失败 + idle。
 *  关键区别：awaitingMedia（已拆镜有镜头、成片未发布 = 本地 status「待生成」）在影策是 **ready 条纹**，
 *  不是「待审阅」；橙色 review 只在 stage==="review"（提示词等人工确认）出现。本地流水线没有独立 review
 *  阶段，所以 review 不会被派生出来——宁可留空也不把「待生成」涂成待审阅。 */
type EpisodeTone = "done" | "working" | "pending" | "review" | "failed" | "ready";
const EPISODE_TONE_ORDER: EpisodeTone[] = ["done", "working", "ready", "review", "failed"];
/** 图例用短标签（影策 legend 写「待生成」）；格子 title 用 LABEL 里的完整口径。 */
const EPISODE_TONE_LEGEND_LABEL: Record<EpisodeTone, string> = {
    done: "完成",
    working: "制作中",
    ready: "待生成",
    pending: "待生成",
    review: "待审阅",
    failed: "失败",
};
/** 图例圆点（影策 drama.css:1365 9px：完成绿 / 制作中主色 / 待生成条纹 / 待审阅橙 / 失败红）。 */
const EPISODE_TONE_DOT: Record<EpisodeTone, string> = {
    done: "bg-emerald-500",
    working: "bg-primary",
    ready: "",
    pending: "bg-foreground/20",
    review: "bg-amber-500",
    failed: "bg-rose-500",
};
/** 待生成（ready）在影策是一条 135° 斜条纹（drama.css:4431），用主题色叠出来而不是纯色块。 */
const EPISODE_TONE_READY_STYLE: React.CSSProperties = {
    background:
        "repeating-linear-gradient(135deg, color-mix(in oklab, var(--primary) 55%, transparent) 0 3px, color-mix(in oklab, var(--primary) 22%, transparent) 3px 6px)",
};
/** 状态格子的底色；前景色保证深浅主题下都可读（不写死浅色分支）。
 *  对齐影策 drama.css:1378-1406 的 .drama-cell：方格、色块为主、集号 hover 才显形。 */
const EPISODE_TONE_CELL: Record<EpisodeTone, string> = {
    done: "bg-emerald-500 text-white hover:bg-emerald-500/90",
    working: "bg-primary text-background hover:bg-primary/90",
    ready: "text-foreground hover:brightness-110",
    pending: "bg-foreground/10 text-foreground/70 hover:bg-foreground/15",
    review: "bg-amber-500/90 text-amber-950 hover:bg-amber-500",
    failed: "bg-rose-500 text-white hover:bg-rose-500/90",
};
function episodeTone(ep: StudioEpisode, awaitingIds?: ReadonlySet<string>, failedIds?: ReadonlySet<string>, scheduler?: ReadonlyMap<string, ReturnType<typeof episodeSchedulerLabel>>): EpisodeTone {
    // 手动归档按「完成」落格：用户已经认定这集做完，不再受失败/等待信号影响。
    if (ep.archived) return "done";
    const observed = scheduler?.get(ep.id);
    if (observed) return observed.tone;
    if (ep.error || failedIds?.has(ep.id)) return "failed";
    if (awaitingIds?.has(ep.id)) return "ready";
    return episodeDisplayStatus(ep).tone;
}
/** 影策 episode-rail.tsx:21-28 分页：待生成=ready、待处理=失败+待审阅、制作中=active、已完成=done。
 *  计数与过滤共用这一个判定，保证 tab 数字与实际格子数始终一致。 */
function episodeMatchesFilter(ep: StudioEpisode, filter: EpisodeFilter, awaitingIds?: ReadonlySet<string>, failedIds?: ReadonlySet<string>, scheduler?: ReadonlyMap<string, ReturnType<typeof episodeSchedulerLabel>>): boolean {
    const tone = episodeTone(ep, awaitingIds, failedIds, scheduler);
    if (filter === "全部") return true;
    if (filter === "待生成") return tone === "ready" || tone === "pending";
    if (filter === "需要处理") return tone === "failed" || tone === "review";
    if (filter === "制作中") return tone === "working";
    if (filter === "已完成") return tone === "done";
    return true;
}

/** 队列任务状态图标（对齐影策 job-detail.tsx 的 JobStatusIcon 分类）。 */
function JobStatusIcon({ status, className = "size-3.5 shrink-0" }: { status: string; className?: string }) {
    const s = String(status || "").toLowerCase();
    if (["running", "checking", "compiling", "applying"].includes(s))
        return <LoaderCircle className={cn(className, "animate-spin text-primary")} />;
    if (["queued", "waiting", "pending"].includes(s))
        return <Clock3 className={cn(className, "text-amber-500")} />;
    if (["succeeded", "success", "done", "completed"].includes(s))
        return <CheckCircle2 className={cn(className, "text-emerald-500")} />;
    if (["canceled", "cancelled"].includes(s))
        return <XCircle className={cn(className, "text-muted-foreground opacity-40")} />;
    if (["failed", "rejected", "error", "retry"].includes(s))
        return <XCircle className={cn(className, "text-rose-500")} />;
    // 其余（queued 以及任何未知状态）按影策 job-detail.tsx:37 一律灰时钟：
    // 未知状态不能兜底成红叉，否则「过期/待处理」会被误读成失败。
    return <Clock3 className={cn(className, "text-muted-foreground/70")} />;
}

/** 影策 job-detail.tsx:40-55 的时间/用时格式；无字段或非法值返回「—」，不编造。 */
function formatJobTime(value?: string): string {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    const today = new Date();
    const sameDay = date.toDateString() === today.toDateString();
    return date.toLocaleString("zh-CN", sameDay ? { hour: "2-digit", minute: "2-digit", second: "2-digit" } : { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}
function formatJobElapsed(start?: string, end?: string): string {
    if (!start || !end) return "—";
    const ms = new Date(end).getTime() - new Date(start).getTime();
    if (!Number.isFinite(ms) || ms < 0) return "—";
    return formatJobDuration(ms);
}
/** 队列行时间列（对齐影策 job-detail.tsx:40-47）：当天 HH:MM:SS，跨天 MM-DD HH:MM；缺失/非法值返回「—」。 */
function formatJobClock(value?: string): string {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    const clock = date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
    const sameDay = date.toDateString() === new Date().toDateString();
    return sameDay
        ? clock
        : `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")} ${clock.slice(0, 5)}`;
}
/** 后端按作业补的 durationMs（finished-started）→ 中文用时；缺失不编造。 */
function formatJobDuration(ms?: number | null): string {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
    const seconds = Math.round(ms / 1000);
    return seconds >= 60 ? `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : `${seconds} 秒`;
}
/** 后端状态码本地化：paused_by_user 等只在内部分支里出现，展示层不把原始码丢给用户。 */
const JOB_ERROR_LABEL: Record<string, string> = {
    paused_by_user: "已暂停取消",
    canceled_by_user: "已取消",
    cancelled_by_user: "已取消",
    paused: "已暂停",
};
function localizeJobText(value?: string | null): string {
    if (!value) return "";
    return String(value).replace(/\b(paused_by_user|paused|canceled_by_user|cancelled_by_user)\b/g, (code) => JOB_ERROR_LABEL[code] || code);
}

/** 影策 queue-bar.tsx:88 的 JOB_KIND_LABEL：队列行里显示中文工作类型，而不是原始 kind。 */
const JOB_KIND_LABEL: Record<string, string> = {
    // 影策 job-detail.tsx:11-20 的段级/剧本 key（队列详情直接显示 kind，补齐避免露出英文）。
    bible: "作品圣经", plan: "分集规划", cast_extract: "补全新设定",
    script: "剧本与分镜", segment_prompt: "段视频提示词", segment_video: "段视频",
    // 本地 generation_logs 的既有 key 保留；同 key 文案对齐影策。
    video: "视频", image: "图片", text: "文本", audio: "音频", render: "合成成片",
    concat: "合成", cast_image: "参考图", asset: "资产", prompt: "提示词",
};
/** 流水线阶段作业的中文名（后端 pipeline.jobs[].stage），队列把这些真实操作一并展示。 */
// 集级阶段标签：与段级「段 N · 视频提示词 / 视频」区分粒度，避免同名造成重复感观。
const PIPELINE_STAGE_LABEL: Record<string, string> = {
    bible: "作品圣经", plan: "分集规划",
    script: "改编拆镜", assets: "资产参考图", prompts: "整集提示词",
    video: "整集视频", render: "合成成片", review: "等待审阅",
};
/**
 * 后端 attempts_json 的投影：每次真实尝试一条（失败带 error、成功带 result）。
 * attempt 是那一轮 DB 里的重试计数；老数据/老作业没有该数组，按「未采集」处理，不臆造。
 */
type QueueAttemptRecord = { at?: string; attempt?: number; error?: string; result?: Record<string, unknown> };
function queueAttemptsOf(value: unknown): QueueAttemptRecord[] {
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is QueueAttemptRecord => Boolean(item) && typeof item === "object");
}

/** 成功记录的简短摘要：把制作稿/流水线常见结果字段翻成中文，未知字段回退成 key 列表。
 *  只做展示层翻译，不改结果真值；数组/对象不展开，避免一行塞满。 */
const ATTEMPT_RESULT_LABEL: Record<string, string> = {
    total: "共", created: "新建", images: "出图", imageFailed: "失败图",
    segments: "段", shots: "镜", prompts: "提示词", videos: "视频",
    durationMs: "耗时ms", storageKey: "产物", nodes: "节点", restoredAssets: "复用资产",
};
function attemptResultSummary(result?: Record<string, unknown>): string {
    if (!result || typeof result !== "object") return "";
    const parts: string[] = [];
    for (const [key, value] of Object.entries(result)) {
        if (parts.length >= 4) break;
        if (value === null || value === undefined) continue;
        if (typeof value === "object") continue;
        const label = ATTEMPT_RESULT_LABEL[key];
        parts.push(label ? `${label} ${String(value)}` : `${key}=${String(value)}`);
    }
    return parts.join(" · ");
}
/** 队列行状态文案（影策 drama-job.is-* 的本地对齐）。 */
const JOB_STATUS_LABEL: Record<string, string> = {
    // 影策 job-detail.tsx:22-30 JOB_STATUS_LABEL：running=生成中、rejected=提交被拒绝。
    running: "生成中", queued: "排队中", waiting: "排队中", pending: "排队中",
    succeeded: "已完成", success: "已完成", done: "已完成", completed: "已完成",
    failed: "失败", error: "失败", retry: "重试中", rejected: "提交被拒绝",
    cancelled: "已取消", canceled: "已取消", paused: "已暂停", awaiting_review: "剧本待确认",
    // 暂停取消：后端把 running 退回 queued 并写 error=paused_by_user，展示层按中文状态呈现。
    paused_by_user: "已暂停取消", canceled_by_user: "已取消", cancelled_by_user: "已取消",
    checking: "检查中", compiling: "编译中", applying: "应用中", blocked: "等待上游",
};
/** 队列行状态文案：优先中文状态表，未收录的原始码也保持原样而非隐藏真值。 */
function jobStatusText(status?: string): string {
    const key = String(status || "").toLowerCase();
    return JOB_STATUS_LABEL[key] || localizeJobText(key) || "—";
}

/** 剪映草稿目录示例（照影策 drama-export.ts:100-103）。 */
const JIANYING_ROOT_WIN = "C:\\Users\\你的用户名\\AppData\\Local\\JianyingPro\\User Data\\Projects\\com.lveditor.draft";
const JIANYING_ROOT_MAC = "/Users/你的用户名/Movies/JianyingPro/User Data/Projects/com.lveditor.draft";
function jianyingRootProblem(value: string): string {
    try {
        normalizeDraftRoot(value);
        return "";
    } catch (error) {
        return (error as Error).message;
    }
}

/** 影策 4 段阶段进度：剧本 / 段提示词 / 视频 / 成片，每段按真实产物填充 0..1。 */
const STAGE_PIPS = [
    { key: "script", label: "剧本" },
    { key: "prompts", label: "段提示词" },
    { key: "video", label: "视频" },
    { key: "render", label: "成片" },
] as const;

/**
 * 对齐影策 drama-shared.tsx:134-144 的 stepProgress：每格按「这一步的真实产物」填充，
 * 不依赖 stage 字段（历史 publishedVersion 会把 stage 顶到 video，制造「0 提示词却提示词格全绿」）。
 * 剧本=有正文；提示词=promptReady/segments；视频=videoReady/segments；成片=已完成且非过期。
 */
function stageFills(ep: StudioEpisode): number[] {
    // 手动归档 = 视为已完成：四格全绿，与状态文案一致。
    // 否则会出现「前三格绿、中间一格只有 8% 的小暗段」这种断裂视觉（归档集视频往往没出齐）。
    if (ep.archived) return [1, 1, 1, 1];
    const total = Math.max(ep.segmentCount, 0);
    const promptReady = Math.max(0, ep.promptReady ?? 0);
    const videoReady = Math.max(0, ep.videoReady ?? 0);
    const ratio = (ready: number) => total > 0 && ready > 0 ? Math.max(0.08, Math.min(1, ready / total)) : 0;
    const script = ep.hasScript ? 1 : 0;
    // 有段数但一段都没就绪时必须是 0：早先无条件 Math.max(0.08, …) 会把「提示词 0/15」画成一个小绿段，
    // 与状态文案「提示词 0/15」自相矛盾（第 4 集实测）。
    const prompts = total > 0 ? ratio(promptReady) : script ? 0.08 : 0;
    const video = total > 0 ? ratio(videoReady) : 0;
    const render = ep.episodeFinalStorageKey && !ep.finalStale ? 1 : 0;
    return [script, prompts, video, render];
}

/** 影策 drama-shared.tsx:146-160 的 StagePips：14x4(md 22x5)、gap 4、强轨道色、
 *  scaleX 250ms 过渡；填充色随 error/review/done 切 err/warn/ok。 */
function StagePips({ episode, size = "sm", tone }: { episode: StudioEpisode; size?: "sm" | "md"; tone: EpisodeTone }) {
    const fills = stageFills(episode);
    const bar = size === "md" ? "h-[5px] w-[22px] max-lg:w-3" : "h-1 w-[14px]";
    // 与列表行共用 episodeTone：失败集红条、完成集绿条，不再只认 ep.error 一个字段。
    const fillTone = tone === "failed" ? "bg-rose-500"
        : tone === "done" ? "bg-emerald-500"
            : tone === "review" || tone === "ready" ? "bg-amber-500"
                : "bg-primary";
    return (
        <span className="flex shrink-0 items-center gap-1" aria-label={`阶段进度：${STAGE_PIPS.map((s, i) => `${s.label}${Math.round(fills[i] * 100)}%`).join("，")}`}>
            {fills.map((fill, i) => (
                <span key={STAGE_PIPS[i].key} title={STAGE_PIPS[i].label} className={cn("relative overflow-hidden rounded-full bg-foreground/20", bar)}>
                    <span
                        className={cn("absolute inset-0 origin-left rounded-full transition-transform duration-[250ms] ease-out", fillTone)}
                        style={{ transform: `scaleX(${fill})` }}
                    />
                </span>
            ))}
        </span>
    );
}

function EmptyState({
    icon,
    title,
    description,
    actionLabel,
    actionIcon: ActionIcon,
    onAction,
    busy,
}: {
    icon: React.ReactNode;
    title: string;
    description: string;
    actionLabel?: string;
    actionIcon?: React.ComponentType<{ className?: string }>;
    onAction?: () => void;
    busy?: boolean;
}) {
    return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center">
            <div className="mb-5 flex size-24 items-center justify-center rounded-full border-4 border-muted">{icon}</div>
            <h3 className="text-sm font-semibold">{title}</h3>
            <p className="mt-2 max-w-sm text-xs leading-relaxed text-muted-foreground">{description}</p>
            {actionLabel && onAction ? (
                <button
                    type="button"
                    onClick={onAction}
                    disabled={busy}
                    className="mt-4 flex h-9 items-center gap-2 rounded-md bg-foreground px-4 text-xs font-medium text-background transition hover:opacity-90 disabled:opacity-60"
                >
                    {ActionIcon ? <ActionIcon className={cn("size-3.5", busy && "animate-spin")} /> : null}
                    {busy ? "处理中…" : actionLabel}
                </button>
            ) : null}
        </div>
    );
}

export default function DramaStudioPage() {
    const location = useLocation();
    const search = new URLSearchParams(location.search);
    const folderSource = isFolderWorkbench(search);
    const directory = folderSource ? search.get("dir") || "" : undefined;
    // 直接进 /folder-project 或 ?source=folder 时自动恢复最近打开的文件工程，免手输路径。
    const recent = folderSource && !directory ? recentFolderProjects()[0] : undefined;
    if (recent) return <Navigate replace to={{ pathname: location.pathname, search: `?source=folder&dir=${encodeURIComponent(recent.directory)}` }} />;
    const migrated = migrateSeriesLocation(search);
    if (migrated && !folderSource) return <Navigate replace to={{ pathname: location.pathname, search: migrated.toString(), hash: location.hash }} />;
    return <StudioProjectProvider kind={folderSource ? "folder" : "database"} directory={directory}>
        <WorkbenchCanvas key={folderSource ? "folder:" + directory : "drama-studio"} studio storageKey={folderSource ? undefined : "drama-studio"}><DramaStudioInner /></WorkbenchCanvas>
    </StudioProjectProvider>;
}

/**
 * 流水线轮询签名：3s 回包每次都是新对象，只有界面真正消费的字段变化才更新 state。
 * 刻意不含 last_tick_at / logs 等调度器每次 tick 都会变的非展示字段，否则守卫形同虚设。
 */
function pipelineStateSignature(status: DramaPipelineStatus | null | undefined): string {
    if (!status) return "";
    const pause = status.pause;
    const jobs = (status.jobs || []).map((job) => [
        job.id, job.stage, job.kind, job.status, job.attempt, job.episodeId, job.error,
        job.retryExhausted, job.retryBlockReason, job.retryVersion, job.createdAt, job.startedAt, job.finishedAt, job.durationMs,
        job.runtimeTaskId, job.waitKind, job.waitReason, job.manualRescriptId, (job.scriptProposalReview as { operationId?: string } | undefined)?.operationId, Array.isArray(job.attempts) ? job.attempts.length : 0,
    ].join("\u0001")).join("\u0002");
    // segmentJobs 必须进签名：段提示词/段视频是独立通道（后端 status 的 jobs 已剔除 segment_*，
    // 它们只出现在 segmentJobs），签名只看 jobs+jobCounts 时，段行状态变化（queued→running→succeeded）
    // 会被旧快照盖住——页脚 jobCounts 已更新、列表却停在上一帧。只取列表真正消费的字段拼签名，
    // 避免把每段 prompt/model 等大字段塞进签名导致每次轮询都视为变化。
    const segmentJobs = ((status as DramaPipelineStatus & { segmentJobs?: Array<Record<string, unknown>> }).segmentJobs || []).map((job) => [
        job.id, job.jobId, job.stopVersion, job.stage, job.kind, job.status, job.episodeId, job.error, job.waitKind, job.waitReason, job.retryExhausted, job.retryBlockReason, job.retryVersion,
        job.createdAt, job.startedAt, job.finishedAt, job.durationMs, job.runtimeTaskId, job.segmentId,
        job.canvasProjectId, job.canvasNodeId, job.canvasSegmentId,
    ].join("\u0001")).join("\u0002");
    const inbox = (status.inbox || []).map(job => [job.id, job.jobId, job.kind, job.stage, job.severity,
        job.episodeId, job.segmentId, job.runtimeTaskId, job.retryExhausted, job.retryBlockReason, job.retryVersion, job.detail, job.operationId,
    ].join("\u0001")).join("\u0002");
    return [
        status.pipelineState, status.pipeline?.status, status.pipeline?.review_mode, status.pipeline?.media_mode,
        status.pipeline?.pause_reason, status.pipeline?.revision, status.pipeline?.last_tick_at,
        (status.approvals || []).join(","), (status.releasedMedia || []).join(","), status.sampleMode,
        status.budget?.limitMicrocredits, status.budget?.spentMicrocredits, status.budget?.heldMicrocredits, status.budget?.exceeded,
        pause?.paused, pause?.reason, jobs, (status as any).jobCounts ? JSON.stringify((status as any).jobCounts) : "",
        JSON.stringify(status.episodeReadiness || {}), JSON.stringify(status.executionSummary || {}), JSON.stringify(status.episodeExecution || {}), JSON.stringify(status.activeScope || {}), status.lastProgressAt,
        segmentJobs, inbox,
    ].join("\u0003");
}

// A keyboard can reduce the visual viewport without resizing the layout viewport.
// Only switch queue layout when the short-height threshold is crossed.
function shortStudioViewport() {
    const view = window.visualViewport;
    return Math.min(window.innerHeight, view?.scale === 1 ? view.height : Infinity) <= 384;
}
function subscribeStudioViewport(read: () => void) {
    window.addEventListener("resize", read);
    window.visualViewport?.addEventListener("resize", read);
    return () => { window.removeEventListener("resize", read); window.visualViewport?.removeEventListener("resize", read); };
}
function DramaStudioInner() {
    const source = useStudioProjectSource();
    const [folderCanvas, setFolderCanvas] = useState<{ episodeId: string; focus?: string } | null>(null);
    const [folderCanvasCloseRequest, setFolderCanvasCloseRequest] = useState(0);
    const [folderOpenModal, setFolderOpenModal] = useState(false);
    const [recentFolders, setRecentFolders] = useState<RecentFolderProject[]>(() => recentFolderProjects());
    const [catalog, setCatalog] = useState<{ root: string; dataDir: string; projects: FolderCatalogEntry[] }>({ root: "", dataDir: "", projects: [] });
    const [newFolderTitle, setNewFolderTitle] = useState("");
    const loadCatalog = useCallback(async () => {
        try {
            const next = await fetchFolderCatalog();
            setCatalog({ root: next.root, dataDir: next.dataDir, projects: next.projects });
        } catch { /* local-only folder routes unavailable: keep database drama list */ }
    }, []);
    useEffect(() => { void loadCatalog(); }, [loadCatalog, source.folder.snapshot]);
    const openFolderDirectory = (dir: string) => {
        if (folderCanvas) { message.warning(t("folderProject.saveBeforeEdit")); return; }
        const clean = dir.trim();
        if (!clean) return;
        setFolderOpenModal(false);
        navigate(`/drama-studio?source=folder&dir=${encodeURIComponent(clean)}`);
    };
    const createFolderProject = async () => {
        const title = newFolderTitle.trim();
        if (!title || !catalog.root) return;
        const safeName = title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "").trim().slice(0, 64);
        if (!safeName) return;
        const dir = catalog.root + (catalog.root.includes("\\") ? "\\" : "/") + safeName;
        try {
            await openFolderApi(dir, title);
            setNewFolderTitle("");
            await loadCatalog();
            openFolderDirectory(dir);
        } catch (e) { message.error(e instanceof Error ? e.message : String(e)); }
    };
    const folderBlock = () => { if (source.kind === "folder") { message.warning("当前为文件工程：此操作仍属数据库制作台能力，请通过正式文件工程入口或命令行执行，不会写入数据库"); return true; } return false; };
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const canvasHost = useWorkbenchCanvas();
    const { message, modal } = App.useApp();
    const [query, updateQuery] = useStudioQueryNavigation();
    const folders = useCanvasStore((state) => state.folders);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const backendUrl = useBackendStore((state) => state.url);
    const folderSnapshot = source.kind === "folder" ? source.folder.snapshot : null;
    const [folderAuthoring,setFolderAuthoring]=useState<{sessionId:string;task:ReturnType<typeof folderAuthoringTask>}|null>(null);
    const openFolderAuthoring=(scope:FolderAuthoringScope)=>{
        if(!folderSnapshot||source.folder.loading||source.folder.error||source.folder.conflict)return void message.warning("请先恢复并核对当前文件工程");
        try{setFolderAuthoring({sessionId:folderSnapshot.sessionId,task:folderAuthoringTask(folderSnapshot,scope)});}
        catch(error){message.error(error instanceof Error?error.message:String(error));}
    };

    const folderQueueRead=useQuery({queryKey:["folder-studio-queue",backendUrl,folderSnapshot?.sessionId],enabled:!!folderSnapshot,
        queryFn:({signal})=>folderQueue(folderSnapshot!.sessionId,signal),refetchInterval:query=>query.state.data?.runs.some(r=>r.state==="running")||query.state.data?.tasks.some(t=>["running","queued","capturing"].includes(t.state))?2500:6000,refetchIntervalInBackground:false,retry:false});
    const folderQueueData=folderQueueRead.data??null;
    const folderQueueError=folderQueueRead.isError?String(folderQueueRead.error instanceof Error?folderQueueRead.error.message:folderQueueRead.error):"";
    const folderInbox=useMemo(()=>folderSnapshot&&folderQueueData?folderInboxItems(folderSnapshot,folderQueueData):[],[folderSnapshot,folderQueueData]);
    const folderCurrent=useMemo(()=>folderSnapshot&&folderQueueData?folderCurrentQueue(folderSnapshot,folderQueueData).rows:[],[folderSnapshot,folderQueueData]);
    const folderCounts=useMemo(()=>folderQueueCounts(folderCurrent),[folderCurrent]);
    const [folderProductionOpen,setFolderProductionOpen]=useState<{id:number;sessionId:string;episodes:string[]}|null>(null);
    const requestFolderProduction=(episodes:string[])=>{if(folderSnapshot)setFolderProductionOpen(previous=>({id:(previous?.id??0)+1,sessionId:folderSnapshot.sessionId,episodes}));};

    const dbDramaFolders = useMemo(
        () => folders.filter((folder) => folder.isDrama).slice().sort((a, b) => (Date.parse(b.updatedAt || b.createdAt) || 0) - (Date.parse(a.updatedAt || a.createdAt) || 0)),
        [folders],
    );
    const dramaFolders = useMemo(
        () => source.kind === "folder"
            ? (folderSnapshot ? [{ id: folderSnapshot.project.id, name: folderSnapshot.project.title, isDrama: true, updatedAt: new Date().toISOString(), createdAt: new Date().toISOString() }] as typeof folders : [])
            : dbDramaFolders,
        [source.kind, folderSnapshot, dbDramaFolders],
    );
    const projectOptions = useMemo(() => {
        // 数据库剧目与文件工程始终同列：切到文件工程后不能把数据库剧目藏掉，否则无法一键切回。
        const db = dbDramaFolders.map(folder => ({ value: folder.id, label: folder.name }));
        const catalogOptions = catalog.projects.map(row => ({ value: `folder:${row.directory}`, label: `${row.title}（文件工程）` }));
        const recentOnly = recentFolders.filter(row => !catalog.projects.some(p => p.directory === row.directory));
        return [...db, ...catalogOptions, ...recentOnly.map(row => ({ value: `folder:${row.directory}`, label: `${row.title}（文件工程 · 外部目录）` }))];
    }, [dbDramaFolders, recentFolders, catalog.projects, source.kind, source.folder.directory, source.folder.snapshot]);

    // dramaId 来自 URL；没有则默认取最近更新的剧目并写回 URL。
    const urlDramaId = query.get("dramaId");
    const dramaId = urlDramaId && dramaFolders.some((f) => f.id === urlDramaId)
        ? urlDramaId
        : dramaFolders[0]?.id || null;
    const currentFolder = dramaFolders.find((f) => f.id === dramaId);
    useProjectStyleAnchor(currentFolder, message.error);
    useEffect(() => {
        if (!dramaId || dramaId !== urlDramaId) return;
        const handoff = takePlanningHandoff(dramaId);
        if (!handoff) return;
        const result = launchPlanningDirector(handoff);
        if (result === "offline") message.warning("导演未连接，可在连接后从本集工具打开导演讨论");
        if (result === "busy") message.info("导演正在处理上一件事，请稍后从本集工具打开导演讨论");
    }, [dramaId, urlDramaId, message]);

    // 全自动流水线状态（影策服务端自动编排的本地等价物），运行时每 3s 轮询。
    // 提前到 useStudioData 之前声明：数据 hook 需要「流水线是否在跑」来决定是否轮询制作稿/成片。
    const pipelineOwner = JSON.stringify([backendUrl, dramaId]);
    const retryOwnerRef = useRef(pipelineOwner);
    retryOwnerRef.current = pipelineOwner;
    const activePipelineOwner = useRef(pipelineOwner);
    activePipelineOwner.current = pipelineOwner;
    const [pipelineSnapshot, setPipelineSnapshot] = useState<{ owner: string; value: DramaPipelineStatus | null } | null>(null);
    const [pipelineReadErrorOwner, setPipelineReadErrorOwner] = useState<string | null>(null);
    const pipelineReadFailed = pipelineReadErrorOwner === pipelineOwner;
    const pipeline = !pipelineReadFailed && pipelineSnapshot?.owner === pipelineOwner ? pipelineSnapshot.value : null;
    const pipelineState = pipeline?.pipelineState ?? pipeline?.pipeline?.status;
    const paused = pipelineState === "paused" || pipeline?.pause?.paused === true;
    const [lastRequest, setRequest] = useState<(PipelineRequest & { owner: string }) | null>(null);
    const pipelineRequest = lastRequest?.owner === pipelineOwner ? lastRequest : undefined;
    const pipelineBusy = pipelineRequest?.state === "submitting";
    useEffect(() => { setRequest(null); }, [pipelineOwner]);
    const pipelineReadVersion = useRef(0);
    const pipelineSubmitInFlight = useRef<string | null>(null);
    // 各操作的异步回读都使用本次发起时的 owner，旧剧目的迟到响应不能覆盖当前快照。
    const setPipeline = useCallback((update: SetStateAction<DramaPipelineStatus | null>) => {
        if (activePipelineOwner.current !== pipelineOwner) return;
        setPipelineReadErrorOwner(null);
        setPipelineSnapshot((previous) => {
            if (activePipelineOwner.current !== pipelineOwner) return previous;
            const priorValue = previous?.owner === pipelineOwner ? previous.value : null;
            const value = typeof update === "function" ? update(priorValue) : update;
            return previous?.owner === pipelineOwner && value === priorValue ? previous : { owner: pipelineOwner, value };
        });
    }, [pipelineOwner]);
    /** 运行期轮询信号：流水线运行中，或确有 running 作业（暂停残留的 queued 不计，避免空闲空转）。 */
    const pipelinePollActive = pipelineState === "running"
        || (pipeline?.jobs || []).some((job) => String(job.status).toLowerCase() === "running")
        || ((pipeline as unknown as { segmentJobs?: Array<Record<string, unknown>> })?.segmentJobs || []).some((job) => String(job.status).toLowerCase() === "running");
    /** 流水线自身轮询的忙判据（含 queued）：有活动才 3s 快轮询，空闲退到 15s，避免空闲时每 3s 打满后端。 */
    const pipelinePollBusy = pipelineState === "running"
        || (pipeline?.jobs || []).some((job) => {
            const s = String(job.status || "").toLowerCase();
            return s === "running" || s === "queued";
        })
        // 段级忙碌（段提示词直写/段视频）只在 segmentJobs 里，后端 jobs 已剔除 segment_*：
        // 不看它时直写期间轮询退到 15s 且制作稿查询不跟随，底部列表长时间停在提交前快照。
        || ((pipeline as unknown as { segmentJobs?: Array<Record<string, unknown>> })?.segmentJobs || []).some((job) => {
            const s = String(job.status || "").toLowerCase();
            return s === "running" || s === "queued";
        });

    const data = useStudioData(dramaId, query.get("episodeId"), { pollActive: pipelinePollActive, segmentJobs: pipeline?.segmentJobs });
    // 参考图绑定里常有空的 name（历史数据只存 <Picture N>）：把资产真名整理成表，传给段弹窗做兜底。
    const detailAssetNames = useMemo(() => {
        const out: Record<string, string> = {};
        for (const asset of data.assets || []) {
            const key = String(asset.id || "");
            const name = String(asset.title || "");
            if (!name) continue;
            if (key) out[key] = name;
            // 段参考图绑定优先带 sourceNodeId（shared 资产节点 id），一并登记成兜底键。
            const nodeId = String(asset.sourceNodeId || "");
            if (nodeId) out[nodeId] = name;
        }
        return out;
    }, [data.assets]);
    const {
        episodes, rawEpisodes, assets, stage, stageReport, production, batches, counts, queue,
        inbox: databaseInbox, clipMedia, ambiguousClipTargets, clipFailureByTarget, clipTaskIndex, currentSegmentJobs, prodByEpisodeId,
        sourceChapterTruth, firstSampleReady,
        loading, detailLoading, episodeListLoading, inboxLoading, inboxUnavailable, connected, refreshAll, addEpisode, batchCreateEpisodes, insertEpisode, removeEpisode, adaptEpisode, extractEpisodeAssets, writeSegmentPrompt, renameEpisode,
    } = data;

    const hookInbox=source.kind==="folder"?folderInbox:databaseInbox;

    // 强一致分集游标：plan_done=true 后设置页的分集方式/结果一律锁写。
    const [planningState, setPlanningState] = useState<{ planDone: boolean; planCursor: number; lastChapterIndex: number }>({ planDone: false, planCursor: 0, lastChapterIndex: 0 });
    // 分集游标只控制编辑门禁，不代表调度中。
    useEffect(() => { setPlanningState({ planDone: false, planCursor: 0, lastChapterIndex: 0 }); }, [pipelineOwner]);
    useEffect(() => {
        if (!dramaId || source.kind === "folder") return;
        let cancelled = false;
        void fetchDramaPlanningState(dramaId).then((res) => {
            if (!cancelled) {
                setPlanningState({
                    planDone: Boolean(res.planDone), planCursor: Number(res.planCursor || 0), lastChapterIndex: Number(res.lastChapterIndex || 0),
                });
            }
        }).catch(() => { /* 规划失败不能当作作业执行中 */ });
        return () => { cancelled = true; };
    }, [pipelineOwner, dramaId, episodes.length, source.kind]);

    const { t } = useTranslation();
    const [controlsOpen, setControlsOpen] = useState(false);
    const [progressDetailsOpen, setProgressDetailsOpen] = useState(false);
    // 窄屏选集只切换视图，详情仍挂载；不改路由、剧本草稿或浏览器返回栈。
    const [episodeRailOpen, setEpisodeRailOpen] = useState(false);
    const sharedAssetCanvasId = currentFolder?.sharedAssetCanvasId || null;
    const directorAsset = useMemo(() => studioDirectorAsset(query, dramaId, rawEpisodes, production, sharedAssetCanvasId),
        [query, dramaId, rawEpisodes, production, sharedAssetCanvasId]);
    const requestedTab = query.get("studioTab");
    const topTab: TopTab = directorAsset ? "项目资产" : query.has("target") ? "制作"
        : requestedTab === "assets" ? "项目资产" : requestedTab === "settings" ? "设置" : requestedTab === "inbox" ? "待处理" : "制作";
    const setTopTab = (tab: TopTab, section?: string) => {
        updateQuery(latest => {
            const params = studioNavigationParams(latest);
            if (tab === "制作") params.delete("studioTab");
            else params.set("studioTab", tab === "设置" ? "settings" : tab === "项目资产" ? "assets" : "inbox");
            if (section) params.set("studioSection", section); else params.delete("studioSection");
            return params;
        });
    };
    const [inboxSegmentFocus, setInboxSegmentFocus] = useState<InboxSegmentFocus | null>(null);
    const inboxNavigationRef = useRef(0);
    const inboxLocation = query.get("episodeId");
    useEffect(() => { inboxNavigationRef.current += 1; }, [pipelineOwner, inboxLocation, topTab]);
    const [assetsInitialSub, setAssetsInitialSub] = useState<"library" | "audit" | "versions" | undefined>(undefined);
    const [assetsInitialKind, setAssetsInitialKind] = useState<"角色" | "道具" | "场景" | undefined>(undefined);
    const inspectInboxTask = async (item: StudioInboxItem) => {
        if (!dramaId || !item.runtimeTaskId) return;
        try {
            const { task } = await fetchBackendTaskReceipt(item.runtimeTaskId);
            if (retryOwnerRef.current !== pipelineOwner) return;
            if (!task || !matchesStudioOriginalTask(task, item, dramaId)) {
                return void message.warning("未能核对原任务的归属或状态，没有重新提交");
            }
            const { state, reason } = describeStudioOriginalTask(task, item);
            const statusMessage = {
                unknown: "原任务状态尚不能确认，未重新提交。连接恢复后请再次检查。",
                succeeded: "原任务已完成，请先核对本段已有结果。",
                recover_media: "原任务已有媒体待保存。请在本段任务里恢复结果，不要再生成。",
                ended: "原任务已结束。请先核对本段的当前提示词、参考图和已有结果，再决定是否发起新任务。",
                active: "原任务仍在队列中或未结束，不能重复提交。",
            }[state];
            modal.info({
                title: "原任务状态",
                content: <div className="space-y-1">
                    <p>{statusMessage}</p>
                    {reason ? <p className="break-words text-muted-foreground">{reason}</p> : null}
                </div>,
            });
        } catch {
            message.warning("暂时读不到原任务，没有重新提交");
        }
    };

    /** 按集核查「打开资产设定」：资产库要选中的真实资产记录（ID+名称+分类）。 */
    const [assetsFocus, setAssetsFocus] = useState<{ assetId: string; name: string; kind: string } | null>(null);
    const [bannerBusy, setBannerBusy] = useState<"release" | "approve" | null>(null);
    const [splitOpen, setSplitOpen] = useState(false);
    /** 版本记录与对比弹窗：真版本对比，入口在工具菜单；数据全部来自 version-compare API。 */
    const [versionCompareOpen, setVersionCompareOpen] = useState(false);
    const [filter, setFilter] = useState<EpisodeFilter>("全部");
    const [chapterPickerOpen, setChapterPickerOpen] = useState(false);
    const urlWorkspace = query.get("workspace");
    // 主导航和工具菜单共用同一组可深链的工作区。
    const ALL_WORKSPACES: DirectorWorkspace[] = ["story", "shots", "clips", "overview", "assets", "continuity", "production", "advanced"];
    const workspace = (ALL_WORKSPACES.includes(urlWorkspace as DirectorWorkspace) ? urlWorkspace : "story") as DirectorWorkspace;
    const activeStudioTab = WORKSPACE_TABS.find(tab => tab.key === workspace || tab.key === WORKSPACE_PARENT[workspace])?.key ?? "story";
    const detailTab: DetailTab = activeStudioTab === "continuity" ? "shots" : activeStudioTab;
    const segmentFilter = workspace === "shots" && query.get("studioFilter") === "outdated" ? "outdated" : "all";
    const setSegmentFilter = (next: "outdated" | "all") => updateQuery(latest => {
        const params = new URLSearchParams(latest);
        if (next === "outdated") params.set("studioFilter", next);
        else params.delete("studioFilter");
        return params;
    });
    const [search, setSearch] = useState("");
    // 影策 episode-rail.tsx:78：搜索防抖，输入时列表不卡顿（React 内置 useDeferredValue，纯 UI）。
    const deferredSearch = useDeferredValue(search);
    // 影策 episode-rail.tsx:78：列表滚动容器，供 useVirtualizer 与切集 scrollToIndex 使用。
    const episodeListRef = useRef<HTMLDivElement>(null);
    // 影策 episode-rail.tsx:77,93：矩阵/列表视图偏好用 localStorage 记忆（纯 UI，不碰业务数据）。
    const episodeViewKey = "drama-studio:episode-view";
    const [view, setView] = useState<"list" | "grid">(() => {
        try { return localStorage.getItem(episodeViewKey) === "grid" ? "grid" : "list"; } catch { return "list"; }
    });
    const setViewPersist = (next: "list" | "grid") => {
        setView(next);
        try { localStorage.setItem(episodeViewKey, next); } catch { /* 隐私模式忽略 */ }
    };
    /** 自动暂停的真实原因来自后端 status.pause.reason；缺省才用横幅默认文案。 */
    const backendPauseReason = String(pipeline?.pause?.reason || pipeline?.pipeline?.pause_reason || "");
    /** 后端 pause_reason 是稳定码（manual / budget_exceeded:spent/limit），界面显示为可操作文案。 */
    const pauseReasonLabel = (reason: string) => reason === "manual" || reason === ""
        ? ""
        : reason.startsWith("budget_exceeded:")
            ? `预算已耗尽（${reason.slice("budget_exceeded:".length).replace("/", " / ")} 微积分）；请在设置中提高预算后继续制作。`
            : reason;
    const pauseExplanation = pauseReasonLabel(backendPauseReason) || t("studioLayout.pauseExplanation");
    const [queueOpen, setQueueOpen] = useState(false);
    const shortQueue = useSyncExternalStore(subscribeStudioViewport, shortStudioViewport, () => false);
    const [queueFocusEpisode, setQueueFocusEpisode] = useState<string | null>(null);
    const [queueFilter, setQueueFilter] = useState<"all" | "active" | "failed">("all");
    type QueueJob = {
        id: string; title: string; error: string; prompt?: string; status: string; episodeId?: string; kind?: string;
        createdAt?: string; startedAt?: string; finishedAt?: string; durationMs?: number;
        runtimeTaskId?: string; waitKind?: string; waitReason?: string; stage?: string; attempt?: number;
        jobId?: string; stopVersion?: string;
        logOnly?: boolean; aggregateFailure?: boolean; historicalSegmentJob?: boolean;
        batchTargetIds?: readonly string[];
        batchSubmitted?: readonly { id: string; taskId: string; status?: string }[];
        rawAttempts?: unknown;
        /** 段级行：来自该段最近一条 generation_logs，详情弹窗按影策样式展示模型与提示词。 */
        model?: string;
        workflow?: string;
        segmentId?: string;
        titleTargetId?: string;
        isSegment?: boolean;
        segmentTitle?: string;
        attempts?: QueueAttemptRecord[];
        inputs?: Array<Record<string, unknown>> | null;
        outputs?: Array<Record<string, unknown>> | null;
        inputCounts?: Record<string, unknown> | null;
        generationLogId?: string | null;
        scriptExecution?: { phase: string; operationId?: string; model?: string; modelConfirmed?: boolean; taskId?: string };
    };
    const [queueDetail, setQueueDetail] = useState<(QueueJob & { segmentUnavailable?: boolean }) | null>(null);
    useEffect(() => { setQueueDetail(null); }, [pipelineOwner]);
    const [queueLogResult, setQueueLogResult] = useState<{ key: string; logs: BackendGenerationLog[]; error?: string } | null>(null);
    const queueLogKey = queueDetail ? JSON.stringify([queueDetail.id, queueDetail.generationLogId, queueDetail.scriptExecution?.taskId || queueDetail.runtimeTaskId]) : "";
    const queueAttempts = queueLogResult?.key === queueLogKey ? queueLogResult.logs : null;
    const queueLogError = queueLogResult?.key === queueLogKey ? queueLogResult.error : undefined;
    // 队列行只来自流水线作业（影策 DramaJob）：generation_logs 是单次模型请求，
    // 在作业详情里按 runtimeTaskId 查看，不单独占一行（影策队列没有这种行）。
    /** 影策 job-detail.tsx:105-128 的 facts：只取该作业自己的真实字段，缺失显示「—」。 */
    const queueFacts = useMemo(() => {
        // 后端已给每个 job 补 createdAt/startedAt/finishedAt/durationMs：facts 只用作业自身字段，
        // 不再跨整集日志聚合（之前把整集 44 条日志的跨度当成本作业用时）。
        const started = String(queueDetail?.startedAt || "");
        const ended = String(queueDetail?.finishedAt || "");
        const joined = String(queueDetail?.createdAt || started || "");
        const elapsed = typeof queueDetail?.durationMs === "number"
            ? formatJobDuration(queueDetail.durationMs)
            : formatJobElapsed(started, ended);
        // 尝试次数=本轮计数（后端 attempt）。attempts_json 是跨轮次累积的历史，里面的「第N次」
        // 属于各自那一轮，不能拿来当本轮尝试数；详情下方会说明两套计数的关系。
        const attempts = typeof queueDetail?.attempt === "number"
            ? queueDetail.attempt
            : null;
        return { joined, started, ended, elapsed, attempts };
    }, [queueDetail?.startedAt, queueDetail?.finishedAt, queueDetail?.createdAt, queueDetail?.durationMs, queueDetail?.attempt]);
    /** 「尝试记录」展示顺序：后端数组最旧在前（slice(-20) 保留最近 20 条），这里按时间倒序。 */
    const queueDetailAttempts = useMemo(() => (queueDetail?.attempts || []).slice().reverse(), [queueDetail]);
    // 影策 AttemptCard 的参数与结果都取「这一次提交的 task」：本地对应按 runtimeTaskId 命中的生成日志。
    // 段行已由后端按父任务精确下发 generationLogId 时直接认领该条日志（子任务日志 runtimeTaskId 是子任务 id，
    // 不是父任务 id，按父 id 过滤会整段落空、输入/产物全消失）。
    const queueDetailLog = useMemo(() => {
        if (!queueAttempts?.length) return undefined;
        if (queueDetail?.scriptExecution && !queueDetail.scriptExecution.taskId) return undefined;
        return pickQueueDetailLog(queueAttempts, {
            runtimeTaskId: queueDetail?.scriptExecution ? String(queueDetail.scriptExecution.taskId || "") : String(queueDetail?.runtimeTaskId || ""),
            logId: queueDetail?.generationLogId || undefined,
            jobStatus: String(queueDetail?.status || ""),
        });
    }, [queueAttempts, queueDetail?.generationLogId, queueDetail?.segmentId, queueDetail?.status, queueDetail?.runtimeTaskId, queueDetail?.scriptExecution]);
    const scriptExecution = queueDetail?.scriptExecution;
    const detailRuntimeId = scriptExecution ? String(scriptExecution.taskId || "") : String(queueDetail?.runtimeTaskId || "");
    const [detailReceipt, setDetailReceipt] = useState<{ id: string; model: string; prompt: string; status: string; error?: string | null } | null>(null);
    useEffect(() => {
        setDetailReceipt(null);
        if (!detailRuntimeId) return;
        const controller = new AbortController();
        void fetchBackendTaskReceipt(detailRuntimeId, controller.signal).then(({ task }) => {
            if (controller.signal.aborted || task?.id !== detailRuntimeId) return;
            setDetailReceipt({ id: task.id, status: task.status, error: task.error, model: String(task.model || task.input?.model || ""), prompt: typeof task.input?.prompt === "string" ? task.input.prompt : "" });
        }).catch(() => {});
        return () => controller.abort();
    }, [detailRuntimeId, queueDetail?.isSegment, queueDetail?.status]);
    const exactReceipt = detailReceipt?.id === detailRuntimeId ? detailReceipt : null;
    const queueDetailModel = scriptExecution
        ? String(exactReceipt?.model || scriptExecution.model || (scriptExecution.phase === "authored" ? "人工分镜（无需模型）" : ["running", "queued"].includes(queueDetail?.status || "") ? "正在解析模型" : "未记录"))
        : String(queueDetail?.model || queueDetailLog?.model || exactReceipt?.model || queueDetailLog?.workflow || "");
    /** 弹窗实际展示的提示词：段行自带 prompt 优先；没有时回退到认领日志的 prompt。 */
    const queueDetailPrompt = String(queueDetail?.prompt || (scriptExecution && !detailRuntimeId ? "" : queueDetailLog?.prompt || exactReceipt?.prompt || ""));
    /** 任务标识：作业自身的 runtimeTaskId；段行没有时回退到认领日志的 runtimeTaskId（可复制核查）。 */
    const queueDetailTaskId = String(detailRuntimeId || scriptExecution?.operationId || (!scriptExecution ? queueDetailLog?.runtimeTaskId : "") || queueDetail?.jobId || "");
    const queueDetailIdLabel = detailRuntimeId || (!scriptExecution && queueDetailLog?.runtimeTaskId) ? "任务标识" : scriptExecution?.operationId ? "分场请求标识" : "作业标识";
    /** 工作流：段行自带 workflow 优先；没有时回退到认领日志的 workflow（与模型同为日志真值）。 */
    const queueDetailWorkflow = String(queueDetail?.workflow || queueDetailLog?.workflow || "");
    const queueDetailParams = useMemo<Array<[string, string]>>(() => {
        const params = (queueDetailLog?.params || {}) as Record<string, unknown>;
        const counts = (queueDetailLog?.inputCounts || {}) as Record<string, number>;
        // 真实日志把参数放在 submission / generationSettings 嵌套对象里（实测 params 键只有这两个），
        // 平铺一层再取，否则尺寸/时长/清晰度永远取不到。
        const flat: Record<string, unknown> = { ...params };
        for (const key of ["submission", "generationSettings", "settings"]) {
            const nested = params[key];
            if (nested && typeof nested === "object" && !Array.isArray(nested)) Object.assign(flat, nested as Record<string, unknown>);
        }
        const pick = (label: string, ...keys: string[]): [string, string] | null => {
            for (const key of keys) {
                const value = flat[key];
                if (value !== undefined && value !== null && String(value).trim() !== "") return [label, String(value)];
            }
            return null;
        };
        // 模型/任务类型已在上方独立格展示，这里只列该任务类型自己的参数，避免同一项出现两次。
        const rows: Array<[string, string]> = [];
        // 不同任务类型的参数本来就不同（视频看时长/清晰度，生图看尺寸/张数），有才列。
        const requested = params.requestedVideoSize as { width?: unknown; height?: unknown } | undefined;
        const isVideo = queueDetailLog?.platform === "selected-video-model" || queueDetailLog?.platform === "canvas-video";
        const sizeLabel = requested ? "已提交尺寸" : isVideo ? "历史记录尺寸" : "尺寸";
        for (const item of [
            pick(sizeLabel, "size", "resolution", "videoResolution"),
            pick("时长", "videoSeconds", "duration", "seconds"),
            pick("清晰度", "vquality", "quality"),
            pick("张数", "count", "n"),
            pick("同步声音", "videoGenerateAudio"),
        ]) if (item) rows.push(item);
        const firstPass = params.firstPassVideoSizeEstimate as { width?: unknown; height?: unknown } | undefined;
        if (typeof firstPass?.width === "number" && typeof firstPass.height === "number" && firstPass.width > 0 && firstPass.height > 0)
            rows.push(["首轮尺寸估算", `${firstPass.width} × ${firstPass.height}`]);
        const refs = Number(counts.references ?? counts.images ?? 0);
        if (refs > 0) rows.push(["参考图", `${refs} 张`]);
        const mode = String(flat.mode || flat.taskMode || "");
        if (mode) rows.push(["模式", mode]);
        const width = Number(flat.width), height = Number(flat.height);
        if (!rows.some(([label]) => label === sizeLabel) && Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
            rows.push([sizeLabel, `${width}×${height}`]);
        }
        const executor = String(flat.executor || "");
        if (executor) rows.push(["执行器", executor]);
        return rows;
    }, [queueDetailLog, queueDetail?.model]);
    const queueDetailResults = useMemo<Array<{ type: string; url: string; storageKey: string; mimeType: string }>>(() => {
        const fromLog = (queueDetailLog?.outputs || []) as Array<Record<string, unknown>>;
        const source = fromLog.length ? fromLog : (Array.isArray(queueDetail?.outputs) ? queueDetail.outputs : []);
        return source.map(item => {
            const sk = String(item.storageKey || "");
            const rawUrl = String(item.url || "");
            const url = sk ? backendMediaUrl(sk) : (/^(https?:\/\/|\/)/.test(rawUrl) ? rawUrl : "");
            const mime = String(item.mimeType || "");
            const type = String(item.type || (mime.startsWith("video/") ? "video" : mime.startsWith("image/") ? "image" : sk.startsWith("video:") ? "video" : ""));
            return { type, url, storageKey: sk, mimeType: mime };
        }).filter(item => item.url || item.storageKey);
    }, [queueDetailLog, queueDetail?.outputs]);
    /** 输入区：段行自带 inputs（后端按父任务精确日志瘦身下发）优先，其次认领日志 references。
     *  类型判定走 normalizeQueueDetailInputs（type/mediaType/storageKey 前缀兜底）：
     *  旧日志次角色项缺 mimeType/url、尾帧项 role=motion_reference 且缺 mimeType，
     *  只看 mimeType.startsWith("image/")||role==="image" 会把真图误判成无图占位。 */
    const queueDetailInputs = useMemo<QueueDetailInput[]>(() => {
        const fromRow = Array.isArray(queueDetail?.inputs) ? queueDetail.inputs : null;
        const source = fromRow && fromRow.length ? fromRow : (Array.isArray(queueDetailLog?.references) ? (queueDetailLog!.references as Array<Record<string, unknown>>) : []);
        return normalizeQueueDetailInputs(source, backendMediaUrl);
    }, [queueDetail?.inputs, queueDetailLog]);
    const exactEngineError = queueDetailLog?.status === "failed" ? queueDetailLog.error : exactReceipt?.status === "failed" ? exactReceipt.error : undefined;
    const queueDetailError = studioQueueWaitKind(queueDetail || {}) ? "" : queueDetailCurrentError({
        status: queueDetail?.status, error: queueDetail?.error, exactLogError: exactEngineError,
    });
    // A scheduler's summary may be truncated or generic; show the original
    // exact receipt too, but never duplicate identical error text.
    const engineErrorDetail = queueDetailError && exactEngineError && !queueDetailError.includes(exactEngineError) ? exactEngineError : "";
    // #2 剪映草稿预检弹窗：真预检 API 的三分类清单（可用 / 缺失 / 旧版本是可用子集）。
    const [jianyingOpen, setJianyingOpen] = useState(false);
    const [jianyingRoot, setJianyingRoot] = useState(() => {
        try { return localStorage.getItem("drama-studio:jianying-root") || JIANYING_ROOT_WIN; } catch { return JIANYING_ROOT_WIN; }
    });
    const [jianyingCaptions, setJianyingCaptions] = useState(true);
    const [jianyingExtras,setJianyingExtras]=useState({includeStoryboard:false,includeReviewReport:false,includeFinalPreview:false});
    const [jianyingHistoryVersion,setJianyingHistoryVersion]=useState(0);
    const [jianyingPreview, setJianyingPreview] = useState<DramaJianyingDraftPreview | null>(null);
    const [jianyingLoading, setJianyingLoading] = useState(false);
    const jianyingRequestId = useRef(0);
    // 影策 asset-transfer.tsx:446：预检失败内联持久错误（role=alert），关掉 toast 也不丢。
    const [jianyingError, setJianyingError] = useState("");
    const [jianyingRequested, setJianyingRequested] = useState(false);
    // 一键导入（服务端直写本机剪映草稿目录 + 登记草稿列表）的结果；null 表示本轮预检后还没导入成功。
    const [jianyingImported, setJianyingImported] = useState<JianyingLocalImportResult | null>(null);
    const [jianyingSkipMissing, setJianyingSkipMissing] = useState(false);
    const [jianyingSkipStale, setJianyingSkipStale] = useState(false);
    // #5 一键打包全部资产：多选剧集 + 媒体/提示词选项。
    const [packModalOpen, setPackModalOpen] = useState(false);
    const [packPicked, setPackPicked] = useState<Set<string> | null>(null);
    const [packMedia, setPackMedia] = useState(true);
    const [packPrompts, setPackPrompts] = useState(true);
    // #6 导入资产包：先预览 plan 再确认写入。
    const [importModalOpen, setImportModalOpen] = useState(false);
    const [importPack, setImportPack] = useState<DirectorPack | null>(null);
    const folderImportTarget = useRef<{ sessionId:string; episodeId:string; expectedHash:string } | null>(null);
    const [importFileName, setImportFileName] = useState("");
    const [importRefs, setImportRefs] = useState(true);
    const [importPrompts, setImportPrompts] = useState(true);
    // 详情弹窗的任务是否活跃收敛成基础类型，避免 episodes 数组身份变化重启轮询。
    // 影策 job-detail.tsx:72 refetchInterval: running/queued ? 3000 : false。
    const queueDetailRuntimeTaskId = detailRuntimeId;
    const queueDetailActive = ["running", "queued", "waiting", "pending", "checking", "compiling", "applying"]
        .includes(String(queueDetail?.status || "").toLowerCase());
    useEffect(() => {
        if (!queueDetail) { setQueueLogResult(null); return; }
        // 影策作业详情只列「这个任务自己的重试历史」。本地流水线阶段作业没有 runtimeTaskId，
        // 拿不到作业级日志时宁可不列，也不把本集其它任务的历史日志混进来当成本作业的重试记录。
        // 无精确任务或日志 ID 时不认领本段其他尝试的日志。
        if (!queueDetailRuntimeTaskId && !queueDetail.generationLogId) {
            setQueueLogResult(null);
            return;
        }
        let alive = true;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let active = queueDetailActive;
        const controller = new AbortController();
        // 弹窗开着且任务含 running/queued 时每 3 秒真拉一次 generation logs，全部终态即停。
        const load = () => {
            // 详情弹窗必须读全量日志：summary=true 会把 params 清成 {}（server.ts:1949-1953），
            // 「请求参数」表取自这里真实返回的 params，不用 summary 的假空值充数。
            // 父任务精确日志（generationLogId）是子任务日志，按精确 ID 单条读取。
            const exactLogId = String(queueDetail?.generationLogId || "");
            const request = exactLogId
                ? fetchBackendGenerationLog(exactLogId, controller.signal).then(r => ({ logs: r.log ? [r.log] : [] }))
                : fetchBackendGenerationLogs({ runtimeTaskId: queueDetailRuntimeTaskId, limit: 50 }, controller.signal);
            void request
                .then((r) => {
                    if (!alive) return;
                    // 后端过滤之外再精确过滤一次：有 taskId 先认领精确日志（父任务下发的 generationLogId），
                    // 否则只留 runtimeTaskId 精确命中，不按段号猜测。
                    const scopedLogs = (r.logs || []).filter(l => exactLogId
                        ? l.id === exactLogId : l.runtimeTaskId === queueDetailRuntimeTaskId);
                    setQueueLogResult({ key: queueLogKey, logs: scopedLogs });
                    // 父作业未终态时，即使子日志已结束也继续等待归档/回写。
                    active = queueDetailActive || scopedLogs.some(l => l.status === "running" || l.status === "queued");
                    if (active) timer = setTimeout(load, 3000);
                })
                .catch(error => {
                    if (!alive) return;
                    setQueueLogResult({ key: queueLogKey, logs: [], error: error instanceof Error ? error.message : String(error) });
                    if (active) timer = setTimeout(load, 3000);
                });
        };
        load();
        return () => { alive = false; controller.abort(); if (timer) clearTimeout(timer); };
    }, [queueLogKey, queueDetailRuntimeTaskId, queueDetailActive]);
    /** #6 真实导入计划：全部数量从已解包的 DirectorPack 内容算出，不编造接口或数字。 */
    const importPlan = useMemo(() => {
        if (!importPack) return null;
        const segments = importPack.timeline?.segments || [];
        const imageCount = importPack.groups.reduce((sum, g) => sum + (g.images?.length || 0), 0);
        const withPrompt = segments.filter((s) => Boolean(String((s as { prompt?: unknown }).prompt || "").trim())).length;
        return {
            title: String((importPack.pack as Record<string, unknown>).title || importFileName || "未命名资产包"),
            segmentCount: segments.length,
            imageCount,
            withPrompt,
            skipped: segments.length - withPrompt,
        };
    }, [importPack, importFileName]);
    /** #5 可打包剧集：与影策一致，只列真实拆出分镜（shotCount>0）的集。 */
    const packSelectable = useMemo(() => episodes.filter((ep) => ep.shotCount > 0), [episodes]);
    const packSelected = packPicked ?? new Set(packSelectable.map((ep) => ep.id));
    const packChosen = packSelectable.filter((ep) => packSelected.has(ep.id));
    /** #2 剪映预检清单：直接用后端真预检逐段结论，不再用 readiness status/notice 近似。 */
    const jianyingSegments = useMemo(() => (jianyingPreview?.segments || []).map((s) => ({
        index: s.index + 1,
        title: s.title,
        included: s.included,
        stale: s.stale,
        reason: s.reason || "",
        durationMs: s.durationMs,
        durationEstimated: s.durationEstimated,
    })), [jianyingPreview]);
    const jianyingReady = jianyingPreview?.availableSegments ?? 0;
    const jianyingMissing = jianyingPreview?.missingSegments ?? 0;
    const jianyingStale = jianyingPreview?.staleSegments ?? 0;
    const [studioSettings, setStudioSettings] = useState<StudioProductionSettings>(() => loadStudioSettings(dramaId));
    const updateVoiceProfiles = (update: (profiles: StudioVoiceProfile[]) => StudioVoiceProfile[]) => {
        if (!dramaId) throw new Error("Missing drama");
        const voiceProfiles = saveStudioVoiceProfiles(dramaId, update);
        setStudioSettings(previous => ({ ...previous, voiceProfiles }));
    };
    const globalVideoModel = useConfigStore((state) => state.config.videoModel);
    const [savingSettings, setSavingSettings] = useState(false);
    const [busy, setBusy] = useState<string | null>(null);
    /** 剪映 ZIP 导出（"export"）与一键导入（"import"）共用的忙碌闸门：任一进行中都不允许重复点击。 */
    const jianyingBusy = busy === "export" || busy === "import";
    const bulkRetryInFlight = useRef(false);
    const retryConfirmOpen = useRef(false);
    // 段卡「生成」防重入：segments/generate 串行 resolve+预检要数秒到十余秒，按钮原先无忙碌态，
    // 连点会并发发 N 个请求、回执一起弹 N 次 toast+refreshAll。用 ref 同步去重（同一渲染周期内
    // 连点靠 state 拦不住）+ state 驱动按钮 disabled/「提交中…」。
    const generatingSegmentRef = useRef<Set<string>>(new Set());
    const [generatingSegmentIds, setGeneratingSegmentIds] = useState<ReadonlySet<string>>(() => new Set<string>());
    // 重新改编按集独立（影策每集一个 rescript.isPending）：改编 A 集不占住 B 集的改编按钮，
    // 也不把全局 busy 置真影响其它页签操作。按钮各自显示「改编中…」loading。
    const [rescriptingIds, setRescriptingIds] = useState<ReadonlySet<string>>(() => new Set<string>());
    const rescriptInFlight = useRef(new Set<string>());
    const markRescripting = (id: string, on: boolean) => setRescriptingIds((prev) => updateRescriptingIds(prev, id, on));
    // 成片合成同样按集独立（影策 composeFinal.isPending）：合成 A 集不把 B 集的合成按钮改成「合成中…」，
    // 也不占住改编/段生成等其它操作。
    const [composingIds, setComposingIds] = useState<ReadonlySet<string>>(() => new Set<string>());
    const markComposing = (id: string, on: boolean) => setComposingIds((prev) => updateRescriptingIds(prev, id, on));
    // 集标题内联编辑（对齐影策 detail.tsx：回车保存 / Esc 取消 / 失焦保存）
    const [renaming, setRenaming] = useState(false);

    // 建集/插集原文弹窗（对齐影策 AddEpisodeModal：标题 + 素材类型 + 原文 + 文件导入）。
    const [episodeDraft, setEpisodeDraft] = useState<EpisodeDraft | null>(null);
    const [episodeTitle, setEpisodeTitle] = useState("");
    const [episodeFormat, setEpisodeFormat] = useState<DramaSourceFormat>("novel");
    const [episodeText, setEpisodeText] = useState("");
    const episodeSourceCharCount = useMemo(() => episodeSourceChars(episodeText.trim()), [episodeText]);
    const episodeFileRef = useRef<HTMLInputElement>(null);

    // 删集确认弹窗：客户端初判可先给快速确认，最终以服务端 409 为准动态切换成输入确认。
    const [episodeDeleteDraft, setEpisodeDeleteDraft] = useState<EpisodeDeleteDraft | null>(null);
    const [episodeSplitDraft, setEpisodeSplitDraft] = useState<StudioEpisode | null>(null);
    const [episodeDeleteTyped, setEpisodeDeleteTyped] = useState("");

    // 剧目切换时重载该剧目的制作设置
    useEffect(() => { setStudioSettings(loadStudioSettings(dramaId)); }, [dramaId]);

    // 轮询、手动刷新与操作后的回读共用同一条路径，提交前发出的慢响应不能覆盖新回执。
    const readPipeline = useCallback(async () => {
        if (!dramaId || source.kind === "folder" || activePipelineOwner.current !== pipelineOwner) return;
        if (!connected) return useBackendStore.getState().checkConnection();
        const version = ++pipelineReadVersion.current;
        const status = await fetchDramaPipelineStatus(dramaId).catch(() => null);
        if (pipelineReadVersion.current !== version || activePipelineOwner.current !== pipelineOwner) return;
        if (!status?.ok || (status.pipeline?.drama_id && status.pipeline.drama_id !== dramaId)) {
            setPipelineReadErrorOwner(pipelineOwner);
            return;
        }
        setPipeline(prev => pipelineStateSignature(prev) === pipelineStateSignature(status) ? prev : status);
        setRequest(prev => prev?.owner === pipelineOwner && prev.state !== "submitting"
            && (prev.state !== "rejected" || (status.pipelineState ?? status.pipeline?.status) !== "draft") ? null : prev);
    }, [connected, dramaId, pipelineOwner, setPipeline]);

    useEffect(() => {
        if (!dramaId || !connected) { setPipeline(null); return; }
        void readPipeline();
        return () => { pipelineReadVersion.current++; };
    }, [dramaId, connected, readPipeline, setPipeline]);
    useEffect(() => {
        if (!dramaId || !connected) return;
        let polling = false;
        const poll = async () => {
            if (polling) return;
            polling = true;
            try { await readPipeline(); }
            finally { polling = false; }
        };
        const timer = window.setInterval(poll, pipelinePollBusy ? 3000 : 15000);
        return () => window.clearInterval(timer);
    }, [dramaId, connected, pipelinePollBusy, readPipeline]);

    /** 制作设置真实驱动流水线：审阅方式/生成节奏 + 全部制作设置作为 options 下发到后端运行期。
     *  后端 startSchema 接受 options（模型/思考等级/视频模型/参考图上限/并发/分镜规则），各 job 消费点真实读取。 */
    const pipelineOpts = {
        reviewMode: studioSettings.reviewMode,
        mediaMode: studioSettings.mediaMode,
        options: {
            storyboardModel: studioSettings.storyboardModel || undefined,
            assetExtractModel: studioSettings.assetExtractModel || undefined,
            videoPromptModel: studioSettings.videoPromptModel || undefined,
            planModel: studioSettings.planModel || undefined,
            bibleModel: studioSettings.bibleModel || undefined,
            scriptModel: studioSettings.scriptModel || undefined,
            imageResolution: studioSettings.imageResolution,
            // 剧目级段视频分辨率 + 画幅：后端 video 段真实写 H3 Clip 出片参数，不是空开关。
            videoResolution: studioSettings.videoResolution,
            videoAspectRatio: studioSettings.videoAspectRatio,
            textThinking: {
                plan: studioSettings.textThinking.plan,
                storyboard: studioSettings.textThinking.storyboard,
                extract: studioSettings.textThinking.extract,
                prompt: studioSettings.textThinking.prompt,
            },
            // 写作技能真实透传：一键全自动/恢复流水线时把设置页选的 extract/storyboard/prompt
            // 技能引用下发给后端（schema 已支持，后端 resolveTextSkill 按 name 读 SKILL.md 注入）。
            // 不传则后端拿不到技能，提示词退化成内置素材稿格式（用户所选技能形同虚设）。
            textSkills: {
                plan: studioSettings.textSkills.plan || undefined,
                extract: studioSettings.textSkills.extract || undefined,
                storyboard: studioSettings.textSkills.storyboard || undefined,
                prompt: studioSettings.textSkills.prompt || undefined,
            },
            // 剧目没单独选视频模型时跟随全局默认；否则改全局默认对已开工的剧目永远不生效。
            videoModel: studioSettings.videoModel.trim() || String(globalVideoModel || "").trim() || undefined,
            referenceLimit: studioSettings.referenceLimit,
            independent: studioSettings.continuationMode === "parallel",
            imageModelsByKind: {
                ...(studioSettings.characterImageModel ? { character: studioSettings.characterImageModel } : {}),
                ...(studioSettings.sceneImageModel ? { scene: studioSettings.sceneImageModel } : {}),
                ...(studioSettings.propImageModel ? { prop: studioSettings.propImageModel } : {}),
            },
            storyboardRules: {
                episodeSeconds: studioSettings.episodeSeconds,
                segmentMode: studioSettings.segmentMode,
                segmentRange: studioSettings.segmentRange,
                dialogueDensity: studioSettings.dialogueDensity,
                transitionMode: studioSettings.transitionMode,
                transitionMs: studioSettings.transitionMs,
                pacing: studioSettings.pacing,
            },
            // 参考图提示词模板（制作设置「角色/场景/默认提示词」）：只下发非空项，空则由后端用内置方案模板。
            ...(studioSettings.assetPromptTemplates && Object.values(studioSettings.assetPromptTemplates).some((v) => String(v || "").trim())
                ? { assetPromptTemplates: Object.fromEntries(Object.entries(studioSettings.assetPromptTemplates).filter(([, v]) => String(v || "").trim())) }
                : {}),
            budgetMicrocredits: studioSettings.budgetMicrocredits, // 影策预算护栏，0/不设=不限
            // 影策在制集并行窗口：同时最多 N 集在制（0=后端默认 12）。
            episodeWindow: studioSettings.episodeWindow,
            // 影策单值并发：后端 text/image/video/render 四池各自按它计数。
            concurrency: studioSettings.concurrency,
        },
    };
    /**
     * 全自动已全部完成：集级作业 + 段级作业都必须终态成功。
     * P4 后集级 prompts/video 是扇出器（立即 succeeded），只看它们会在段级还没跑完时误报「已全部完成 / 5/5 集成片」。
     */
    const segmentJobsForDone = Array.isArray((pipeline as unknown as { segmentJobs?: unknown[] })?.segmentJobs)
        ? (pipeline as unknown as { segmentJobs: Array<Record<string, unknown>> }).segmentJobs : [];
    const allJobs = [...(pipeline?.jobs || []), ...segmentJobsForDone];
    const pipelineAllDone = episodes.length > 0 && counts["已完成"] === episodes.length && Boolean(pipeline?.jobs?.length) && allJobs.every((j) => String(j.status || "").toLowerCase() === "succeeded");
    // 在制集只有完成且作业全成功时才收起控制；建档刚完成不能被误报为全剧完成。
    const showProductionControls = !pipelineAllDone || paused;
    const scriptReviews = useMemo(() => pendingScriptReviews(pipeline).filter(review => episodes.some(ep => ep.id === review.episodeId && !ep.archived)), [pipeline, episodes]);
    const formalRecoveryItems = useMemo(() => pipelineRecoveryItems(pipeline, episodes), [pipeline, episodes]);
    const batchRecoveryJobs = useMemo(() => studioBulkRetryTargets(formalRecoveryItems), [formalRecoveryItems]);
    const pipelineFailedCount = formalRecoveryItems.length;
    const pipelineRetryableCount = batchRecoveryJobs.size;
    const unlistedRetryJobs = Math.max(0, Number(pipeline?.jobCounts?.retryableFailed || 0) - pipelineRetryableCount
        - formalRecoveryItems.filter(item => item.observationOnly && !item.retryExhausted).length);
    const pipelineModeLabel = `${studioSettings.reviewMode === "auto" ? "全自动" : studioSettings.reviewMode === "sample" ? "样片确认" : "每集审阅"} · ${studioSettings.mediaMode === "auto" ? "自动出片" : "手动放行"}`;

    /**
     * 按章编辑原文 →「确定(保存并重新改编)」：走服务端 rescript 真链（清旧分镜→按新稿重拆→同步画布），
     * 轮询本集 script 作业到终态后刷新真值；instruction（写作技能/钩子悬念/分镜规则/思考深度）原样透传。
     */
    const runRescript = async (episodeId: string, instruction?: string, model?: string, options?: Record<string, unknown>) => {
        if (!dramaId) throw new Error("尚未选择剧目");
        // 重编由后端原子接纳，仅临时恢复该集的 script。先调用全剧 resume 会放行旧段或其他集。
        const res = await rewriteDramaEpisodeScript(episodeId, { instruction, model, options });
        if (!res?.ok) throw new Error("重新改编提交失败");
        if (activePipelineOwner.current !== pipelineOwner) return "ended" as const;
        // 新作业排在队列尾部（排队桶按加入时间升序），面板只露出前几行时用户会以为没提交。
        // 展开队列并在该集作业到达后滚到可见位置。
        setQueueOpen(true);
        setQueueFocusEpisode(episodeId);
        const deadline = Date.now() + 6 * 60 * 1000;
        let failed = "";
        let outcome: "done" | "review" | "submitted" | "ended" = "submitted";
        let failedStreak = 0;
        while (Date.now() < deadline) {
            if (activePipelineOwner.current !== pipelineOwner) return "ended" as const;
            const status = await fetchDramaPipelineStatus(dramaId).catch(() => null);
            // 改编脚本作业是真 pipeline job；本循环独占等待时若不同步队列共用的 pipeline state，
            // 队列/状态栏会一直读改编提交前的旧快照（0 运行中），看起来像「改编没进队列」。
            // 用同一份 signature 去重，避免无变化也触发整页重渲染。
            if (status?.ok) setPipeline(prev => pipelineStateSignature(prev) === pipelineStateSignature(status) ? prev : status);
            const candidates = (status?.jobs || []).filter((j) => String(j.episodeId) === episodeId && String(j.stage) === "script" && (!res.jobId || j.id === res.jobId));
            const job = (res.manualRescriptId ? candidates.find(j => j.manualRescriptId === res.manualRescriptId) : undefined) || candidates[0];
            const terminal = status?.ok ? rescriptPollResult(job, res.manualRescriptId) : undefined;
            if (terminal) { outcome = terminal; break; }
            // 后端失败会带退避自动 requeue，单次 failed 是重试中间态；连续多次仍 failed 才判终态。
            if (job && String(job.status) === "failed") {
                failedStreak += 1;
                if (failedStreak >= 3) { failed = String(job.error || "改编拆镜作业失败"); break; }
            } else failedStreak = 0;
            await new Promise((resolve) => setTimeout(resolve, 2000));
        }
        await Promise.allSettled([readPipeline(), refreshAll()]);
        if (failed) throw new Error(failed);
        return outcome;
    };

    /** Show and freeze the exact admission list. This API starts the drama pipeline, not an exclusive per-episode run. */
    const confirmReleaseAll = () => {
        if(source.kind==="folder"){requestFolderProduction(studioMediaAdmissionTargets(episodes).map(ep=>ep.id));return;}
        if (folderBlock() || cannotToggle) return;
        const targets = studioMediaAdmissionTargets(episodes);
        if (!targets.length) return void message.info("当前没有可加入制作的分集");
        modal.confirm({
            title: `为 ${targets.length} 集开始生成视频？`,
            content: <div className="space-y-2">
                <p>本次将以下分集加入全剧制作流水线，按当前制作设置补齐素材、提示词并生成视频。</p>
                <ul className="max-h-40 overflow-auto pl-4 list-disc">{targets.map(ep => <li key={ep.id}>第 {ep.no} 集 · {ep.title}</li>)}</ul>
                <p>本操作启动全剧流水线。其他已获授权的作业也可继续执行；如只希望制作某一段，请使用该段的生成入口。</p>
            </div>,
            okText: "确认启动本剧",
            cancelText: "再看看",
            centered: true,
            onOk: () => changePipeline("开始制作", false, false, targets.map(ep => ep.id)),
        });
    };

    const saveStudioSettings = () => {
        if (!dramaId) return void message.warning("请先选择剧目");
        setSavingSettings(true);
        void (async () => {
            try {
                // 视频模型等运行选项热更新到 Backend：不必等下一次「开始制作」，
                // 同时把视频模型写进各分集 H3 Clip，避免段卡「重新生成」仍索引到旧模型。
                await updateDramaPipelineOptions(dramaId, pipelineOpts.options as Record<string, unknown>);
                localStorage.setItem(`drama-studio:settings:${dramaId}`, JSON.stringify({ ...studioSettings, voiceProfiles: loadStudioSettings(dramaId).voiceProfiles }));
                // 参考图模型真实落点：写进当前集制作稿的 settings.imageModelsByKind。
                // backend/drama/canvas-inputs.ts:143 生成参考图时按 character/scene/prop 读该字段，真实生效。
                const imageModelsByKind: Record<string, string> = {};
                if (studioSettings.characterImageModel) imageModelsByKind.character = studioSettings.characterImageModel;
                if (studioSettings.sceneImageModel) imageModelsByKind.scene = studioSettings.sceneImageModel;
                if (studioSettings.propImageModel) imageModelsByKind.prop = studioSettings.propImageModel;
                const targetId = current?.id || episodes[0]?.id;
                let appliedToProduction = false;
                if (targetId && Object.keys(imageModelsByKind).length) {
                    try {
                        const fresh = await fetchEpisodeProduction(targetId as never);
                        await editEpisodeProduction(targetId as never, fresh.production.revision, [
                            { type: "set_settings", patch: { imageModelsByKind } } as never,
                        ]);
                        appliedToProduction = true;
                    } catch { /* 制作稿未就绪时不阻断设置保存 */ }
                }
                message.success(appliedToProduction
                    ? "制作设置已保存，参考图模型已写入当前集制作稿"
                    : "制作设置已保存（参考图模型将在制作稿就绪后生效）");
                void refreshAll();
            } catch {
                message.error("保存失败：本地存储不可用");
            } finally {
                setSavingSettings(false);
            }
        })();
    };

    // Normalize initial defaults before input is painted, preserving newer tab/episode
    // intents and using one owner-scoped replacement rather than two competing effects.
    const focusEpisodeId = !loading && episodes.length
        ? (source.kind === "folder" ? episodes[0] : (episodes.find(ep => ep.status === "制作中") || episodes[episodes.length - 1])).id : undefined;
    useLayoutEffect(() => {
        updateQuery(current => defaultStudioSelection(current, urlDramaId, dramaId, focusEpisodeId), { replace: true });
    }, [urlDramaId, dramaId, focusEpisodeId, query, updateQuery]);

    // 影策 awaitingMedia 的真实信号：手动放行模式未放行、script 已成功且 assets 仍 queued。
    // 只用它判「待生成」，避免把排队中/已拆镜未出片的集误计成待生成（左栏多一个分页）。
    const awaitingMediaIds = useMemo(() => {
        const status = pipeline;
        if (!status?.pipeline || status.pipeline.status !== "running") return new Set<string>();
        const mediaMode = String(status.pipeline.media_mode || "auto");
        const released = (status.releasedMedia || []).map(String);
        const jobs = status.jobs || [];
        return new Set(episodes.filter((ep) => {
            const script = jobs.find((j) => String(j.episodeId) === ep.id && String(j.stage) === "script");
            const assets = jobs.find((j) => String(j.episodeId) === ep.id && String(j.stage) === "assets");
            return String(script?.status || "") === "succeeded"
                && String(assets?.status || "") === "queued"
                && mediaHeld(mediaMode, released, "assets");
        }).map((ep) => ep.id));
    }, [pipeline, episodes]);

    // 影策 episodeTone=error 除 ep.error 外还看 stats.failed>0。本地 inbox 除 generation_logs 之外
    // 还补了 pipeline.jobs 的失败作业（见下方 inbox 派生），侧边栏必须读同一份真值：否则待处理页
    // 明明列出「第 N 集 · 改编拆镜失败」，分集栏却仍是普通态。stage_gap 是规划缺口，不算生成失败。
    const failedEpisodeIds = useMemo(() => {
        const ids = new Set<string>();
        for (const item of hookInbox) {
            if (item.severity === "error" && item.kind !== "stage_gap" && item.episodeId) ids.add(item.episodeId);
        }
        for (const job of pipeline?.jobs || []) {
            if (String(job.status || "").toLowerCase() === "failed" && job.episodeId) ids.add(String(job.episodeId));
        }
        return ids;
    }, [hookInbox, pipeline?.jobs]);

    const episodeScheduler = useMemo(() => {
        if(folderSnapshot&&folderQueueData)return folderEpisodeQueueStatuses(folderSnapshot,folderQueueData);
        const rowsByEpisode = new Map<string, Array<Record<string, unknown>>>();
        for (const row of [...(pipeline?.jobs || []), ...(pipeline?.segmentJobs || [])]) {
            const id = String(row.episodeId || "");
            if (!id) continue;
            const group = rowsByEpisode.get(id) || [];
            group.push(row);
            rowsByEpisode.set(id, group);
        }
        return new Map(episodes.map(ep => [ep.id, episodeSchedulerLabel(ep, pipeline?.episodeExecution?.[ep.id], rowsByEpisode.get(ep.id))]));
    }, [episodes, pipeline?.episodeExecution, pipeline?.jobs, pipeline?.segmentJobs,folderSnapshot,folderQueueData]);
    const studioBlocker = useMemo(() => currentStudioBlocker(episodes, episodeScheduler, pipeline), [episodes, episodeScheduler, pipeline]);
    const visibleEpisodes = useMemo(() => {
        const q = deferredSearch.trim();
        // 影策 episode-rail.tsx:81-89：集号支持「第N集」归一化，标题与简介都参与匹配。
        const noQuery = q.replace(/^第|集$/g, "").trim();
        return episodes.filter((ep) => {
            if (!episodeMatchesFilter(ep, filter, awaitingMediaIds, failedEpisodeIds, episodeScheduler)) return false;
            if (!q) return true;
            const no = String(ep.no);
            return no === noQuery || `第${no}集`.includes(q.replace(/\s+/g, "")) || ep.title.includes(q) || ep.synopsis.includes(q);
        });
    }, [episodes, filter, deferredSearch, awaitingMediaIds, failedEpisodeIds, episodeScheduler]);
    // 固定行高 60px + 间距 2px。选集关闭时容器高度为 0，不实测隐藏的卡片以免污染列表偏移。
    const episodeVirtualizer = useVirtualizer({ count: visibleEpisodes.length, getScrollElement: () => episodeListRef.current, estimateSize: () => 62, overscan: 8 });

    // 影策 episode-rail 的状态分页：全部 / 待生成 / 待处理 / 制作中 / 已完成。
    // 计数与 visibleEpisodes 共用 episodeMatchesFilter，tab 数字即实际可显示的集数。
    const statusTabCounts = useMemo(() => {
        const countsByFilter: Record<"全部" | "待生成" | "需要处理" | "制作中" | "已完成", number> = { 全部: episodes.length, 待生成: 0, 需要处理: 0, 制作中: 0, 已完成: 0 };
        for (const ep of episodes) {
            if (episodeMatchesFilter(ep, "待生成", awaitingMediaIds, failedEpisodeIds, episodeScheduler)) countsByFilter.待生成 += 1;
            else if (episodeMatchesFilter(ep, "需要处理", awaitingMediaIds, failedEpisodeIds, episodeScheduler)) countsByFilter.需要处理 += 1;
            else if (episodeMatchesFilter(ep, "已完成", awaitingMediaIds, failedEpisodeIds, episodeScheduler)) countsByFilter.已完成 += 1;
            else if (episodeMatchesFilter(ep, "制作中", awaitingMediaIds, failedEpisodeIds, episodeScheduler)) countsByFilter.制作中 += 1;
        }
        return countsByFilter;
    }, [episodes, awaitingMediaIds, failedEpisodeIds, episodeScheduler]);
    // 影策 episode-rail.tsx:142：待生成分页在没有此类集时不显示（选中时仍保留）。
    const allFilters: { key: EpisodeFilter; label: string; count: number }[] = [
        { key: "全部", label: "全部", count: statusTabCounts.全部 },
        { key: "待生成", label: "待生成", count: statusTabCounts.待生成 },
        { key: "需要处理", label: "待处理", count: statusTabCounts.需要处理 },
        { key: "制作中", label: "制作中", count: statusTabCounts.制作中 },
        { key: "已完成", label: "已完成", count: statusTabCounts.已完成 },
    ];
    const filters = allFilters.filter((item) => item.key !== "待生成" || item.count > 0 || filter === "待生成");

    const selectedId = query.get("episodeId");
    const current: StudioEpisode | undefined = episodes.find((ep) => ep.id === selectedId) || episodes[0];
    // Never leave a previous episode's confirmed delivery open on a new owner.
    useEffect(()=>{jianyingRequestId.current++;setJianyingOpen(false);setJianyingPreview(null);setJianyingImported(null);setJianyingLoading(false);setJianyingRequested(false);},[current?.id]);
    const currentScriptReview = scriptReviews.find(review => review.episodeId === current?.id);
    // 导演面板「总流程」排后端剧目六段（选题/大纲/剧本/资产/分镜/成片）：完成度与下一步都由 /drama/:id/stage 给。
    // 分集游标与信号只作为画布工作区单独开面板时的兜底，不在制作台里冒充剧目进度。
    useEffect(() => {
        if (!current?.id || !production) { useStudioFlowStore.getState().setFlow("", null, null, stageReport ?? null); return; }
        const draft = (production as { draft?: Record<string, any> }).draft || {};
        const signals = { ...studioFlowSignals(production as Record<string, any>), videoClips: clipMedia.filter((item) => item.outputState === "current").length };
        const backendStage = current.stageCurrent ? { current: current.stageCurrent, done: current.doneStages } : null;
        useStudioFlowStore.getState().setFlow(String(current.id), signals, backendStage ?? ((draft.settings?.productionStage as ProductionStageValue | null) ?? null), stageReport ?? null);
    }, [current?.id, current?.stageCurrent, current?.doneStages, production, clipMedia, stageReport]);
    const episodeById = useMemo(() => new Map(episodes.map((ep) => [ep.id, ep])), [episodes]);
    /**
     * 影策 script-view.tsx:118-122「改编过程」：只在**本集 script 作业**存在时可用，
     * 点开的是该作业的 JobDetailModal（不是全流水线所有 stage 的平铺清单）。
     * 只给详情面板最小信息（有没有、按钮标题），详情内容复用队列详情的同一套真值。
     */
    const scriptProcessJob = useMemo(() => {
        const job = (pipeline?.jobs || []).find((item) =>
            String(item.episodeId || "") === String(current?.id || "") && String(item.stage || "") === "script");
        return job ? { id: String(job.id || ""), label: String(job.label || "") } : null;
    }, [pipeline?.jobs, current?.id]);
    /** 打开本集 script 作业的详情（复用队列详情弹窗：4 格时间/重试/模型/参数/错误/逐次尝试）。 */
    const openScriptProcess = useCallback((jobId: string) => {
        const job = (pipeline?.jobs || []).find((item) => String(item.id || "") === jobId);
        if (!job) return;
        const stage = String(job.stage || "");
        const labelRaw = String(job.label || "");
        const base = (labelRaw && !PIPELINE_STAGE_LABEL[stage] ? labelRaw
            : labelRaw.replace(/\b(script|assets|prompts|video|render|review)\b/g, (m) => PIPELINE_STAGE_LABEL[m] || m))
            || `${PIPELINE_STAGE_LABEL[stage] || stage || "作业"}`;
        setQueueDetail({
            id: `pipeline:${String(job.id || "")}`,
            title: base,
            error: job.error ? String(job.error) : "",
            status: String(job.status || "").toLowerCase(),
            episodeId: job.episodeId ? String(job.episodeId) : undefined,
            kind: PIPELINE_STAGE_LABEL[stage] || undefined,
            createdAt: job.createdAt ? String(job.createdAt) : undefined,
            startedAt: job.startedAt ? String(job.startedAt) : undefined,
            finishedAt: job.finishedAt ? String(job.finishedAt) : undefined,
            durationMs: typeof job.durationMs === "number" ? job.durationMs : undefined,
            runtimeTaskId: job.runtimeTaskId ? String(job.runtimeTaskId) : undefined,
            attempt: Number(job.attempt) || 0,
            waitKind: studioQueueWaitKind(job),
            waitReason: job.waitReason ? String(job.waitReason) : undefined,
            attempts: queueAttemptsOf(job.attempts),
        });
    }, [pipeline?.jobs]);
    // 影策 episode-rail.tsx:94：切换集时把当前集滚进可视范围，长列表不丢位置（仅列表模式）。
    useEffect(() => {
        if (view !== "list" || !episodeListRef.current?.clientHeight) return;
        const index = visibleEpisodes.findIndex((ep) => ep.id === current?.id);
        if (index >= 0) episodeVirtualizer.scrollToIndex(index, { align: "auto" });
    }, [current?.id, view, visibleEpisodes, episodeVirtualizer, episodeRailOpen]);

    // ── 顶部审阅/放行横幅（对齐影策 detail.tsx:374-409 / 679-729）──────────────
    // 判定收敛到纯函数 studio-review-banner.ts，只吃 status() 真实字段与每集派生状态。
    const { awaitingMedia, reviewing, sampleReview, sampleWaiting, progress: reviewProgress } = useMemo(
        () => deriveReviewBanners(pipeline, episodes, current),
        [pipeline, episodes, current],
    );
    const firstEpisode = episodes.find((ep) => ep.no === 1);
    // 合成成片只在流水线真有本集 render 作业排队/运行时显示，字段缺省不编造。
    const rendering = Boolean(current && (pipeline?.jobs || []).some((job) =>
        String(job.episodeId) === current.id && String(job.stage) === "render"
        && ["queued", "running"].includes(String(job.status))));

    // Both the episode banner and Inbox use the same explicit drama-wide confirmation.
    const handleReleaseMedia = () => {
        if (!dramaId || bannerBusy !== null) return;
        const owner = pipelineOwner;
        modal.confirm({
            title: "放行本剧媒体？",
            content: paused ? "放行适用于整剧的素材与视频闸门，整剧继续保持暂停。" : "放行适用于整剧的素材与视频闸门；其他已获授权的分集也可能继续执行。",
            okText: "放行整剧媒体",
            cancelText: "再看看",
            centered: true,
            onOk: async () => {
                if (activePipelineOwner.current !== owner) return;
                setBannerBusy("release");
                try {
                    await releaseDramaPipelineMedia(dramaId, "all");
                    await readPipeline();
                    message.success("媒体闸门已放行");
                } catch (error) { message.error(`放行失败：${(error as Error).message}`); }
                finally { setBannerBusy(null); }
            },
        });
    };
    /** The only approval operation: backend rechecks the exact reviewed snapshot. */
    const handleApproveVideo = async () => {
        if (!current || !dramaId) return { ok: false as const, missing: [] as string[], assetCount: 0 };
        const review = pipeline?.episodeReadiness?.[current.id]?.review;
        if (!review?.expectedFingerprint || review.action === "none") {
            message.warning("当前内容尚未就绪，请核对分镜提示词");
            return { ok: false as const, missing: [] as string[], assetCount: 0 };
        }
        await approveDramaPipelineEpisode(dramaId, current.id, {
            kind: review.action === "approve_sample" ? "sample" : "content",
            expectedFingerprint: review.expectedFingerprint, operationId: crypto.randomUUID(),
        });
        await readPipeline();
        return { ok: true as const, missing: [] as string[], assetCount: 0 };
    };

    const handleBannerApprove = async () => {
        setBannerBusy("approve");
        try {
            const result = await handleApproveVideo();
            if (result.ok) message.success(sampleReview ? "样片已确认，其余各集继续推进" : "审阅通过，已交给制作队列");
        } catch (error) {
            message.error(`确认失败：${(error as Error).message}`);
            if (dramaId) void readPipeline().catch(() => {});
        } finally { setBannerBusy(null); }
    };

    const selectEpisode = (ep: StudioEpisode) => {
        setEpisodeRailOpen(false);
        updateQuery(latest => {
            const next = studioNavigationParams(latest);
            next.set("episodeId", ep.id);
            return next;
        });
    };

    // [ / ] 上一集 / 下一集（对齐影策 detail.tsx:161-172）：输入框与修饰键不触发，边界不回绕。
    // 依赖 query/updateQuery 让监听闭包随 URL 更新；卸载时移除，避免热更新/切页后残留多个监听。
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (isTypingTarget(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
            if (event.key !== "[" && event.key !== "]") return;
            updateQuery(latest => {
                if (latest.get("dramaId") !== dramaId) return null;
                const idx = episodes.findIndex(ep => ep.id === latest.get("episodeId"));
                const neighbor = idx < 0 ? undefined : episodes[idx + (event.key === "]" ? 1 : -1)];
                if (!neighbor) return null;
                const next = studioNavigationParams(latest);
                next.set("episodeId", neighbor.id);
                setEpisodeRailOpen(false);
                return next;
            });
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [episodes, dramaId, updateQuery]);

    const openInCanvas = (target?: string | StudioCanvasTarget) => {
        if (!dramaId || !current) return;
        if (source.kind === "folder") {
            setFolderCanvas({ episodeId: current.id, focus: typeof target === "string" ? target : target?.segmentId });
            return;
        }
        // 影策「在画布中打开本集」是在制作台内原地打开精修画布浮层，不跳到老版 /production。
        // 段编辑入口传制作稿段 id，画布 H3 Clip 另有一套 id：先经 clipMedia 映射成画布节点 + Clip，
        // 否则画布按 segmentId 找不到节点，看起来就是"点了没跳转/没定位"。
        let resolved: StudioCanvasTarget = {};
        if (typeof target === "string") {
            const clip = clipMedia.find(item => item.targetId === target);
            if (!clip?.nodeId || !current.canvasId) {
                return void message.warning(ambiguousClipTargets?.has(target)
                    ? "本段关联了多个画布 Clip，无法安全定位。请先确认画布绑定" : "没有找到该段对应的画布节点，请先在画布中打开本集");
            }
            resolved = { projectId: current.canvasId, nodeId: clip.nodeId, segmentId: clip.id };
        } else if (target) resolved = target;
        const projectId = resolved.projectId || current.canvasId || currentFolder?.sharedAssetCanvasId;
        if (projectId && canvasHost) {
            canvasHost.openCanvas({
                projectId,
                ...(resolved.nodeId ? { nodeId: resolved.nodeId } : {}),
                ...(resolved.segmentId ? { segmentId: resolved.segmentId } : {}),
            });
            return;
        }
        // 兜底：画布 host 不可用时（例如独立嵌入）才回退到路由，带目标定位。
        const search = new URLSearchParams();
        if (resolved.nodeId) search.set("nodeId", resolved.nodeId);
        if (resolved.segmentId) search.set("segmentId", resolved.segmentId);
        navigate(dramaWorkbenchPath(dramaId, current.id, "shots") + (search.size ? `&${search.toString()}` : ""));
    };

    /** 段卡「生成」：直接在当前集画布提交本段视频任务，不再先打开画布浮层等用户二次点击。 */
    const [folderRun, setFolderRun] = useState<{sessionId:string; episodeId:string; clipId:string} | null>(null);
    const generateSegment = async (segmentId: string) => {
        if(current?.archived)return void message.warning("分集已归档，请先取消归档");
        if (source.kind === "folder") {
            if (!current || !folderSnapshot || source.folder.loading || source.folder.conflict || source.folder.error)
                return void message.warning(source.folder.error || "请先刷新文件工程并解决冲突");
            setFolderRun({sessionId:folderSnapshot.sessionId, episodeId:current.id, clipId:segmentId});
            return;
        }
        if (!current?.canvasId) return void message.warning("本集还没有绑定画布，无法生成视频");
        const clip = clipMedia.find((item) => item.targetId === segmentId);
        if (!clip?.nodeId) return void message.warning("没有找到该段对应的画布节点，请先在画布中打开本集");
        // 在途去重：重复点击直接返回，不发第二次请求、不弹第二次 toast（按钮 disabled 只是表象，渲染未落定时 ref 才是真闸门）。
        if (generatingSegmentRef.current.has(segmentId) || clip.pipelineVideoJob
            || ["running", "queued", "awaiting_confirmation"].includes(String(clip.canvasTaskStatus))) return;
        generatingSegmentRef.current.add(segmentId);
        setGeneratingSegmentIds((prev) => new Set(prev).add(segmentId));
        try {
            // 走服务端逐段生成入口：与自动链路共用审阅/模型/预算闸门，不再直连画布绕过。
            const episodeId = current.id;
            if (!episodeId || !dramaId) throw new Error("当前剧目或分集尚未就绪");
            // 超时只兜底防无限挂起：后端串行 resolve+预检正常要数秒到十余秒，取 60s 不缩短正常路径。
            // AbortSignal.timeout 触发 TimeoutError（name=TimeoutError），catch 里转成可读文案仍只弹一次。
            const GENERATE_SEGMENTS_TIMEOUT_MS = 60_000;
            const result = await generateDramaPipelineSegments(dramaId, episodeId, [segmentId], { signal: AbortSignal.timeout(GENERATE_SEGMENTS_TIMEOUT_MS) });
            if (!result.ok) throw new Error(result.blocked?.map(item => item.code + ": " + item.message).join("；") || "本段未通过纯执行检查");
            message.success(result.created ? "已提交本段视频生成，可在队列中查看进度" : "该段已在队列中");
            await Promise.allSettled([refreshAll(), readPipeline()]);
        } catch (error) {
            const raw = error as Error;
            const text = raw?.name === "TimeoutError" ? "请求超时（60 秒无回执），请稍后重试；若队列中已有本段会自动复用" : raw?.message;
            message.error(`生成提交失败：${text}`);
        } finally {
            generatingSegmentRef.current.delete(segmentId);
            setGeneratingSegmentIds((prev) => { if (!prev.has(segmentId)) return prev; const next = new Set(prev); next.delete(segmentId); return next; });
        }
    };

    /** 共享条目换参考图：打开【共享资产画布】而不是当前集画布；openInCanvas 永远指向集画布，故单独提供。 */
    const openSharedCanvas = (nodeId?: string) => {
        const sharedId = String((currentFolder as Record<string, unknown> | null)?.sharedAssetCanvasId || "") || null;
        if (sharedId && canvasHost) canvasHost.openCanvas({ projectId: sharedId, ...(nodeId ? { nodeId } : {}) });
    };

    /** 影策成片页「导出剪映草稿 / 导出交付包」：剪映走后端真导出；交付包仍沿用浏览器内 fflate 打包。 */
    const exportJianying = async (variant: "jianying" | "delivery" = "jianying", opts?: { root?: string; captions?: boolean; revision?: string; allowIncomplete?: boolean; allowStale?: boolean; includeStoryboard?:boolean;includeReviewReport?:boolean;includeFinalPreview?:boolean }) => {
        if(source.kind==="folder"){
            if(variant==="delivery"){setPackPicked(current?new Set([current.id]):null);setPackMedia(true);setPackPrompts(true);setPackModalOpen(true);}else openWorkspace("clips");
            return false;
        }
        if (!current) { message.warning("请先选一集"); return false; }
        if (!production) { message.warning("本集制作稿尚未就绪，无法导出"); return false; }
        const canvasId = current.canvasId || "";
        setBusy("export");
        try {
            let output: Blob;
            if (variant === "jianying") {
                // 草稿构建、字幕与 ZIP 全部在服务端；revision 来自 preflight，下载时后端现场复核（不一致 409）。
                const draftRoot = opts?.root || undefined;
                const captions = opts?.captions;
                // 直接从按钮进入（未走预检弹窗）时先取一次 revision，保证任何导出链路都带防篡改指纹。
                const revision = opts?.revision || (await previewJianyingDraft(current.id as never, {
                    ...(draftRoot ? { draftRoot } : {}), ...(captions !== undefined ? { captions } : {}),
                })).preview.revision;
                // Pin exact bytes for the current delivery mode before starting the ZIP stream.
                const extras={...(opts?.includeStoryboard?{includeStoryboard:true}:{}),...(opts?.includeReviewReport?{includeReviewReport:true}:{}),...(opts?.includeFinalPreview?{includeFinalPreview:true}:{})};
                const handoff=await previewJianyingDelivery(current.id as never,{draftRoot,captions,revision,...extras});
                if(handoff.manifest.episodeId!==current.id||handoff.preflightRevision!==revision)throw new Error("交付计划已变化，请重新检查");
                output = await exportJianyingDraft(current.id as never, {
                    ...(draftRoot ? { draftRoot } : {}),
                    captions,
                    revision,
                    deliveryRevision:handoff.revision,
                    allowIncomplete: opts?.allowIncomplete,
                    allowStale: opts?.allowStale,
                    ...(opts?.includeStoryboard?{includeStoryboard:true}:{}),
                    ...(opts?.includeReviewReport?{includeReviewReport:true}:{}),
                    ...(opts?.includeFinalPreview?{includeFinalPreview:true}:{}),
                });
            } else {
            const readiness = (await fetchProductionReadiness(current.id as never)).readiness;
            const project = canvasId ? useCanvasStore.getState().projects.find((p) => p.id === canvasId) : undefined;
            const canvasNodes = productionCanvasNodes(canvasId, project ? {
                id: project.id, revision: project.revision, summary: project.summary, nodes: project.nodes,
            } : undefined, undefined);
            const bundle = await exportAchengDeliveryBundle({
                owner: { kind: "episode", id: current.id },
                title: current.title,
                projectId: canvasId,
                production,
                readiness,
                canvasNodes: canvasNodes as Parameters<typeof exportAchengDeliveryBundle>[0]["canvasNodes"],
                includeGeneratedMedia: true,
                ...(opts?.root ? { jianying: { root: opts.root } } : {}),
            });
            output = bundle;
            }
            const url = URL.createObjectURL(output);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = variant === "delivery"
                ? `${current.title.replace(/[^\p{L}\p{N}._-]+/gu, "_")}-交付包-r${production.revision}.zip`
                : `${current.title.replace(/[^\p{L}\p{N}._-]+/gu, "_")}-剪映草稿-r${production.revision}.zip`;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            window.setTimeout(() => URL.revokeObjectURL(url), 1500);
            message.success(variant === "delivery"
                ? "交付包已导出（成片 + SRT 字幕 + 段提示词 + 媒体）"
                : "剪映草稿 ZIP 已交给浏览器下载");
            return true;
        } catch (error) {
            message.error(`导出失败：${(error as Error).message}`);
            return false;
        } finally {
            setBusy(null);
        }
    };

    /** 影策 asset-transfer.tsx:327-335：目录/字幕一变就作废上次预检与提交态。 */
    const invalidateJianying = () => {
        jianyingRequestId.current++;
        setJianyingLoading(false);
        setJianyingPreview(null);
        setJianyingRequested(false);
        setJianyingImported(null);
        setJianyingError("");
        setJianyingSkipMissing(false);
        setJianyingSkipStale(false);
    };
    const changeJianyingRoot = (value: string) => {
        if (value === jianyingRoot) return;
        setJianyingRoot(value);
        invalidateJianying();
    };
    const closeJianyingModal = () => {
        invalidateJianying();
        setJianyingOpen(false);
    };
    /** 打开后先确认本机草稿目录，再检查本集实际素材。 */
    const openJianyingModal = () => {
        if(source.kind==="folder"){openWorkspace("clips");return;}
        if (!current) return void message.warning("请先选一集");
        if (!production) return void message.warning("本集制作稿尚未就绪，无法导出");
        invalidateJianying();
        setJianyingOpen(true);
    };
    /** 显式预检：调真预检 API，拿逐段 included/reason/stale 与内容 revision。 */
    const runJianyingPrecheck = async () => {
        if (!current || jianyingRootProblem(jianyingRoot) || jianyingLoading || jianyingBusy) return;
        invalidateJianying();
        const requestId = jianyingRequestId.current;
        setJianyingLoading(true);
        try {
            const { preview } = await previewJianyingDraft(current.id as never, {
                draftRoot: jianyingRoot.trim(), captions: jianyingCaptions,
            });
            if (jianyingRequestId.current === requestId) setJianyingPreview(preview);
        } catch (error) {
            if (jianyingRequestId.current !== requestId) return;
            const text = `预检失败：${(error as Error).message}`;
            setJianyingError(text);
            message.error(text);
        } finally {
            if (jianyingRequestId.current === requestId) setJianyingLoading(false);
        }
    };
    const confirmJianying = async () => {
        if (folderBlock()) return;
        const problem = jianyingRootProblem(jianyingRoot);
        if (problem) return void message.warning(problem);
        if (!jianyingPreview || jianyingBusy) return;
        if (!jianyingReady) return void message.warning("没有可导出的视频段，请先生成或修复素材");
        if (jianyingMissing && !jianyingSkipMissing) return void message.warning(`还有 ${jianyingMissing} 段不可导出，请勾选跳过后再继续`);
        if (jianyingStale && !jianyingSkipStale) return void message.warning(`还有 ${jianyingStale} 段为旧版本，请勾选确认使用旧版本`);
        const requestId = jianyingRequestId.current;
        const ok = await exportJianying("jianying", {
            root: jianyingRoot.trim(), captions: jianyingCaptions,
            revision: jianyingPreview?.revision,
            allowIncomplete: jianyingSkipMissing, allowStale: jianyingSkipStale,
            ...jianyingExtras,
        });
        if (ok && jianyingRequestId.current === requestId) {
            setJianyingRequested(true);
            setJianyingHistoryVersion(v=>v+1);
            try { localStorage.setItem("drama-studio:jianying-root", jianyingRoot.trim()); } catch { /* 隐私模式忽略 */ }
        }
    };
    /** 一键导入剪映：与 ZIP 导出共用同一套预检 / revision 防篡改 / 放行，之后由服务端把草稿直接写进剪映草稿目录并登记草稿列表。 */
    const confirmJianyingImport = async () => {
        if (folderBlock()) return;
        const problem = jianyingRootProblem(jianyingRoot);
        if (problem) return void message.warning(problem);
        if (!current) return void message.warning("请先选一集");
        if (!jianyingPreview || jianyingBusy) return;
        if (!jianyingReady) return void message.warning("没有可导出的视频段，请先生成或修复素材");
        if (jianyingMissing && !jianyingSkipMissing) return void message.warning(`还有 ${jianyingMissing} 段不可导出，请勾选跳过后再继续`);
        if (jianyingStale && !jianyingSkipStale) return void message.warning(`还有 ${jianyingStale} 段为旧版本，请勾选确认使用旧版本`);
        const requestId = jianyingRequestId.current;
        setBusy("import");
        try {
            const handoff=await previewJianyingDelivery(current.id as never,{draftRoot:jianyingRoot.trim(),captions:jianyingCaptions,revision:jianyingPreview.revision,mode:"local_import"});
            if(handoff.manifest.episodeId!==current.id||handoff.preflightRevision!==jianyingPreview.revision)throw new Error("交付计划已变化，请重新检查");
            const { result } = await importJianyingDraftLocal(current.id as never, {
                draftRoot: jianyingRoot.trim(), captions: jianyingCaptions,
                revision: jianyingPreview.revision,
                deliveryRevision:handoff.revision,
                allowIncomplete: jianyingSkipMissing, allowStale: jianyingSkipStale,
            });
            if (jianyingRequestId.current === requestId) {
                setJianyingImported(result);
                setJianyingHistoryVersion(v=>v+1);
                setJianyingError("");
            }
            message.success(`已新建剪映草稿：${result.name}（${result.clips} 段视频）`);
            try { localStorage.setItem("drama-studio:jianying-root", jianyingRoot.trim()); } catch { /* 隐私模式忽略 */ }
        } catch (error) {
            const text = `导入剪映失败：${(error as Error).message}`;
            if (jianyingRequestId.current !== requestId) return;
            setJianyingError(text);
            message.error(text);
        } finally {
            setBusy(null);
        }
    };
    /** #5 一键打包全部资产：多选剧集（全选/取消）+ 媒体/提示词选项，选中集逐个产出真实 .mmxpack.zip。 */
    const exportPack = async (episodeIds: string[], opts: { media: boolean; prompts: boolean }) => {
        const chosen = episodes.filter((ep) => episodeIds.includes(ep.id) && ep.shotCount > 0);
        if (!chosen.length) return void message.warning("请先选择至少一个已拆分的剧集");
        if (!opts.media && !opts.prompts) return void message.warning("请至少选择媒体或提示词其中一项");
        setBusy("pack");
        try {
            const files: Record<string, Uint8Array> = {};
            let segmentTotal = 0;
            let refTotal = 0;
            if(source.kind==="folder"){
                const snapshot=source.folder.snapshot;
                if(!snapshot||source.folder.loading||source.folder.conflict||source.folder.error)throw Error("请先核对文件工程");
                const plan=await folderPackPreview(snapshot.sessionId,chosen.map(ep=>ep.id),opts.prompts);
                if(plan.sessionId!==snapshot.sessionId||plan.projectId!==snapshot.project.id||plan.revision!==snapshot.revision)throw Error("文件工程已变化，请刷新后再打包");
                const read=async(ref:{file:string;sha256:string})=>{
                    const row=snapshot.media.find(m=>m.file===ref.file&&m.sha256===ref.sha256),url=row&&folderMedia(snapshot,ref.file);
                    if(!url)throw Error("参考图未核对："+ref.file);
                    const response=await fetch(url);
                    if(!response.ok)throw Error("无法读取参考图："+ref.file);
                    const buffer=await response.arrayBuffer(),actual=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",buffer)),b=>b.toString(16).padStart(2,"0")).join("");
                    if(actual!==ref.sha256)throw Error("参考图已变化："+ref.file);
                    return new Uint8Array(buffer);
                };
                for(const item of plan.episodes){
                    const ep=chosen.find(row=>row.id===item.episodeId);
                    if(!ep)throw Error("打包分集归属已变化");
                    const pack=await buildFolderDirectorPack(item,opts,read);
                    const fileName=`E${String(ep.no).padStart(2,"0")}-${ep.title.replace(/[^\p{L}\p{N}._-]+/gu,"_")}-${plan.revision.slice(0,12)}.mmxpack.zip`;
                    files[fileName]=packToZip(pack);
                    segmentTotal+=pack.timeline.segments.length;refTotal+=pack.groups.reduce((n,g)=>n+g.images.length,0);
                }
            }else for (const ep of chosen) {
                const epProduction = (await fetchEpisodeProduction(ep.id as never)).production;
                if (!epProduction) { message.warning(`第 ${ep.no} 集没有制作稿，已跳过`); continue; }
                const canvasClips = ep.canvasId ? await collectPackClips(ep.canvasId) : null;
                const pack = buildPackFromProduction({
                    title: `第 ${ep.no} 集 ${ep.title}`,
                    production: epProduction as Parameters<typeof buildPackFromProduction>[0]["production"],
                    aspect: studioSettings.videoAspectRatio,
                    canvasClips,
                });
                if (!opts.prompts) {
                    pack.timeline.shots = [];
                    for (const segment of pack.timeline.segments) segment.prompt = "";
                }
                let refCount = 0;
                if (opts.media) {
                    for (const group of pack.groups) {
                        const clip = canvasClips?.get(group.segment.id);
                        if (!clip?.images.length) continue;
                        const media = await buildPackGroupMedia({ groupIndex: group.index, images: clip.images });
                        group.images = media.images;
                        group.segment.refs = media.refs;
                        refCount += media.images.length;
                    }
                    for (const group of pack.groups) {
                        const self = pack.timeline.segments.find((s) => s.id === group.segment.id);
                        if (self) self.refs = group.segment.refs;
                    }
                } else {
                    for (const group of pack.groups) group.images = [];
                }
                const fileName = `E${String(ep.no).padStart(2, "0")}-${ep.title.replace(/[^\p{L}\p{N}._-]+/gu, "_")}-r${epProduction.revision}.mmxpack.zip`;
                files[fileName] = packToZip(pack);
                segmentTotal += pack.timeline.segments.length;
                refTotal += refCount;
            }
            const names = Object.keys(files);
            if (!names.length) throw new Error("没有可打包的剧集");
            const single = names.length === 1;
            const bytes = single ? files[names[0]] : zipSync(files);
            const blob = new Blob([bytes as unknown as BlobPart], { type: "application/zip" });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = single ? names[0] : `影策资产包-共${names.length}集.zip`;
            document.body.appendChild(anchor);
            anchor.click();
            anchor.remove();
            window.setTimeout(() => URL.revokeObjectURL(url), 1500);
            message.success(`资产包已导出（${names.length} 集 · ${segmentTotal} 段 · ${refTotal} 张参考图）`);
            setPackModalOpen(false);
        } catch (error) {
            message.error(`打包失败：${(error as Error).message}`);
        } finally {
            setBusy(null);
        }
    };

    /** #6 导入资产包：先解包并算出真实 plan 供预览，确认前不写入任何数据。 */
    const importPackFile = async (file: File) => {
        if (!current) return void message.warning("请先选一集");
        try {
            const bytes = new Uint8Array(await file.arrayBuffer());
            const pack = zipToPack(bytes);
            if(source.kind==="folder"){
                const snapshot=source.folder.snapshot,target=snapshot?.files.find(row=>row.file===`episodes/${current.id}/episode.json`);
                if(!snapshot||!target||source.folder.error||source.folder.conflict||snapshot.episodes[current.id]?.archivedAt)throw Error("请先核对当前未归档文件工程分集");
                folderImportTarget.current={sessionId:snapshot.sessionId,episodeId:current.id,expectedHash:target.sha256};
            }else folderImportTarget.current=null;
            setImportPack(pack);
            setImportFileName(file.name);
            setImportModalOpen(true);
            setImportRefs(pack.groups.some(group => group.images.length > 0));
            setImportPrompts((source.kind!=="folder"||!current.segmentCount)&&pack.timeline.segments.every(segment => segment.prompt.trim()));
        } catch (error) {
            message.error(`无法读取资产包：${(error as Error).message}`);
        } finally {
            if (packFileRef.current) packFileRef.current.value = "";
        }
    };
    /** #6 确认后按选项写入：参考图入库 + 段提示词/分镜写回制作稿并上画布。 */
    const confirmImportPack = async () => {
        if (!importPack || !current) return;
        if(folderImportTarget.current&&source.kind!=="folder")return void message.warning("导入目标已切换，请重新选择资产包");
        const rawEp = rawEpisodes.find((ep) => ep.id === current.id);
        if (source.kind!=="folder"&&!rawEp) return void message.warning("找不到本集的原始数据");
        if (!importRefs && !importPrompts) return void message.warning("请至少选择一项导入内容");
        setBusy("import-pack");
        try {
            const packName = importFileName.replace(/\.mmxpack\.zip$/i, "").replace(/\.zip$/i, "");
            if(source.kind==="folder"){
                const snapshot=source.folder.snapshot,target=folderImportTarget.current;
                if(!snapshot||!target||snapshot.sessionId!==target.sessionId||current.id!==target.episodeId||source.folder.conflict||source.folder.error)throw Error("导入目标已切换，请重新选择资产包");
                const input=await folderDirectorPackRequest(importPack,{media:importRefs,prompts:importPrompts,packName,episodeId:target.episodeId,expectedHash:target.expectedHash});
                const result=await importFolderPack(target.sessionId,input);
                source.folder.acceptSnapshot(result);
                message.success(`资产包已导入（${result.receipt.clips} 段 · ${result.receipt.shots} 镜 · ${result.receipt.uploaded} 张参考图）`);
                setImportModalOpen(false);setImportPack(null);
                return;
            }
            const result = await importDirectorPackIntoEpisode(rawEp!, importPack, { packName, refs: importRefs, prompts: importPrompts });
            message.success(`资产包已导入（${result.clips} 段 · ${result.shots} 镜 · ${result.uploaded} 张参考图）`);
            if (result.drafts) message.warning(`${result.drafts} 段为草稿，已保留原文，需补齐参考图或六段式 H3 提示词`);
            setImportModalOpen(false);
            setImportPack(null);
            await refreshAll();
        } catch (error) {
            message.error(`导入失败：${(error as Error).message}`);
            await refreshAll();
        } finally {
            setBusy(null);
        }
    };
    const packFileRef = useRef<HTMLInputElement | null>(null);

    /** 影策的每个制作能力直接在制作台详情区原地切换，不跳走、不降级成外链。 */
    const openWorkspace = (next: DirectorWorkspace, focus?: { kind: "shot"; id: string }) => {
        if (!dramaId) return void message.warning("请先选择剧目");
        if (!current) return void message.warning("请先选一集");
        updateQuery(latest => studioWorkspaceSelection(latest,dramaId,current.id,next,focus));
    };

    /** 从待处理卡片跳到某集的指定 workspace（制作=story，审阅=shots）。 */
    const openEpisodeWorkspace = (episodeId: string, next: DirectorWorkspace, segmentFilter?: "outdated") => {
        updateQuery(latest => {
            const params = studioNavigationParams(latest);
            params.delete("studioTab"); params.delete("studioSection");
            params.set("episodeId", episodeId);
            params.set("workspace", next);
            if (next === "shots" && segmentFilter) params.set("studioFilter", segmentFilter);
            return params;
        });
    };

    const openFolderTask=(episodeId?:string,clipId?:string)=>{
        if(!episodeId||!clipId||!folderSnapshot?.episodes[episodeId]?.scenes.some(scene=>folderSnapshot.episodes[episodeId].sceneRecords[scene].clips.some(c=>c.id===clipId)))return void message.warning("原分段已不在当前文件工程，未提交新任务");
        openEpisodeWorkspace(episodeId,"shots");
        setFolderRun({sessionId:folderSnapshot.sessionId,episodeId,clipId});
    };

    /** 待处理 cast_failed：跳项目资产页并选中出错集（真实导航）。 */
    const openAssetsFor = (episodeId?: string) => {
        updateQuery(latest => {
            const params = studioNavigationParams(latest);
            if (episodeId) params.set("episodeId", episodeId);
            params.set("studioTab", "assets"); params.delete("studioSection");
            return params;
        });
        setAssetsInitialSub("library");
        setAssetsInitialKind(undefined);
        setAssetsFocus(null);
    };

    /** 待处理 segment_failed：跳到出错集的对应段并直接打开画布定位到该 Clip（不是只切 workspace）。 */
    const openSegmentFor = async (episodeId?: string, segmentId?: string) => {
        if (!dramaId || !episodeId) return;
        openEpisodeWorkspace(episodeId, "shots");
        if (!segmentId) return;
        const projectId = episodes.find(ep => ep.id === episodeId)?.canvasId;
        if (!projectId || !canvasHost) return;
        const request = ++inboxNavigationRef.current;
        try {
            const scope = [backendUrl, dramaId] as const;
            const [canvas, latest] = await Promise.all([
                queryClient.fetchQuery(studioEpisodeCanvasQuery(scope, episodeId, projectId)),
                queryClient.fetchQuery(studioProductionQuery(scope, episodeId)),
            ]);
            if (request !== inboxNavigationRef.current) return;
            if (canvas?.id !== projectId || latest.episodeId !== episodeId) throw new Error("当前分集画布已变化，请刷新后重试");
            const clip = requireStudioLiveClip(studioLiveClipIndex(canvas.nodes, episodeId, latest.draft as Record<string, unknown>), segmentId);
            canvasHost.openCanvas({ projectId, nodeId: clip.nodeId, segmentId: clip.segmentId });
        } catch (error) {
            if (request === inboxNavigationRef.current) message.warning(`定位该段失败：${(error as Error).message}`);
        }
    };

    const queueEpisode = queueDetail?.episodeId ? episodeById.get(queueDetail.episodeId) : undefined;
    const queueSegmentStep = !queueEpisode?.archived && queueDetail?.segmentId && !queueDetail.segmentUnavailable
        ? (queueDetail.stage === "prompts" ? "prompt" : queueDetail.stage === "video" ? "video" : undefined)
        : undefined;

    const openStudioSegment = async (item: StudioSegmentAddress, origin: "inbox" | "queue" | "hosted") => {
        const episodeId = item.episodeId;
        const episode = episodes.find(candidate => candidate.id === episodeId);
        if (!episodeId || !episode || episode.archived) return void message.warning("该分集已删除或归档，只保留历史失败记录");
        const request = ++inboxNavigationRef.current;
        try {
            // Read through the same cache as the card, so a re-split while the queue was open cannot
            // redirect the editor to an older Clip index. A queued segmentId is a production ID.
            const latest = await queryClient.fetchQuery({ ...studioProductionQuery([backendUrl, dramaId], episodeId), staleTime: 0 });
            if (request !== inboxNavigationRef.current) return;
            const segments = Array.isArray(latest.draft.director?.source?.segments)
                ? latest.draft.director.source.segments as Array<{ id: string }> : [];
            // The canonical v2 payload has no clipGroups. Only read the canvas on demand
            // when an existing H3 node/Clip identity is needed for this navigation.
            const needsCanvas = Boolean(item.nodeId && (item.segmentStep !== "prompt" || !segments.some(segment => segment.id === item.segmentId)));
            const detail = needsCanvas ? await fetchBackendDramaEpisode(episodeId) : undefined;
            if (request !== inboxNavigationRef.current) return;
            if (detail && (!detail.episode || detail.episode.id !== episodeId || !detail.canvas)) {
                return void message.warning("当前剧情段的画布已变更或无法核对，未发起新任务");
            }
            const target = resolveInboxSegmentFocus(item, {
                episodeId: latest.episodeId, canvasId: detail?.episode?.canvasId || episode.canvasId, archived: Boolean(latest.archivedAt),
                segments, clipGroups: detail
                    ? [...studioLiveClipIndex(detail.canvas?.nodes, episodeId, latest.draft as Record<string, unknown>).byTarget.values()]
                        .map(({ targetId, nodeId, segmentId }) => ({ id: targetId, nodeId, segmentId }))
                    : [],
            });
            if (!target) {
                if (origin === "queue") return setQueueDetail(current => current && { ...current, segmentUnavailable: true });
                return void message.warning("该历史段已删除、重新拆分或无法唯一对应当前段，未发起新任务");
            }
            if (origin === "queue" || origin === "hosted") { setQueueDetail(null); setQueueOpen(false); }
            setInboxSegmentFocus(target);
            setEpisodeRailOpen(false);
            openEpisodeWorkspace(episodeId, "shots");
            if (origin === "inbox" && target.step === "video") message.info("请先确认原视频任务已结束，再用本段的生成按钮发起新任务");
        } catch (error) {
            if (request === inboxNavigationRef.current) message.warning(`未能核对当前剧情段，未发起新任务：${(error as Error).message}`);
        }
    };

    const locateQueueTarget = () => {
        if (!queueEpisode || !queueDetail) return;
        if (queueSegmentStep) {
            void openStudioSegment({ episodeId: queueEpisode.id, segmentId: queueDetail.segmentId, segmentStep: queueSegmentStep }, "queue");
            return;
        }
        setQueueDetail(null);
        setQueueOpen(false);
        setEpisodeRailOpen(false);
        setInboxSegmentFocus(null);
        openEpisodeWorkspace(queueEpisode.id, "shots");
    };

    /** 按集核查「打开资产设定」：切回资产库并按资产真值选中；分类用本地 CastKind。 */
    const openAssetSettings = (asset: { assetId: string; name: string; kind: string }) => {
        setAssetsFocus(asset);
        setAssetsInitialKind(asset.kind === "scene" ? "场景" : asset.kind === "prop" ? "道具" : asset.kind === "character" ? "角色" : undefined);
        setAssetsInitialSub("library");
        setTopTab("项目资产");
    };

    /** 与本集「小影/导演」讨论：复用本地导演 agent 面板，带上剧目与本集上下文。 */
    const discussWithDirector = () => {
        if(source.kind==="folder"&&current)return openFolderAuthoring({action:"discuss",episodeId:current.id});
        if (!dramaId || !current) return void message.warning("请先选一集");
        const result = launchPlanningDirector(planningPrompt("script", {
            dramaId,
            name: currentFolder?.name || dramaId,
            pendingEpisodes: episodes.filter((ep) => ep.status === "需要处理").map((ep) => ep.no),
        }));
        if (result === "offline") message.warning("导演 Agent 未连接，请在右侧 Agent 面板先完成连接");
        else if (result === "busy") message.info("导演正在处理上一件事，请稍候");
    };

    /** 镜头级「跟导演讨论」（影策「与小影讨论」）：把当前镜头上下文带进导演对话。 */
    const discussShotWithDirector = (shot: { title?: string; visual?: string; camera?: unknown; duration_seconds?: number; dialogues?: unknown }) => {
        if (!dramaId || !current) return void message.warning("请先选一集");
        const dialogues = Array.isArray(shot.dialogues)
            ? shot.dialogues.map((d: { speaker?: string; text?: string }) => `${d?.speaker || ""}：${d?.text || ""}`.trim()).filter(Boolean).join("；")
            : "";
        const focus = [
            `第 ${current.no} 集「${current.title}」镜头「${shot.title || "未命名"}」`,
            shot.visual ? `画面：${shot.visual}` : "",
            shot.camera ? `运镜：${typeof shot.camera === "string" ? shot.camera : JSON.stringify(shot.camera)}` : "",
            shot.duration_seconds ? `时长：${shot.duration_seconds} 秒` : "",
            dialogues ? `台词：${dialogues}` : "",
        ].filter(Boolean).join("\n");
        if(source.kind==="folder")return openFolderAuthoring({action:"discuss",episodeId:current.id,focus});
        const result = launchPlanningDirector(planningPrompt("script", {
            dramaId,
            name: currentFolder?.name || dramaId,
            pendingEpisodes: episodes.filter((ep) => ep.status === "需要处理").map((ep) => ep.no),
            focus,
        }));
        if (result === "offline") message.warning("导演 Agent 未连接，请在右侧 Agent 面板先完成连接");
        else if (result === "busy") message.info("导演正在处理上一件事，请稍候");
    };

    const handleBatchCreateEpisodes = async () => {
        setBusy("add");
        try {
            const created = await batchCreateEpisodes();
            if (created > 0) {
                message.success(`已按原文批量建 ${created} 集`);
            } else {
                message.info("没有可新建的集（原文已全部建集，或还没有原文）");
            }
        } catch (error) {
            message.error(`批量建集失败：${(error as Error).message}`);
        } finally { setBusy(null); }
    };

    /** 影策 AddEpisodeModal：追加/插入共用同一个原文弹窗；真值由用户填写，提交时写后端落库。 */
    const openEpisodeDraft = (draft: EpisodeDraft) => {
        setEpisodeTitle("");
        setEpisodeFormat("novel");
        setEpisodeText("");
        setEpisodeDraft(draft);
    };

    const handleAddEpisode = (options?: { ignorePlanningGate?: boolean }) => {
        // 影策 episode-rail.tsx:123-124：顶部「+ 添加第 N 集」**不受分集规划门禁**，随时可加；
        // 只有底部整行入口在 planning 时隐藏/禁用（:232）。本地原来两处都卡门禁，导致规划没跑完加不出第 4 集。
        if (source.kind !== "folder" && !options?.ignorePlanningGate && planningState.planDone === false) return void message.warning(PLAN_GATE_TIP_ADD);
        openEpisodeDraft({ mode: "add" });
    };

    /** 单集素材导入的文件解析：TXT/MD/CSV/TSV ≤2MB，UTF-8 失败回退 GBK（与新建页同口径）。 */
    const importEpisodeFile = async (file: File) => {
        if (!EPISODE_TEXT_FILE.test(file.name)) return void message.warning("支持 TXT、Markdown、CSV、TSV 文本文件");
        if (file.size > EPISODE_FILE_MAX_BYTES) return void message.warning("单集文件不超过 2MB");
        try {
            let text = await file.text();
            if (text.includes("\uFFFD")) {
                try { text = new TextDecoder("gbk").decode(await file.arrayBuffer()); } catch { /* 保留 UTF-8 解码结果 */ }
            }
            text = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
            if (!text.trim()) return void message.warning("文件内容为空");
            setEpisodeText(text);
            setEpisodeTitle((prev) => prev || file.name.replace(/\.[^.]+$/, "").slice(0, 60));
        } catch (error) {
            message.error(`读取文件失败：${(error as Error).message}`);
        }
    };

    /** 提交建集：原文去空白计数拦截超限，sourceFormat/sourceText 透传到后端 POST 真落库。 */
    const submitEpisodeDraft = async () => {
        const draft = episodeDraft;
        if (!draft) return;
        const cleanText = episodeText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
        const chars = episodeSourceChars(cleanText);
        if (chars > EPISODE_SOURCE_CHARS)
            return void message.error(`本集原文 ${chars} 字，单集不超过 ${EPISODE_SOURCE_CHARS} 字，请拆成多集分别添加`);
        const owner = pipelineOwner;
        const isAdd = draft.mode === "add";
        const title = episodeTitle.trim();
        const source = { sourceFormat: episodeFormat, sourceText: cleanText };
        setBusy(isAdd ? "add" : "insert");
        try {
            const created = isAdd
                ? await addEpisode(title || undefined, source)
                : await insertEpisode(draft.no!, draft.position!, title || undefined, undefined, source);
            message.success(created
                ? `已${isAdd ? "添加" : "插入"}第 ${created.episodeNumber} 集，原文已保存`
                : `已${isAdd ? "添加" : "插入"}剧集`);
            setEpisodeDraft(null);
            if (created && activePipelineOwner.current === owner) {
                updateQuery(latest => {
                    const next = studioNavigationParams(latest);
                    next.set("episodeId", created.id);
                    return next;
                });
            }
        } catch (error) {
            message.error(`${isAdd ? "添加" : "插入"}失败：${(error as Error).message}`);
        } finally {
            setBusy(null);
        }
    };

    /** 影策详情头：改本集标题，走后端 PATCH，落真实数据。 */
    const handleRenameEpisode = (ep: StudioEpisode) => {
        if (!ep) return;
        setRenaming(true);
    };

    /** 内联保存集标题（对齐影策：失焦/回车保存，Esc 取消）。 */
    const saveEpisodeTitle = async (ep: StudioEpisode, raw: string) => {
        const next = raw.trim();
        setRenaming(false);
        if (!next || next === ep.title) return;
        setBusy("rename");
        try {
            await renameEpisode(ep.id, next);
            message.success("已保存本集标题");
        } catch (error) {
            message.error(`保存失败：${(error as Error).message}`);
        } finally {
            setBusy(null);
        }
    };

    const handleRetryAll = () => {
        if (!batchRecoveryJobs.size || busy || bulkRetryInFlight.current || retryConfirmOpen.current) return;
        retryConfirmOpen.current = true;
        const jobs = [...batchRecoveryJobs.values()];
        modal.confirm({
            title: `重新排队 ${jobs.length} 项已确认的失败作业？`,
            content: <div className="space-y-1">
                <p>仅提交以下已确认身份的失败作业（含本页折叠项），重置其尝试次数。历史日志、待核对及已达上限的作业不在这批。</p>
                {unlistedRetryJobs > 0 ? <p>后端另统计 {unlistedRetryJobs} 项未列出身份，本次不会提交。</p> : null}
                <ul className="list-disc pl-4">{jobs.slice(0, 8).map(item => <li key={item.id}>{item.title}</li>)}</ul>
                {jobs.length > 8 ? <p>另有 {jobs.length - 8} 项已确认身份的折叠作业。</p> : null}
                {paused ? <p>整剧保持暂停，只重新排队已选作业。</p> : null}
            </div>,
            okText: "确认重新排队", cancelText: "取消",
            afterClose: () => { retryConfirmOpen.current = false; },
            onOk: () => handleRetryJobs(jobs, false),
        });
    };

    const changePipeline = async (action: PipelineRequest["action"], includeBatch = false, wholeDrama = false, startTargets?: string[]) => {
        if (folderBlock() || !dramaId || cannotToggle || (startTargets && !startTargets.length) || activePipelineOwner.current !== pipelineOwner || pipelineSubmitInFlight.current === pipelineOwner) return;
        const owner = pipelineOwner;
        pipelineSubmitInFlight.current = owner;
        setRequest({ owner, action, state: "submitting" });
        pipelineReadVersion.current++;
        try {
            const running = includeBatch && batches.find(b => ["running", "checking", "compiling", "applying"].includes((b.status || "").toLowerCase()));
            if (running && action !== "开始制作") { /* hosted toggle removed with hosted-episode feature */ }
            if (activePipelineOwner.current !== owner) return;
            const result = action === "开始制作" ? await startDramaPipeline(dramaId, startTargets ? { ...pipelineOpts, episodes: startTargets } : pipelineOpts)
                : action === "暂停" ? await pauseDramaPipeline(dramaId) : await resumeDramaPipeline(dramaId, wholeDrama ? "drama" : "current");
            if (activePipelineOwner.current !== owner) return;
            if (result?.ok === false) {
                const reason = "error" in result ? String(result.error) : "后台未受理请求";
                setRequest({ owner, action, state: "rejected", error: reason });
                message.error({ key: owner, content: `${action}失败：${reason}` });
            } else {
                if (!result?.ok || ("dramaId" in result && result.dramaId !== dramaId)) throw new Error("未收到有效回执");
                setRequest({ owner, action, state: "accepted" });
                message.success({ key: owner, content: action === "开始制作" ? `后台已受理制作请求（${pipelineModeLabel}）` : `后台已受理“${action}”` });
            }
        } catch (error) {
            if (activePipelineOwner.current !== owner) return;
            const rejected = error instanceof BackendApiError && error.status >= 400 && error.status < 500;
            if (rejected) {
                const reason = String(error.details.error || error.message);
                setRequest({ owner, action, state: "rejected", error: reason });
                message.error({ key: owner, content: `${action}失败：${reason}` });
            } else {
                setRequest({ owner, action, state: "unknown" });
                message.warning({ key: owner, content: `尚未确认“${action}”是否成功，正在核对后台状态。` });
            }
        } finally {
            // POST 成功、回读失败：保留“已受理”，不能误报“开始制作失败”或允许重复启动。
            try { await readPipeline(); } finally {
                if (pipelineSubmitInFlight.current === owner) pipelineSubmitInFlight.current = null;
            }
        }
    };
    const handleTogglePause = () => changePipeline(runLabel, true);
    const confirmWholeDrama = () => modal.confirm({
        title: "继续整剧制作？",
        content: "扩大执行范围至全部未归档分集；后台将按待处理条件推进，可能派发尚未完成的生成任务。",
        okText: "继续整剧", cancelText: "取消",
        onOk: () => changePipeline("继续制作", false, true),
    });


    /** Revalidate the captured job list before writing, and acknowledge only matching Backend receipts. */
    const handleRetryJobs = async (items: StudioInboxItem[], includeExhausted: boolean) => {
        if (source.kind === "folder") return "ended" as const;
        if (!dramaId || !items.length || bulkRetryInFlight.current || retryOwnerRef.current !== pipelineOwner) return;
        bulkRetryInFlight.current = true;
        setBusy("retry");
        try {
            const snapshot = await fetchDramaPipelineStatus(dramaId);
            if (retryOwnerRef.current !== pipelineOwner || useBackendStore.getState().url !== backendUrl) return;
            if (!snapshot.ok) throw new Error("暂时无法核对失败作业，未提交重试");
            const safe = studioRetryCandidates(pipelineRecoveryItems(snapshot, episodes), includeExhausted);
            const failures: Array<{ id: string; title: string; reason: string }> = [];
            const ready = items.filter(item => {
                if (item.jobId && sameRetryFailure(item, safe.get(item.jobId))) return true;
                failures.push({ id: item.id, title: item.title, reason: "当前状态或归属已变化，未重新排队" });
                return false;
            });
            let requeued = 0;
            const uncertain: StudioInboxItem[] = [];
            for (const item of ready) {
                try {
                    if (retryOwnerRef.current !== pipelineOwner || useBackendStore.getState().url !== backendUrl) throw new Error("剧目或后端已切换，未提交");
                    const res = await retryDramaPipelineJob(dramaId, item.jobId!, item.retryVersion);
                    const matches = item.retryTargetId
                        ? res?.jobId === item.retryTargetId && res.retriedCastJobId === item.jobId
                        : res?.jobId === item.jobId || (!item.retryVersion && item.kind === "cast_failed" && item.episodeId
                            && res?.jobId === `${dramaId}:${item.episodeId}:assets` && res.retriedCastJobId === item.jobId);
                    if (res?.ok && matches) requeued += 1;
                    else uncertain.push(item);
                } catch (error) {
                    // A dropped response is not a rejected write. Never replay the POST here.
                    if (error instanceof BackendApiError && (error.status === 0 || error.status === 408 || error.status >= 500)) uncertain.push(item);
                    else failures.push({ id: item.id, title: item.title, reason: (error as Error).message });
                }
            }
            if (retryOwnerRef.current !== pipelineOwner || useBackendStore.getState().url !== backendUrl) return;
            const next = await fetchDramaPipelineStatus(dramaId).catch(() => null);
            if (retryOwnerRef.current !== pipelineOwner || useBackendStore.getState().url !== backendUrl) return;
            if (next?.ok) setPipeline(next);
            const observations = uncertain.map(item => ({
                id: item.id, title: item.title, reason: studioRetryObservation(next, item.retryTargetId || item.jobId!),
            }));
            if (failures.length || observations.length) modal.info({
                title: `已确认重新排队 ${requeued} 项${failures.length ? ` · ${failures.length} 项未重新排队` : ""}${observations.length ? ` · ${observations.length} 项未收到回执` : ""}`,
                content: <ul className="max-h-60 space-y-1 overflow-auto">{[...failures, ...observations].map(failure => <li key={failure.id}>{failure.title}：{failure.reason}</li>)}</ul>,
            });
            else if (requeued > 0) message.success(`已确认重新排队 ${requeued} 项（尝试次数已重置）`);
            await refreshAll().catch(() => undefined);
        } catch (error) {
            message.error(`未能重新排队：${(error as Error).message}`);
        } finally {
            bulkRetryInFlight.current = false;
            setBusy(null);
        }
    };

    const confirmRetryJob = (item: StudioInboxItem) => {
        if (folderBlock() || !studioRetryCandidates([item], true).size || busy || bulkRetryInFlight.current || retryConfirmOpen.current) return;
        retryConfirmOpen.current = true;
        modal.confirm({
            title: `重试：${item.title}？`,
            content: `${item.retryExhausted ? "这项已达重试上限。确认后将重置尝试次数并重新入队。" : "将重置该作业尝试次数并重新入队。"}${paused ? "整剧保持暂停。" : ""}`,
            okText: item.retryExhausted ? "手动重试" : "确认重试", cancelText: "取消",
            afterClose: () => { retryConfirmOpen.current = false; },
            onOk: () => handleRetryJobs([item], true),
        });
    };

    const completed = episodes.filter(ep => ep.archived || Boolean(ep.episodeFinalStorageKey && !ep.finalStale) || (ep.segmentCount > 0 && ep.videoReady === ep.segmentCount)).length;
    const total = episodes.length;
    const progressPct = total ? Math.round((completed / total) * 100) : 0;
    const queuePipeline = useMemo(() => pipeline ? { ...pipeline, segmentJobs: currentSegmentJobs } : null, [pipeline, currentSegmentJobs]);
    const bottom = useMemo(() => studioProgressCounts(queuePipeline, clipTaskIndex, pipeline), [queuePipeline, clipTaskIndex, pipeline]);
    const folderPaused=folderQueueData?.runs.some(r=>r.state==="paused")??false;
    const folderProgressState = folderQueueError ? {state:"unavailable" as const,label:"状态不可用",heading:"状态不可用",description:folderQueueError}
        : !folderQueueData ? {state:"checking" as const,label:"查询中",heading:"读取文件工程任务",description:"正在读取原任务队列。"}
        : folderCounts.running ? {state:"active" as const,label:"制作中",heading:"后台生产",description:`${folderCounts.running} 项正在执行或归档。`}
        : folderPaused ? {state:"paused" as const,label:"已暂停",heading:"后台生产已暂停",description:"在整集生产中继续或取消。"}
        : folderCounts.exceptions ? {state:"failed" as const,label:"有待处理项",heading:"存在生产异常",description:`${folderCounts.exceptions} 项需要检查原任务或选片。`}
        : folderCounts.waiting ? {state:"queued" as const,label:"等待中",heading:"后台生产等待",description:`${folderCounts.waiting} 项等待执行或依赖。`}
        : total&&completed===total ? {state:"done" as const,label:"可审片",heading:"当前选片已齐",description:"可以连续审片，无需整集合成。"}
        : {state:"ready" as const,label:"待生成",heading:"文件工程已打开",description:"选择分集、核对输入后提交后台生产。"};
    const progress = source.kind==="folder"?{...folderProgressState,bible:"idle" as const,plan:"idle" as const,failedJobId:undefined}:deriveStudioProgress({
        pipeline, counts: bottom, request: pipelineRequest, unavailable: !connected || pipelineReadFailed,
        pauseReason: pauseReasonLabel(backendPauseReason), awaitingMedia, completed: pipelineAllDone,
    });
    const genesisRetry = progress.failedJobId
        ? studioRetryCandidates(formalRecoveryItems, true).get(progress.failedJobId) : undefined;
    const runLabel = pipelineState === "draft" || pipelineState === "completed" ? "开始制作" : paused ? "继续制作" : "暂停";
    const cannotToggle = !dramaId || !connected || !pipelineState || progress.state === "checking" || pipelineBusy || progress.state === "unavailable";
    const scopeText = pipeline?.activeScope?.kind === "episode" || pipeline?.activeScope?.kind === "manual"
        ? (pipeline.activeScope.episodeIds.length ? `当前授权 ${pipeline.activeScope.episodeIds.length} 集` : "当前授权范围")
        : "整剧";
    const runScopeTitle = runLabel === "暂停" ? "暂停整剧自动派发"
        : runLabel === "继续制作" ? `继续制作（${scopeText}）` : "开始整剧制作";
    const pipelineLabel = pipelineBusy ? "处理中…" : runScopeTitle;
    const currentDisplayStatus = current ? episodeDisplayStatus(current, episodeScheduler.get(current.id), {
        reviewing, rendering, failed: failedEpisodeIds.has(current.id), awaitingMedia: awaitingMediaIds.has(current.id),
    }) : undefined;
    const currentChanged = currentDisplayStatus?.changedCount ?? 0;
    const currentStatusText = currentDisplayStatus?.text;

    // 时长读取顶层镜头，兼容 v2 director.source。
    const draft = (production?.draft || {}) as Record<string, unknown>;
    const directorSource = (draft.director as Record<string, unknown> | undefined)?.source as Record<string, unknown> | undefined;
    const shots = Array.isArray(draft.shots) ? draft.shots : Array.isArray(directorSource?.shots) ? directorSource!.shots : [];
    // 影策详情头显示时长：帧按制作稿 fps_num/fps_den 换算（默认 24）。
    const headDurationSec = shots.reduce<number>((sum, s) => sum + authorDurationSeconds(s as Record<string, unknown>, directorSource), 0);

    const inbox = useMemo<StudioInboxItem[]>(() => {
        const coveredRuntime = new Set(formalRecoveryItems.filter(item => item.runtimeTaskId)
            .map(item => JSON.stringify([item.episodeId, item.runtimeTaskId, item.segmentStep])));
        const history = hookInbox.filter(item => !item.runtimeTaskId
            || !coveredRuntime.has(JSON.stringify([item.episodeId, item.runtimeTaskId, item.segmentStep]))).map(item =>
            item.logOnly && item.segmentStep === "video" && isVideoObservationFailure(item.detail)
                ? { ...item, observationOnly: true } : item);
        return [...formalRecoveryItems, ...history];
    }, [hookInbox, formalRecoveryItems]);
    const bulkRetryableCount = source.kind==="folder"?0:batchRecoveryJobs.size;

    // 底部队列失败项：覆盖 inbox 全部真实失败 kind（cast_failed 参考图 / segment_failed 段视频 /
    // episode_error 分集错误 / job_failed 任务失败），排除 stage_gap（规划缺口非生成失败）。
    // 之前只取 episode_error|job_failed，漏掉 cast_failed（如缺主图1参考图）→ 队列显示「无失败任务」但「待重试6」。
    // 底部「待重试」与失败页签单一真值：作业失败取 pipeline，单独提交的段失败取当前段卡状态。
    // generation_logs 派生的历史失败（无段归属的预设下线日志等）只留待处理页卡片，不进队列失败页签、
    // 不进待重试计数——否则失败页签数能大于 jobCounts.failed（2026-12-12 实证：待重试5 vs 作业 failed=1）。
    // 单独提交失败没有流水线作业行；保留 state 派生的 logOnly 段失败，流水线段行按段和操作去重。
    const errorInbox = useMemo(() => inbox.filter((item) => {
        if (item.kind === "stage_gap") return false;
        if (item.kind === "segment_failed") return Boolean((item.logOnly||item.folderState) && item.segmentId);
        if (item.kind === "job_failed") return true;
        return Boolean((item as { jobId?: string }).jobId);
    }), [inbox]);
    const currentIssues = useMemo(() => {
        if (!current) return [];
        const reasons = errorInbox.filter(item => item.episodeId === current.id).map(item => item.detail || item.title);
        if (current.error) reasons.push(current.error);
        return [...new Set(reasons.filter(Boolean))].map(reason => ({ reason }));
    }, [current, errorInbox]);

    // 影策 awaitingMedia = 本地 status「待生成」：已拆镜有镜头、但尚未发布成片（publishedVersion===0）。
    // 见 use-studio-data.ts:205 状态派生；stage=video 反而是"已发布成片"，不能用来判 awaiting。
    const awaitingCount = studioMediaAdmissionTargets(episodes).length;

    // 底部队列统一视图（对齐影策 queue-bar）：errorInbox + 批次，带筛选状态。
    // 时间字段全部来自后端按作业补的真值（pipeline.jobs / generation_logs），缺失才留空显示「—」。
    // 影策队列行 = DramaJob（流水线作业 + 失败 inbox + 批次），不把 generation_logs 的单次模型请求当行。
    const QUEUE_ALL_LIMIT = 120;
    // 状态栏与展开列表共享同一份去重后的行；排序与段名格式化仍仅在展开时执行。
    const selectedQueueId = queueDetail?.id;
    const queueBaseRows = useMemo<QueueJob[]>(() => {
        // 每行只显示本作业的等待原因；同集/同阶段不是同一次运行。
        const segmentRows = currentSegmentJobs;
        const liveJobs = new Set([...(pipeline?.jobs || []).filter(j => !String(j.stage || "").startsWith("segment_")).map(j => j.id), ...segmentRows.map(j => j.jobId)].filter(Boolean));
        const queueJobs: QueueJob[] = [
            // Preserve formal failures even if a partial status response omitted their job row.
            // A present source row takes precedence; the inbox remains a fallback, not a second task.
            ...[...errorInbox, ...formalRecoveryItems.filter(item => item.kind === "segment_failed")].filter(it => !it.jobId || !liveJobs.has(it.jobId)).map((it) => {
                const jobId = it.jobId || (it.id.startsWith("pipeline:") ? it.id.slice("pipeline:".length) : "");
                const job = jobId ? (pipeline?.jobs || []).find((j) => String(j.id || "") === jobId) : undefined;
                return {
                    id: it.id, title: it.title, error: it.detail || "", prompt: undefined,
                    status: "failed", episodeId: it.episodeId, jobId: it.jobId, logOnly: it.logOnly, generationLogId: it.logId,
                    kind: it.kind === "cast_failed" ? "参考图失败"
                        : it.kind === "segment_failed" ? (it.segmentStep === "prompt" ? "段提示词失败" : "段视频失败")
                            : it.kind === "job_failed" ? "任务失败"
                                : it.kind === "stage_gap" ? "阶段缺口" : "分集错误",
                    ...(it.kind === "segment_failed" ? {
                        stage: it.segmentStep === "prompt" ? "prompts" : "video",
                        segmentId: it.segmentId,
                        titleTargetId: it.currentSegmentId,
                        isSegment: true,
                        runtimeTaskId: it.runtimeTaskId,
                    } : {}),
                    ...(job ? {
                        stage: String(job.stage || "") || undefined,
                        attempt: Number(job.attempt) || 0,
                        createdAt: job.createdAt ? String(job.createdAt) : undefined,
                        startedAt: job.startedAt ? String(job.startedAt) : undefined,
                        finishedAt: job.finishedAt ? String(job.finishedAt) : undefined,
                        durationMs: typeof job.durationMs === "number" ? job.durationMs : undefined,
                        runtimeTaskId: job.runtimeTaskId ? String(job.runtimeTaskId) : undefined,
                        rawAttempts: job.attempts,
                        scriptExecution: job.scriptExecution as QueueJob["scriptExecution"],
                    } : {}),
                };
            }),
            ...batches.map((b) => ({
                id: b.runId, title: `批次 v${b.version} · ${b.targets?.length || 0} 目标`,
                error: b.error || "", status: (b.status || "").toLowerCase(), episodeId: b.episodeId,
                // 批次没有「提示词」：plan 是编排器内部计划，塞进 prompt 会让详情标题与内容不符（影策 job-detail 的提示词是真发出去的 prompt）。
                kind: "批次生成", createdAt: b.createdAt, batchTargetIds: b.targets, batchSubmitted: b.submitted,
            })),
            // 影策 queue-bar.tsx:86-105：队列行只有真实作业（DramaJob），等待原因写在行内 wait 上。
            // 不再伪造「等待汇总」行——上游未完成的排队作业本身就是真作业，保留它自己的一行。
            // 流水线阶段作业（script/assets/prompts/video/render）是真正在跑的操作，
            // 后端 status.jobs 已带 stage/status/attempt/error/episodeId 与 createdAt/startedAt/finishedAt/durationMs。
            // 直接使用本剧目的完整作业序列，筛选、排序后再对「全部」视图限量。
            ...(pipeline?.jobs || [])
                // P4：段级作业由下方 segmentRows 统一展示（那里带单段时间/模型/产物），
                // 避免同一段在集级作业映射里重复出现一行。
                .filter((j) => !String(j.stage || "").startsWith("segment_"))
                .map((j) => {
                const stage = String(j.stage || "");
                const ep = episodeById.get(String(j.episodeId || ""));
                const status = String(j.status || "").toLowerCase();
                const err = j.error ? String(j.error) : "";
                const durationMs = typeof j.durationMs === "number" ? j.durationMs : undefined;
                // 集已删除时 episodeById 查不到；后端 label 自带集号，用它当标题真值。
                // 历史作业 label 是英文 stage 码（旧版本入库），统一映射成中文；新行已是中文，映射不到就原样用。
                const labelRaw = String(j.label || "");
                const base = labelRaw && !PIPELINE_STAGE_LABEL[stage]
                    ? labelRaw
                    : labelRaw.replace(/\b(script|assets|prompts|video|render|review)\b/g, (m) => PIPELINE_STAGE_LABEL[m] || m)
                        || `${ep ? `第 ${ep.no} 集` : "剧目"} · ${PIPELINE_STAGE_LABEL[stage] || stage || "作业"}`;
                return {
                    id: `pipeline:${String(j.id || "")}`, jobId: String(j.id || "") || undefined,
                    title: `${base}${Number(j.attempt) > 1 ? `（第 ${j.attempt} 次）` : ""}`,
                    error: err, status, episodeId: j.episodeId ? String(j.episodeId) : undefined,
                    kind: PIPELINE_STAGE_LABEL[stage] || undefined,
                    stage, attempt: Number(j.attempt) || 0,
                    waitKind: studioQueueWaitKind(j), waitReason: j.waitReason ? String(j.waitReason) : undefined,
                    runtimeTaskId: j.runtimeTaskId ? String(j.runtimeTaskId) : undefined,
                    createdAt: j.createdAt ? String(j.createdAt) : undefined,
                    startedAt: j.startedAt ? String(j.startedAt) : undefined,
                    finishedAt: j.finishedAt ? String(j.finishedAt) : undefined,
                    durationMs,
                    // 逐次尝试记录：后端 attempts_json 投影，旧作业没有该字段 → 空数组（详情里如实说明未采集）。
                    rawAttempts: j.attempts,
                    scriptExecution: j.scriptExecution as QueueJob["scriptExecution"],
                } as QueueJob;
            }),
            // 段级记录（对齐影策每集每段的「视频提示词 / 视频」job 行）：后端从 segment.state 派生，
            // 并把该段最近一次生成日志（时间/耗时/模型/taskId/提示词）按「画布段 id」桥接回填，
            // 日志字段只供展示；停止操作只认当前作业的 jobId 与 stopVersion。
            ...segmentRows.map((j) => {
                    const stage = String(j.stage || "");
                    return {
                        id: String(j.id || ""),
                        historicalSegmentJob: j.historicalSegmentJob === true,
                        jobId: typeof j.jobId === "string" ? j.jobId : undefined,
                        stopVersion: typeof j.stopVersion === "string" && /^[0-9a-f]{64}$/i.test(j.stopVersion) ? j.stopVersion : undefined,
                        title: String(j.label || "段任务"),
                        error: j.error ? String(j.error) : "",
                        status: String(j.status || "").toLowerCase(),
                        episodeId: j.episodeId ? String(j.episodeId) : undefined,
                        kind: stage === "video" || stage === "segment_video" ? "段视频" : "段提示词",
                        isSegment: true,
                        stage: stage || undefined,
                        waitKind: studioQueueWaitKind(j),
                        waitReason: j.waitReason ? String(j.waitReason) : undefined,
                        createdAt: j.createdAt ? String(j.createdAt) : undefined,
                        startedAt: j.startedAt ? String(j.startedAt) : undefined,
                        finishedAt: j.finishedAt ? String(j.finishedAt) : undefined,
                        durationMs: typeof j.durationMs === "number" ? j.durationMs : undefined,
                        runtimeTaskId: j.runtimeTaskId ? String(j.runtimeTaskId) : undefined,
                        model: j.model ? String(j.model) : undefined,
                        workflow: j.workflow ? String(j.workflow) : undefined,
                        prompt: j.prompt ? String(j.prompt) : undefined,
                        segmentId: j.segmentId ? String(j.segmentId) : undefined,
                        attempt: Number(j.attempt) || 0,
                        rawAttempts: j.attempts,
                        inputs: Array.isArray(j.inputs) ? (j.inputs as Array<Record<string, unknown>>) : undefined,
                        outputs: Array.isArray(j.outputs) ? (j.outputs as Array<Record<string, unknown>>) : undefined,
                        inputCounts: j.inputCounts && typeof j.inputCounts === "object" ? (j.inputCounts as Record<string, unknown>) : undefined,
                        generationLogId: j.generationLogId ? String(j.generationLogId) : undefined,
                    } as QueueJob;
                }),
        ];
        // 三个页签都是同一批流水线作业，只是过滤状态不同；按 id 去重后按状态桶+真实时间排序。
        const clipsByTask = new Map(clipMedia.filter(clip => clip.canvasTaskId)
            .map(clip => [clip.canvasTaskId, clip]));
        for (const task of studioCanvasQueue(queuePipeline, clipTaskIndex)) {
            const clip = clipsByTask.get(task.taskId);
            const titleClip = task.kind === "video" ? resolveQueueClip(clipMedia, task) : undefined;
            queueJobs.push({
                id: `canvas:${task.taskId}`,
                title: task.kind === "parent"
                    ? `第${current?.no ?? "?"}集 · H3 视频批次`
                    : `第${current?.no ?? "?"}集 · ${clip?.title || "段视频"}`,
                status: task.status, error: "", kind: task.kind === "parent" ? "H3 视频批次" : "段视频",
                episodeId: current?.id, stage: task.kind === "video" ? "video" : undefined,
                segmentId: clip?.targetId, runtimeTaskId: task.taskId,
                isSegment: task.kind === "video", segmentTitle: titleClip?.title, titleTargetId: titleClip?.targetId,
                waitKind: task.waitKind, waitReason: task.waitReason, createdAt: task.createdAt,
            });
        }
        return studioQueueProjection(queueJobs);
    }, [errorInbox, formalRecoveryItems, batches, pipeline, queuePipeline, currentSegmentJobs, episodeById, clipTaskIndex, clipMedia, current?.id, current?.no]);
    const retryCount = useMemo(() => queueBaseRows.filter(row => studioQueueMatches(row, "failed")).length, [queueBaseRows]);
    const unlistedFailureCount = unlistedStudioFailures(pipeline?.jobCounts ? Math.max(0, (pipeline.jobCounts.currentFailed ?? (pipeline.jobCounts.failed - (pipeline.jobCounts.historicalVerificationFailures ?? 0) - (pipeline.jobCounts.historicalSegmentFailures ?? 0)))) : undefined, queueBaseRows.filter(row => studioQueueMatches(row, "failed")));
    const queueRows = useMemo(() => !queueOpen && !selectedQueueId ? [] : queueBaseRows.map(j => ({
        ...j, attempts: queueAttemptsOf(j.rawAttempts), kind: j.aggregateFailure ? "批次汇总" : j.kind,
        title: studioQueueTitle(j, j.episodeId ? episodeById.get(j.episodeId)?.no : undefined,
            j.episodeId ? prodByEpisodeId.get(j.episodeId) : undefined),
    })), [queueOpen, selectedQueueId, queueBaseRows, episodeById, prodByEpisodeId]);

    const currentQueueDetail = selectedQueueId ? queueRows.find(row => row.id === selectedQueueId) : undefined;
    const cancelInFlight = useRef(false);
    const selectedSegment = Boolean(queueDetail?.id.startsWith("seg:"));
    const activeSegment = selectedSegment && (currentQueueDetail?.status === "queued" || currentQueueDetail?.status === "running");
    // A seg: row identifies a slot, not an attempt. Never retarget an already-open detail to a replacement.
    const stopTarget: { jobId: string; stopVersion?: string } | undefined =
        activeSegment && queueDetail?.jobId && queueDetail.stopVersion && currentQueueDetail?.jobId === queueDetail.jobId
            && currentQueueDetail.stopVersion === queueDetail.stopVersion ? { jobId: queueDetail.jobId, stopVersion: queueDetail.stopVersion }
        : currentQueueDetail?.status === "queued" && currentQueueDetail.id.startsWith("pipeline:")
            ? { jobId: currentQueueDetail.id.slice("pipeline:".length) } : undefined;
    const handleStopQueueJob = async () => {
        if (!dramaId || !stopTarget?.jobId || busy || cancelInFlight.current || useBackendStore.getState().url !== backendUrl) return;
        cancelInFlight.current = true;
        setBusy("cancel-job");
        try {
            const result = await cancelDramaPipelineJob(dramaId, stopTarget.jobId, stopTarget.stopVersion);
            if (activePipelineOwner.current !== pipelineOwner) return;
            if (result.canceled) message.success(result.message || t("studioLayout.queueStopAccepted"));
            else message.warning(result.message || t("studioLayout.queueStopChanged"));
            setQueueDetail(null);
        } catch (error) {
            if (activePipelineOwner.current !== pipelineOwner) return;
            if (error instanceof BackendApiError && error.status === 409) message.warning(t("studioLayout.queueStopChanged"));
            else if (error instanceof BackendApiError && error.status === 0) message.warning(t("studioLayout.queueStopUnknown"));
            else message.error(error instanceof Error ? error.message : String(error));
        } finally {
            if (activePipelineOwner.current === pipelineOwner) await Promise.allSettled([readPipeline(), refreshAll()]);
            cancelInFlight.current = false;
            setBusy(current => current === "cancel-job" ? null : current);
        }
    };

    // The detail may stay open while a wait clears, including after its row leaves the active tab.
    useEffect(() => {
        const fresh = currentQueueDetail;
        if (fresh) setQueueDetail(previous => {
            if (previous?.id !== fresh.id) return previous;
            // The hook can return a new empty batches array each render. Do not
            // synchronously republish an unchanged modal snapshot.
            if (previous.title === fresh.title && previous.status === fresh.status && previous.waitKind === fresh.waitKind && previous.waitReason === fresh.waitReason
                && previous.error === fresh.error && previous.runtimeTaskId === fresh.runtimeTaskId && previous.attempt === fresh.attempt
                && previous.finishedAt === fresh.finishedAt && previous.generationLogId === fresh.generationLogId
                && JSON.stringify(previous.scriptExecution) === JSON.stringify(fresh.scriptExecution) && previous.model === fresh.model && previous.historicalSegmentJob === fresh.historicalSegmentJob
                && JSON.stringify(previous.rawAttempts) === JSON.stringify(fresh.rawAttempts)) return previous;
            return { ...fresh, jobId: previous.jobId, stopVersion: previous.stopVersion, segmentUnavailable: previous.segmentUnavailable };
        });
    }, [currentQueueDetail]);

    const filteredQueue = useMemo(() => {
        if (!queueOpen) return [];
        const rows = queueRows.filter(j => studioQueueMatches(j, queueFilter));
        const ordered = orderStudioQueue(rows);
        return queueFilter === "all" ? ordered.slice(0, QUEUE_ALL_LIMIT) : ordered;
    }, [queueOpen, queueRows, queueFilter]);

    // 改编提交后把该集的新作业滚进可见区；作业还没到达时保留焦点，等下一次状态刷新再试。
    useEffect(() => {
        if (!queueOpen || !queueFocusEpisode) return;
        const row = Array.from(document.querySelectorAll<HTMLElement>("[data-studio-queue-episode]"))
            .find((el) => el.dataset.studioQueueEpisode === queueFocusEpisode);
        if (!row) return;
        row.scrollIntoView({ block: "nearest" });
        setQueueFocusEpisode(null);
    }, [queueOpen, queueFocusEpisode, filteredQueue]);

    /** 作品/分集方式展示用的真实分集口径（来自 folder.productionPlan.sourceSplit / episodeMode）。 */
    const sourceSplit = (currentFolder?.productionPlan as Record<string, unknown> | undefined)?.sourceSplit as Record<string, unknown> | undefined;
    const planMode = (currentFolder?.productionPlan as Record<string, unknown> | undefined)?.episodeMode;
    const studioInfo = {
        dramaName: currentFolder?.name || "",
        episodeCount: episodes.length,
        chapterCount: sourceChapterTruth?.count || 0,
        perEpisode: Number(sourceSplit?.perEpisode) || 1,
        excludedCount: Array.isArray(sourceSplit?.excluded) ? (sourceSplit!.excluded as number[]).length : 0,
        episodeMode: planMode === "auto" ? "auto" as const : "chapter" as const,
        planDone: planningState.planDone,
        planCursor: planningState.planCursor,
        lastChapterIndex: planningState.lastChapterIndex,
    };

    /** 影策：插入集与追加共用同一个原文弹窗，新集取插入位置集号、后面顺延。 */
    const handleInsertEpisode = (no: number, position: "before" | "after") => {
        // 影策 detail.tsx:821：planDone=false（分集规划尚未完成）时禁止插入。
        if (source.kind !== "folder" && planningState.planDone === false) return void message.warning(PLAN_GATE_TIP_INSERT);
        openEpisodeDraft({ mode: "insert", no, position });
    };

    /** 影策删除保护：先做客户端快速初判，最终以服务端 409 EPISODE_CONFIRM_REQUIRED 为准。 */
    const handleRemoveEpisode = (ep: StudioEpisode) => {
        if (ep.jobs.running > 0) return void message.warning(`第 ${ep.no} 集还有 ${ep.jobs.running} 个生成任务进行中，请等完成或先暂停`);
        if (episodes.length <= 1) return void message.warning("作品只剩一集，不能删除");
        // 删除保护用的是「实际制作进度」，不是剧目级 planning 的 stage.done。
        // 从原文直接建、由全自动流水线出片的剧目，planning.topic/outline 从没填过，
        // /drama/:id/stage 会误报「还在规划阶段」，但它早已分集出片——不能因此禁止删除。
        const hasRealProgress = episodes.some((item) =>
            item.shotCount > 0 || item.publishedVersion > 0
            || Boolean(String(item.synopsis || "").trim()) || Boolean(String(item.fullPlot || "").trim()));
        if (source.kind !== "folder" && !hasRealProgress) return void message.warning("本剧还没有任何分集内容，请先在规划台确认分集后再删除");

        // 客户端初判（快速提示用，不是最终口径）：segmentCount / publishedVersion / finalResource。
        // 真值以服务端 dramaEpisodeDeleteGuard 为准；初判漏掉时 409 会把弹窗切成输入确认。
        let hasFinalResource = false;
        try {
            const prod = ep.id === current?.id ? production : undefined; // 当前集直接用缓存，非当前集交给服务端判
            hasFinalResource = Boolean(
                (((prod?.draft as Record<string, any> | undefined)?.director as Record<string, any> | undefined)?.workflow as Record<string, any> | undefined)?.finalResource?.storageKey
            );
        } catch { hasFinalResource = false; }
        const clientReasons = [
            ep.segmentCount > 0 ? `已有 ${ep.segmentCount} 个剧情段` : null,
            ep.publishedVersion > 0 ? `已发布 v${ep.publishedVersion}` : null,
            hasFinalResource ? "已有成片" : null,
        ].filter(Boolean) as string[];

        setEpisodeDeleteTyped("");
        setEpisodeDeleteDraft({
            ep,
            needsTyped: source.kind === "folder" || clientReasons.length > 0,
            confirmText: `第 ${ep.no} 集`,
            reasons: clientReasons,
        });
    };

    /** 真删除：未带/错带确认文字时接住服务端 409，把弹窗动态切成「输入第 N 集」。 */
    const performEpisodeDelete = async (typedText?: string) => {
        const draft = episodeDeleteDraft;
        if (!draft) return;
        const ep = draft.ep;
        setBusy(`del-${ep.id}`);
        try {
            await removeEpisode(ep.id, typedText);
            message.success(source.kind === "folder" ? `已移出第 ${ep.no} 集，原文、视频及历史均已保留，可恢复` : `已删除第 ${ep.no} 集，后续集号已前移；本集原文已退回原著章节`);
            // 影策 detail.tsx:835-840：删后停在原位置的下一集，没有下一集回上一集；不清空 episodeId。
            const idx = episodes.findIndex((item) => item.id === ep.id);
            const neighbor = episodes[idx + 1] || episodes[idx - 1];
            if (ep.id === selectedId && neighbor) selectEpisode(neighbor);
            setEpisodeDeleteDraft(null);
            setEpisodeDeleteTyped("");
        } catch (error) {
            const required = episodeConfirmRequired(error);
            if (required) {
                // 服务端 409 是本集删除保护的唯一真值：reasons/stats 来自后端 dramaEpisodeDeleteGuard。
                const nested = (required as unknown as { details?: { reasons?: string[] } }).details;
                const reasons = (Array.isArray(required.reasons) && required.reasons.length
                    ? required.reasons
                    : Array.isArray(nested?.reasons) ? nested!.reasons! : []);
                setEpisodeDeleteDraft((prev) => prev ? {
                    ...prev,
                    needsTyped: true,
                    serverDriven: true,
                    confirmText: required.confirmText,
                    reasons: reasons.length ? reasons : prev.reasons,
                } : prev);
                setEpisodeDeleteTyped("");
                const serverErrorText = (required as unknown as { error?: string }).error;
                message.warning(serverErrorText || `该集${reasons.join("、") || "已有视频/成片/历史版本"}，请输入「${required.confirmText}」确认删除`);
                return; // 弹窗保持打开，等用户输入正确的确认文字后重发
            }
            message.error(`删除失败：${(error as Error).message}`);
        } finally {
            setBusy(null);
        }
    };

    const confirmEpisodeDelete = () => {
        const draft = episodeDeleteDraft;
        if (!draft) return;
        if (draft.needsTyped) {
            if (compact(episodeDeleteTyped) !== compact(draft.confirmText)) {
                message.error(`输入不匹配，需输入「${draft.confirmText}」`);
                return; // 输入错绝不删
            }
            void performEpisodeDelete(episodeDeleteTyped);
            return;
        }
        // 客户端初判不需输入 → 直接 DELETE；若服务端判定需要确认，409 会在上面切弹窗。
        void performEpisodeDelete();
    };

    // 影策 detail.tsx:821：规划未完成时插入集禁用并给出原因（title）。
    const insertDisabled = source.kind !== "folder" && !planningState.planDone;

    /** 手动归档：走制作稿记录级开关 set_archived。归档后本集只读，并按「已完成」对待。 */
    const handleToggleArchive = async (ep: StudioEpisode) => {
        const next = !ep.archived;
        setBusy(`archive:${ep.id}`);
        try {
            if(source.kind==="folder"){
                const snapshot=source.folder.snapshot,file=snapshot?.files.find(row=>row.file===`episodes/${ep.id}/episode.json`);
                if(!snapshot||!file)throw Error("正式分集文件不存在");
                const result=await setFolderEpisodeArchived(snapshot.sessionId,{episodeId:ep.id,expectedHash:file.sha256,archived:next});
                source.folder.acceptSnapshot(result);
            }else await editEpisodeProduction(ep.id as never, ep.productionRevision ?? 0, [
                { type: "set_archived", archived: next } as never,
            ]);
            await refreshAll();
            message.success(next
                ? `第 ${ep.no} 集已归档，按已完成对待（只读，可随时取消归档）`
                : `第 ${ep.no} 集已取消归档，恢复制作`);
        } catch (error) {
            message.error(`归档操作失败：${(error as Error).message}`);
        } finally {
            setBusy(null);
        }
    };

    const episodeMenu = (ep: StudioEpisode): MenuProps => ({
        items: [
            { key: "before", label: <span title={insertDisabled ? PLAN_GATE_TIP_INSERT : undefined}>在前面插入一集</span>, disabled: insertDisabled, onClick: () => void handleInsertEpisode(ep.no, "before") },
            { key: "after", label: <span title={insertDisabled ? PLAN_GATE_TIP_INSERT : undefined}>在后面插入一集</span>, disabled: insertDisabled, onClick: () => void handleInsertEpisode(ep.no, "after") },
            { type: "divider" },
            { key: "split", label: "拆分本集", disabled: Boolean(busy || ep.archived || ep.segmentCount < 2), onClick: () => { if (!folderBlock()) setEpisodeSplitDraft(ep); } },
            { key: "archive", label: ep.archived ? "取消归档（恢复制作）" : "归档本集（视为已完成）", disabled: Boolean(busy), onClick: () => void handleToggleArchive(ep) },
            { key: "delete", label: source.kind === "folder" ? "移出本集（可恢复）" : "删除本集", danger: true, disabled: episodes.length <= 1 || (source.kind === "folder" && ep.archived), onClick: () => void handleRemoveEpisode(ep) },
        ],
    });

    /** 顶栏「资产包」：影策一键打包/导入/交付，全部接真接口（导演包 zip + 交付包）。 */
    const assetPackMenu: MenuProps = {
        items: [
            { key: "pack", label: "一键打包全部资产", onClick: () => setPackModalOpen(true) },
            { key: "import", label: "导入资产包", onClick: () => {packFileRef.current?.click();} },
            { type: "divider" },
            { key: "delivery", label: "导出导演资料包（创作稿）", onClick: () => void exportJianying("delivery") },
            { key: "jianying", label: <span title="检查可用剧情段、缺段与旧版本后，导出剪映草稿">导出剪映草稿</span>, onClick: () => openJianyingModal() },
        ],
    };

    /** 顶栏「…」→「工具…」：当前集的工具在 Studio 内打开。 */
    const toolsMenu: MenuProps = {
        items: [
            { key: "discuss", label: "与本集导演讨论（小影）", onClick: discussWithDirector },
            { type: "divider" },
            { key: "story", label: "剧本分场", onClick: () => openWorkspace("story") },
            { key: "assets", label: "设定与资产库", onClick: () => openWorkspace("assets") },
            { key: "shots", label: "分镜全屏工作台", onClick: () => openWorkspace("shots") },
            { key: "clips", label: "成片与交付", onClick: () => openWorkspace("clips") },
            // 影策没有这个入口：这是制作稿快照 diff（诊断用），不要与用户可见的「段版本/资产版本」混淆。
            { key: "versions", label: "制作稿快照对比", onClick: () => {
                if (!dramaId) return void message.warning("请先选择剧目");
                if (!current) return void message.warning("请先选一集");
                setVersionCompareOpen(true);
            } },
        ],
    };

    /** 顶栏「…」：本地特有入口（影策没有）全部收进一个菜单，主行右侧只留影策四个动作。 */
    const moreActionsLabel = pipelineRetryableCount > 0
        ? `更多操作：${pipelineLabel} / 重试失败 ${pipelineRetryableCount} / 工具`
        : `更多操作：${pipelineLabel} / 工具`;
    const moreMenu: MenuProps = {
        items: [
            { key: "open-folder-project", icon: <FolderOpen className="size-3.5" />, label: t("folderProject.open"), onClick: () => { void loadCatalog(); setFolderOpenModal(true); } },
            ...(source.kind === "folder" && folderSnapshot?.project.retiredEpisodes?.length ? [{
                key: "restore-folder-episodes", label: "恢复已移出的分集", children: folderSnapshot.project.retiredEpisodes.map(retired=>({key:`restore:${retired.id}`,label:retired.title,onClick:()=>void (async()=>{
                    const manifest=folderSnapshot.files.find(row=>row.file==="project.json");
                    if(!manifest)return;
                    setBusy(`restore:${retired.id}`);
                    try{const next=await changeFolderEpisodeMembership(folderSnapshot.sessionId,{episodeId:retired.id,expectedManifestHash:manifest.sha256,action:"restore"});source.folder.acceptSnapshot(next);message.success(`已恢复 ${retired.title}`);openEpisodeWorkspace(retired.id,"shots");}
                    catch(error){message.error(`恢复失败：${(error as Error).message}`);}finally{setBusy(null);}
                })()}))
            }] : []),
            ...(pipeline?.activeScope?.kind === "episode" ? [{
                key: "resume-whole-drama", label: "继续整剧", disabled: cannotToggle,
                onClick: confirmWholeDrama,
            }] : []),
            {
                key: "pipeline",
                icon: <Zap className="size-3.5" />,
                title: pipelineLabel,
                disabled: cannotToggle,
                label: <span data-studio-pipeline-toggle-menu={pipelineLabel}>{pipelineLabel}</span>,
                onClick: handleTogglePause,
            },
            {
                key: "retry",
                icon: <CircleAlert className="size-3.5" />,
                danger: true,
                title: busy === "retry" ? "重试中…" : `重试流水线里 ${pipelineRetryableCount} 个可重排的失败任务（已达上限的需人工介入）`,
                disabled: pipelineRetryableCount === 0 || busy === "retry",
                label: (
                    <span data-studio-retry-failed-menu={pipelineRetryableCount}>
                        {busy === "retry" ? "重试中…" : `重试失败（${pipelineRetryableCount}）`}
                    </span>
                ),
                onClick: () => void handleRetryAll(),
            },
            { type: "divider" },
            {
                key: "tools",
                icon: <Wand2 className="size-3.5" />,
                title: "工具：影策制作能力（分镜/资产/成片/版本/导演讨论）",
                label: <span data-studio-tools-menu>工具…</span>,
                children: toolsMenu.items ?? [],
            },
        ],
    };

    /** 详情头「…」：本集二级动作（分镜改编 / 拆镜 / 导演讨论）。
     *  影策 detail 头右侧只保留「剧本 / 分镜 / 成片 + 在画布中打开本集」，这三个本地入口原先平铺在
     *  同一行，窄屏会把右缘按钮推出可视区；收进真实菜单后功能不丢，头部也不会被裁。 */
    const detailMoreMenu: MenuProps = {
        items: [
            { key: "adapt", icon: <Wand2 className="size-3.5" />, disabled: !current, label: <span title="切到剧本页改编本集剧本并生成分镜">分镜改编</span>, onClick: () => openWorkspace("story") },
            { key: "split", icon: <Scissors className="size-3.5" />, disabled: !current, label: <span title="把本集分场剧本拆成结构化镜头并同步到画布">拆镜</span>, onClick: () => source.kind==="folder"&&current?openFolderAuthoring({action:"adapt",episodeId:current.id}):setSplitOpen(true) },
            { key: "discuss", icon: <Sparkles className="size-3.5" />, disabled: !current, label: <span title="带上本集上下文打开导演对话，优化台词/动作/景别/运镜">导演讨论</span>, onClick: () => discussWithDirector() },
        ],
    };

    /** 影策状态格子（drama.css:1378-1406）：一格一集，按真实状态着色；选中集 2px 描边；
     *  title / aria-label 带集号+标题+状态，点击切换当前集。格子默认只显示色块，hover 才显示集号。 */
    const renderStatusCell = (ep: StudioEpisode) => {
        const tone = episodeTone(ep, awaitingMediaIds, failedEpisodeIds, episodeScheduler);
        const active = current?.id === ep.id;
        const status = episodeDisplayStatus(ep, episodeScheduler.get(ep.id), { failed: failedEpisodeIds.has(ep.id), awaitingMedia: awaitingMediaIds.has(ep.id) });
        const label = [status.text, status.changedCount ? t("studioLayout.inputsChanged", { count: status.changedCount }) : null].filter(Boolean).join(" · ");
        return (
            <button
                key={ep.id}
                type="button"
                data-studio-status-cell={tone}
                data-studio-status-cell-no={ep.no}
                aria-current={active}
                aria-pressed={active}
                aria-label={`第 ${ep.no} 集 · ${ep.title} · ${label}`}
                title={`第 ${ep.no} 集 · ${ep.title} · ${label}`}
                onClick={() => selectEpisode(ep)}
                style={tone === "ready" ? EPISODE_TONE_READY_STYLE : undefined}
                className={cn(
                    "group flex aspect-square w-full min-w-0 items-center justify-center rounded-[4px] text-[11px] font-semibold tabular-nums transition-colors",
                    EPISODE_TONE_CELL[tone],
                    active && "outline-2 outline-offset-1 outline-foreground",
                )}
            >
                <span className="text-transparent transition-colors group-hover:text-current max-lg:text-current">{ep.no}</span>
            </button>
        );
    };

    /** 影策 episode-rail.tsx:200-216 / drama.css:1242-1314：60px 单行卡，38px 序号列，
     *  标题单行 ellipsis，状态文本与阶段条同处 meta 行两端（列表与网格共用）。 */
    const renderEpisodeCard = (ep: StudioEpisode) => {
        // 影策 episode-rail.tsx:206：总集数 >=100 时集号补三位，否则两位。
        const epNoWidth = episodes.length >= 100 ? 3 : 2;
        const epNoLabel = String(ep.no).padStart(epNoWidth, "0");
        const tone = episodeTone(ep, awaitingMediaIds, failedEpisodeIds, episodeScheduler);
        const status = episodeDisplayStatus(ep, episodeScheduler.get(ep.id), { failed: failedEpisodeIds.has(ep.id), awaitingMedia: awaitingMediaIds.has(ep.id) });
        const changed = status.changedCount ?? 0;
        const statusText = status.text;
        return (
        <div
            data-studio-episode-tone={tone}
            className={cn(
                "group relative h-[60px] overflow-hidden rounded-lg border transition-colors",
                current?.id === ep.id
                    ? "border-foreground/20 bg-background shadow-sm"
                    : tone === "failed"
                        ? "border-rose-500/30 bg-rose-500/[0.06]"
                        : "border-transparent bg-transparent hover:bg-muted/60",
            )}
        >
            <button
                type="button"
                aria-current={current?.id === ep.id}
                onClick={() => selectEpisode(ep)}
                className="grid h-full w-full grid-cols-[30px_minmax(0,1fr)] items-center gap-2 pl-2 pr-2 text-left max-lg:w-[calc(100%-44px)]"
            >
                {/* 影策 .drama-ep.is-error 用红底圆角集号方块；其余集保持纯序号文本。 */}
                {tone === "failed" ? (
                    <span className="grid size-[26px] shrink-0 place-items-center rounded-[6px] bg-rose-500 text-[11px] font-semibold tabular-nums text-white">
                        {epNoLabel}
                    </span>
                ) : (
                    <span className={cn("text-[11px] font-semibold tabular-nums", tone === "done" ? "text-emerald-500" : "text-muted-foreground")}>
                        {epNoLabel}
                    </span>
                )}
                <span className="flex min-w-0 flex-col">
                    <span className="block truncate lg:pr-6 text-[13px] font-medium" title={ep.title}>{ep.title}</span>
                    <span className="mt-0.5 flex min-w-0 items-center justify-between gap-2 text-[11px] text-muted-foreground">
                        {/* 影策 episode-rail：meta 行只有 episodeStatusText 一条，按 tone 着色。 */}
                        <span className={cn("min-w-0 truncate tabular-nums",
                            tone === "failed" ? "text-rose-500"
                                : tone === "review" ? "text-amber-600 dark:text-amber-400" : "")}
                            title={[status.text, status.detail].filter(Boolean).join(" · ")}>
                            {statusText}
                        </span>
                        {changed > 0 ? <span className="shrink-0 text-amber-600 dark:text-amber-400" title={status.detail}>{t("studioLayout.inputsChanged", { count: changed })}</span> : null}
                    </span>
                </span>
            </button>
            <Dropdown menu={episodeMenu(ep)} trigger={["click"]} placement="bottomRight">
                <button
                    type="button"
                    aria-label={`第 ${ep.no} 集更多操作`}
                    onClick={(e) => e.stopPropagation()}
                    className="absolute right-1 top-1/2 flex size-10 -translate-y-1/2 items-center justify-center rounded text-muted-foreground transition hover:bg-muted lg:right-1.5 lg:top-2 lg:size-6 lg:translate-y-0 lg:opacity-0 lg:group-hover:opacity-100 lg:focus:opacity-100 lg:data-[state=open]:opacity-100"
                >
                    <MoreHorizontal className="size-3.5" />
                </button>
            </Dropdown>
        </div>
        );
    };

    // Do not invent a heartbeat from the time the browser last polled. The queue and budget
    // read the same backend snapshot both collapsed and expanded.
    const lastQueueTick = formatJobClock(pipeline?.pipeline?.last_tick_at || undefined);
    const hasCurrentQueue = Boolean(bottom) && progress.state !== "unavailable";
    const queueLabel = t("studioLayout.dramaQueue");
    const queueHasFailure = retryCount > 0 || unlistedFailureCount > 0;
    const queueActive = queueHasFailure || Boolean(bottom && (bottom.running || bottom.queued));
    const queueToggle = (
        <button type="button" onClick={() => setQueueOpen(o => !o)} data-studio-queue-toggle
            aria-expanded={queueOpen} aria-controls="studio-queue-content" aria-label={queueOpen ? t("studioLayout.closeQueue") : queueLabel}
            className="inline-flex h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-xs hover:bg-foreground/5 focus-visible:outline-2 focus-visible:outline-primary md:h-8">
            <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", !queueActive ? "invisible" : queueHasFailure ? "bg-rose-500" : "bg-sky-500")} />
            {queueLabel}
            <ChevronDown aria-hidden="true" className={cn("size-3.5", !queueOpen && "rotate-180")} />
        </button>
    );

    return (
        /* 影策全局 button 是 cursor:pointer、disabled 是 not-allowed；本地 Tailwind preflight 默认 default，
           整页按钮「看不出能点」。在制作台作用域一次性对齐，不改全局样式表。 */
        <div
            data-drama-studio="shell"
            className="flex h-full min-h-0 flex-col overflow-hidden bg-background text-foreground [&_button:not(:disabled)]:cursor-pointer [&_button:disabled]:cursor-not-allowed [&_summary]:cursor-pointer"
        >
            {/* 浮动切换器与标题同行，但不占画布高度。 */}
            <div className="shrink-0 border-b border-border bg-card" data-studio-header>
                <div className="studio-command-header">
                    <div className="studio-leading-controls">
                    <div className="studio-title-controls flex min-w-0 items-center gap-1 md:gap-2">
                        <button
                            type="button"
                            aria-label="返回"
                            onClick={() => folderCanvas ? setFolderCanvasCloseRequest(n => n + 1) : navigate(-1)}
                            className="grid size-10 shrink-0 place-items-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground md:size-8"
                        >
                            <ArrowLeft className="size-4" />
                        </button>
                        {currentFolder ? (
                            <div className="relative min-w-0 flex-1 md:max-w-[220px]">
                                <select
                                    disabled={Boolean(folderCanvas)}
                                    value={source.kind === "folder" ? `folder:${source.folder.directory}` : (dramaId || "")}
                                    onChange={(e) => {
                                        const value = e.target.value;
                                        if (value.startsWith("folder:")) { openFolderDirectory(value.slice("folder:".length)); return; }
                                        updateQuery(latest => {
                                            const next = studioNavigationParams(latest);
                                            next.delete("source");
                                            next.delete("dir");
                                            next.set("dramaId", value);
                                            next.delete("episodeId");
                                            return next;
                                        });
                                    }}
                                    className="h-10 w-full cursor-pointer appearance-none truncate rounded-md border border-transparent bg-transparent pr-5 text-base font-semibold transition-colors hover:bg-muted md:h-8"
                                    aria-label="切换剧目"
                                    title={currentFolder.name}
                                >
                                    {projectOptions.map((option) => (
                                        <option key={option.value} value={option.value}>{option.label}</option>
                                    ))}
                                </select>
                                <ChevronDown className="pointer-events-none absolute right-0 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                            </div>
                        ) : (
                            <h1 className="min-w-0 max-w-[220px] flex-1 truncate text-base font-semibold" title={urlDramaId && !currentFolder ? "加载中…" : hydrated ? "暂无剧目" : "加载中…"}>{urlDramaId && !currentFolder ? "加载中…" : hydrated ? "暂无剧目" : "加载中…"}</h1>
                        )}
                        <button
                            type="button"
                            aria-label="新建短剧"
                            title="新建短剧：从小说原文/剧本/分镜开始"
                            disabled={Boolean(folderCanvas)}
                            onClick={() => navigate("/drama-studio/new")}
                            className="flex size-10 shrink-0 items-center justify-center gap-1 rounded-md border border-border text-xs text-muted-foreground transition hover:bg-muted hover:text-foreground md:size-8 2xl:w-auto 2xl:px-2"
                        >
                            <Plus className="size-4" /><span className="hidden 2xl:inline">新建短剧</span>
                        </button>
                        {/* 切换器始终悬浮在顶部居中，制作台与画布共用同一胶囊。 */}
                        <WorkspaceViewSwitcher
                            studioAnchor
                            mode={folderCanvas || canvasHost?.visible ? "canvas" : "production"}
                            onSelect={(next) => { if (next === "canvas") openInCanvas(); else if (folderCanvas) setFolderCanvasCloseRequest(n => n + 1); else canvasHost?.collapse?.(); }}
                        />
                        <button type="button" aria-controls="studio-progress-controls studio-controls" aria-label={paused ? t("studioLayout.pausedControls") : t("studioLayout.controls")} aria-expanded={controlsOpen}
                            onClick={() => { setProgressDetailsOpen(false); setControlsOpen(open => !open); }}
                            className="flex h-10 shrink-0 items-center gap-1 rounded-md px-1 text-xs font-medium text-primary hover:bg-muted md:hidden">
                            {t("studioLayout.controls")} <ChevronDown className={cn("size-3.5", controlsOpen && "rotate-180")} />
                        </button>
                    </div>
                        <div id="studio-progress-controls" className={cn("studio-progress-controls min-w-0 flex-wrap items-center gap-2 md:flex", controlsOpen ? "flex" : "hidden")}>
                            {/* 影策 detail.tsx:420-430：等待媒体显示「剧本就绪 · 待生成视频」，否则制作状态。 */}
                            {/* 数据未就绪（URL 有剧目但 folders 还没到）时显示加载态，避免「制作中 0/0 集」的假状态闪烁 */}
                            {(urlDramaId && !currentFolder) || episodeListLoading ? (
                                <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-border px-2 text-[11px] text-muted-foreground"><LoaderCircle className="size-3 animate-spin" /> 加载中…</span>
                            ) : (
                                <>
                                    <Popover trigger={["click"]} open={progressDetailsOpen} onOpenChange={setProgressDetailsOpen}
                                        content={<div className="w-[min(280px,calc(100vw-40px))] text-xs">
                                            <div>{paused ? pauseExplanation : progress.description}</div>
                                            {studioBlocker ? (
                                                <section data-studio-current-blocker className="mt-2 border-t border-border pt-2 text-xs" aria-label="当前阻塞">
                                                    <div className="flex items-center justify-between gap-1">
                                                        <span className="font-medium">当前阻塞 · 第 {studioBlocker.episode.no} 集</span>
                                                        <span className="text-[10px] text-muted-foreground">{studioBlocker.count} 集待处理</span>
                                                    </div>
                                                    <div className="mt-1 truncate font-medium" title={studioBlocker.status.text}>{studioBlocker.status.text}</div>
                                                    {studioBlocker.status.detail ? <p className="mt-0.5 line-clamp-2 text-[11px] leading-4 text-muted-foreground" title={studioBlocker.status.detail}>{studioBlocker.status.detail}</p> : null}
                                                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                                                        <button type="button" className="rounded border border-border px-2 py-1 min-h-9 lg:min-h-0 text-[11px] transition hover:bg-muted"
                                                            onClick={() => {
                                                                setProgressDetailsOpen(false);
                                                                const ep = studioBlocker.episode.id, action = studioBlocker.status.action;
                                                                if (action === "assets") openAssetsFor(ep);
                                                                else if (action === "final") openEpisodeWorkspace(ep, "clips");
                                                                else if (action === "shots" || action === "review") openEpisodeWorkspace(ep, "shots");
                                                                else { setQueueFilter("all"); setQueueFocusEpisode(ep); setQueueOpen(true); }
                                                            }}>查看详情</button>
                                                        {studioBlocker.status.tone === "review" ? <button type="button" title="只刷新核验与成片状态，不提交生成" className="rounded border border-border px-2 py-1 min-h-9 lg:min-h-0 text-[11px] transition hover:bg-muted"
                                                            onClick={() => void Promise.allSettled([readPipeline(), refreshAll()])}>刷新核验状态</button> : null}
                                                        {pipeline?.activeScope?.kind === "episode" || paused ? <button type="button" disabled={cannotToggle}
                                                            className="rounded border border-primary/40 px-2 py-1 min-h-9 lg:min-h-0 text-[11px] text-primary disabled:opacity-40"
                                                            onClick={() => { setProgressDetailsOpen(false); confirmWholeDrama(); }}>继续整剧</button> : null}
                                                    </div>
                                                </section>
                                            ) : null}
                                        </div>}>
                                    <button type="button" aria-label={`${progress.label} · ${t("studioLayout.statusDetails")}${studioBlocker ? ` · ${studioBlocker.count} 集待处理` : ""}`}
                                        data-studio-capsule={progress.state}
                                        aria-expanded={progressDetailsOpen}
                                        className={cn(
                                            "inline-flex h-6 items-center gap-1.5 rounded-full border border-border px-2 text-[11px]",
                                            progress.state === "failed" ? "text-rose-500"
                                                : ["paused", "unavailable"].includes(progress.state) ? "text-amber-600 dark:text-amber-400"
                                                : ["active", "done"].includes(progress.state) ? "text-emerald-600 dark:text-emerald-400"
                                                : "text-muted-foreground",
                                        )}
                                        title={studioBlocker ? `第 ${studioBlocker.episode.no} 集 · ${studioBlocker.status.text} · 点击查看状态详情` : paused ? pauseExplanation : progress.description}
                                    >
                                        <span className={cn("size-2 rounded-full bg-current", progress.state === "active" && "animate-pulse")} />
                                        {progress.label}
                                        {studioBlocker && <span data-studio-blocker-count className="rounded-full bg-amber-500/15 px-1 font-semibold tabular-nums text-amber-700 dark:text-amber-400">{studioBlocker.count}</span>}
                                    </button></Popover>
                                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                                        <span className="hidden h-1.5 w-16 min-[1700px]:block overflow-hidden rounded-full bg-muted">
                                            <span className="block h-full rounded-full bg-gradient-to-r from-emerald-500/70 to-emerald-400 transition-all" style={{ width: `${progressPct}%` }} />
                                        </span>
                                        <span className="whitespace-nowrap tabular-nums">{completed}/{total} 集可审片</span>
                                        {sourceChapterTruth && sourceChapterTruth.count > total ? <span>· 原著 {sourceChapterTruth.count} 章</span> : null}
                                        {!connected ? <span className="text-amber-500">· 后台未连接</span> : null}
                                    </div>
                                </>
                            )}
                        </div>
                    </div>
                    {/* 影策制作台没有这个入口：拆镜是本地补充能力（草案只在本弹窗内，写稿后即并入制作稿）。
                        标题写明来源，避免被当成影策主路径「重新改编」。 */}
                    <Modal
                        title={<span className="flex items-center gap-2">拆镜 · 分场剧本转结构化镜头
                            <span className="text-[11px] font-normal text-muted-foreground">本地补充能力 · 写稿后并入制作稿</span>
                        </span>}
                        open={splitOpen}
                        onCancel={() => setSplitOpen(false)}
                        footer={null}
                        width={960}
                        destroyOnClose
                    >
                        {dramaId ? <Suspense fallback={<TabChunkFallback />}><AdaptStoryboardPanel
                            dramaId={dramaId}
                            episodes={rawEpisodes}
                            defaultEpisodeId={current?.id}
                            // 拆镜写稿会发布制作稿；资产建档会在其后单独进行（create_manual_director_asset 会标 stale），
                            // 所以这里只刷新，不自动建档——避免刚发布的镜头被标 stale。
                            onWritten={() => { void refreshAll(); }}
                        /></Suspense> : null}
                    </Modal>
                    <div className="studio-trailing-controls">
                    <nav className="studio-nav-controls flex items-center gap-0.5" aria-label="制作台视图">
                        {TOP_TABS.map((tab) => {
                            const Icon = TOP_TAB_ICONS[tab];
                            const active = topTab === tab;
                            return (
                                <button
                                    key={tab}
                                    type="button"
                                    aria-current={active ? "page" : undefined}
                                    title={tab}
                                    onClick={() => { if (topTab !== tab) setTopTab(tab); setControlsOpen(false); setEpisodeRailOpen(false); }}
                                    className={cn(
                                        "inline-flex h-10 flex-auto items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1 text-xs transition-colors md:h-9 md:px-2.5",
                                        active
                                            ? "bg-accent font-semibold text-accent-foreground"
                                            : "text-muted-foreground hover:bg-muted hover:text-foreground",
                                    )}
                                >
                                    <Icon className="hidden size-4 shrink-0 min-[375px]:block" aria-hidden />
                                    {tab}
                                    {tab === "待处理" && inbox.length + scriptReviews.length > 0 ? (
                                        <span className={cn("ml-0.5 min-w-[18px] rounded-full px-1 text-[10px] font-semibold leading-[18px] text-white tabular-nums", inbox.length ? "bg-rose-500" : "bg-amber-600")}>{inbox.length + scriptReviews.length}</span>
                                    ) : null}
                                </button>
                            );
                        })}
                    </nav>

                        <div id="studio-controls" className={cn("studio-action-controls flex-wrap items-center gap-1.5 [&>button]:min-h-10 md:[&>button]:min-h-8 md:flex", controlsOpen ? "flex" : "hidden")}>
                            {/* 影策同款四个动作，顺序与影策一致；本地特有入口全部收进右侧「…」菜单，不再占主行。 */}
                            <Dropdown menu={assetPackMenu} trigger={["click"]} placement="bottomRight">
                                <button
                                    type="button"
                                    className="flex h-8 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                >
                                    <Package className="size-3.5" /> 资产包
                                </button>
                            </Dropdown>
                            <input
                                ref={packFileRef}
                                type="file"
                                accept=".zip,.mmxpack"
                                className="hidden"
                                data-studio-pack-file
                                onChange={(e) => { const file = e.target.files?.[0]; if (file) void importPackFile(file); }}
                            />
                            {awaitingCount > 0 ? (
                                <button
                                    type="button"
                                    data-studio-release-all
                                    aria-label={`全部生成视频 · ${awaitingCount} 集`}
                                    title={paused ? "明确启动整剧视频生成" : `全部生成视频 · ${awaitingCount} 集`}
                                    onClick={confirmReleaseAll}
                                    className="flex h-8 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-60"
                                >
                                    <Play className="size-3.5" /> 全部生成视频 · {awaitingCount} 集
                                </button>
                            ) : null}
                            {progress.state === "unavailable" && (current || topTab !== "制作") ? (
                                <button type="button" onClick={()=>source.kind==="folder"?void folderQueueRead.refetch():void readPipeline()} disabled={!dramaId}
                                    className="flex h-8 items-center gap-1 rounded-md border border-border px-2 text-xs hover:bg-muted">
                                    <RefreshCw className="size-3.5" /> 刷新状态
                                </button>
                            ) : showProductionControls && pipelineState ? (
                                <button
                                    type="button"
                                    onClick={handleTogglePause}
                                    data-studio-banner-resume={paused ? "" : undefined}
                                    disabled={cannotToggle}
                                    aria-label={runLabel}
                                    title={paused ? `${runScopeTitle} · ${pauseExplanation}` : runScopeTitle}
                                    className="flex h-8 items-center gap-1 rounded-md border border-border px-2 text-xs text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-60"
                                >
                                    {runLabel === "暂停" ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                                    {runLabel}<span aria-hidden className="text-[10px] opacity-75">{runLabel === "继续制作" && scopeText !== "整剧" ? t("studioLayout.scopeCurrent") : t("studioLayout.scopeDrama")}</span>
                                </button>
                            ) : null}
                            {/* 本地特有入口（一键全自动 / 重试失败 / 工具）收进一个「…」菜单，主行只留影策四个动作。 */}
                            <Dropdown menu={moreMenu} trigger={["click"]} placement="bottomRight">
                                <button
                                    type="button"
                                    data-studio-more-actions
                                    aria-label={moreActionsLabel}
                                    aria-haspopup="menu"
                                    title={moreActionsLabel}
                                    className="relative flex size-10 md:size-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                >
                                    <MoreHorizontal className="size-4" aria-hidden />
                                    {pipelineFailedCount > 0 ? (
                                        <span className="absolute -right-1 -top-1 min-w-[14px] rounded-full bg-rose-500 px-1 text-[10px] font-semibold leading-[14px] text-white tabular-nums">{pipelineFailedCount}</span>
                                    ) : null}
                                </button>
                            </Dropdown>
                        </div>
                    </div>
                </div>
            </div>

            {source.kind === "folder" && source.folder.error && source.folder.directory && <FolderRecoveryPanel key={source.folder.directory} directory={source.folder.directory} error={source.folder.error} reopen={() => source.folder.open(source.folder.directory)} />}
            {folderRun && folderSnapshot?.sessionId === folderRun.sessionId && current?.id === folderRun.episodeId &&
                <Modal open footer={null} onCancel={() => setFolderRun(null)} width={760}>
                    <FolderExecutionPanel key={JSON.stringify(folderRun)} snapshot={folderSnapshot} episodeId={folderRun.episodeId}
                        clipId={folderRun.clipId} hasDraft={false} selected={!!folderSnapshot.episodes[folderRun.episodeId]?.selections[folderRun.clipId]}
                        accept={source.folder.acceptSnapshot} enabled={!source.folder.loading && !source.folder.error && !source.folder.conflict}/>
                </Modal>}
            {/* The original Studio stays mounted while the folder canvas is open. */}
            {source.kind === "folder" && folderCanvas && <FolderCanvasView key={JSON.stringify([source.folder.directory, folderCanvas.episodeId])} episodeId={folderCanvas.episodeId} focus={folderCanvas.focus} closeRequest={folderCanvasCloseRequest} onClose={() => setFolderCanvas(null)} />}
            {/* 主体两栏 */}
            <div className={cn("flex min-h-0 flex-1", source.kind === "folder" && folderCanvas && "hidden")} inert={Boolean(source.kind === "folder" && folderCanvas)}>
                {/* 左栏：剧集列表。影策只有「制作」页带集列表侧栏；项目资产 / 待处理 / 设置是全宽页面。 */}
                {topTab === "制作" ? <aside id="studio-episodes"
                    onKeyDown={event => { if (event.key === "Escape" && event.currentTarget.contains(event.target as Node)) setEpisodeRailOpen(false); }}
                    className={cn("flex w-full shrink-0 flex-col bg-card/40 lg:w-[292px] lg:border-r lg:border-border", !episodeRailOpen && "max-lg:hidden")}>
                    <div className="flex shrink-0 items-center gap-3 border-b border-border px-3 py-1 lg:hidden">
                        <button type="button" data-studio-close-episodes onClick={() => setEpisodeRailOpen(false)}
                            className="flex h-10 shrink-0 items-center gap-1 text-sm font-medium text-primary">
                            <ArrowLeft className="size-4" /> {t("studioLayout.backToEpisode")}
                        </button>
                        {current && <span className="truncate text-xs text-muted-foreground">第 {current.no} 集 · {current.title}</span>}
                    </div>
                    {/* 影策 .drama-rail-head：padding 8 / gap 8；搜索框高 32，左缘与顶栏返回键同一竖线（8px）。 */}
                    <div className="flex shrink-0 items-center gap-2 px-2 pt-2 max-lg:[&>button]:size-10">
                        <div className="flex h-10 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-border bg-background pl-2 lg:h-8 lg:pr-2">
                            <Search className="size-3.5 shrink-0 text-muted-foreground" />
                            <input
                                value={search}
                                onChange={(e) => { const value = e.target.value; startTransition(() => setSearch(value)); }}
                                onKeyDown={(e) => { if (e.key === "Enter" && visibleEpisodes[0]) selectEpisode(visibleEpisodes[0]); }}
                                placeholder="集号或标题"
                                aria-label="搜索剧集"
                                className="min-w-0 flex-1 bg-transparent text-base outline-none lg:text-xs placeholder:text-muted-foreground/70"
                            />
                            {search ? (
                                <button type="button" aria-label="清空搜索" onClick={() => setSearch("")} className="grid shrink-0 place-items-center max-lg:size-9 text-muted-foreground transition hover:text-foreground">
                                    <X className="size-3.5" />
                                </button>
                            ) : null}
                        </div>
                        <button
                            type="button"
                            aria-label={`添加第 ${total + 1} 集`}
                            onClick={() => handleAddEpisode({ ignorePlanningGate: true })}
                            disabled={busy === "add"}
                            title={`添加第 ${total + 1} 集：粘贴或导入下一集的原文、剧本或分镜`}
                            className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-60"
                        >
                            {busy === "add" ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4" />}
                        </button>
                        {/* 影策 episode-rail.tsx:128-134：搜索框旁的「原著章节」32×32 入口，打开章节选择弹窗
                            （StudioChapterPickerModal：全部章节/所属集号/勾选预留章建集）。本地此前只有底部
                            「继续选章」文字按钮，保留章数为 0 时无处查看章节归属，故补上这个常驻入口。 */}
                        <Tooltip title={studioInfo.excludedCount > 0
                            ? `原著章节：还有 ${studioInfo.excludedCount} 章未加入制作，勾选后建成新的集`
                            : "原著章节：查看全部章节与所在集"}>
                            <button type="button"
                                aria-label="原著章节"
                                title="原著章节"
                                onClick={() => setChapterPickerOpen(true)}
                                className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground transition hover:bg-muted hover:text-foreground">
                                <BookOpenText className="size-4" />
                            </button>
                        </Tooltip>
                        {/* 影策 episode-rail.tsx:135-139：列表/矩阵是同「一个」32×32 按钮来回切（aria-pressed 表示当前是矩阵），
                            不是两个 24px 小按钮；热区与语义都按影策来。 */}
                        <button type="button" data-studio-view={view} aria-pressed={view === "grid"}
                            aria-label={view === "grid" ? "切换列表视图" : "切换矩阵视图"}
                            title={view === "grid" ? "列表视图" : "矩阵视图：一屏看清全剧进度"}
                            onClick={() => setViewPersist(view === "grid" ? "list" : "grid")}
                            className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground transition hover:bg-muted hover:text-foreground">
                            {view === "grid" ? <List className="size-4" /> : <LayoutGrid className="size-4" />}
                        </button>
                    </div>

                    {/* 影策 episode-rail 状态分页：全部 / 待处理 / 制作中 / 已完成，选中为深底胶囊。 */}
                    <div className="thin-scrollbar flex shrink-0 items-center gap-1 px-2 py-1 max-lg:flex-wrap lg:overflow-x-auto lg:pb-0 lg:pt-2" role="group" aria-label="分集状态分页" data-studio-status-tabs>
                        {filters.map((f) => (
                            <button
                                key={f.key}
                                type="button"
                                data-studio-status-tab={f.key}
                                aria-pressed={filter === f.key}
                                onClick={() => setFilter(f.key)}
                                className={cn(
                                    "h-10 flex-auto rounded-full px-1 text-xs leading-none transition-colors lg:h-[26px] lg:flex-none lg:px-2 lg:text-[11px]",
                                    filter === f.key
                                        ? "bg-foreground/10 font-medium text-foreground ring-1 ring-foreground/15"
                                        : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
                                )}
                            >
                                {f.label}
                                {/* 影策 .drama-filter.is-alert b：待处理有内容时只把计数标红。 */}
                                <b className={cn("ml-0.5 font-semibold tabular-nums", f.key === "需要处理" && f.count > 0 ? "text-rose-500" : "opacity-70")}>{f.count}</b>
                            </button>
                        ))}
                    </div>

                    {/* 影策 episode-rail.tsx:150-191：图例与状态格子只属于矩阵（宫格）视图；
                        列表视图只有集行，不出宫格也不出图例。 */}
                    {view === "grid" ? (
                        <div className="flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 px-2 pt-2 text-[10px] text-muted-foreground" role="group" aria-label="分集状态图例">
                            {EPISODE_TONE_ORDER.map((tone) => (
                                <span key={tone} className="inline-flex items-center gap-1">
                                    <i aria-hidden className={cn("size-2 rounded-full", EPISODE_TONE_DOT[tone])} style={tone === "ready" ? EPISODE_TONE_READY_STYLE : undefined} /> {EPISODE_TONE_LEGEND_LABEL[tone]}
                                </span>
                            ))}
                        </div>
                    ) : null}

                    <div ref={episodeListRef} className={cn("min-h-0 flex-1 overflow-y-auto p-2", view === "grid" && "grid grid-cols-[repeat(auto-fill,minmax(40px,1fr))] content-start gap-1 lg:grid-cols-10")} data-studio-status-grid={view === "grid" ? "grid" : "list"} aria-busy={loading || episodeListLoading}>
                        {loading ? (
                            <div className={cn("flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground", view === "grid" && "col-span-full")}>
                                <LoaderCircle className="size-4 animate-spin" /> 加载剧集…
                            </div>
                        ) : null}
                        {view === "grid" ? (
                            visibleEpisodes.map((ep) => renderStatusCell(ep))
                        ) : visibleEpisodes.length ? (
                            <div className="relative w-full" style={{ height: episodeVirtualizer.getTotalSize() }}>
                                {episodeVirtualizer.getVirtualItems().map((item) => (
                                    <div
                                        key={visibleEpisodes[item.index].id}
                                        data-index={item.index}
                                        className="absolute left-0 top-0 w-full pb-0.5"
                                        style={{ transform: `translateY(${item.start}px)` }}
                                    >
                                        {renderEpisodeCard(visibleEpisodes[item.index])}
                                    </div>
                                ))}
                            </div>
                        ) : null}
                        {!loading && visibleEpisodes.length === 0 ? (
                            <div className={cn("py-10 text-center text-xs text-muted-foreground", view === "grid" && "col-span-full")}>
                                {!dramaId ? "请先在剧目列表创建一个短剧" : total ? "没有符合条件的分集" : "还没有分集"}
                            </div>
                        ) : null}
                        {progress.plan === "active" ? (
                            <div className={cn("py-3 pl-1 text-left text-[10px] text-muted-foreground/70", view === "grid" && "col-span-full")}>后续章节正在分集…</div>
                        ) : null}
                    </div>

                    <div className="shrink-0 space-y-1.5 border-t border-border p-2 max-lg:[&>button]:h-10">
                        {studioInfo.excludedCount > 0 ? (
                            <button
                                type="button"
                                aria-label="继续选章"
                                onClick={() => setChapterPickerOpen(true)}
                                className="flex h-9 w-full items-center justify-center gap-1 rounded-md border border-border px-2 text-[11px] text-muted-foreground transition hover:bg-muted hover:text-foreground"
                            >
                                <BookOpen className="size-3.5" /> 原著还有 {studioInfo.excludedCount} 章 · 继续选章
                            </button>
                        ) : null}
                        {total === 0 ? (
                            <button
                                type="button"
                                onClick={handleBatchCreateEpisodes}
                                disabled={busy === "add" || (source.kind === "folder" && !folderSnapshot)}
                                title="读取剧目原文，按章节一次性建好全部集"
                                className="flex h-9 w-full items-center justify-center gap-1 rounded-md border border-primary/40 bg-primary/5 px-2 text-[11px] text-primary transition hover:bg-primary/10 disabled:opacity-60"
                            >
                                <BookOpen className="size-3.5" /> 按原文批量建集
                            </button>
                        ) : null}
                        <button
                            type="button"
                            onClick={() => handleAddEpisode()}
                            disabled={busy === "add" || (source.kind !== "folder" && !planningState.planDone)}
                            title={source.kind !== "folder" && !planningState.planDone ? PLAN_GATE_TIP_ADD : undefined}
                            className="flex h-9 w-full items-center justify-center gap-1 rounded-md border border-dashed border-border text-[11px] text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-60"
                        >
                            <Plus className="size-3.5" /> {total ? `添加第 ${total + 1} 集` : "添加第一集"}
                        </button>
                    </div>
                </aside> : null}

                {/* 右栏：详情 */}
                <section className={cn("flex min-h-0 min-w-0 flex-1 flex-col bg-background", episodeRailOpen && topTab === "制作" && "max-lg:hidden")}>
                    {/* 详情头：显示本集信息和制作工作区页签 */}
                    {topTab === "制作" ? <div data-studio-episode-header className={cn("flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-2 py-1 lg:px-4",activeStudioTab==="shots"&&"lg:grid lg:grid-cols-[minmax(0,1fr)_auto] lg:items-center lg:content-center")}>
                        <div className={cn("grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-1.5 gap-y-0.5 lg:flex lg:w-auto lg:flex-1 lg:gap-x-2",activeStudioTab==="shots"?"lg:flex-nowrap lg:self-center lg:h-10":"lg:flex-wrap")}>
                            <button type="button" data-studio-open-episodes aria-controls="studio-episodes" aria-expanded={episodeRailOpen}
                                onClick={() => { setEpisodeRailOpen(true); setControlsOpen(false); }}
                                className="row-span-2 flex h-10 min-w-10 items-center justify-center gap-1 rounded-lg border border-border bg-card px-2 text-xs font-medium text-primary max-[375px]:px-1.5 lg:hidden">
                                <List className="hidden size-4 min-[375px]:block" /> {t("studioLayout.episodes")}
                            </button>
                            <span className={cn("col-start-2 row-start-1 min-w-0 truncate text-xs text-muted-foreground max-[375px]:text-[11px]",activeStudioTab==="shots" && "shrink-0")} title={currentStatusText}>
                                {current ? (activeStudioTab === "shots" ? `第 ${current.no} 集` : (current.title.trim() === `第 ${current.no} 集` || current.title.trim() === `第${current.no}集` ? currentStatusText : `第 ${current.no} 集 · ${currentStatusText}`)) : "未选择剧集"}
                            </span>
                            {/* 影策 detail.tsx:602-633 的 eyebrow（集号·阶段）与标题是两行；本地并排在同一行，
                                用极细分隔线断开，避免「第1集·排队中 第1集·标题」读起来像连成一串。 */}
                            {current ? <span aria-hidden className="hidden h-3.5 w-px shrink-0 bg-border lg:block" /> : null}
                            {current && renaming ? (
                                <span className="col-span-3 col-start-2 row-start-2 flex min-w-0 items-center gap-2 lg:flex-1">
                                    <input
                                        autoFocus
                                        aria-label="集标题"
                                        defaultValue={current.title}
                                        maxLength={60}
                                        disabled={busy === "rename"}
                                        onFocus={(e) => e.currentTarget.select()}
                                        onBlur={(e) => void saveEpisodeTitle(current, e.currentTarget.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === "Enter") e.currentTarget.blur();
                                            if (e.key === "Escape") {
                                                e.currentTarget.value = current.title;
                                                setRenaming(false);
                                                e.currentTarget.blur();
                                            }
                                        }}
                                        className="h-10 w-56 min-w-0 max-w-full rounded-md border border-primary bg-background px-2 text-base font-semibold outline-none lg:h-7 lg:text-sm"
                                    />
                                    <span className="shrink-0 text-[10px] text-muted-foreground lg:hidden 2xl:inline">回车保存 · Esc 取消</span>
                                </span>
                            ) : (
                                <h2 className="col-start-2 row-start-2 m-0 min-w-0 max-w-[46ch] truncate text-sm leading-5 font-semibold lg:flex-auto lg:self-center lg:!m-0" title={current?.title || undefined}>{current?.title || "—"}</h2>
                            )}
                            {current && !renaming && !current.archived ? (
                                <button
                                    type="button"
                                    aria-label="重命名本集"
                                    title="重命名本集"
                                    onClick={() => handleRenameEpisode(current)}
                                    className="col-start-4 row-span-2 row-start-1 flex size-10 shrink-0 items-center justify-center rounded text-muted-foreground transition hover:bg-muted hover:text-foreground lg:size-6"
                                >
                                    <Pencil className="size-3.5" />
                                </button>
                            ) : null}
                            {/* Shot count lives on the single storyboard control; duration is shown once beside the title. */}
                            {(headDurationSec > 0 || activeStudioTab !== "shots") && <span className="col-start-3 row-start-1 whitespace-nowrap text-right text-[11px] text-muted-foreground">
                                {activeStudioTab !== "shots" && <>{shots.length} 镜{headDurationSec > 0 && " · "}</>}
                                {headDurationSec > 0 && `${Math.floor(Math.round(headDurationSec) / 60)}:${String(Math.round(headDurationSec) % 60).padStart(2, "0")}`}
                            </span>}
                            {current && activeStudioTab !== "shots" ? <span className={cn("col-start-3 row-start-2 shrink-0 justify-self-end", renaming && "max-lg:hidden")}><StagePips episode={current} size="md" tone={episodeTone(current, awaitingMediaIds, failedEpisodeIds, episodeScheduler)} /></span> : null}
                            {current && activeStudioTab !== "shots" && currentChanged > 0 ? <button type="button" className="col-span-full flex w-fit shrink-0 items-center whitespace-nowrap rounded px-1.5 py-0.5 text-xs text-amber-600 hover:bg-amber-500/10 dark:text-amber-400" title={currentDisplayStatus?.detail}
                                onClick={() => openEpisodeWorkspace(current.id, "shots", "outdated")}>{t("studioLayout.viewChangedInputs", { count: currentChanged })}</button> : null}
                            {activeStudioTab !== "shots" && <StudioEpisodeIssues key={current?.id} issues={currentIssues} />}
                        </div>
                        {/* 分集导航与段落工具分属两条已有的工作区域；桌面分集导航保持单行。 */}
                        <div className="ml-auto flex max-w-full shrink-0 self-center flex-wrap items-center justify-end gap-1.5 max-lg:w-full lg:flex-nowrap lg:gap-1.5">
                            <div className="flex max-w-full flex-wrap items-center rounded-lg border border-border p-0.5 max-lg:flex-1 lg:flex-nowrap lg:p-1" aria-label="制作工作台">
                                {WORKSPACE_TABS.map((tab) => {
                                    /* 影策 .drama-tab：高 30 / 左右内边距 16 / 图标 14 + 8 间距，整枚按钮可点；
                                       本地原先只有 8px 内边距且无图标，热区比影策窄一截。 */
                                    const TabIcon = tab.icon;
                                    return (
                                    <button
                                        key={tab.key}
                                        type="button"
                                        data-studio-workspace={tab.key}
                                        aria-pressed={activeStudioTab === tab.key}
                                        onClick={() => openWorkspace(tab.key)}
                                        className={cn(
                                            "inline-flex h-10 flex-auto items-center justify-center gap-1 whitespace-nowrap rounded-md px-1 text-xs transition lg:h-[30px] lg:flex-none lg:gap-1 lg:px-2 lg:text-[11px] 2xl:gap-2 2xl:px-4",
                                            activeStudioTab === tab.key ? "bg-accent font-medium text-accent-foreground" : "text-muted-foreground hover:text-foreground",
                                        )}
                                    >
                                        <TabIcon className="size-3.5 shrink-0" aria-hidden />
                                        {tab.key === "clips" ? t("studioLayout.reviewAndDelivery") : tab.label}
                                    </button>
                                    );
                                })}
                            </div>
                            {/* 本地三个二级动作收进「…」：影策同一行没有这些按钮，功能不丢、头部不溢出。 */}
                            <Dropdown menu={detailMoreMenu} trigger={["click"]} placement="bottomRight">
                                <button
                                    type="button"
                                    data-studio-detail-more=""
                                    aria-label="更多本集操作"
                                    title="更多本集操作：分镜改编 / 拆镜 / 导演讨论"
                                    className="flex h-10 min-w-10 shrink-0 items-center justify-center rounded-md border border-border px-2 lg:h-8 lg:min-w-0 text-muted-foreground transition hover:bg-muted hover:text-foreground"
                                >
                                    <MoreHorizontal className="size-3.5" />
                                </button>
                            </Dropdown>
                            <button
                                type="button"
                                onClick={() => openInCanvas()}
                                className="flex h-10 min-w-10 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-border px-2.5 lg:h-8 lg:min-w-0 text-[11px] text-muted-foreground transition hover:bg-muted hover:text-foreground"
                            >
                                <ExternalLink className="size-3.5" /><span className="max-sm:sr-only">在画布中打开本集</span>
                            </button>
                        </div>
                    </div> : null}

                    {/* 制作详情只等当前集，项目资产与设置仍等全剧制作稿。待处理使用自己的读取状态。 */}
                    {topTab !== "待处理" && (loading || detailLoading || (topTab !== "制作" && episodeListLoading)) ? (
                        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6" role="status" aria-busy="true">
                            <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
                            <span className="text-xs text-muted-foreground">加载中…</span>
                            <div className="w-full max-w-md animate-pulse space-y-2">
                                <div className="h-3 w-4/5 rounded bg-muted" />
                                <div className="h-3 w-3/5 rounded bg-muted" />
                                <div className="h-3 w-2/3 rounded bg-muted" />
                            </div>
                        </div>
                    ) : topTab === "制作" ? (
                        <>
                            {/* 审阅/放行横幅：三类状态都来自流水线闸门真实运行态，无对应信号则不渲染 */}
                            {awaitingMedia ? (
                                <div data-studio-banner="awaiting-media" className="mx-5 mt-3 flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-800 dark:border-amber-500/20 dark:bg-amber-500/10 dark:text-amber-200">
                                    <Clapperboard className="size-3.5 shrink-0" />
                                    <span className="font-medium">本集剧本与镜头已就绪，等待媒体放行</span>
                                    <span className="text-amber-700/80 dark:text-amber-200/70">手动放行模式下参考图闸门还未放行；确认素材已就绪后放行，放行后先准备素材和提示词，满足生成条件后才会出片。</span>
                                    <button
                                        type="button"
                                        disabled={bannerBusy !== null}
                                        title={paused ? "放行整剧媒体；整剧继续保持暂停" : "放行整剧媒体"}
                                        onClick={handleReleaseMedia}
                                        className="ml-auto flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-primary px-2.5 text-[11px] text-primary-foreground hover:opacity-90 disabled:opacity-50"
                                    >
                                        {bannerBusy === "release" ? <LoaderCircle className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
                                        放行整剧媒体
                                    </button>
                                </div>
                            ) : null}
                            {reviewProgress && reviewProgress.total > 0 && !reviewing && !sampleWaiting
                                && reviewProgress.review.required && reviewProgress.review.state !== "approved"
                                && reviewProgress.counts.ready < reviewProgress.total ? (
                                <div data-studio-banner="prompt-progress" className="mx-5 mt-3 flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-[11px] text-muted-foreground">
                                    <span className="font-medium text-foreground">提示词准备进度 · {reviewProgress.counts.ready || 0}/{reviewProgress.total}</span>
                                    <span> {reviewProgress.counts.writing || 0} 撰写中 · {reviewProgress.counts.queued || 0} 排队 · {reviewProgress.counts.failed || 0} 失败</span>
                                    <span title={reviewProgress.segments.filter(segment => segment.promptState !== "ready").map(segment => `第 ${segment.number} 段：${segment.issues.map(issue => issue.message).join("；") || segment.promptState}`).join("\n")}>
                                        待核对：{reviewProgress.segments.filter(segment => segment.promptState !== "ready").map(segment => segment.number).join("、")} 段
                                    </span>
                                </div>
                            ) : null}
                            {reviewing ? (
                                <div data-studio-banner="reviewing" className="mx-5 mt-3 flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] text-sky-800 dark:border-sky-500/20 dark:bg-sky-500/10 dark:text-sky-200">
                                    <CheckCheck className="size-3.5 shrink-0" />
                                    <div className="min-w-0 flex-1">
                                        <div className="font-medium">{sampleReview ? "样片已完成，确认画风与角色形象" : `${reviewProgress?.counts.ready || 0}/${reviewProgress?.total || 0} 段提示词已就绪，等待你的确认`}</div>
                                        <div className="text-sky-700/80 dark:text-sky-200/70">{sampleReview ? "在成片页看样片；满意后确认，其余各集继续全自动推进。" : "核对各段提示词与参考图；确认后交给制作队列生成，进度可在底部队列查看。"}</div>
                                    </div>
                                    <button
                                        type="button"
                                        disabled={bannerBusy !== null}
                                        title={paused ? "确认放行；整剧继续保持暂停" : undefined}
                                        onClick={() => void handleBannerApprove()}
                                        className="flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-primary px-2.5 text-[11px] text-primary-foreground hover:opacity-90 disabled:opacity-50"
                                    >
                                        {bannerBusy === "approve" ? <LoaderCircle className="size-3.5 animate-spin" /> : <CheckCheck className="size-3.5" />}
                                        {sampleReview ? "确认样片，继续全剧" : "确认，生成视频"}
                                    </button>
                                </div>
                            ) : null}
                            {sampleWaiting && firstEpisode ? (
                                <div data-studio-banner="sample-waiting" className="mx-5 mt-3 flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-[11px] text-muted-foreground">
                                    <div className="min-w-0 flex-1">
                                        <div className="font-medium text-foreground">剧本已就绪，等待样片确认</div>
                                        <div>第 1 集样片确认后，本集才能进入视频生成队列。</div>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => selectEpisode(firstEpisode)}
                                        className="flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 text-[11px] hover:bg-muted/60"
                                    >
                                        去看样片
                                    </button>
                                </div>
                            ) : null}

                            {!current ? (
                                // 影策 detail.tsx: !episodes.length → StudioGenesis；没有剧目时才退回空态兜底。
                                dramaId ? (
                                    <Suspense fallback={<TabChunkFallback />}><StudioGenesis
                                        progress={progress}
                                        onRefresh={readPipeline}
                                        onStart={handleTogglePause}
                                        retryDisabled={Boolean(busy)}
                                        onRetry={genesisRetry ? () => confirmRetryJob(genesisRetry) : undefined}
                                        chapterTruth={sourceChapterTruth}
                                        episodeCount={episodes.length}
                                        firstSampleReady={firstSampleReady}
                                    /></Suspense>
                                ) : (
                                    <EmptyState
                                        icon={<Film className="size-9 text-muted-foreground/40" />}
                                        title="还没有剧集"
                                        description="在左侧点击「添加第一集」开始，或先到剧目列表创建一个短剧。"
                                    />
                                )
                            ) : workspace === "continuity" ? (
                                <div data-studio-continuity className="min-h-0 min-w-0 flex-1 overflow-auto bg-background">
                                    {production ? <Suspense fallback={<TabChunkFallback />}><StudioContinuityPanel
                                        key={current.id}
                                        episode={{ id: current.id, dramaId: dramaId || undefined, no: current.no, title: current.title }}
                                        dramaName={currentFolder?.name}
                                        production={production}
                                        onChanged={() => refreshAll()}
                                        onLocate={(kind, id) => {
                                            if (kind === "shot") openWorkspace("shots", { kind: "shot", id });
                                            else openWorkspace(kind === "segment" ? "clips" : "shots");
                                        }}
                                    /></Suspense> : <div className="p-6 text-sm text-muted-foreground">加载制作稿…</div>}
                                </div>
                            ) : (
                                <StudioDetailPanel
                                    tab={detailTab}
                                    segmentFilter={segmentFilter}
                                    onSegmentFilterChange={setSegmentFilter}
                                    inboxSegmentFocus={inboxSegmentFocus}
                                    onInboxSegmentFocusHandled={() => setInboxSegmentFocus(null)}
                                    onLocateSegment={(segmentId) => {
                                        setInboxSegmentFocus({ episodeId: current.id, segmentId, step: "video" });
                                        openEpisodeWorkspace(current.id, "shots");
                                    }}
                                    episode={current}
                                    production={production}
                                    reviewReadiness={reviewProgress}
                                    assetNames={detailAssetNames}
                                    clipMedia={clipMedia}
                                    clipFailureByTarget={clipFailureByTarget}
                                    dramaId={dramaId}
                                    issues={currentIssues}
                                    composing={composingIds.has(current.id)}
                                    paused={paused}

                                    scriptReview={currentScriptReview}
                                    onScriptReviewChanged={() => Promise.allSettled([readPipeline(), refreshAll()]).then(() => undefined)}
                                    scriptProcessJob={scriptProcessJob}
                                    onOpenScriptProcess={openScriptProcess}
                                    onDiscussShot={discussShotWithDirector}
                                    onRescript={() => {
                                        if(source.kind==="folder")return openFolderAuthoring({action:"adapt",episodeId:current.id});
                                        void (async () => {
                                        const rescriptId = current.id;
                                        if (currentScriptReview) { openWorkspace("story"); message.info(t("studioScriptReview.pollNotice")); return; }
                                        if (rescriptInFlight.current.has(rescriptId)) return;
                                        rescriptInFlight.current.add(rescriptId);
                                        markRescripting(rescriptId, true);
                                        try {
                                            // 写作技能真实注入：选中「分镜拆分」技能时，取其 SKILL.md 方法要点作为 instruction
                                            // 传给改编请求（后端 instruction 上限 2000 字），让选择的技能真实影响生成。
                                            const skillRef = studioSettings.textSkills.storyboard;
                                            let instruction: string | undefined;
                                            if (skillRef) {
                                                const detail = await fetchSkillDetail(skillRef.name);
                                                instruction = skillInstruction(detail?.content || "", skillRef.title);
                                            }
                                            // 影策 hook/cliffhanger 结构化字段真实注入：作为创作方向并入改编指令（本集开篇钩子与结尾悬念）。
                                            const beats: string[] = [];
                                            if (studioSettings.hook.trim()) beats.push(`开篇钩子：${studioSettings.hook.trim()}`);
                                            if (studioSettings.cliffhanger.trim()) beats.push(`结尾悬念：${studioSettings.cliffhanger.trim()}`);
                                            if (beats.length) {
                                                const beatText = beats.join("；");
                                                instruction = instruction ? `${instruction}\n${beatText}`.slice(0, 1200) : beatText.slice(0, 1200);
                                            }
                                            // 分镜规则软约束：单集时长/对白密度/转场/节奏并入改编指令（手动改编也读到设置）。
                                            const ruleBits: string[] = [];
                                            if (studioSettings.episodeSeconds) ruleBits.push(`本集约 ${studioSettings.episodeSeconds} 秒`);
                                            if (studioSettings.dialogueDensity !== "standard") ruleBits.push(`对白${{ dense: "密集", restrained: "克制", custom: "按需" }[studioSettings.dialogueDensity] || ""}`);
                                            if (studioSettings.transitionMode !== "smart") ruleBits.push(`转场${{ hard: "硬切", fade: "黑场过渡", flash: "闪白" }[studioSettings.transitionMode] || ""}`);
                                            if (studioSettings.pacing !== "标准") ruleBits.push(`节奏${studioSettings.pacing}`);
                                            if (ruleBits.length) {
                                                const ruleText = `分镜要求：${ruleBits.join("，")}。`;
                                                instruction = instruction ? `${instruction}\n${ruleText}`.slice(0, 1200) : ruleText.slice(0, 1200);
                                            }
                                            const planEffort = studioSettings.textThinking.plan;
                                            const finalInstruction = planEffort && planEffort !== "auto"
                                                ? (instruction ? `请以 ${planEffort} 的思考深度规划。\n${instruction}` : `请以 ${planEffort} 的思考深度规划。`).slice(0, 1200)
                                                : instruction;
                                            // 文字模型设置随重编下发后端：重编即用当前设置（尤其 hermes），不再读 start 时的旧内存 options。
                                            const rescriptOptions = {
                                                // 重新改编也按设置页「同时生成数」下发并发，避免沿用持久化的旧三值对象。
                                                concurrency: studioSettings.concurrency,
                                                planModel: studioSettings.planModel,
                                                storyboardModel: studioSettings.storyboardModel,
                                                extractModel: studioSettings.assetExtractModel,
                                                videoPromptModel: studioSettings.videoPromptModel,
                                                textThinking: studioSettings.textThinking,
                                                textSkills: studioSettings.textSkills,
                                                storyboardRules: {
                                                    episodeSeconds: studioSettings.episodeSeconds, segmentMode: studioSettings.segmentMode,
                                                    segmentRange: studioSettings.segmentRange, dialogueDensity: studioSettings.dialogueDensity,
                                                    transitionMode: studioSettings.transitionMode, transitionMs: studioSettings.transitionMs, pacing: studioSettings.pacing,
                                                },
                                            };
                                            const outcome = await runRescript(current.id, finalInstruction, studioSettings.planModel || undefined, rescriptOptions);
                                            if (activePipelineOwner.current !== pipelineOwner) return;
                                            if (outcome === "review") { message.info(t("studioScriptReview.pollNotice")); return; }
                                            if (outcome === "ended") { message.info(t("studioScriptReview.ended")); return; }
                                            const how = skillRef || beats.length
                                                ? `已按${skillRef ? `写作技能「${skillRef.title}」` : ""}${skillRef && beats.length ? "与" : ""}${beats.length ? "钩子/悬念设置" : ""}`
                                                : "已";
                                            message.success(outcome === "done" ? `${how}重新改编本集，分镜已重拆并同步画布` : "已提交重新改编，分镜正在后台重拆，完成后请刷新查看");
                                        } catch (error) {
                                            if (activePipelineOwner.current === pipelineOwner) message.error(`改编失败：${(error as Error).message}`);
                                        } finally { rescriptInFlight.current.delete(rescriptId); markRescripting(rescriptId, false); }
                                    })();}}
                                    rescripting={rescriptingIds.has(current.id) || (pipeline?.jobs || []).some(job => job.episodeId === current.id && job.stage === "script" && Boolean(job.manualRescriptId) && ["queued", "running"].includes(String(job.status)))}
                                    onCompose={(clips) => void (async () => {
                                        if (folderBlock()) return;
                                        const composeId = current.id;
                                        // 合成切点按实际生成时长（媒体归档实测）；拿不到实测才回退分镜计划秒数。
                                        // 模型出片普遍比计划长 0.3~0.7s，按计划秒数裁切会把尾句/收尾动作切掉。
                                        const manifest = clips.map(c => ({ targetId: c.targetId || "", nodeId: c.nodeId || "", segmentId: c.id,
                                            storageKey: c.storageKey, duration: composeClipSeconds(c), generationLogId: c.generationLogId || "" }));
                                        const canvasId = current.canvasId;
                                        const prior = production?.draft.director?.workflow.finalResource as { storageKey?: string; at?: string } | undefined;
                                        const previousFinal = { storageKey: prior?.storageKey || "", at: prior?.at || "", episodeStorageKey: current.episodeFinalStorageKey ?? prior?.storageKey ?? "" };
                                        const videos = manifest.map((c, i) => ({ name: `Clip-${i + 1}.mp4`, storageKey: c.storageKey, url: "" }));
                                        if (!videos.length) { message.warning("本集还没有可用的段视频，无法合成"); return; }
                                        markComposing(composeId, true);
                                        try {
                                            // Manual composition does not start the whole drama.
                                            if (!canvasId) throw new Error("本集画布尚未就绪");
                                            const { endpoint, token } = resolveBackendAgentEndpoint();
                                            // 合成只落库、不自动下载：下载是下面「下载成片」按钮的事。
                                            const result = videos.length === 1
                                                ? { storageKey: videos[0].storageKey, taskId: undefined }
                                                : await runVideoConcatTask(endpoint, token, videos, undefined, {
                                                    layout: "sequence", longEdge: "auto",
                                                    // 逐段按实际生成时长归一尺寸/帧率后相接：不裁掉实际多出来的尾巴。
                                                    durations: manifest.map(c => c.duration),
                                                });
                                            // 影策 render：成片 storageKey 落库，供「下载成片」与真实状态文案使用。
                                            if (!result.storageKey) throw new Error("合成任务没有返回已归档的成片");
                                            await data.saveFinalResource(composeId, { canvasId, previousFinal, clips: manifest, storageKey: result.storageKey, taskId: result.taskId });
                                            message.success(`已合成 ${videos.length} 段视频，成片已保存（需要文件时点「下载成片」）`);
                                        } catch (error: unknown) {
                                            message.error(`合成失败：${error instanceof Error ? error.message : String(error)}`);
                                        } finally { markComposing(composeId, false); }
                                    })()}
                                    onExportJianying={() => {
                                        if (source.kind !== "folder") { openJianyingModal(); return; }
                                        void (async () => {
                                            const snapshot = source.folder.snapshot;
                                            if (!snapshot || !current) return;
                                            try {
                                                const { preview, unknownInputs } = await previewFolderDelivery(snapshot.sessionId, current.id);
                                                if (!preview.totalSegments || preview.missingSegments) {
                                                    message.warning(`当前有 ${preview.missingSegments} 段缺少可用选片，无法导出剪映草稿`);
                                                    return;
                                                }
                                                const allowHistorical = preview.staleSegments > 0 || unknownInputs > 0;
                                                if (allowHistorical) {
                                                    const confirmed = await new Promise<boolean>(resolve => modal.confirm({
                                                        title: "按历史版本导出剪映草稿？",
                                                        content: `本集有 ${preview.staleSegments} 段旧版本选片${unknownInputs > 0 ? `、${unknownInputs} 项未核实输入` : ""}，将按当前选片导出。`,
                                                        okText: "仍要导出", cancelText: "取消",
                                                        onOk: () => resolve(true), onCancel: () => resolve(false),
                                                    }));
                                                    if (!confirmed) return;
                                                }
                                                const blob = await exportFolderDelivery(snapshot.sessionId, current.id, preview.revision, allowHistorical);
                                                const url = URL.createObjectURL(blob);
                                                const a = document.createElement("a");
                                                a.href = url;
                                                a.download = `${snapshot.project.title || "工程"}-第${current.no}集-剪映草稿.zip`;
                                                document.body.appendChild(a); a.click(); a.remove();
                                                window.setTimeout(() => URL.revokeObjectURL(url), 1000);
                                            } catch (e) { message.error(e instanceof Error ? e.message : String(e)); }
                                        })();
                                    }}
                                    onOpenCanvas={openInCanvas}
                                    onGenerateSegment={(segmentId) => void generateSegment(segmentId)}
                                    generatingSegmentIds={generatingSegmentIds}
                                    onSwitchToScript={() => openWorkspace("story")}
                                    onOpenShotContinuity={shotId => openWorkspace("continuity", { kind: "shot", id: shotId })}
                                    onFolderAuthorPrompt={source.kind==="folder"?(clipIds)=>openFolderAuthoring({action:"prompt",episodeId:current.id,clipIds}):undefined}
                                    onWriteSegmentPrompt={source.kind==="folder"?undefined:(segmentId) => (async () => {
                                        // 写作技能真实注入：选中「提示词撰写」技能时取 SKILL.md 方法要点，
                                        // 与全剧画风一起传给段提示词撰写器（影策 prompts 阶段）。
                                        const skillRef = studioSettings.textSkills.prompt;
                                        let skillContent: string | undefined;
                                        let skillName: string | undefined;
                                        if (skillRef) {
                                            const detail = await fetchSkillDetail(skillRef.name);
                                            skillContent = detail?.content || "";
                                            skillName = skillRef.title;
                                        }
                                        const artStyle = String(((currentFolder?.productionPlan as Record<string, unknown> | undefined)?.topic as Record<string, unknown> | undefined)?.artStyle || "");
                                        // 设置项真实注入：表演强度/运镜动感 → 表演与运镜风格；并行出片 → independent（不依赖上一段画面）。
                                        const independent = studioSettings.continuationMode === "parallel";
                                        return data.writeSegmentPrompt(current.id, segmentId, {
                                            artStyle, skillContent, skillName,
                                            performanceIntensity: studioSettings.performanceIntensity,
                                            cameraDynamics: studioSettings.cameraDynamics,
                                            independent,
                                            // 设置页「视频提示词」模型 + 思考等级真实透传到生成请求。
                                            model: studioSettings.videoPromptModel,
                                            reasoningEffort: studioSettings.textThinking.prompt,
                                        });
                                    })()}
                                    onSaveSegmentPrompt={(segmentId, text, write, baseline) => data.saveSegmentPrompt(current.id, segmentId, text, !write, write, baseline)}
                                    legacyClipHistory={data.legacyClipHistory}
                                    onListSegmentVersions={(segmentId) => data.listSegmentVideoVersions(current.id, segmentId)}
                                    onSetSegmentCurrentVideo={(segmentId, version) => data.setSegmentCurrentVideo(current.id, segmentId, version)}
                                    onListSegmentVideoModels={() => data.listSegmentVideoModels(current.id)}
                                    onSetSegmentVideoModels={(segmentIds, model) => data.setSegmentVideoModels(current.id, segmentIds, model)}
                                    onSwitchToAssets={(asset) => {
                                        // 影策 segment-parts.tsx:143-150：点未附图跳到该资产卡；本地落到资产库并聚焦，
                                        // 卡上「生成参考图/重新生成」按钮就在眼前，不再落到只读的按集核查页。
                                        if (asset) {
                                            setAssetsFocus(asset);
                                            setAssetsInitialKind(asset.kind === "scene" ? "场景" : asset.kind === "prop" ? "道具" : "角色");
                                        } else setAssetsFocus(null);
                                        setAssetsInitialSub("library");
                                        setTopTab("项目资产");
                                    }}
                                    onChanged={() => void Promise.allSettled([refreshAll(), readPipeline()])}
                                />
                            )}
                        </>
                    ) : topTab === "项目资产" && source.kind === "folder" ? (
                        folderSnapshot && <FolderAssets key={folderSnapshot.sessionId} snapshot={folderSnapshot} onExtract={()=>openFolderAuthoring({action:"assets",...(current?{episodeId:current.id}:{})})} />
                    ) : topTab === "项目资产" ? (
                        <Suspense fallback={<TabChunkFallback />}><StudioAssetsTab
                            key={pipelineOwner}
                            dramaId={dramaId}
                            sharedAssetCanvasId={sharedAssetCanvasId}
                            artStyle={String(((currentFolder?.productionPlan as Record<string, unknown> | undefined)?.topic as Record<string, unknown> | undefined)?.artStyle || "")}
                            episodes={episodes}
                            loading={loading}
                            onOpenCanvas={openInCanvas}
                            onOpenSharedCanvas={openSharedCanvas}

                            onChanged={() => void refreshAll()}
                            voiceProfiles={studioSettings.voiceProfiles}
                            onVoiceProfilesChange={updateVoiceProfiles}
                            onExtractAssets={(episodeId, onSourceRecovery) => (async () => {
                                // 与后端规划门槛一致：补完选题前不先消耗文本模型。
                                const topic = currentFolder?.productionPlan?.topic;
                                if (topic) {
                                    const missing = [
                                        !topic.themes?.some((theme) => String(theme ?? "").trim()) && !String(topic.theme ?? "").trim() ? "题材" : "",
                                        !String(topic.logline ?? "").trim() ? "一句话故事" : "",
                                    ].filter(Boolean);
                                    if (missing.length) {
                                        setTopTab("设置", "work");
                                        throw new Error(`请先在「设置 → 作品」补齐${missing.join("、")}，再提取设定。`);
                                    }
                                }
                                // 「提取设定」写作技能真实注入：与改编/提示词一致，取 SKILL.md 方法要点作 instruction。
                                const skillRef = studioSettings.textSkills.extract;
                                let instruction: string | undefined;
                                if (skillRef) {
                                    const detail = await fetchSkillDetail(skillRef.name).catch(() => null);
                                    instruction = skillInstruction(detail?.content || "", skillRef.title);
                                }
                                // 设置页「提取设定」模型 + 思考等级真实透传。
                                try {
                                    return await extractEpisodeAssets(episodeId, instruction, {
                                        onSourceRecovery, sharedCanvasId: sharedAssetCanvasId || "",
                                        model: studioSettings.assetExtractModel,
                                        reasoningEffort: studioSettings.textThinking.extract,
                                    });
                                } catch (error) {
                                    if (error instanceof Error && error.message.includes("PLANNING_TOPIC_REQUIRED")) {
                                        setTopTab("设置", "work");
                                    }
                                    throw error;
                                }
                            })()}
                            initialSub={directorAsset ? "library" : assetsInitialSub}
                            initialKind={directorAsset?.kind ?? assetsInitialKind}
                            focusAsset={directorAsset ?? assetsFocus}
                            onOpenSegment={(episodeId, segmentId) => openSegmentFor(episodeId, segmentId)}
                            onOpenCast={openAssetSettings}
                        /></Suspense>
                    ) : topTab === "待处理" ? (
                        <StudioInboxTab
                            inbox={inbox}
                            scriptReviews={scriptReviews}
                            onScriptReview={id => openEpisodeWorkspace(id, "story")}
                            episodes={episodes}
                            loading={source.kind==="folder"?folderQueueRead.isPending:inboxLoading || Boolean(dramaId && connected && !pipeline && !pipelineReadFailed)}
                            unavailable={source.kind==="folder"?!!folderQueueError:inboxUnavailable || pipelineReadFailed}
                            folderMode={source.kind==="folder"}
                            busy={Boolean(busy)}
                            paused={source.kind==="folder"?folderPaused:paused}
                            pauseReason={source.kind==="folder"?"后台生产已暂停，可在整集生产中继续或取消。":pauseReasonLabel(backendPauseReason)}
                            onOpenEpisode={(id) => openEpisodeWorkspace(id, "shots")}
                            onReview={(id) => openEpisodeWorkspace(id, "shots")}
                            onOpenFinal={id => openEpisodeWorkspace(id, "clips")}
                            onOpenChanged={id => openEpisodeWorkspace(id, "shots", "outdated")}
                            onOpenSettings={() => setTopTab("设置")}
                            onStartVideo={confirmReleaseAll}
                            onRetryAll={() => void handleRetryAll()}
                            onRetryJob={confirmRetryJob}
                            unlistedRetryJobs={unlistedRetryJobs}
                            onInspectTask={(item) => source.kind==="folder"?openFolderTask(item.episodeId,item.segmentId):void inspectInboxTask(item)}
                            onReleaseMedia={source.kind==="folder"?undefined:handleReleaseMedia}
                            onOpenAssets={source.kind==="folder"?undefined:openAssetsFor}
                            bulkRetryableCount={bulkRetryableCount}
                            onOpenSegment={(item) => source.kind==="folder"?openFolderTask(item.episodeId,item.segmentId):void openStudioSegment(item, "inbox")}
                        />
                    ) : source.kind==="folder" ? (
                        <FolderProductionSettings folder={source.folder} episodeId={current?.id??null}/>
                    ) : (
                        <Suspense fallback={<TabChunkFallback />}><StudioSettingsTab
                            formalRules={<StudioDirectingRules dramaId={dramaId} episodeId={current?.id??null} onSaved={refreshAll}/>}
                            editWork={query.get("studioSection") === "work"}
                            dramaId={dramaId}
                            settings={studioSettings}
                            onChange={setStudioSettings}
                            onSave={saveStudioSettings}
                            onReset={() => setStudioSettings(loadStudioSettings(dramaId))}
                            saving={savingSettings}
                            studioInfo={studioInfo}
                            onRedoRefs={(kind) => { setAssetsInitialSub("library"); setAssetsInitialKind(kind); setTopTab("项目资产"); }}
                            onEpisodesChanged={refreshAll}
                            onPlanningChanged={async () => {
                                if (!dramaId) return;
                                const res = await fetchDramaPlanningState(dramaId);
                                setPlanningState({
                                    planDone: Boolean(res.planDone), planCursor: Number(res.planCursor || 0), lastChapterIndex: Number(res.lastChapterIndex || 0),
                                });
                            }}
                        /></Suspense>
                    )}
                </section>
            </div>

            {/* 底部任务队列栏：用不透明 bg-card（与左侧剧集栏一致）。之前是 bg-card/40，
                40% 透明度让底栏透出页面底色，整块看着发灰发虚。 */}
            <FolderAuthoringTaskDialog task={folderAuthoring?.sessionId===folderSnapshot?.sessionId?folderAuthoring?.task??null:null}
                onClose={()=>setFolderAuthoring(null)} onRefresh={source.folder.refresh}/>
            {source.kind === "folder" ? (folderSnapshot && <FolderProductionPanel key={folderSnapshot.sessionId} snapshot={folderSnapshot}
                blocked={!!source.folder.error||source.folder.loading||!!source.folder.conflict} queue={folderQueueData} queueError={folderQueueError} refresh={()=>folderQueueRead.refetch()} requestOpen={folderProductionOpen?.sessionId===folderSnapshot.sessionId?folderProductionOpen:null} onInspect={row=>openFolderTask(row.episodeId,row.clipId)}/>) : (
            <div className="studio-queue-bar relative shrink-0 border-t border-border bg-card" data-studio-queue-bar data-open={queueOpen} data-short={shortQueue}>
                <div className="studio-queue-anchor" data-studio-short-queue={shortQueue || undefined}>{queueToggle}</div>
                <div id="studio-queue-content" data-expanded={queueOpen}>
                {/* 展开区在底部汇总条上方 in-flow 占位（影策 queue-bar 同款）：不再用 absolute 浮层盖住画布内容。 */}
                {queueOpen ? (
                    <div className="border-b border-border px-2 pb-2 pt-2" data-studio-queue-panel id="studio-queue-panel">
                        <div className="mb-1.5 flex items-center gap-1.5" role="tablist" aria-label="队列筛选">
                            {(["all", "active", "failed"] as const).map((key) => (
                                <button key={key} type="button" role="tab" aria-selected={queueFilter === key}
                                    onClick={() => setQueueFilter(key)}
                                    className={cn("h-10 rounded-full px-3 text-xs leading-none transition md:h-7",
                                        queueFilter === key ? "bg-foreground/[0.08] font-medium text-foreground" : "text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground")}>
                                    {key === "all" ? "全部" : key === "active" ? "进行中" : "失败"}
                                </button>
                            ))}
                            <span className="ml-auto truncate text-[11px] text-muted-foreground">点击任一行查看请求详情</span>
                        </div>
                        {/* 影策：7 列 grid + 34px 行高 + 11px 字号 + 圆角 8 / hover 底色；列表 max-h 280（约 8 行）。 */}
                        <div className="max-h-[min(30dvh,280px)] overflow-y-auto overflow-x-hidden thin-scrollbar" role="list" data-studio-queue-list>
                            {filteredQueue.map((job) => {
                                const rowTone = ["succeeded", "success", "done", "completed"].includes(job.status)
                                    ? "text-emerald-500"
                                    : ["queued", "waiting", "pending", "awaiting_review"].includes(job.status)
                                        ? "text-amber-500"
                                        : ["running", "checking", "compiling", "applying"].includes(job.status)
                                            ? "text-foreground"
                                            : ["failed", "error", "retry", "rejected"].includes(job.status) ? "text-rose-500" : "text-muted-foreground";
                                // State remains readable without relying on motion or color.
                                const waitKind = studioQueueWaitKind(job);
                                const waitNote = waitKind || job.status === "queued" || job.status === "running" ? job.waitReason || "" : "";
                                const jobError = !waitKind ? localizeJobText(queueDetailCurrentError(job)) : "";
                                const statusTitle = waitKind ? t(`studioLayout.queueWait.${waitKind}`) : job.status === "awaiting_review" ? t("studioScriptReview.queueStatus") : jobStatusText(job.status);
                                const detailText = waitKind && waitNote ? `${statusTitle} · ${waitNote}` : jobError || waitNote || statusTitle;
                                // 影策 queue-bar.tsx:102：完成作业优先显示结束时间，进行中才回退开始/加入时间。
                                const timeValue = job.finishedAt || job.startedAt || job.createdAt;
                                const timeTitle = [
                                    job.createdAt ? `加入 ${formatJobTime(job.createdAt)}` : "",
                                    job.startedAt ? `开始 ${formatJobTime(job.startedAt)}` : "",
                                    job.finishedAt ? `结束 ${formatJobTime(job.finishedAt)}` : "",
                                    typeof job.durationMs === "number" ? `用时 ${formatJobDuration(job.durationMs)}` : "",
                                ].filter(Boolean).join(" · ");
                                return (
                                    <button key={job.id} type="button" role="listitem"
                                        onClick={() => setQueueDetail(job)}
                                        className="grid h-11 w-full grid-cols-[16px_56px_minmax(0,1.1fr)_minmax(0,2fr)_50px_14px] md:h-[34px] md:grid-cols-[16px_72px_1.1fr_2fr_64px_14px] items-center gap-2 rounded-[8px] px-2 text-left !text-[11px] leading-none text-muted-foreground transition hover:bg-foreground/[0.04]"
                                        title={job.title}
                                        data-studio-queue-row={job.id}
                                        data-studio-queue-episode={job.episodeId || ""}
                                    >
                                        <span className="grid place-items-center" title={statusTitle}><JobStatusIcon status={waitKind ? "waiting" : job.status} className="size-4 shrink-0" /></span>
                                        <span className="truncate">{job.kind ? (JOB_KIND_LABEL[job.kind] || job.kind) : "—"}</span>
                                        {/* 影策 queue-bar.tsx:89-92：完整标题走 title，窄列只显示省略文本。 */}
                                        <span className="truncate text-foreground/90" title={job.title}>{job.historicalSegmentJob ? "历史 · " : ""}{job.title}</span>
                                        {/* 专属错误/等待槽：error 优先，wait 用 is-wait 色；都没有就留空，不编造。 */}
                                        <span className={cn("truncate", waitNote && !jobError ? "text-amber-500" : rowTone)} title={detailText || undefined} data-studio-queue-detail={detailText || undefined}>{detailText}</span>
                                        {/* 时间列：优先 startedAt，其次 createdAt；后端按作业补的 durationMs 放 title。 */}
                                        <span className="truncate tabular-nums text-muted-foreground/70" title={timeTitle || "后端未提供该作业时间"}>{formatJobClock(timeValue)}</span>
                                        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/50" />
                                    </button>
                                );
                            })}
                            {queueFilter === "failed" && unlistedFailureCount > 0 ? (
                                <div className="py-2 text-center text-[11px] text-muted-foreground" data-studio-queue-unlisted-failures>
                                    {t("studioLayout.unlistedQueueFailures", { count: unlistedFailureCount })}
                                </div>
                            ) : null}
                            {!filteredQueue.length && !(queueFilter === "failed" && unlistedFailureCount) ? (
                                <div className="py-2 text-center text-[11px] text-muted-foreground">
                                    {progress.state === "unavailable" ? "队列状态暂不可用"
                                        : !bottom ? "尚未获取队列记录"
                                        : queueFilter === "failed" ? "没有失败的工作"
                                        : bottom.running || bottom.queued ? "有活动任务，暂未返回调度明细"
                                        : queueFilter === "active" ? "没有进行中的工作"
                                        : bottom.succeeded ? "有已完成的作业，暂未返回调度明细"
                                        : progress.state === "accepted" ? "已启动，暂无调度记录" : "还没有调度记录"}
                                </div>
                            ) : null}
                        </div>
                    </div>
                ) : null}
                </div>
                {/* The bottom strip is one persistent view of the current queue. Only the list above
                    may open/close; no summary visibility, padding or track depends on queueOpen. */}
                <div data-studio-global-queue-summary role="region" tabIndex={0} aria-label={t("studioLayout.dramaQueue")} className="studio-queue-summary text-xs tabular-nums">
                    {hasCurrentQueue && bottom ? (
                        <div data-studio-global-counts className="studio-queue-counts text-muted-foreground">
                            {([
                                ["running", "queueRunning", bottom.running, "bg-emerald-500"],
                                ["waiting", "queueWaiting", bottom.queued, "bg-amber-500"],
                                ["done", "queueDone", bottom.succeeded, "bg-muted-foreground/60"],
                            ] as const).map(([key, label, count, tone]) => (
                                <span key={key} data-studio-queue-count={key} className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap" title={`${t(`studioLayout.${label}`)} ${count}`}>
                                    <i aria-hidden className={cn("size-1.5 shrink-0 rounded-full", tone)} />
                                    <span className="shrink-0">{t(`studioLayout.${label}`)}</span>
                                    <b className="min-w-0 truncate font-semibold text-foreground">{count}</b>
                                </span>
                            ))}
                        </div>
                    ) : <span data-studio-queue-unavailable className="truncate text-muted-foreground">{t(progress.state === "unavailable" ? "studioLayout.queueUnavailable" : "studioLayout.queueNoData")}</span>}
                    {/* Use the same exact, deduplicated failure and retry counts in both modes.
                        Keep the slots at zero too, without inventing a zero for an unavailable snapshot. */}
                    <button type="button" data-studio-global-failures
                        className={cn("inline-flex min-w-0 items-center gap-1 whitespace-nowrap rounded px-1 hover:bg-rose-500/10", queueHasFailure ? "text-rose-700 dark:text-rose-300" : "text-muted-foreground")}
                        onClick={() => { setQueueFilter("failed"); setQueueOpen(true); }}
                        aria-label={t("studioLayout.openQueueFailures", { count: retryCount })}
                        title={[t("studioLayout.openQueueFailures", { count: retryCount }), unlistedFailureCount ? t("studioLayout.unlistedQueueFailures", { count: unlistedFailureCount }) : ""].filter(Boolean).join(" · ")}>
                        <CircleAlert className="size-3.5 shrink-0" /><span className="shrink-0">{t("studioLayout.failedJobs")}</span> <b className="min-w-0 truncate font-semibold">{hasCurrentQueue || queueHasFailure ? `${retryCount}${unlistedFailureCount ? "+" : ""}` : "—"}</b>
                    </button>
                    <button type="button" data-studio-queue-retry onClick={handleRetryAll}
                        disabled={Boolean(busy) || bulkRetryableCount === 0}
                        title={busy === "retry" ? "重试中…" : unlistedRetryJobs ? "重试已确认项" : t("studioLayout.retryQueueJobs", { count: bulkRetryableCount })}
                        className="min-w-0 truncate whitespace-nowrap rounded px-1.5 text-left font-medium text-foreground underline-offset-2 hover:bg-foreground/5 hover:underline disabled:opacity-60">
                        {busy === "retry" ? "重试中…" : unlistedRetryJobs ? "重试已确认项" : t("studioLayout.retryQueueJobs", { count: bulkRetryableCount })}
                    </button>
                    <div data-studio-queue-context className="contents text-muted-foreground">
                        <span data-studio-last-tick className="truncate whitespace-nowrap" title={`${t("studioLayout.queueLastTick")} ${hasCurrentQueue ? lastQueueTick : "—"}`}>
                            {t("studioLayout.queueLastTick")} <time dateTime={hasCurrentQueue && lastQueueTick !== "—" ? pipeline?.pipeline?.last_tick_at || undefined : undefined} className="font-medium text-foreground">{hasCurrentQueue ? lastQueueTick : "—"}</time>
                        </span>
                        {(() => {
                            const b = hasCurrentQueue ? pipeline?.budget : undefined;
                            const limit = Number(b?.limitMicrocredits || 0);
                            const spent = Number(b?.spentMicrocredits || 0);
                            const held = Number(b?.heldMicrocredits || 0);
                            const usage = limit > 0 ? Math.min(1, (spent + held) / limit) : 0;
                            const credits = t("studioLayout.queueCredits");
                            const budgetText = b ? `${t("studioLayout.queueSpent")} ${spent} ${credits} ${limit > 0 ? `/ ${limit} ${credits}` : `· ${t("studioLayout.queueNoCap")}`} · ${t("studioLayout.queueHeld")} ${held}` : `${t("studioLayout.queueSpent")} —`;
                            return (
                                <span data-studio-budget className="flex min-w-0 items-center gap-1 whitespace-nowrap" title={`${budgetText} · ${t("studioLayout.queueBudgetTip")}`}>
                                    <span aria-hidden className={cn("inline-block h-1.5 w-12 shrink-0 overflow-hidden rounded-full bg-muted", (!b || !limit) && "invisible")}><span className={cn("block h-full rounded-full", usage >= 0.9 ? "bg-rose-500" : "bg-emerald-500")} style={{ width: `${Math.max(usage * 100, spent + held ? 3 : 0)}%` }} /></span>
                                    <span className="min-w-0 truncate block leading-4">{b ? <>{t("studioLayout.queueSpent")} <b className="font-semibold text-foreground">{spent}</b> {credits}
                                        {limit > 0 ? <> / {limit} {credits}</> : <> · {t("studioLayout.queueNoCap")}</>}
                                        {" · "}{t("studioLayout.queueHeld")} <b className="font-semibold text-foreground">{held}</b></> : budgetText}</span>
                                </span>
                            );
                        })()}
                    </div>
                </div>
            </div>)}

            {/* #2 导出剪映草稿预检：真预检 API 的三分类清单 + 跳过勾选 */}
            <Modal
                title={current ? `导出剪映草稿 · ${current.title}` : "导出剪映草稿"}
                open={jianyingOpen}
                onCancel={closeJianyingModal}
                width={720}
                destroyOnClose
                footer={
                    <div className="flex items-center gap-2">
                        <span className="flex-1" />
                        <button type="button" onClick={closeJianyingModal} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted">{jianyingRequested ? "关闭" : "取消"}</button>
                        {jianyingRequested ? (
                            <button type="button" onClick={() => void runJianyingPrecheck()} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted">未收到下载，重新检查</button>
                        ) : jianyingPreview ? (
                            <>
                                <button type="button" disabled={jianyingLoading || jianyingBusy} onClick={() => void runJianyingPrecheck()} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted disabled:opacity-50">重新检查</button>
                                <button type="button" disabled={jianyingLoading || jianyingBusy || !jianyingReady || (jianyingMissing > 0 && !jianyingSkipMissing) || (jianyingStale > 0 && !jianyingSkipStale) || Boolean(jianyingRootProblem(jianyingRoot))} onClick={() => void confirmJianying()} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted disabled:opacity-50">{busy === "export" ? "导出中…" : "下载剪映草稿 ZIP"}</button>
                                <button type="button" disabled={jianyingLoading || jianyingBusy || !jianyingReady || (jianyingMissing > 0 && !jianyingSkipMissing) || (jianyingStale > 0 && !jianyingSkipStale) || Boolean(jianyingRootProblem(jianyingRoot))} onClick={() => void confirmJianyingImport()} className="rounded-md bg-foreground px-3 py-1.5 text-xs font-medium text-background disabled:opacity-50">{busy === "import" ? "导入中…" : jianyingImported ? "创建下一版草稿" : "新建剪映草稿"}</button>
                            </>
                        ) : (
                            <button type="button" disabled={jianyingLoading || jianyingBusy || Boolean(jianyingRootProblem(jianyingRoot))} onClick={() => void runJianyingPrecheck()} className="rounded-md bg-foreground px-3 py-1.5 text-xs font-medium text-background disabled:opacity-50">{jianyingLoading ? "检查中…" : "检查导出内容"}</button>
                        )}
                    </div>
                }
            >
                <div className="space-y-3 py-1 text-xs" data-studio-jianying-precheck>
                    <p className="text-muted-foreground">先检查可用视频、缺段和旧版本，再按剧情段顺序交给剪映继续剪辑。</p>
                    {jianyingError ? <p className="text-[11px] text-rose-500" role="alert" data-studio-jianying-error>{jianyingError}</p> : null}
                    <label className="block space-y-1">
                        <span className="font-medium">本机剪映草稿目录</span>
                        <Input value={jianyingRoot} spellCheck={false} aria-label="本机剪映草稿目录" status={jianyingRootProblem(jianyingRoot) ? "warning" : undefined} onChange={(e) => changeJianyingRoot(e.target.value)} />
                        <span className="text-[11px] text-muted-foreground">{jianyingRootProblem(jianyingRoot) || "请输入剪映设置中显示的草稿保存位置。「新建剪映草稿」将创建独立交付版本并登记，保留已有精剪；「下载剪映草稿 ZIP」只生成压缩包，不改电脑文件。"}</span>
                    </label>
                    <div className="flex flex-wrap gap-2">
                        <button type="button" onClick={() => changeJianyingRoot(JIANYING_ROOT_WIN)} className="rounded border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted">Windows 路径示例</button>
                        <button type="button" onClick={() => changeJianyingRoot(JIANYING_ROOT_MAC)} className="rounded border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted">macOS 路径示例</button>
                        <button type="button" aria-label="清空草稿目录" onClick={() => changeJianyingRoot("")} className="rounded border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted"><X className="size-3" /></button>
                    </div>
                    <Checkbox checked={jianyingCaptions} onChange={(e) => { setJianyingCaptions(e.target.checked); invalidateJianying(); }}>附带台词字幕轨及 SRT（按分镜时间生成，导入后请核对实际对白）</Checkbox>
                    <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
                        {([["includeStoryboard","分镜表、剧本"],["includeReviewReport","审核证据报告"],["includeFinalPreview","已核验的整集预览"]] as const).map(([key,label])=><Checkbox key={key} checked={jianyingExtras[key]} disabled={jianyingBusy} onChange={e=>setJianyingExtras(previous=>({...previous,[key]:e.target.checked}))}>{label}</Checkbox>)}
                        <span className="text-muted-foreground">附加资料仅加入完整 ZIP。</span>
                    </div>
                    {jianyingRequested ? <p className="text-[11px] text-emerald-600" role="status">已提交下载请求。请在浏览器下载列表确认进度与最终结果；页面无法确认文件已下载完成，可关闭此窗口。</p> : null}
                    {jianyingLoading ? <p className="text-[11px] text-muted-foreground">正在逐段核对结果文件与媒体元数据…</p> : null}
                    {jianyingPreview ? (
                        <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2" data-studio-jianying-readiness>
                            <strong>可用 {jianyingReady} / {jianyingPreview.totalSegments} 段 · 缺失 {jianyingMissing} · 旧版本 {jianyingStale}（含在可用内）</strong>
                            <div className="text-[11px] text-muted-foreground">
                                预计时长 {Math.round(jianyingPreview.durationMs / 1000)} 秒 · 媒体 {(jianyingPreview.mediaBytes / 1024 / 1024).toFixed(1)} MB · 预计字幕 {jianyingPreview.captionCount} 条
                                {jianyingPreview.canvas ? <> · 草稿画幅 {jianyingPreview.canvas.width}×{jianyingPreview.canvas.height}</> : null}
                            </div>
                            {jianyingPreview.subtitleReport&&jianyingCaptions&&<details open={jianyingPreview.subtitleReport.unresolvedLines>0} data-studio-jianying-subtitles>
                                <summary className="cursor-pointer text-[11px]">正式对白 {jianyingPreview.subtitleReport.sourceLines} · 已匹配 {jianyingPreview.subtitleReport.matchedLines} · 已定位 {jianyingPreview.subtitleReport.timedLines} · 待核对 {jianyingPreview.subtitleReport.unresolvedLines} · 跳过 {jianyingPreview.subtitleReport.excludedLines} · 跨镜 {jianyingPreview.subtitleReport.crossShotLines} · 字幕 {jianyingPreview.subtitleReport.cueCount}</summary>
                                <ul className="max-h-40 overflow-y-auto pl-3">{jianyingPreview.subtitleReport.lines.filter(line=>line.status!=="timed").map(line=><li key={line.id} className="text-amber-600 text-[11px]">镜 {line.shotId} · {line.speaker}：{line.text || "无可核对正文"} · {line.reason||line.status}</li>)}</ul>
                            </details>}
                            {!jianyingReady ? <p className="text-rose-500">没有可导出的视频，请先生成或修复素材后重新检查。</p> : null}
                            {jianyingPreview.warnings.length ? (
                                <ul className="list-disc space-y-0.5 pl-5 text-[11px] text-amber-600">
                                    {jianyingPreview.warnings.map((warning, i) => <li key={i}>{warning}</li>)}
                                </ul>
                            ) : (
                                <p className="text-[11px] text-muted-foreground">已检查所选视频的资源记录与读取状态。下载时仍会再次核对。</p>
                            )}
                            <details open={jianyingMissing > 0 || jianyingStale > 0}>
                                <summary className="cursor-pointer">查看剧情段清单</summary>
                                <ul className="mt-1 space-y-0.5 pl-4 text-[11px]">
                                    {jianyingSegments.map((s) => (
                                        <li key={s.index}>
                                            第 {s.index} 段 · {s.title}：{s.included ? (s.stale ? "可导出 · 旧版本" : "可导出") : `缺失 · ${s.reason || "不可用"}`}
                                            {s.included ? ` · ${Math.round(s.durationMs / 1000)} 秒${s.durationEstimated ? "（估时）" : ""}` : ""}
                                        </li>
                                    ))}
                                    {!jianyingSegments.length ? <li>本集没有可检查的剧情段。</li> : null}
                                </ul>
                            </details>
                            {jianyingMissing > 0 ? <Checkbox checked={jianyingSkipMissing} onChange={(e) => setJianyingSkipMissing(e.target.checked)}>确认跳过 {jianyingMissing} 个不可用剧情段，仅导出当前可用片段</Checkbox> : null}
                            {jianyingStale > 0 ? <Checkbox checked={jianyingSkipStale} onChange={(e) => setJianyingSkipStale(e.target.checked)}>确认使用 {jianyingStale} 个剧情段的旧版本视频</Checkbox> : null}
                        </div>
                    ) : null}
                    {jianyingOpen&&current&&jianyingPreview&&<StudioJianyingDelivery key={current.id} episodeId={current.id} title={current.title}
                        input={{draftRoot:jianyingRoot.trim(),captions:jianyingCaptions,revision:jianyingPreview.revision,allowIncomplete:jianyingSkipMissing,allowStale:jianyingSkipStale}}
                        disabled={jianyingBusy||jianyingLoading||!jianyingReady||(jianyingMissing>0&&!jianyingSkipMissing)||(jianyingStale>0&&!jianyingSkipStale)} refreshKey={String(jianyingHistoryVersion)} />}
                    {jianyingImported ? (
                        <div className="space-y-1 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-2 text-[11px]" role="status" data-studio-jianying-imported>
                            <strong>已导入剪映草稿目录：{jianyingImported.name}</strong>
                            <div className="break-all text-muted-foreground">{jianyingImported.folder}</div>
                            <div>{jianyingImported.clips} 段视频 · {jianyingImported.captions} 条字幕 · {(jianyingImported.mediaBytes / 1024 / 1024).toFixed(1)} MB{jianyingImported.replacedExisting ? " · 已备份并替换同名旧草稿" : ""}</div>
                            <div>重新打开剪映，在本地草稿列表打开「{jianyingImported.name}」即可继续剪辑。</div>
                            {jianyingImported.replacedExisting && jianyingImported.backupFolder ? <div className="break-all text-muted-foreground">旧草稿备份：{jianyingImported.backupFolder}</div> : null}
                        </div>
                    ) : null}
                    <ol className="list-decimal space-y-0.5 pl-5 text-[11px] text-muted-foreground">
                        <li>点「新建剪映草稿」前请先关闭剪映：草稿文件与 materials 会直接写入上面填写的剪映草稿目录并登记到本地草稿列表，无需解压或移动文件夹。</li>
                        <li>重新打开剪映，从本地草稿列表打开本次新交付的草稿；若提示素材丢失，重新链接草稿目录内的 materials 文件夹。</li>
                        <li>同一集再次导入会创建全新草稿 ID 和目录，保留旧工程及人工剪辑。需要转交或手动导入时再点「下载剪映草稿 ZIP」：解压后把 jianying 里含 materials 的草稿文件夹放进上述剪映草稿目录。</li>
                        <li>不同客户端版本可能不识别外部草稿；若草稿无法识别，按文件名前缀顺序手动导入 materials 里的视频，再导入草稿文件夹里的台词字幕.srt（如有）。</li>
                    </ol>
                </div>
            </Modal>

            {/* #5 一键打包全部资产：多选剧集（全选/取消）+ 媒体/提示词选项 */}
            <Modal
                title="一键打包全部资产"
                open={packModalOpen}
                onCancel={() => setPackModalOpen(false)}
                width={640}
                destroyOnClose
                footer={
                    <div className="flex items-center gap-2">
                        <span className="mr-auto text-[11px] text-muted-foreground">已选 {packChosen.length} 集{packMedia ? ` · ${packChosen.reduce((sum, ep) => sum + ep.segmentCount, 0)} 个剧情段` : ""}</span>
                        <button type="button" onClick={() => setPackModalOpen(false)} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted">取消</button>
                        <button type="button" disabled={!packChosen.length || (!packMedia && !packPrompts) || Boolean(busy)} onClick={() => void exportPack(packChosen.map((ep) => ep.id), { media: packMedia, prompts: packPrompts })} className="rounded-md bg-foreground px-3 py-1.5 text-xs font-medium text-background disabled:opacity-50">{busy === "pack" ? "打包中…" : "确认打包"}</button>
                    </div>
                }
            >
                <div className="space-y-3 py-1 text-xs" data-studio-pack-modal>
                    <p className="text-muted-foreground">{source.kind==="folder"?"按正式文件工程导出选中分集的实际段落、参考图与分镜；不包含未引用资产或历史视频。原文件不会改变。":"全剧设定随每集包一起导出；剧集仅已拆解分镜的可选。"}选中多集时下载一个包含各集 .mmxpack.zip 的总包。</p>
                    <div className="flex items-center gap-2">
                        <span className="font-medium">剧集</span>
                        <button type="button" disabled={!packSelectable.length} onClick={() => setPackPicked(packChosen.length === packSelectable.length ? new Set<string>() : new Set(packSelectable.map((ep) => ep.id)))} className="rounded border border-border px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted">{packChosen.length === packSelectable.length && packSelectable.length ? "取消全选" : "全选"}</button>
                    </div>
                    <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
                        {episodes.map((ep) => {
                            const disabled = ep.shotCount <= 0;
                            const selected = packSelected.has(ep.id) && !disabled;
                            return (
                                <button key={ep.id} type="button" disabled={disabled} title={disabled ? "还没有拆解分镜" : ep.title} onClick={() => {
                                    const next = new Set(packSelected);
                                    if (next.has(ep.id)) next.delete(ep.id); else next.add(ep.id);
                                    setPackPicked(next);
                                }} className={cn("rounded border px-2 py-1 text-[11px]", selected ? "border-primary bg-primary/10 font-medium" : "border-border text-muted-foreground hover:bg-muted", disabled && "opacity-40")}>
                                    第{String(ep.no).padStart(2, "0")}集
                                </button>
                            );
                        })}
                        {!episodes.length ? <p className="text-[11px] text-muted-foreground">还没有剧集。</p> : null}
                    </div>
                    <div className="space-y-1.5">
                        <Checkbox checked={packMedia} onChange={(e) => setPackMedia(e.target.checked)}>媒体文件：段参考图（按{source.kind==="folder"?"正式文件工程":"画布 H3 段"} &lt;Picture N&gt; 顺序下载）与段级引用</Checkbox>
                        <Checkbox checked={packPrompts} onChange={(e) => setPackPrompts(e.target.checked)}>提示词：{source.kind==="folder"?"正式编译后的段视频提示词":"段视频提示词（画布 H3 优先，缺则取编译产物/镜头拼稿）"}与分镜画面结构（timeline.json）</Checkbox>
                    </div>
                    <p className="text-[11px] text-muted-foreground">{source.kind==="folder"?"包内 timeline.json / pack.json 记录真实分镜与提示词。可导入普通剧目或空白文件工程分集；不包含原文和逐镜主体身份。视频另从审片与交付下载。":"包内 timeline.json / pack.json 记录真实分镜结构与提示词，可在其他作品里用「导入资产包」套用；导出不消耗积分。当前导演包不含角色声音样本、剧情段视频与成片文件，也不单独生成设定参考图 MD / 镜头运动 MD——这些请用顶栏「导出交付包（成片+SRT+提示词）」或剪映草稿导出。"}</p>
                </div>
            </Modal>

            {/* #6 导入资产包：先预览真实 plan（从包内容算出）再确认写入 + 可配置选项 */}
            <Modal
                title="导入资产包"
                open={importModalOpen}
                onCancel={() => { if (!busy) { setImportModalOpen(false); setImportPack(null); } }}
                width={680}
                destroyOnClose
                footer={
                    <div className="flex items-center gap-2">
                        <button type="button" disabled={Boolean(busy)} onClick={() => { setImportModalOpen(false); setImportPack(null); }} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted">取消</button>
                        <button type="button" disabled={!importPlan || (!importRefs && !importPrompts) || Boolean(busy)} onClick={() => void confirmImportPack()} className="rounded-md bg-foreground px-3 py-1.5 text-xs font-medium text-background disabled:opacity-50">{busy === "import-pack" ? "导入中…" : "确认导入"}</button>
                    </div>
                }
            >
                <div className="space-y-3 py-1 text-xs" data-studio-import-plan>
                    <div className="flex items-start gap-2 rounded border border-border bg-muted/30 p-2">
                        <FileArchive className="mt-0.5 size-5 shrink-0" />
                        <div className="min-w-0">
                            <strong className="block truncate" title={importFileName}>{importFileName}</strong>
                            <span className="text-[11px] text-muted-foreground">来自「{importPlan?.title || "—"}」 · {importPlan?.segmentCount ?? 0} 段 · {importPlan?.imageCount ?? 0} 张参考图</span>
                        </div>
                    </div>
                    <div className="space-y-1.5">
                        <Checkbox checked={importRefs} disabled={Boolean(busy)} onChange={(e) => setImportRefs(e.target.checked)}>参考图：按段入库；同时导入分镜时，按图片序号绑定到对应 Clip</Checkbox>
                        <Checkbox checked={importPrompts} disabled={Boolean(busy)||(source.kind==="folder"&&!!current?.segmentCount)} onChange={(e) => setImportPrompts(e.target.checked)}>剧情段提示词与分镜：写入当前集「{current?.title || "—"}」的制作稿并上画布</Checkbox>
                    </div>
                    <div className="rounded border border-border bg-muted/30 p-2" role="status">
                        <strong>将导入：参考图 {importRefs ? importPlan?.imageCount ?? 0 : 0} 张 · 段提示词 {importPrompts ? importPlan?.withPrompt ?? 0 : 0} 段</strong>
                        <p className="mt-1 text-[11px] text-muted-foreground">{importPlan?.skipped ? `${importPlan.skipped} 段缺少提示词，请只导入参考图。` : source.kind==="folder"?"分镜仅能导入空集。保留包内正文，生成前请核对引用及提示词。":"分镜仅能导入空集。缺图或非六段式提示词按草稿保留。"}不迁移工作流、主体注册表或逐镜主体绑定，不提交生成。</p>
                        {source.kind==="folder"&&<p className="mt-1 text-[11px] text-muted-foreground">文件工程：按段保存原图和图号，不自动推断角色身份。无法无损表达的角色或多场景参考请仅导入素材；分镜须导入空集，缺失参考图需要补齐后才可生成。保留原文和所有已有选片。</p>}
                    </div>
                </div>
            </Modal>


            {chapterPickerOpen ? <Suspense fallback={null}>
                <StudioChapterPickerModal
                    folder={currentFolder || null}
                    episodes={rawEpisodes}
                    open={chapterPickerOpen}
                    onClose={() => setChapterPickerOpen(false)}
                    onDone={refreshAll}
                    onProduced={(ids) => Promise.all(ids.map((id) => adaptEpisode(id))).then(() => undefined)}
                />
            </Suspense> : null}

            {/* 版本记录与对比：真版本对比弹窗，版本列表与 diff 全部由 version-compare API 派生 */}
            {versionCompareOpen ? <Suspense fallback={null}>
                <StudioVersionCompare
                    open={versionCompareOpen}
                    onClose={() => setVersionCompareOpen(false)}
                    episodeId={current?.id || ""}
                    episodeTitle={current?.title}
                    dramaId={dramaId || undefined}
                />
            </Suspense> : null}

            {/* 队列任务详情（对齐影策 JobDetailModal：复制错误信息 / 复制提示词） */}
            <Modal
                title={queueDetail?.title || "任务详情"}
                open={Boolean(queueDetail)}
                onCancel={() => { inboxNavigationRef.current += 1; setQueueDetail(null); }}
                footer={null}
                width={760}
                destroyOnClose
            >
                {queueDetail ? (
                    <div className="space-y-3 py-2" data-studio-queue-detail>
                        <div className="flex flex-wrap items-center gap-2">
                            <JobStatusIcon status={studioQueueWaitKind(queueDetail) ? "waiting" : queueDetail.status || ""} />
                            <div className="text-[11px] text-muted-foreground">状态：{studioQueueWaitKind(queueDetail) ? t(`studioLayout.queueWait.${studioQueueWaitKind(queueDetail)}`) : jobStatusText(queueDetail.status)}</div>
                            {scriptReviews.some(review => review.jobId === queueDetail.jobId || `pipeline:${review.jobId}` === queueDetail.id) && queueDetail.episodeId ? <button type="button" className="rounded-md border border-border px-2 py-1 text-xs" onClick={() => { setQueueDetail(null); openEpisodeWorkspace(queueDetail.episodeId!, "story"); }}>{t("studioScriptReview.inspect")}</button> : null}
                            <div className="ml-auto flex flex-wrap items-center gap-2">
                                {queueEpisode ? (
                                    <button type="button" onClick={locateQueueTarget}
                                        className="flex min-h-10 items-center gap-1 rounded border border-border px-2 text-xs transition hover:bg-muted md:min-h-7" data-studio-queue-locate>
                                        <Crosshair className="size-3" /> {queueSegmentStep === "prompt" ? t("studioLayout.queuePrompt")
                                            : queueSegmentStep === "video" ? t("studioLayout.queueClip") : t("studioLayout.queueEpisode")}
                                    </button>
                                ) : null}
                                {stopTarget?.jobId ? (
                                    <button type="button" disabled={Boolean(busy)} onClick={() => void handleStopQueueJob()}
                                        className="flex min-h-11 items-center gap-1 rounded border border-rose-500/40 px-2 text-xs text-rose-500 transition hover:bg-rose-500/10 disabled:opacity-50 md:min-h-7"
                                        data-studio-queue-cancel>
                                        <XCircle className="size-3" /> {t(currentQueueDetail?.status === "running" ? "studioLayout.queueStopRunning" : "studioLayout.queueStopQueued")}
                                    </button>
                                ) : (!currentQueueDetail || activeSegment) && queueDetail.stopVersion ? <span role="status" className="text-xs text-muted-foreground">{t("studioLayout.queueStopChanged")}</span> : null}
                            </div>
                        </div>
                        {queueDetail.segmentUnavailable && <p role="status" className="text-xs text-muted-foreground">{t("studioLayout.queueClipUnavailable")}</p>}
                        {(studioQueueWaitKind(queueDetail) || queueDetail.status === "queued" || queueDetail.status === "running") && queueDetail.waitReason ? (
                            <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-2 py-1 text-[11px] text-amber-600 dark:text-amber-400" data-studio-queue-wait-reason>
                                {t("studioLayout.queueEvidence")}：{queueDetail.waitReason}
                            </div>
                        ) : null}
                        {/* 对齐影策 JobDetailModal：只留四格时间 + 模型/类型 + 提示词 + 产物，
                            不再堆「作业标识 / 后端未提供 runtimeTaskId」这类诊断串。 */}
                        {/* 影策 job-detail.tsx:105-128 的 facts 四格（含「花费」）；本地作业级花费未入库，
                            不摆恒「—」的空格，把「重试」从主格降为「结束」格的附注（影策也是次级信息）。 */}
                        <div className="grid grid-cols-3 gap-3 rounded-md border border-border bg-muted/30 p-3 text-[11px]" data-studio-queue-facts>
                            <div><div className="text-muted-foreground">加入队列</div><div className="mt-0.5 font-medium tabular-nums">{formatJobTime(queueFacts.joined)}</div></div>
                            <div><div className="text-muted-foreground">开始</div><div className="mt-0.5 font-medium tabular-nums">{formatJobTime(queueFacts.started)}</div></div>
                            <div>
                                <div className="text-muted-foreground">结束</div>
                                <div className="mt-0.5 font-medium tabular-nums">{formatJobTime(queueFacts.ended)}</div>
                                <div className="text-muted-foreground">用时 {queueFacts.elapsed}{queueFacts.attempts === null ? "" : ` · 尝试 ${queueFacts.attempts >= 100 ? `${queueFacts.attempts}+` : queueFacts.attempts} 次`}</div>
                            </div>
                        </div>
                        {(queueDetailModel || queueDetail.kind || queueDetailTaskId || queueDetailWorkflow) ? (
                            <div className="grid grid-cols-4 gap-3 text-[11px]" data-studio-queue-model>
                                <div className="col-span-2"><div className="text-muted-foreground">模型</div><div className="mt-0.5 font-medium">{queueDetailModel || "未记录"}{scriptExecution?.model && !scriptExecution.modelConfirmed && !exactReceipt?.model ? <span className="ml-1 text-muted-foreground">（待确认）</span> : null}</div></div>
                                <div><div className="text-muted-foreground">任务类型</div><div className="mt-0.5 font-medium">{queueDetail.kind || "—"}{scriptExecution ? <div className="font-normal text-muted-foreground">{({ proposal: "分场规划", storyboard: "生成分镜", repair: "修复原回包", authored: "导入原分镜" } as Record<string, string>)[scriptExecution.phase] || ""}</div> : null}</div></div>
                                <div><div className="text-muted-foreground">{queueDetailIdLabel}</div><div className="mt-0.5 flex items-center gap-1 font-medium"><span className="truncate" title={queueDetailTaskId || undefined}>{queueDetailTaskId || "—"}</span>{queueDetailTaskId ? (
                                    <button type="button" onClick={() => void navigator.clipboard.writeText(queueDetailTaskId).then(() => message.success("已复制任务标识"))}
                                        className="shrink-0 text-muted-foreground hover:text-foreground" data-studio-queue-copy-task><Copy className="size-3" /></button>
                                ) : null}</div></div>
                                {queueDetailWorkflow ? (
                                    <div className="col-span-4"><div className="text-muted-foreground">工作流</div><div className="mt-0.5 truncate font-medium" title={queueDetailWorkflow}>{queueDetailWorkflow}</div></div>
                                ) : null}
                            </div>
                        ) : null}
                        {/* 影策 AttemptCard 的「参数」区：不同任务类型显示的键不一样（视频看时长/清晰度，
                            生图看尺寸/张数），只列该任务真实带了的参数，缺省不占格。 */}
                        {queueDetailParams.length ? (
                            <div className="grid grid-cols-4 gap-3 rounded-md border border-border bg-muted/30 p-3 text-[11px]" data-studio-queue-params>
                                {queueDetailParams.map(([label, value]) => (
                                    <div key={label} className="min-w-0">
                                        <div className="text-muted-foreground">{label}</div>
                                        <div className="mt-0.5 truncate font-medium" title={value}>{value}</div>
                                    </div>
                                ))}
                            </div>
                        ) : null}
                        {/* 错误信息只在真有错误时出现：成功作业不该被一块「无错误信息」占据版面。
                            终态成功时后端/前端双层已清当前错误；历史失败只留在下面尝试记录里。 */}
                        {queueDetailError ? (
                        <div>
                            <div className="mb-1 flex items-center justify-between text-xs font-medium">
                                <span>错误信息</span>
                                <button type="button" onClick={() => void navigator.clipboard.writeText([queueDetailError, engineErrorDetail].filter(Boolean).join("\n\n")).then(() => message.success("已复制错误信息"))}
                                    className="flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"><Copy className="size-3" /> 复制错误信息</button>
                            </div>
                            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-2 text-xs leading-relaxed">{localizeJobText(queueDetailError)}{engineErrorDetail ? `\n\n原任务回执：\n${engineErrorDetail}` : ""}</pre>
                        </div>
                        ) : null}
                        {queueLogError && <p role="status" className="text-xs text-muted-foreground">原生成记录暂不可读：{queueLogError}</p>}
                        {queueDetail.historicalSegmentJob && <p className="text-xs text-muted-foreground">历史作业（本段已由其他作业接管）</p>}
                        {!queueDetailError && studioQueueMatches(queueDetail, "failed") && <p className="text-xs text-muted-foreground">任务失败，尚无具体错误回执。</p>}
                        {/* 尝试记录：后端 attempts_json 的逐次真值（失败/熔断/成功各一条），回答「重试到上限前几次为什么失败」。
                            对齐影策 job-detail.tsx:153-160：只留「第 N 次 + 结果 + 时间」，不再另铺一层 provider 请求日志转储。 */}
                        {/* 尝试记录只在真有逐次记录时出现（影策只在有多轮时展示 attempt 明细），
                            没有记录就不占版面，也不写「历史数据未采集」这种占位说明。 */}
                        {queueDetailAttempts.length ? (
                        <div data-studio-queue-try-log>
                            <div className="mb-1 flex items-baseline gap-2 text-xs font-medium">
                                <span>尝试记录</span>
                            </div>
                            {queueDetailAttempts.length ? (
                                <div className="max-h-48 space-y-1 overflow-y-auto">
                                    {queueDetailAttempts.map((record, i) => {
                                        // 第 N 次：失败记录带 DB 的 attempt 真值；成功记录未记 attempt，按总数回推该轮序号。
                                        const order = typeof record.attempt === "number" && record.attempt > 0
                                            ? record.attempt
                                            : null;
                                        const resultSummary = attemptResultSummary(record.result);
                                        // attempts_json 跨改编/重置一直累积；早于本轮 createdAt 的记录属于历史轮次，
                                        // 不标出来就会被误读成「本轮已经成功却还在排队」。
                                        const historical = Boolean(queueDetail?.createdAt && record.at
                                            && Date.parse(String(record.at)) < Date.parse(String(queueDetail.createdAt)));
                                        return (
                                            <div key={`${record.at || "na"}-${i}`} className="flex items-baseline gap-2 rounded border border-border bg-muted/30 px-2 py-1 text-[11px]" data-studio-queue-try>
                                                <span className={cn("shrink-0 font-medium", historical && "font-normal text-muted-foreground")} data-studio-queue-try-order>{historical ? "历史" : "本轮"}{order === null ? " · 次数未记录" : `第 ${order} 次`}</span>
                                                {record.error ? (
                                                    <span className="min-w-0 whitespace-pre-wrap break-words text-rose-400" title={record.error}>{localizeJobText(record.error)}</span>
                                                ) : record.result ? (
                                                    <span className="min-w-0 truncate text-emerald-500" title={resultSummary || "成功"}>成功{resultSummary ? ` · ${resultSummary}` : ""}</span>
                                                ) : <span className="text-muted-foreground">结果未记录</span>}
                                                <span className="ml-auto shrink-0 text-[10px] tabular-nums text-muted-foreground">{formatJobTime(record.at)}</span>
                                            </div>
                                        );
                                    })}
                                </div>
                            ) : null}
                        </div>
                        ) : null}
                        {/* 影策 AttemptCard：提示词折叠（summary 带字数与复制），不默认铺满弹窗。 */}
                        {queueDetailPrompt ? (
                            <details className="rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-[11px]" data-studio-queue-prompt>
                                <summary className="flex cursor-pointer items-center gap-2 font-medium">
                                    提示词 <span className="font-normal text-muted-foreground">{queueDetailPrompt.length} 字</span>
                                    <button type="button" className="ml-auto flex items-center gap-1 font-normal text-muted-foreground hover:text-foreground"
                                        onClick={(event) => { event.preventDefault(); void navigator.clipboard.writeText(queueDetailPrompt).then(() => message.success("已复制提示词")); }}>
                                        <Copy className="size-3" /> 复制
                                    </button>
                                </summary>
                                <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap leading-relaxed">{queueDetailPrompt}</pre>
                            </details>
                        ) : null}
                        {/* 输入区：实际提交的参考图/引用（名称+用途+缩略图），与产物同源于精确日志。
                            字段真实缺失时明确说明，不空白消失。 */}
                        {queueDetailInputs.length ? (
                            <div data-studio-queue-inputs>
                                <div className="mb-1 text-xs font-medium">输入 · {queueDetailInputs.length} 项</div>
                                <div className="flex flex-wrap gap-2">
                                    {queueDetailInputs.map((inp, i) => (
                                        <div key={i} className="flex items-center gap-2 rounded-md border border-border bg-muted/30 px-2 py-1 text-[11px]" title={inp.storageKey || inp.url || undefined}>
                                            {inp.url && inp.isImage ? (
                                                <img src={inp.url} alt={inp.label || "输入参考"} className="size-10 rounded object-cover" loading="lazy" />
                                            ) : inp.ambiguous ? (
                                                <span className="text-muted-foreground" data-studio-queue-input-unknown>类型不明</span>
                                            ) : null}
                                            <div className="min-w-0">
                                                <div className="max-w-[220px] truncate font-medium" title={inp.label || inp.name}>{inp.label || inp.name || inp.storageKey || "输入项"}</div>
                                                <div className="text-muted-foreground">{[inp.role, inp.name].filter(Boolean).join(" · ") || inp.storageKey}</div>
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        ) : queueDetailLog || queueDetail?.inputs ? (
                            <div className="text-[11px] text-muted-foreground" data-studio-queue-inputs-missing>输入：未记录（该日志没有参考图/引用明细）</div>
                        ) : null}
                        {/* 影策 AttemptResult：视频给播放器、图片给缩略图；storageKey 走后端媒体地址，不只认 url。 */}
                        {queueDetailResults.length ? (
                            <div data-studio-queue-results>
                                <div className="mb-1 text-xs font-medium">产物 · {queueDetailResults.length} 项</div>
                                <div className="flex flex-wrap gap-2">
                                    {queueDetailResults.map((out, i) => out.type === "video" || out.mimeType.startsWith("video/") ? (
                                        out.url
                                            ? <video key={i} src={out.url} controls playsInline preload="metadata" className="max-h-48 rounded-md border border-border" />
                                            : <div key={i} className="text-[11px] text-muted-foreground">视频产物缺少可读取地址{out.storageKey ? `：${out.storageKey}` : ""}</div>
                                    ) : out.url ? (
                                        <img key={i} src={out.url} alt="生成结果" className="max-h-48 rounded-md border border-border object-cover" />
                                    ) : (
                                        <div key={i} className="text-[11px] text-muted-foreground">产物缺少可读取地址{out.storageKey ? `：${out.storageKey}` : ""}</div>
                                    ))}
                                </div>
                            </div>
                        ) : (queueDetailLog || queueDetail?.outputs) && ["succeeded", "success", "completed", "done"].includes(String(queueDetail?.status || "").toLowerCase()) ? (
                            <div className="text-[11px] text-muted-foreground" data-studio-queue-results-missing>产物：未记录（该日志没有输出媒体明细）</div>
                        ) : null}
                    </div>
                ) : null}
            </Modal>
            {/* 建集/插集原文弹窗：对齐影策 AddEpisodeModal；原文与素材类型真实写入后端。 */}
            <Modal
                title={episodeDraft?.mode === "insert"
                    ? `在第 ${episodeDraft.no} 集${episodeDraft.position === "before" ? "前" : "后"}插入一集`
                    : `添加第 ${episodes.reduce((max, ep) => Math.max(max, ep.no), 0) + 1} 集`}
                open={Boolean(episodeDraft)}
                onCancel={() => { if (!busy) setEpisodeDraft(null); }}
                width={720}
                destroyOnClose
                footer={
                    <div className="flex items-center gap-2">
                        <span className={cn("mr-auto text-[11px]", episodeSourceCharCount > EPISODE_SOURCE_CHARS ? "text-rose-500" : "text-muted-foreground")} data-studio-episode-chars>
                            {episodeSourceCharCount} / {EPISODE_SOURCE_CHARS} 字{episodeSourceCharCount > EPISODE_SOURCE_CHARS ? " · 超出部分会丢台词，请拆成多集" : ""}
                        </span>
                        <button type="button" disabled={Boolean(busy)} onClick={() => setEpisodeDraft(null)} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted">取消</button>
                        <button type="button" disabled={Boolean(busy) || episodeSourceCharCount > EPISODE_SOURCE_CHARS} onClick={() => void submitEpisodeDraft()} className="rounded-md bg-foreground px-3 py-1.5 text-xs font-medium text-background disabled:opacity-50" data-studio-episode-submit>
                            {busy === "add" || busy === "insert" ? "提交中…" : source.kind === "folder" ? "保存本集原文" : episodeFormat === "storyboard" ? "导入这一集" : episodeDraft?.mode === "insert" ? "插入并开始拆镜" : "添加并开始拆镜"}
                        </button>
                    </div>
                }
            >
                <div className="space-y-3 py-1 text-xs" data-studio-episode-modal>
                    <p className="text-muted-foreground">{episodeDraft?.mode === "insert"
                        ? `新的一集成为第 ${(episodeDraft.no || 0) + (episodeDraft.position === "before" ? 0 : 1)} 集，后面各集集号顺延；已做好的集内容不受影响`
                        : "一次只放这一集的内容，前面已做好的集不会受影响；素材类型与原文会真实保存到本集。"}</p>
                    <div className="flex items-end gap-3">
                        <label className="flex min-w-0 flex-1 flex-col gap-1">
                            <span className="font-medium">集标题</span>
                            <input value={episodeTitle} maxLength={60} placeholder={episodeDraft?.no ? `留空为“第 ${episodeDraft.no} 集”` : "留空为自动生成"} aria-label="集标题" data-studio-episode-title
                                onChange={(e) => setEpisodeTitle(e.target.value)}
                                className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs outline-none focus:border-primary" />
                        </label>
                        <label className="flex w-40 shrink-0 flex-col gap-1">
                            <span className="font-medium">素材类型</span>
                            <select value={episodeFormat} aria-label="素材类型" data-studio-episode-format
                                onChange={(e) => setEpisodeFormat(e.target.value as DramaSourceFormat)}
                                className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs outline-none focus:border-primary">
                                <option value="novel">小说原文</option>
                                <option value="script">剧本</option>
                                <option value="storyboard">分镜</option>
                            </select>
                        </label>
                    </div>
                    <div className="flex items-center gap-2">
                        <button type="button" onClick={() => episodeFileRef.current?.click()} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground transition hover:bg-muted" data-studio-episode-import>
                            <FileUp className="size-3.5" /> 从文件导入
                        </button>
                        <span className="text-[11px] text-muted-foreground">TXT / Markdown / CSV / TSV，单文件不超过 2MB</span>
                        <input ref={episodeFileRef} type="file" accept=".txt,.md,.markdown,.csv,.tsv,text/plain,text/markdown" className="hidden" data-studio-episode-file
                            onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; if (file) void importEpisodeFile(file); }} />
                    </div>
                    {/* 影策 episode-source.tsx:110-120：新建集的原文框上方带「{素材类型}怎么写」，
                        最需要格式提示的入口不能反而没有。 */}
                    <div className="rounded border border-border/60 bg-muted/30 px-2 py-1.5 text-[10px] leading-5 text-muted-foreground" data-studio-episode-guide>
                        <span className="font-semibold text-foreground/80">{formatTruthOf(episodeFormat).title}怎么写</span>
                        <ul className="ml-4 list-disc">
                            {formatTruthOf(episodeFormat).guide.map((line) => <li key={line}>{line}</li>)}
                        </ul>
                    </div>
                    <textarea value={episodeText} rows={12} aria-label="本集原文" data-studio-episode-text
                        placeholder={`${formatTruthOf(episodeFormat).placeholder}\n\n也可以把 TXT / Markdown 文件拖进来…`}
                        onChange={(e) => setEpisodeText(e.target.value)}
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={(e) => { e.preventDefault(); const file = e.dataTransfer.files?.[0]; if (file) void importEpisodeFile(file); }}
                        className="w-full resize-y rounded-md border border-border bg-background p-2 text-xs leading-relaxed outline-none focus:border-primary" />
                </div>
            </Modal>

            {source.kind !== "folder" && episodeSplitDraft && <StudioEpisodeSplit key={episodeSplitDraft.id} episode={episodeSplitDraft} onClose={()=>setEpisodeSplitDraft(null)} onChanged={refreshAll} />}

            {/* 删集确认：对齐影策 episode-delete-modal.tsx:65-88；客户端初判可快速确认，
                服务端 409 时动态切成输入「第 N 集」，以服务端 reasons 为准。 */}
            <Modal
                title={episodeDeleteDraft ? `${source.kind === "folder" ? "移出" : "删除"}第 ${episodeDeleteDraft.ep.no} 集？` : "删除分集"}
                open={Boolean(episodeDeleteDraft)}
                onCancel={() => { if (!busy) { setEpisodeDeleteDraft(null); setEpisodeDeleteTyped(""); } }}
                okText={source.kind === "folder" ? "移出本集" : "删除本集"}
                okButtonProps={{ danger: true }}
                cancelText="取消"
                onOk={confirmEpisodeDelete}
                width={480}
                destroyOnClose
            >
                {episodeDeleteDraft ? (
                    <div className="space-y-2 py-1 text-xs" data-studio-delete-confirm>
                        <p>{source.kind === "folder" ? `「${episodeDeleteDraft.ep.title}」移出当前分集列表，原文、分镜、视频和历史目录均保留，可从更多操作恢复。后面集号前移一位。` : `「${episodeDeleteDraft.ep.title}」的剧本、分镜与剧情段会一并删除，后面各集的集号前移一位。本集原文退回「原著章节」，之后可以重新加入制作。`}</p>
                        {episodeDeleteDraft.needsTyped ? (
                            <>
                                <p className="text-rose-600" role="alert">
                                    {source.kind === "folder" ? "移出前必须结束或核对本集所有原任务；不会删除历史媒体。" : `本集${episodeDeleteDraft.reasons.join("、") || "已生成过分镜视频"}，删除后这些视频、成片与历史版本都无法恢复，已花费的积分不会退回。`}
                                </p>
                                <label className="block">
                                    <span>请输入 <b>{episodeDeleteDraft.confirmText}</b> 确认删除</span>
                                <input autoFocus value={episodeDeleteTyped} placeholder={episodeDeleteDraft.confirmText} aria-label={`输入"${episodeDeleteDraft.confirmText}"确认删除`} data-studio-delete-typed
                                    onChange={(e) => setEpisodeDeleteTyped(e.target.value)}
                                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); confirmEpisodeDelete(); } }}
                                    className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs outline-none focus:border-primary" />
                                </label>
                                {episodeDeleteDraft.serverDriven ? (
                                    <p className="text-[11px] text-muted-foreground">本集含需确认的内容，请输入上方文字后删除。</p>
                                ) : null}
                            </>
                        ) : null}
                    </div>
                ) : null}
            </Modal>
            {/* 文件工程固定目录入口：所有剧目收在画布数据目录的 folder-projects 下，自动列出。 */}
            <Modal
                title="文件工程（画布数据目录）"
                open={folderOpenModal}
                onCancel={() => setFolderOpenModal(false)}
                footer={null}
                width={560}
                destroyOnClose
            >
                <div className="space-y-3">
                    <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
                        <p className="font-medium">固定剧目目录</p>
                        <p className="mt-0.5 truncate text-muted-foreground" title={catalog.root}>{catalog.root || "读取中…"}</p>
                        <p className="mt-1 text-[11px] text-muted-foreground">把剧目文件夹放进此目录（含 project.json），画布数据目录自动识别；文件为正式来源，不写入数据库。</p>
                    </div>
                    {catalog.projects.length ? (
                        <div className="space-y-1">
                            <p className="text-xs text-muted-foreground">目录内剧目</p>
                            {catalog.projects.map(row => (
                                <button key={row.directory} type="button" onClick={() => openFolderDirectory(row.directory)}
                                    className="flex w-full items-center gap-2 rounded-md border border-border px-2 py-1.5 text-left text-xs hover:bg-muted">
                                    <span className="font-medium">{row.title}</span>
                                    <span className="text-muted-foreground">{row.episodeCount} 集</span>
                                </button>
                            ))}
                        </div>
                    ) : null}
                    <div className="flex gap-2">
                        <input value={newFolderTitle} onChange={e => setNewFolderTitle(e.target.value)} aria-label="新剧目名称"
                            onKeyDown={e => { if (e.key === "Enter") void createFolderProject(); }}
                            placeholder="在固定目录新建剧目，输入剧目名称" className="min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-2 text-xs" />
                        <button type="button" disabled={!newFolderTitle.trim() || !catalog.root} onClick={() => void createFolderProject()}
                            className="shrink-0 rounded-md border border-border px-3 py-2 text-xs hover:bg-muted disabled:opacity-50">新建并打开</button>
                    </div>
                    {recentFolders.some(row => !catalog.projects.some(p => p.directory === row.directory)) ? (
                        <div className="space-y-1">
                            <p className="text-xs text-muted-foreground">固定目录外的最近工程</p>
                            {recentFolders.filter(row => !catalog.projects.some(p => p.directory === row.directory)).map(row => (
                                <button key={row.directory} type="button" onClick={() => openFolderDirectory(row.directory)}
                                    className="flex w-full items-center gap-2 rounded-md border border-border px-2 py-1.5 text-left text-xs hover:bg-muted">
                                    <span className="truncate font-medium">{row.title}</span>
                                    <span className="truncate text-muted-foreground" title={row.directory}>{row.directory}</span>
                                </button>
                            ))}
                        </div>
                    ) : null}
                    {source.folder.error ? <p className="text-xs text-rose-500">{source.folder.error}</p> : null}
                </div>
            </Modal>
        </div>
    );
}

import { authorFps, authorDurationSeconds } from "@basketikun/canvas-agent/drama/author-timing";
import { useStudioProjectSource } from "./studio-project-source";
import { useFolderStudioData } from "./folder-studio-data";
import type { SelectedClipProvenanceSummary } from "@basketikun/canvas-agent/drama/clip-freshness";
import { takePromptEvidence, type TakePromptEvidence } from "./studio-version-clip-videos";
import { CANVAS_CONFIRMED_PROJECT_EVENT } from "@/lib/canvas/canvas-confirmed-project";
import { startBrowserAwareCanvasGeneration } from "@/services/api/canvas-generation-task";
import { exactH3TailFrameKey, selectedH3Take, takeSelectionEvidence } from "@basketikun/canvas-agent/runtime-fields";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { authoritativeEpisodeOutputs } from "./studio-episode-scheduler";
import { refreshStudioClipInputs, refreshStudioQueries, studioDramaKey, studioEpisodeCanvasQuery, studioEpisodeKey, studioProductionQuery, studioSegmentHistoryQuery, type StudioScope } from "./studio-queries";
import { projectStudioTaskEvent, refreshStudioLiveTaskQueries, studioTaskEventProjectId, type StudioCanvasTaskCache } from "./studio-live-task-sync";
import { requireStudioLiveClip, studioClipHistoryRows, studioLiveClipIndex, studioPhysicalClipIdCounts } from "./studio-live-clips";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
    fetchBackendDramaEpisodes,
    fetchDramaStage,
    fetchEpisodeProduction, fetchProductionOperationReceipt, preflightStudioAssetCreate,
    commitStudioFinal, type StudioFinalCompose,
    fetchStudioClipVideoModels,
    saveStudioClipVideoModels,
    fetchProductionBatches,
    fetchBackendAssets,
    fetchBackendGenerationLogs,
    findHistoricalSelectionReceipt,
    fetchClipVideosCurrent,
    BackendApiError, fetchVersionCompareVersions, fetchDramaVersionDurations, type StudioVersionDuration,
    type ClipVideoTruth, type SelectedClipOutputState, type SelectedClipOutputReviewReason,
    createBackendDramaEpisode,
    updateBackendDramaEpisode,
    deleteBackendDramaEpisode,
    requestEpisodeScriptProposal,
    fetchDramaSourceChapters,
    getEpisodeChapters,
    fetchDramaSourceChapterMeta,
    ensureEpisodeCanvas,
    startCanvasGeneration,
    fetchBackendTasks,
    fetchBackendTask,
    fetchBackendProject,
    backendMediaUrl,
    applyBackendCanvasOperations,
    editEpisodeProduction,
    type DramaEpisode,
    type DramaSourceFormat,
    type DramaStageReport,
    type EpisodeProduction,
    type ProductionBatch,
    type BackendGenerationLog,
} from "@/services/backend-api";
import { countInboxChangedInputs, deriveInboxFailureItems, deriveInboxSegmentFailureItems, inboxClipKey, inboxSegmentFailureKey, type InboxActiveRefMap, type InboxSegmentFailureState, type StudioInboxItem } from "./studio-inbox-failures";
import { deriveSegmentVersionDuration, shotsDurationSecOf } from "./studio-version-duration";
import { deriveLegacyClipHistory, type LegacyH3Segment, type StudioLegacyClipHistory } from "./studio-legacy-history";
import { waitForStudioPromptTask } from "./studio-prompt-task";
import { buildSegmentPromptPatch, SegmentPromptWritebackError, assertStudioPromptBaseline, assertCompleteH3SixSectionPrompt, assertManualSaveSixSectionPrompt, selectCondensedSegmentPrompt, type SegmentPromptWrite } from "./studio-segment-prompt-writeback";
import { buildClipTaskIndex, resolveCurrentClipTask, currentStudioVideoJob, scopeClipTaskIndex, projectStudioQueueRows, resolveEffectiveClipStatus, type ClipTaskIndex, type StudioVideoQueueJob } from "./studio-clip-task-state";
export type { StudioInboxItem };
export { buildSegmentPromptPatch, SegmentPromptWritebackError } from "./studio-segment-prompt-writeback";
export { isSegmentPromptWritebackError } from "./studio-segment-prompt-writeback";
import { resolveSubjectPictureBindingIds, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { studioClipReferences } from "./studio-clip-references";
import { projectStudioReferenceMediaEvent } from "./studio-reference-media-event";
import type { CanvasDeltaProject } from "@/lib/canvas/canvas-delta";
import { readStudioAssetExtraction, selectAssetExtractionText } from "./studio-asset-extraction";
import {
    buildAssetExtractPrompt,
} from "@basketikun/canvas-agent/drama/asset-extract";
import {
    buildSegmentWriterPrompt,
    writerPictureLegend,
    writerQualityWarnings,
    renderWriterClipSchedule,
    projectWriterDialogue,
    writerDialogueWarnings,
    buildH3SixSectionCondensePrompt,
    cleanWrittenPrompt,
    type SegmentWriterInput,
    type SegmentWriterShot,
} from "@basketikun/canvas-agent/drama/segment-writer";
import { createManualDirectorAsset } from "@/pages/drama/manual-director-assets";
import { fetchSettings } from "@/services/settings-api";
import { fetchDirectorPromptMethods } from "@/services/api/skill-market";
import { resolveModelForCapability, resolvePreferredTextModel, modelVideoCapabilitiesOf, useConfigStore } from "@/stores/use-config-store";
import { nanoid } from "nanoid";
import { getI18n } from "react-i18next";
import { sourceOptions, selectedSourceCommand, receiptContainsSource, type SourceCommand, type HandleSourceRecovery, type SourceChoice } from "./studio-shared-source-recovery";
import { useBackendStore } from "@/stores/use-backend-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { toChapterRows, buildEpisodeGroups, groupSynopsis } from "@/lib/drama/adapt";

/**
 * 制作台内部逻辑层：把影策制作台的状态机语义，用本地真实数据派生出来。
 * 不新增第二份真值——所有字段都来自 stage-contract / 制作稿 / generation-logs / batches。
 *
 * 影策 → 本地映射：
 * - episode.stage(script/assets/shots/video) ← 制作稿 director.source / publishedVersion
 * - episode.error ← 该集 canvasId 下的 failed generation log
 * - 分集统计 ← generation-logs 按 status 聚合（projectId = episode.canvasId）
 * - inbox(待处理) ← stage.gaps + 失败日志，按集归并
 * - 制作进度与暂停原因由页面直接读后台调度状态，不从本地分集和共享资产推断。
 */

/**
 * useQueries 的结果数组每次渲染都是新引用（React Query v5 的 trackResult 每次 map 出新数组），
 * 直接进 useMemo deps 会让所有下游派生每帧失效。这里只在 query.data 真变时更新数组引用；
 * query 对象本身继续保留，供 refetch / isPending 使用。
 */
export function useStableQueryData<T>(results: ReadonlyArray<{ data: T | undefined }>): ReadonlyArray<T | undefined> {
    const stable = useRef<ReadonlyArray<T | undefined>>([]);
    const next = results.map((result) => result.data);
    if (stable.current.length !== next.length || next.some((value, index) => value !== stable.current[index])) {
        stable.current = next;
    }
    return stable.current;
}

export type StudioStatus = "待生成" | "需要处理" | "制作中" | "已完成";

/** 影策的每集阶段语义 */
export type StudioStage = "draft" | "script" | "assets" | "shots" | "video";

/** 建集弹窗提交的原文真值：素材类型 + 原文，透传给后端 POST/PATCH 落库。 */
export type EpisodeSourcePayload = {
    sourceFormat: DramaSourceFormat;
    sourceText: string;
};

export type StudioEpisode = {
    id: string;
    no: number;
    title: string;
    synopsis: string;
    fullPlot: string;
    /** 建集时导入的本集原文/素材类型；「原文对照」在无章节映射时据此显示本集自己的原文。 */
    sourceText?: string;
    sourceFormat?: string;
    /** 文件工程的本集原文对照：按集序映射 story/chapters 下的正式章节文件，不拿分场 script.md 冒充原文。 */
    sourceChapters?: Array<{ no: number; id: string; title: string; body: string; sourceFormat: string }>;
    canvasId: string | null;
    status: StudioStatus;
    /** 0..4 */
    progress: number;
    stage: StudioStage;
    stageCurrent: string | null;
    doneStages: string[];
    hasScript: boolean;
    /** 该集镜头数（真实制作稿 shots） */
    shotCount: number;
    /** 该集剧情段数（真实制作稿 segments） */
    segmentCount: number;
    /** 已发布版本 */
    publishedVersion: number;
    /** 该集最近一条生成错误（来自 generation log） */
    error: string | null;
    /** 该集任务计数 */
    jobs: { failed: number; succeeded: number; running: number };
    /** 该集已产出真实视频的段数（画布段 resultStorageKey 以 video: 开头）；无数据源时缺省。 */
    videoReady?: number;
    videoReview?: number;
    videoSyncPending?: number;
    /** 当前已选视频的创作输入发生变化，独立于合成和质量状态。 */
    inputOutdatedCount?: number;
    /** 当前制作稿段顺序，仅用于以段号呈现已确认的稳定 ID。 */
    segmentNumbers?: Readonly<Record<string, number>>;
    /** 该集已写好真实提示词的段数（制作稿 segments[].prompt 非空）；无数据源时缺省。 */
    promptReady?: number;
    /** 当前选片未被已归档成片包含，需重新合成；与段输入过时独立。 */
    finalStale?: boolean;
    episodeFinalStorageKey?: string;
    /** 该集真实成片时长（毫秒）；无任何真值来源时为 null。 */
    durationMs?: number | null;
    /** 手动归档：归档后本集只读，并按「已完成」对待（不再纳入自动编排）。 */
    archived?: boolean;
    /** 制作稿修订号：归档/取消归档按它做乐观锁。 */
    productionRevision?: number;
};

export type StudioAsset = {
    id: string;
    title: string;
    kind: string;
    coverUrl: string;
    storageKey: string;
    note: string;
    /** 共享资产在源画布里的实体节点 id（metadata.nodeId），段参考图绑定只有 sourceNodeId 时用它反查名称。 */
    sourceNodeId?: string;
    /** 资产卡 4 拼设定图真值：data.images[] + data.image + coverUrl 归一后的可显示 URL，去重保序；没有图就是空数组。 */
    images?: string[];
};

export type StudioVideoDimensions = { width: number; height: number };

/** 成片页真实片段产物（来自分集画布 H3 视频节点 resultStorageKey）。 */
export type StudioClipMedia = {
    videoDimensions?: StudioVideoDimensions;
    selectedStorageKey?: string;
    outputState?: SelectedClipOutputState;
    outputReviewReason?: SelectedClipOutputReviewReason | "evidence_out_of_sync";
    reviewOutputSha256?: string;
    reviewTakeIdentity?: string;
    id: string;
    /** 画布 H3 段所属节点 ID；段卡「生成」直接提交视频任务时用它定位节点。 */
    nodeId?: string;
    /** 画布 H3 段 productionClipProjection.targetId，即制作稿 draft 的段 id（segId）；段卡片靠它关联真实视频。 */
    targetId?: string;
    title: string;
    storageKey: string;
    /** 分镜计划秒数（分镜/镜头时长之和），合成切点不用它。 */
    duration: number;
    /** 实际生成时长（媒体归档实测，秒）：成片合成按它切，避免末尾被计划时长切掉。 */
    videoDurationSec?: number;
    status: string;
    inputOutdated: boolean;
    /** 段级输入锁：锁定后后台同步/批量投影不得改写本段创作输入或自动标脏。 */
    inputLocked?: boolean;
    inputLockedAt?: string;
    /** 段归档：归档段从主列表隐藏，可在「已归档」视图恢复；不影响画布与成片。 */
    archived?: boolean;
    archivedAt?: string;
    /** 产生当前视频的 generation_log id（画布段 results[].generationLogId），用于回查产物时间。 */
    generationLogId?: string;
    provenance?: SelectedClipProvenanceSummary;
    takeVersion?: number;
    takeSha256?: string;
    /** 该日志的 finishedAt/startedAt；查不到日志时缺省，不猜时间。 */
    generatedAt?: string;
    /** Folder-source media URL; kept separate from backend `video:` storage keys. */
    folderVideoUrl?: string;
    folderSelectedTakeId?: string;
    /** 画布 H3 节点 metadata.errorDetails（节点级真实失败原因）。段卡片失败态据此显示原因，无则不编造。 */
    errorDetails?: string;
    /** 画布 H3 段的创作真值：提示词与参考图绑定。制作台段卡优先显示画布内容，artifact 只作 fallback。 */
    prompt?: string;
    /** 用户手写改写过提示词（promptCustom=true 即手写稿）；模型稿无独立落点，重新撰写即模型稿。 */
    promptCustom?: boolean;
    referenceBindings?: ReadonlyArray<Record<string, unknown>>;
    /** Picture N as edited in H3, before server-only sheet and scene coalescing. */
    authoredOrdinals?: Readonly<Record<string, number>>;
    groupingInputHash?: string;
    localSceneAliases?: Readonly<Record<string, string>>;
    /** Deterministic exact-key projection while the server's digest/sheet plan is unavailable. */
    localSceneSubmission?: StudioSegmentState["sceneSubmission"];
    /** 画布段的真实生成模式（t2v/i2v/fl2v/ref2va）。段卡模式标签以此为准，勿用过时 source.segment.mode。 */
    taskMode?: string;
    /** 画布段真值：本段开启「尾帧参考」时，运行时会把本段最后一帧截成图片交给下一段当首帧。 */
    tailFrameContinuation?: boolean;
    motionContextEnabled?: boolean;
    videoContinuation?: boolean;
    previousClipId?: string;
    /** 画布段真值：已截取的本段尾帧图片 storageKey（tailFrameAnchor.storageKey），没有就为空。 */
    tailFrameAnchorKey?: string;
    /** 该 canvas clip 最新子任务的终态/活动态（单一派生源，见 studio-clip-task-state）。 */
    canvasTaskStatus?: string;
    canvasTaskWaitReason?: string;
    attachedTaskId?: string;
    attachedParentId?: string;
    serverTaskId?: string;
    serverParentId?: string;
    serverStatus?: string;
    serverWaitReason?: string;
    pipelineVideoJob?: StudioVideoQueueJob;
    projectId?: string;
    episodeId?: string;
    canvasTaskId?: string;
    canvasTaskParentId?: string;
    /** 本次任务表是否完整拉到（complete 后 loading 残留才可降级）。 */
    canvasTaskLookupComplete?: boolean;
};

/** 段 targetId → 画布 H3 节点 errorDetails：失败段无成片、进不了 clipMedia，靠这张表也能显示失败原因。 */
export type ClipFailureByTarget = Record<string, string>;

/**
 * 后端派生、挂到 draft.director.source.segments[].state 上的段真值（对齐影策 promptStatus /
 * promptJob.wait / providerStage / references）。前端只读透传给段卡片，字段缺省即「无真值」，
 * 任何等待原因、上游阶段、未附图原因都不在前端编造。
 */
export type StudioSegmentState = {
    promptStatus?: "none" | "queued" | "running" | "ready" | "stale" | "failed";
    sceneSubmission?: { inputHash?: string; aliases: Readonly<Record<string, string>>; ordinals: Readonly<Record<string, number>>; sheet?: { panelIds: string[]; columns: number } };
    promptError?: string;
    waitReason?: string;
    upstreamStage?: string;
    references?: Array<{ label: string; sent: boolean; missingReason?: string; ordinal?: number; assetId?: string; storageKey?: string }>;
    /** 提示词是否手写（影策 segment.custom）：手写段标脏也不显示「已过期」，由后端从画布 clip 派生。 */
    custom?: boolean;
    /** 视频是否仅后处理失败（影策 videoReprocessable）：成片已在库，重试只重处理后处理。 */
    videoReprocessable?: boolean;
    /** 后端派生的视频阶段（对齐影策 videoStatus：queued/loading/running/ready/stale/failed）。无真值缺省。 */
    videoStatus?: string;
    videoTaskId?: string;
    videoParentTaskId?: string;
    selectedVideo?: { provenance?: SelectedClipProvenanceSummary; reviewOutputSha256?: string; reviewTakeIdentity?: string; canvasRevision: number; nodeId: string; segmentId: string; storageKey: string; state: SelectedClipOutputState; reviewReason?: SelectedClipOutputReviewReason; dimensions?: StudioVideoDimensions; durationMs?: number };
    /** 后端派生的视频失败原因，失败态优先展示；无真值缺省，不编造。 */
    videoError?: string;
    /** 提交请求的可观测真值：首帧等待/提交操作/实际附图数/是否因上限少附图。字段缺席即未知。 */
    request?: {
        firstFramePending?: boolean;
        operation?: string;
        referencesSent?: number;
        referenceLimited?: boolean;
    };
};

/**
 * 成片合成是否对应当前选片：优先精确清单，再使用显式 stale 或旧记录时间对账。
 * inputOutdated 独立描述创作输入与选片的差异，不能单独触发重新合成。
 */
export function deriveFinalStale(production: EpisodeProduction | undefined, clipMedia: ReadonlyArray<{ inputOutdated?: boolean; generatedAt?: string; targetId?: string; nodeId?: string; id?: string; storageKey?: string; duration?: number; videoDurationSec?: number; generationLogId?: string; selectedStorageKey?: string }>, exactSelection = true): boolean {
    const final = (((production?.draft as Record<string, any> | undefined)?.director as Record<string, any> | undefined)?.workflow as Record<string, any> | undefined)?.finalResource as { storageKey?: string; at?: string; stale?: boolean; clipManifest?: { version?: number; clips?: Array<{ targetId: string; nodeId: string; segmentId: string; storageKey: string; duration: number; generationLogId: string }> } } | undefined;
    if (!final?.storageKey) return false;
    if (final.stale === true) return true;
    // Exact manifest beats timestamps: the currently adopted take may actually be older.
    const ordered = production?.draft.director?.source?.segments;
    if (exactSelection && Array.isArray(ordered) && final.clipManifest?.version === 1 && Array.isArray(final.clipManifest.clips)) {
        const archived = final.clipManifest.clips;
        const byTarget = new Map<string, (typeof clipMedia)[number] | null>();
        for (const clip of clipMedia) if (clip.targetId && clip.selectedStorageKey === clip.storageKey) {
            byTarget.set(clip.targetId, byTarget.has(clip.targetId) ? null : clip);
        }
        return ordered.length !== archived.length || ordered.some((row, index) => {
            const targetId = String(row?.id || "");
            const live = byTarget.get(targetId), old = archived[index];
            // 旧成片清单的 duration 记分镜计划秒数；新清单记实际生成秒数（媒体实测）。同一输入两种口径都算匹配。
            const planned = Number(live?.duration) || 0;
            const actual = Number(live?.videoDurationSec) > 0 ? Number(live?.videoDurationSec) : undefined;
            const durationMatches = old && (Number(old.duration) === planned || (actual !== undefined && Number(old.duration) === actual));
            return !live || !old || targetId !== old.targetId || live.nodeId !== old.nodeId || live.id !== old.segmentId
                || live.storageKey !== old.storageKey || !durationMatches
                || (live.generationLogId || "") !== old.generationLogId;
        });
    }
    // inputOutdated 是段级标记（段提示词/引用改过、段视频取自旧输入），不是集合级过期：
    // 它在合成落库后不清、且会先于段视频重新生成置真，只凭它判过期会把刚合成的成片误标过期。
    // 成片是否过期改由时间对账定：当前段视频的日志时间晚于成片合成时间（下方）即未进成片。
    if (!final.at) return false;
    const composed = Date.parse(final.at);
    if (!Number.isFinite(composed)) return false;
    return clipMedia.some((clip) => {
        if (!clip.generatedAt) return false;
        const produced = Date.parse(clip.generatedAt);
        // 1s 容差：合成时间与视频回写可能落在同一秒，避免误报。
        return Number.isFinite(produced) && produced > composed + 1000;
    });
}

/**
 * 版本来源真值（对齐影策 DramaTakeSource + 本地 restore 切版本）：
 * pipeline 流水线生成 / upload 制作台上传 / canvas 从精修画布采用 / restore 切版本设为当前。
 */
export type StudioVersionSource = "pipeline" | "upload" | "canvas" | "restore" | "inherited";

/**
 * 段版本来源派生：优先读 generation_logs.source（生成回写真实写入）；
 * 历史库缺值时缺省 pipeline —— 日志表里的记录本来就是真实生成回写产生的，不臆造别的来源。
 */
export function deriveGenerationSource(log: { source?: string }): StudioVersionSource {
    const value = String(log.source || "");
    return value === "pipeline" || value === "upload" || value === "canvas" || value === "restore"
        ? value
        : "pipeline";
}

/** 版本来源展示文案（对齐影策 take-list.tsx SOURCE_LABEL + 本地 restore 切版本）。 */
export const SOURCE_LABEL: Record<StudioVersionSource, string> = {
    inherited: "拆集继承",
    pipeline: "生成",
    upload: "上传",
    canvas: "来自画布",
    restore: "切版本",
};

/**
 * 段视频版本（来自 generation_logs，按 segment 的真实画布 Clip id 过滤）。
 * version = 本段第几次「成功且有视频产物」的生成，按 startedAt 升序编号；失败/运行中不计号。
 */
export type StudioSegmentVersion = {
    /** generation_logs.id —— restore_h3_output 写回的凭证 */
    id: string;
    version: number | null;
    startedAt: string;
    model: string;
    taskMode: string;
    status: string;
    error: string;
    /** 来源：真实生成回写写入 generation_logs.source；当前项被 restore 回切时标记 restore。 */
    source: StudioVersionSource;
    /** 视频产物的 storageKey（无视频产物时为空） */
    storageKey: string;
    /** backendMediaUrl(storageKey)，供 <video> 预览 */
    url: string;
    /** 画布留存记录可能带有已裁剪日志的原标识。 */
    retainedLogId?: string;
    /** 是否与画布当前版本凭证一致 */
    current: boolean;
    /** 版本视频真实时长（秒）：优先成片 media_files.duration_ms，回退分场镜头帧数/fps；无真值为 null。 */
    durationSec: number | null;
    /** durationSec 的来源；null = 无真值。 */
    durationSource: "media-file" | "shots-frames" | null;
    /** true = 只在画布 Clip 的 results[] 里留存、generation_logs 已无对应记录（日志被裁剪或画布内直接生成）。 */
    canvasKept?: boolean;
    /** A playable archived log without its required runtime task can only be previewed. */
    previewOnlyReason?: string;
    folderSelectionVersion?: string;
    folderSha256?: string;
    /** Only the archived log of this take, never current editor text. */
    evidence?: TakePromptEvidence;
};

/** Bind the current badge to a receipt, never to every row sharing the same file.
 * A pruned or paged-out receipt is still a separate canvas take. */
export function markCurrentVideoTake(clip: Record<string, unknown>, rows: StudioSegmentVersion[], mediaUrl: (key: string) => string) {
    const selected = selectedH3Take(clip);
    const key = String(clip.resultStorageKey || "");
    let logId = String(clip.generationLogId || selected?.generationLogId || "");
    const known = new Set(rows.filter(row => row.version !== null).map(row => JSON.stringify([row.storageKey, row.id])));
    const history: Record<string, unknown>[] = Array.isArray(clip.results) ? [...clip.results] : [];
    // Older Clips store only the current file key. Recover the log identity only
    // from one successful, already owner-scoped candidate with no competing receipt.
    const anonymous = history.filter(item => item.storageKey === key && !item.generationLogId);
    let recoveredLegacy = false;
    if (key && !logId && anonymous.length <= 1 && !history.some(item => item.storageKey === key && item.generationLogId)) {
        const candidates = rows.filter(row => row.storageKey === key && row.version !== null && row.id);
        if (candidates.length === 1) {
            logId = candidates[0].id;
            recoveredLegacy = true;
        }
    }
    if (key && !history.some(item => item.storageKey === key && (item.generationLogId || "") === logId)) {
        history.push({ storageKey: key, generationLogId: logId });
    }
    const kept: StudioSegmentVersion[] = [];
    for (const item of history) {
        const storageKey = String(item.storageKey || ""), retainedLogId = String(item.generationLogId || "");
        const identity = JSON.stringify([storageKey, retainedLogId]);
        if (!storageKey || known.has(identity) || (recoveredLegacy && storageKey === key && !retainedLogId)) continue;
        known.add(identity);
        kept.push({
            id: retainedLogId ? `canvas:${identity}` : `canvas:${storageKey}`, retainedLogId, version: null, startedAt: "", model: "", taskMode: "",
            status: "success", error: "", source: String(item.source || "canvas") as StudioVersionSource,
            storageKey, url: mediaUrl(storageKey), current: storageKey === key && retainedLogId === logId,
            durationSec: null, durationSource: null, canvasKept: true,
        });
    }
    const logged = rows.map(row => {
        const current = Boolean(key && row.storageKey === key && row.id === logId && row.version !== null);
        return { ...row, current, source: current && selected?.source === "restore" ? "restore" as const : row.source };
    });
    return [...kept, ...logged].reverse();
}

const CURRENT_TO_PROGRESS: Record<string, number> = {
    script: 1, assets: 2, spatial: 2, shots: 3, keyframes: 3, clips: 4,
};

const SOURCE_PREFIX = "【章】";

/** 从制作稿真实结构派生每集阶段（对齐影策 stage 语义）。 */
function deriveStageFromProduction(production: EpisodeProduction | undefined, hasScript: boolean): { stage: StudioStage; shotCount: number; segmentCount: number; publishedVersion: number; archived: boolean; revision: number; rewind?: { episodeId: string; generation: string } } {
    const publishedVersion = production?.publishedVersion || 0;
    const archived = Boolean(production?.archivedAt);
    const revision = Number(production?.revision || 0);
    const draft = (production?.draft || {}) as Record<string, unknown>;
    const source = (draft.director as Record<string, unknown> | undefined)?.source as Record<string, unknown> | undefined;
    const shots = Array.isArray(draft.shots) ? draft.shots : Array.isArray(source?.shots) ? source!.shots : [];
    const segments = Array.isArray(draft.clipGroups) ? draft.clipGroups : Array.isArray(source?.segments) ? source!.segments : [];
    const shotCount = shots.length;
    const segmentCount = segments.length;
    const sceneCount = (Array.isArray(source?.scene_registry) ? source!.scene_registry : []).length;
    const registryCount = (Array.isArray(source?.character_registry) ? source!.character_registry : []).length
        + (Array.isArray(source?.asset_plan) ? source!.asset_plan : []).length;
    // 影策 episodeRewind 的本地等价：runScript 写入 generation 标记，表示本集已从 video 退回 script，
    // 旧 shots/segments/bindings 全部作废。前端必须按集用它压制单调 MAX 派生，否则重拆后仍显示 video。
    const rewindRaw = ((draft.director as Record<string, any> | undefined)?.workflow as Record<string, any> | undefined)?.pipelineRewind as Record<string, any> | undefined;
    const rewind = rewindRaw ? { episodeId: String(rewindRaw.episodeId || ""), generation: String(rewindRaw.generation || "") } : undefined;

    let stage: StudioStage = "draft";
    // 对齐影策顺序：有分镜段只到 shots，不等于 video。video 必须有真实发布信号（publishedVersion>0）。
    // 绝不能只凭 segmentCount 就判 video——那会让资产/prompts/review 段被整体跳过。
    if (publishedVersion > 0 && shotCount > 0) stage = "video";
    else if (shotCount > 0 || segmentCount > 0) stage = "shots";
    else if (sceneCount > 0 || registryCount > 0) stage = "assets";
    else if (hasScript) stage = "script";
    return { stage, shotCount, segmentCount, publishedVersion, archived, revision, ...(rewind ? { rewind } : {}) };
}

type LogStat = { failed: number; succeeded: number; running: number; lastError: string | null };

/** 集级新字段的真值输入：全部来自本模块已有查询，缺源时留 undefined/null，不编造。 */
type EpisodeTruthInput = {
    /** 当前画布逐 clip 真值：storageKey 直接来自 metadata.segments[].resultStorageKey。 */
    clips?: readonly { storageKey: string; targetId?: string; inputOutdated?: boolean; outputState?: SelectedClipOutputState }[];
    /** 当前制作稿 segment id 集合：只数当前段产物，改编后画布残留的旧段 video 不算就绪。 */
    currentSegmentIds?: ReadonlySet<string>;
    outputCounts?: ReturnType<typeof authoritativeEpisodeOutputs>;
    /** 已发布快照派生出的成片时长（毫秒，后端从 media_files.duration_ms 取真值）。 */
    versionDurationMs?: number | null;
    versionDurationSource?: string | null;
    /** 当前制作稿 director.workflow.finalResource（durationSec 为落库真值）。 */
    finalResource?: { storageKey?: string; durationSec?: unknown } | null;
    /** 当前制作稿 director.source，用于 shots.duration_frames/fps 兜底。 */
    source?: unknown;
    /** 当前集画布 Clip 真值派生的已写提示词段数；未取到时留 undefined，不回退到 draft（那里没有 prompt）。 */
    promptReady?: number;
};

/**
 * 旧兜底：仅兼容早期把 prompt 写进制作稿 segments 的数据。当前 prompt 真值只在画布 H3 Clip，
 * 新数据由后端 `/clip-videos/current` 的 promptReady 提供；这里查不到时必须返回 undefined，
 * 不能再回 0 —— 那会把「真值未取到」显示成假的「提示词 0/N」。
 */
function derivePromptReady(source: Record<string, unknown> | undefined): number | undefined {
    if (!source || !Array.isArray(source.segments)) return undefined;
    const count = (source.segments as Array<Record<string, unknown>>).filter(seg => String(seg.prompt || "").trim()).length;
    return count > 0 ? count : undefined;
}

/**
 * 逐集视频就绪数：只数当前制作稿 segments 对应的、未过期的真实产物（对齐影策 stats.videoReady）。
 * 改编后画布会残留旧段 Clip（旧 targetId + 旧 video storageKey），历史发布也会让画布留着旧 video；
 * 若把它们计入，就会出现「0 条新视频却 5/5 集成片、四阶段全绿」的假完成。
 */
function countStudioOutputs(input: EpisodeTruthInput, state: "current" | "unverified"): number | undefined {
    if (!input.clips) return undefined;
    let count = 0;
    for (const clip of input.clips) {
        if (!String(clip.storageKey || "").startsWith("video:")) continue;
        if (clip.outputState !== state || clip.inputOutdated) continue;
        // 有当前段集合时只数当前段；没有（旧数据/未加载制作稿）则沿用画布全部，不误伤既有行为。
        if (input.currentSegmentIds && (!clip.targetId || !input.currentSegmentIds.has(clip.targetId))) continue;
        count += 1;
    }
    return count;
}

/** 逐集成片时长（毫秒）：快照成片文件时长 → finalResource.durationSec → shots 帧数/fps；全缺为 null。 */
function deriveEpisodeDurationMs(input: EpisodeTruthInput): number | null {
    const versionMs = Number(input.versionDurationMs);
    if (input.versionDurationSource === "media-file" && Number.isFinite(versionMs) && versionMs > 0) return versionMs;
    const finalSec = Number(input.finalResource?.durationSec);
    if (Number.isFinite(finalSec) && finalSec > 0) return finalSec * 1000;
    const src = input.source;
    if (src && typeof src === "object") {
        const source = src as Record<string, unknown>;
        const shots = Array.isArray(source.shots) ? source.shots : [];
        const shotIds = shots.map((shot) => String((shot as Record<string, unknown>)?.id || "")).filter(Boolean);
        const sec = shotsDurationSecOf(source, shotIds);
        if (typeof sec === "number" && Number.isFinite(sec) && sec > 0) return sec * 1000;
    }
    // 快照只有镜头帧数兜底时也是真值（与后端 summarizeVersionSnapshot 同口径），最后才采用。
    if (Number.isFinite(versionMs) && versionMs > 0) return versionMs;
    return null;
}

function deriveEpisode(
    ep: DramaEpisode,
    stageEp: { episodeNumber: number; stage: string | null; done: string[] } | undefined,
    logStat: LogStat,
    prodDerive: ReturnType<typeof deriveStageFromProduction>,
    truth: EpisodeTruthInput = {},
    finalStale = false,
): StudioEpisode {
    const done = stageEp?.done ?? [];
    const current = stageEp?.stage ?? null;
    const reached = (key: string) => done.includes(key) || current === key;
    const synopsis = String(ep.synopsis || "").trim();
    const hasScript = Boolean(String(ep.fullPlot || "").trim()) || (synopsis.length >= 40 && !synopsis.startsWith(SOURCE_PREFIX));

    // 阶段取两者更靠后的：stage-contract 游标 vs 制作稿真实内容
    const stageOrder: Record<StudioStage, number> = { draft: 0, script: 1, assets: 2, shots: 3, video: 4 };
    let stage: StudioStage = prodDerive.stage;
    // 重新分镜的 generation 标记是集级回退真值：旧 stage-contract 游标与 publishedVersion 都只增，
    // 不能把已经回退到 script 的集又抬回 video。只影响带该标记的当前集。
    const rewound = Boolean(prodDerive.rewind && prodDerive.rewind.episodeId === ep.id && prodDerive.rewind.generation);
    if (rewound) stage = "script";
    else if (reached("clips") && stageOrder[stage] < 4) stage = "video";
    else if ((reached("shots") || reached("keyframes")) && stageOrder[stage] < 3) stage = "shots";
    else if ((reached("assets") || reached("spatial")) && stageOrder[stage] < 2) stage = "assets";
    else if ((reached("script") || hasScript) && stageOrder[stage] < 1) stage = "script";

    const progress = stageOrder[stage];
    // 对齐影策 episodeTone：已发布成片=done；已拆镜头但没发布=待生成(awaitingMedia)；其余按游标。
    // publishedVersion 是真实发布信号，比 stage=video（仅表示有提示词）更准。
    // 对齐影策 episodeTone：error（当前仍有未恢复失败）优先于 stage；已发布成片=done。
    // 关键修正：只有 lastError（最新失败晚于任何后续成功/运行）才算「需要处理」。
    // 单看 failed>0 会把「历史失败早已成功重出覆盖」的集永久误标需要处理——
    // 例如蟒妻 ep1/ep2/ep4 的失败都是旧 gpt-image-2.6 残留，后来已用 2.1 重出并出成片，
    // 不应再显示已被后续成功结果取代的历史错误。
    // 视频就绪段数取画布真实产物（video: 前缀），用于状态与阶段进度，避免「publish 标记在、视频没有」冒充已完成。
    const readyCount = truth.outputCounts ? truth.outputCounts.current ?? 0 : countStudioOutputs(truth, "current") ?? 0;
    const durationMs = deriveEpisodeDurationMs(truth);
    const hasFinal = Boolean(ep.finalResource && !finalStale);
    // 对齐影策 done = finalResourceID && !finalStale：必须「有发布 + 有成片时长 + 当前段全出片」，
    // 不再因旧的 publishedVersion 标记或 0 段就判已完成（那正是「0 视频却 5/5 集成片」的来源）。
    const allVideoReady = prodDerive.segmentCount > 0 && readyCount >= prodDerive.segmentCount;
    // 手动归档即「视为已完成」：归档集的人为终态优先于自动派生（不再因失败红条或视频未齐改判）。
    const status: StudioStatus = prodDerive.archived
        ? "已完成"
        : logStat.lastError
            ? "需要处理"
            : hasFinal && allVideoReady
                ? "已完成"
                : prodDerive.shotCount > 0
                    ? "待生成"
                    : progress > 0 || current || logStat.running > 0 ? "制作中" : "需要处理";

    return {
        id: ep.id,
        no: ep.episodeNumber,
        title: ep.title || `第 ${ep.episodeNumber} 集`,
        synopsis: ep.synopsis || "",
        fullPlot: ep.fullPlot || "",
        sourceText: ep.sourceText,
        sourceFormat: ep.sourceFormat,
        canvasId: ep.canvasId,
        status,
        progress,
        stage,
        stageCurrent: current ?? (CURRENT_TO_PROGRESS[done[done.length - 1] || ""] ? (done[done.length - 1] || null) : null),
        doneStages: done,
        hasScript,
        shotCount: prodDerive.shotCount,
        segmentCount: prodDerive.segmentCount,
        publishedVersion: prodDerive.publishedVersion,
        error: logStat.lastError,
        jobs: { failed: logStat.failed, succeeded: logStat.succeeded, running: logStat.running },
        videoReady: truth.outputCounts ? truth.outputCounts.current : readyCount, videoReview: truth.outputCounts ? truth.outputCounts.review : countStudioOutputs(truth, "unverified"),
        videoSyncPending: truth.outputCounts?.pending,
        inputOutdatedCount: countInboxChangedInputs(truth.currentSegmentIds ?? new Set(), truth.clips),
        segmentNumbers: truth.currentSegmentIds ? Object.fromEntries([...truth.currentSegmentIds].map((id, index) => [id, index + 1])) : undefined,
        promptReady: truth.promptReady ?? derivePromptReady(truth.source as Record<string, unknown> | undefined),
        finalStale,
        episodeFinalStorageKey: ep.finalResource,
        durationMs,
        archived: prodDerive.archived,
        productionRevision: prodDerive.revision,
    };
}

/** 资产图字段里可能是 storageKey（首选，带 token 的媒体地址）或已拼好的 url；旧记录也允许裸 URL 字符串。 */
function assetImageUrlOf(image: unknown): string {
    if (typeof image === "string") return assetImageUrlOf({ url: image });
    const item = (image && typeof image === "object" ? image : {}) as Record<string, unknown>;
    const storageKey = typeof item.storageKey === "string" ? item.storageKey.trim() : "";
    if (storageKey) return backendMediaUrl(storageKey);
    const url = typeof item.url === "string" ? item.url.trim() : "";
    if (!url) return "";
    // 后端记录的 coverUrl / image.url 常是 /media/:key，缺 token 会 401；能还原 key 就换成带 token 的地址。
    const match = /\/media\/([^?#]+)/.exec(url);
    if (!match) return url;
    try { return backendMediaUrl(decodeURIComponent(match[1])); } catch { return url; }
}

/**
 * 卡片 4 拼设定图真值（角色 data.images[] / 场景道具 data.image / 资产记录 coverUrl）：
 * coverUrl 是后端主图（角色取 primaryIndex 那张），优先作首图；按数组原序追加，去重、只留非空。
 * 绝不补齐、不重复同一张图；不足 4 张由渲染处补空占位。
 */
function assetImagesOf(data: Record<string, unknown>, coverUrl: string): string[] {
    const out: string[] = [];
    const push = (url: string) => {
        const value = url.trim();
        if (!value || out.includes(value)) return;
        out.push(value);
    };
    push(assetImageUrlOf({ url: coverUrl }));
    for (const image of Array.isArray(data.images) ? data.images : []) push(assetImageUrlOf(image));
    push(assetImageUrlOf(data.image));
    return out;
}

function toAsset(raw: unknown): StudioAsset | null {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id : "";
    if (!id) return null;
    const data = (item.data && typeof item.data === "object" ? item.data : {}) as Record<string, unknown>;
    const metadata = (item.metadata && typeof item.metadata === "object" ? item.metadata : {}) as Record<string, unknown>;
    const note = typeof item.note === "string" ? item.note : typeof metadata.note === "string" ? metadata.note : "";
    const coverUrl = typeof item.coverUrl === "string" ? item.coverUrl : "";
    return {
        id,
        title: typeof item.title === "string" ? item.title : id,
        kind: typeof item.kind === "string" ? item.kind : "image",
        coverUrl,
        storageKey: typeof data.storageKey === "string" ? data.storageKey : "",
        note,
        images: assetImagesOf(data, coverUrl),
        /** 共享资产在源画布里的实体节点 id：段参考图绑定只带 sourceNodeId 时用它反查资产真名。 */
        sourceNodeId: typeof metadata.nodeId === "string" ? metadata.nodeId : "",
    };
}

const emptyLogStat: LogStat = { failed: 0, succeeded: 0, running: 0, lastError: null };

/**
 * 成片页总时长真值补齐（只读派生，不改后端、不伪造）：
 * 老制作稿的 director.source.segments[] 只有 id/mode/shot_ids，没有 duration_frames，
 * 而成片页按 seg.duration_frames 汇总总时长，于是明明 24 镜 84 秒却显示「0秒」。
 * 这里按每段真实 shot_ids 对应的 shots[].duration_frames 汇总回填到 production 的副本；
 * 已有真值的段保持原样，查不到镜头帧数的段也不编造。
 */
function withSegmentDurations(production: EpisodeProduction | undefined): EpisodeProduction | undefined {
    if (!production?.draft) return production;
    const draft = production.draft as Record<string, any>;
    const source = (draft.director as Record<string, any> | undefined)?.source as Record<string, any> | undefined;
    const segments = Array.isArray(source?.segments) ? source!.segments : null;
    if (!segments?.length || segments.every((seg: any) => authorDurationSeconds(seg,source) > 0)) return production;
    const secondsById = new Map<string, number>();
    for (const shot of (Array.isArray(source?.shots) ? source!.shots : []) as any[]) {
        const seconds = authorDurationSeconds(shot,source);
        if (shot?.id && seconds > 0) secondsById.set(String(shot.id), seconds);
    }
    if (!secondsById.size) return production;
    const enriched = segments.map((seg: any) => {
        if (authorDurationSeconds(seg,source) > 0) return seg;
        const shotIds=(Array.isArray(seg?.shot_ids) ? seg.shot_ids : []) as any[];
        const seconds=shotIds.map(id=>secondsById.get(String(id)));
        if(!seconds.length||seconds.some(value=>value===undefined))return seg;
        const total=seconds.reduce<number>((sum,value)=>sum+(value??0),0);
        // Derived display copy, never mutate formal duration or manufacture frame counts.
        return { ...seg, durationMs: total*1000 };
    });
    if (enriched.every((seg: any, i: number) => seg === segments[i])) return production;
    const nextSource = { ...source!, segments: enriched };
    const nextDirector = { ...(draft.director as Record<string, any>), source: nextSource };
    // draft 是 Zod 严格类型；此处只是给派生副本补一个真值字段，读侧容忍即可。
    const nextDraft = { ...(draft as Record<string, any>), director: nextDirector } as unknown as EpisodeProduction["draft"];
    return { ...production, draft: nextDraft };
}

/** 轮询持续跟随已提交的视图，查询结果或列表刷新不会重启定时器。 */
export function useStudioPoll(active: boolean, read: (options: { cancelRefetch: false }) => void) {
    const latest = useRef(read);
    useEffect(() => { latest.current = read; });
    useEffect(() => {
        if (!active) return;
        const timer = window.setInterval(() => latest.current({ cancelRefetch: false }), 4_000);
        return () => window.clearInterval(timer);
    }, [active]);
}

/** 成片和失败诊断只投影权威画布响应，不维护另一份读取或缓存。 */
export function selectStudioClipMedia(canvas: Record<string, unknown> | null, episodeId: string, draft?: Record<string, unknown>): {
    clips: StudioClipMedia[]; errorsByTarget: ClipFailureByTarget; h3Segments: LegacyH3Segment[]; ambiguous: ReadonlySet<string>; physicalIdCounts: ReadonlyMap<string, number>;
} {
    const out: StudioClipMedia[] = [];
    const errorsByTarget: ClipFailureByTarget = {};
    const h3Segments = studioClipHistoryRows(canvas?.nodes, episodeId);
    const { byTarget, ambiguous } = studioLiveClipIndex(canvas?.nodes, episodeId, draft);
    const sourceSegments = (draft as { director?: { source?: { segments?: Array<{ id: string; state?: StudioSegmentState }> } } })?.director?.source?.segments;
    const stateByTarget = new Map((Array.isArray(sourceSegments) ? sourceSegments : []).map(row => [row.id, row.state]));
    const previousByNode = new Map<Record<string, unknown>, Map<unknown, string>>();
    for (const { node, clip: s, nodeId, segmentId, targetId } of byTarget.values()) {
        const meta = (node.metadata || {}) as Record<string, unknown>;
        let previousByClip = previousByNode.get(node);
        if (!previousByClip) {
            previousByClip = new Map();
            const segments = Array.isArray(meta.segments) ? meta.segments : [];
            segments.forEach((segment, index) => {
                if (index > 0) previousByClip!.set(segment, String(segments[index - 1]?.id || ""));
            });
            previousByNode.set(node, previousByClip);
        }
        const nodeError = String(meta.errorDetails || "").trim();
        // 失败原因优先取段自己的 errorDetails：节点级 errorDetails 只是最后一段的汇总，
        // 之前把它贴给节点下每个段，导致一个失败被展示成 7 项且原因张冠李戴。
        const segStatus = String(s.status || "").toLowerCase();
        const segError = String(s.errorDetails || "").trim();
        const effectiveError = segError && segError !== "[object Object]" ? segError
            : nodeError && nodeError !== "[object Object]" && ["error", "failed"].includes(segStatus) ? nodeError : "";
        if (targetId && effectiveError && ["error", "failed"].includes(segStatus)) errorsByTarget[targetId] = effectiveError;
        const key = String(s.resultStorageKey || "");
        const results = Array.isArray(s.results) ? s.results : [];
        // 与 resultStorageKey 对齐地取结果条目：restore_h3_output 回切旧版本时，末尾条目未必是当前视频。
        const state = stateByTarget.get(targetId);
        const evidence = state?.selectedVideo;
        const matchingEvidence = evidence && evidence.canvasRevision === Number(canvas?.revision || 0)
            && evidence.nodeId === nodeId && evidence.segmentId === segmentId && evidence.storageKey === key ? evidence : undefined;
        const outputState = matchingEvidence?.state ?? (key ? (s.inputOutdated ? "outdated" : "unverified") : results.length ? "history_only" : "none");
        const chosen = key ? selectedH3Take(s) : undefined;
        const r = (chosen || {}) as Record<string, unknown>;
        // 画布段的提示词/参考图绑定是创作真值，即使该段还没有成片也要带出（段卡据此显示，不再只依赖过时 artifact）。
        const canvasPrompt = String(s.prompt || "");
        out.push({
            id: segmentId, nodeId, targetId,
            title: String(s.title || node.title || "剧情段"),
            selectedStorageKey: key,
            storageKey: key, outputState,
            outputReviewReason: outputState === "unverified" ? (matchingEvidence?.reviewReason ?? (evidence && !matchingEvidence ? "evidence_out_of_sync" : undefined)) : undefined,
            videoDimensions: key ? matchingEvidence?.dimensions : undefined,
            provenance:matchingEvidence?.provenance,
            reviewOutputSha256: matchingEvidence?.reviewOutputSha256,
            reviewTakeIdentity: matchingEvidence?.reviewTakeIdentity,
            duration: Number(s.duration || 0),
            ...(key && matchingEvidence?.durationMs && matchingEvidence.durationMs > 0 ? { videoDurationSec: matchingEvidence.durationMs / 1000 } : {}),
            status: String(s.status || ""),
            projectId: String(canvas?.id || ""), episodeId,
            attachedTaskId: String(s.runtimeTaskId || s.runtimeRunId || "") || undefined,
            attachedParentId: String(s.parentTaskId || "") || undefined,
            canvasTaskParentId: String(s.parentTaskId || "") || undefined,
            ...(matchingEvidence ? { serverTaskId: state?.videoTaskId, serverParentId: state?.videoParentTaskId,
                serverStatus: state?.videoStatus, serverWaitReason: state?.waitReason } : {}),
            inputOutdated: Boolean(s.inputOutdated),
            inputLocked: s.inputLocked === true,
            inputLockedAt: typeof s.inputLockedAt === "string" ? s.inputLockedAt : undefined,
            archived: s.archived === true,
            archivedAt: typeof s.archivedAt === "string" ? s.archivedAt : undefined,
            generationLogId: String(r.generationLogId || s.generationLogId || "") || undefined,
            ...takeSelectionEvidence(chosen),
            errorDetails: effectiveError || undefined,
            prompt: canvasPrompt,
            promptCustom: typeof s.promptCustom === "boolean" ? s.promptCustom : undefined,
            ...studioClipReferences(canvas || {}, s),
            taskMode: String(s.taskMode || ""),
            // 尾帧参考与尾帧截图都是画布段真值：制作台只读透传，不改写。
            tailFrameContinuation: s.tailFrameContinuation === true,
            motionContextEnabled: s.motionContextEnabled === true,
            videoContinuation: s.videoContinuation === true,
            previousClipId: previousByClip.get(s),
            tailFrameAnchorKey: exactH3TailFrameKey(s),
        });
    }
    return { clips: out, errorsByTarget, h3Segments, ambiguous, physicalIdCounts: studioPhysicalClipIdCounts(canvas?.nodes) };
}

function useDatabaseStudioData(source: ReturnType<typeof useStudioProjectSource>, dramaId: string | null, episodeId: string | null, options?: { pollActive?: boolean; segmentJobs?: readonly Record<string, unknown>[] }) {
    const queryClient = useQueryClient();
    const backendUrl = useBackendStore((state) => state.url);
    const connected = useBackendStore((state) => state.connected);
    const config = useConfigStore((state) => state.config);
    const enabled = source.kind === "database" && Boolean(dramaId) && connected;
    const scope: StudioScope = [backendUrl, dramaId];

    const episodesQuery = useQuery({
        queryKey: studioDramaKey(scope, "episodes"),
        enabled,
        queryFn: async ({ signal }) => (await fetchBackendDramaEpisodes(dramaId!, signal)).episodes || [],
    });

    const stageQuery = useQuery({
        queryKey: studioDramaKey(scope, "stage"),
        enabled,
        queryFn: ({ signal }) => fetchDramaStage(dramaId!, signal),
    });

    /** 章节元信息真值（source_chapters.chars）：制作台开场「N章N字」。只要元信息，不拉大正文。 */
    const sourceChaptersQuery = useQuery({
        queryKey: studioDramaKey(scope, "source-chapters"),
        enabled,
        queryFn: async ({ signal }) => (await fetchDramaSourceChapterMeta(dramaId!, signal)).chapters || [],
    });

    const assetsQuery = useQuery({
        queryKey: studioDramaKey(scope, "assets"),
        enabled,
        queryFn: async ({ signal }) => (await fetchBackendAssets({ dramaId: dramaId! }, signal)).assets || [],
    });

    // 全剧任务日志（summary 裁掉大列），用于分集统计 / inbox / episode.error 派生。
    // 首屏只取最近 200 条（约 160KB → 比 500 条省一半以上）；更老的历史在队列详情里按需翻页。
    const logsQuery = useQuery({
        queryKey: studioDramaKey(scope, "logs"),
        enabled,
        queryFn: async ({ signal }) => (await fetchBackendGenerationLogs({ dramaId: dramaId!, limit: 200, summary: true }, signal)).logs || [],
    });

    // 每集制作稿：派生真实 stage / shotCount / segmentCount
    const rawEpisodes = episodesQuery.data || [];
    const currentEpisode = rawEpisodes.find(ep => ep.id === episodeId);
    const currentCanvasId = currentEpisode?.canvasId || null;
    const currentEpisodeId = currentEpisode?.id || null;
    const detailReady = enabled && Boolean(currentEpisodeId);
    const productionQuery = useQuery({
        ...studioProductionQuery(scope, currentEpisodeId),
        enabled: detailReady,
    });

    const batchesQuery = useQuery({
        queryKey: studioEpisodeKey(scope, currentEpisodeId, "batches"),
        enabled: detailReady,
        queryFn: async ({ signal }) => (await fetchProductionBatches(currentEpisodeId!, signal)).runs || [],
    });

    // 当前集画布任务真值（单一派生源）：分页拉完该画布全部任务（summary 含 segmentId/parentTaskId），
    // 逐 clip 取最新子任务态覆盖陈旧的 Clip.status；同时供底部计数补差。
    // 拉取中/失败时 taskLookupComplete=false，段卡回落原 status，不误判。
    const canvasTasksQuery = useQuery({
        queryKey: studioEpisodeKey(scope, currentEpisodeId, "canvas-tasks", currentCanvasId),
        enabled: Boolean(currentCanvasId) && connected,
        queryFn: async ({ signal }): Promise<{ tasks: Array<Record<string, unknown>>; complete: boolean }> => {
            const pageSize = 200;
            const tasks: Array<Record<string, unknown>> = [];
            for (let offset = 0; offset < 2000; offset += pageSize) {
                const page = await fetchBackendTasks({ projectId: currentCanvasId!, limit: pageSize, offset, summary: true }, signal);
                const rows = (page.tasks || []) as Array<Record<string, unknown>>;
                tasks.push(...rows);
                if (rows.length < pageSize) return { tasks, complete: true };
            }
            return { tasks, complete: false };
        },
    });
    const rawClipTaskIndex: ClipTaskIndex | null = useMemo(
        () => (canvasTasksQuery.data ? buildClipTaskIndex(canvasTasksQuery.data.tasks as Array<{ id: string; kind?: string; status?: string; nodeId?: string; segmentId?: string; parentTaskId?: string; updatedAt?: string; createdAt?: string }>) : null),
        [canvasTasksQuery.data],
    );

    const currentDraft = productionQuery.data?.draft;
    const selectClipMedia = useCallback((canvas: Record<string, unknown> | null) =>
        selectStudioClipMedia(canvas, currentEpisodeId!, currentDraft as Record<string, unknown> | undefined), [currentEpisodeId, currentDraft]);
    const clipMediaQuery = useQuery({
        ...studioEpisodeCanvasQuery(scope, currentEpisodeId, currentCanvasId),
        enabled: detailReady && Boolean(currentCanvasId),
        select: selectClipMedia,
    });

    useEffect(() => {
        if (!detailReady || !currentEpisodeId || !currentCanvasId) return;
        // The overlay leaves Studio mounted. Browser focus does not change when it
        // closes; a confirmed H3 write must also retire the underlying stale cache.
        const onCommitted = (event: Event) => {
            if ((event as CustomEvent<{ canvasId?: string }>).detail?.canvasId !== currentCanvasId) return;
            void refreshStudioClipInputs(queryClient, [backendUrl, dramaId], currentEpisodeId, currentCanvasId);
        };
        let comparedCanvas: CanvasDeltaProject | undefined;
        const onCanvasEvent = (event: Event) => {
            const detail = (event as CustomEvent<{ type?: string; entityId?: string }>).detail;
            if (detail?.type === "final-recomposed" && detail.entityId === currentEpisodeId) {
                void refreshStudioQueries(queryClient, [backendUrl, dramaId], { episodeId: currentEpisodeId });
                return;
            }
            if (detail?.type !== "canvas.updated" || detail.entityId !== currentCanvasId) return;
            const key = studioEpisodeCanvasQuery([backendUrl, dramaId], currentEpisodeId, currentCanvasId).queryKey;
            const cached = queryClient.getQueryData<CanvasDeltaProject>(key);
            const canvas = Number(comparedCanvas?.revision || 0) > Number(cached?.revision || 0) ? comparedCanvas : cached;
            const draft = queryClient.getQueryData<EpisodeProduction>(studioProductionQuery([backendUrl, dramaId], currentEpisodeId).queryKey)?.draft;
            const projected = projectStudioReferenceMediaEvent(canvas, currentCanvasId, currentEpisodeId, draft, detail);
            if (projected) {
                // Keep the latest comparison while GET is in flight. A→B→A
                // must cancel the B read even though the old query still shows A.
                comparedCanvas = projected;
                void refreshStudioClipInputs(queryClient, [backendUrl, dramaId], currentEpisodeId, currentCanvasId);
            }
        };
        // 外部入口（MCP / 其他窗口）发起的任务不会经过本页提交回执，空闲时轮询也处于关闭状态；
        // 直接订阅 task.* 事件就地更新任务缓存唤醒段卡与 busyNow，并在任务状态流转时节流回读制作稿与画布段。
        const canvasTasksKey = studioEpisodeKey([backendUrl, dramaId], currentEpisodeId, "canvas-tasks", currentCanvasId);
        const LIVE_REFRESH_INTERVAL = 400;
        let liveRefreshTimer: ReturnType<typeof setTimeout> | undefined;
        let lastLiveRefreshAt = 0;
        const runLiveRefresh = () => {
            liveRefreshTimer = undefined;
            lastLiveRefreshAt = Date.now();
            void refreshStudioLiveTaskQueries(queryClient, [backendUrl, dramaId], currentEpisodeId, currentCanvasId);
        };
        const scheduleLiveRefresh = () => {
            const remaining = LIVE_REFRESH_INTERVAL - (Date.now() - lastLiveRefreshAt);
            if (remaining <= 0 && liveRefreshTimer === undefined) runLiveRefresh();
            else if (liveRefreshTimer === undefined) liveRefreshTimer = setTimeout(runLiveRefresh, remaining);
        };
        const onTaskEvent = (event: Event) => {
            const detail = (event as CustomEvent<{ type?: string; payload?: unknown }>).detail || {};
            if (!detail.type?.startsWith("task.") || studioTaskEventProjectId(detail.payload) !== currentCanvasId) return;
            const previous = queryClient.getQueryData<StudioCanvasTaskCache>(canvasTasksKey);
            const projected = projectStudioTaskEvent(previous, detail.type, detail.payload);
            if (projected.next !== previous) queryClient.setQueryData(canvasTasksKey, projected.next);
            if (projected.changed) scheduleLiveRefresh();
        };
        window.addEventListener("drama-production:refresh-storyboard-track", onCommitted);
        window.addEventListener("backend-event", onCanvasEvent);
        window.addEventListener("backend-event", onTaskEvent);
        window.addEventListener(CANVAS_CONFIRMED_PROJECT_EVENT, onCanvasEvent);
        return () => {
            if (liveRefreshTimer !== undefined) clearTimeout(liveRefreshTimer);
            window.removeEventListener("drama-production:refresh-storyboard-track", onCommitted);
            window.removeEventListener("backend-event", onCanvasEvent);
            window.removeEventListener("backend-event", onTaskEvent);
            window.removeEventListener(CANVAS_CONFIRMED_PROJECT_EVENT, onCanvasEvent);
        };
    }, [backendUrl, currentCanvasId, currentEpisodeId, detailReady, dramaId, queryClient]);

    // 先订阅当前集的制作稿、批次和画布，避免直达末集时排在整剧请求后面。
    // 全剧状态仍并行读取；同一个 query key 复用当前集请求，不猜测 URL 尚未选中的集。
    const productionQueries = useQueries({
        queries: rawEpisodes.map((ep) => ({
            ...studioProductionQuery(scope, ep.id),
            enabled: connected && Boolean(ep.canvasId),
        })),
    });

    // 用真实 generation_logs 给当前片段补产出时间；日志缺省时不编造时间戳。
    const clipMedia = useMemo<StudioClipMedia[]>(() => {
        const logs = logsQuery.data || [];
        const byId = new Map(logs.filter((log) => Boolean(log.id)).map((log) => [String(log.id), log]));
        const outputLocation = (nodeId: string | undefined, segmentId: string | undefined, key: string) =>
            JSON.stringify([nodeId, segmentId, key]);
        const byLocation = new Map<string, BackendGenerationLog | null>();
        for (const log of logs) {
            if (log.projectId !== currentCanvasId) continue;
            for (const output of Array.isArray(log.outputs) ? log.outputs : []) {
                const key = String((output as Record<string, unknown>).storageKey || "");
                const location = outputLocation(log.nodeId, log.segmentId, key);
                if (key && log.status === "success") byLocation.set(location, byLocation.has(location) ? null : log);
            }
        }
        const clips = clipMediaQuery.data?.clips || [];
        return clips.map((clip) => {
            const exact = clip.generationLogId ? byId.get(clip.generationLogId) : undefined;
            const log = clip.generationLogId
                ? exact?.projectId === currentCanvasId && exact?.nodeId === clip.nodeId && exact?.segmentId === clip.id
                    && exact?.outputs?.some(output => output.storageKey === clip.storageKey) ? exact : undefined
                : byLocation.get(outputLocation(clip.nodeId, clip.id, clip.storageKey));
            const generatedAt = log ? String(log.finishedAt || log.startedAt || "") : "";
            const complete = canvasTasksQuery.data?.complete === true;
            const entry = resolveCurrentClipTask(rawClipTaskIndex, clip, complete);
            const withTask = { ...clip, canvasTaskStatus: entry?.status, canvasTaskId: entry?.taskId,
                canvasTaskParentId: entry?.parentTaskId, canvasTaskWaitReason: entry?.waitReason, canvasTaskLookupComplete: complete };
            const terminalTaskIds = (options?.segmentJobs || []).flatMap(row => {
                if (row.episodeId !== clip.episodeId || row.segmentId !== clip.targetId || typeof row.runtimeTaskId !== "string") return [];
                const task = rawClipTaskIndex?.byTaskId.get(row.runtimeTaskId);
                return task && ["succeeded","cancelled","failed"].includes(String(task.status)) ? [row.runtimeTaskId] : [];
            });
            const pipelineVideoJob = currentStudioVideoJob(options?.segmentJobs || [], { ...withTask, terminalTaskIds });
            return { ...withTask, pipelineVideoJob, ...(generatedAt ? { generatedAt } : {}) };
        });
    }, [clipMediaQuery.data, logsQuery.data, rawClipTaskIndex, canvasTasksQuery.data, currentCanvasId, options?.segmentJobs]);
    const clipTaskIndex = useMemo(() => scopeClipTaskIndex(rawClipTaskIndex, clipMedia), [rawClipTaskIndex, clipMedia]);
    const currentSegmentJobs = useMemo(() => projectStudioQueueRows(options?.segmentJobs, clipMedia, rawClipTaskIndex),
        [options?.segmentJobs, clipMedia, rawClipTaskIndex]);

    /** 画布 H3 节点级失败原因，按段 targetId 关联（失败段可能无成片，不在 clipMedia 里）。 */
    const ambiguousClipTargets = clipMediaQuery.data?.ambiguous;
    const clipFailureByTarget: ClipFailureByTarget = useMemo(() => clipMediaQuery.data?.errorsByTarget || {}, [clipMediaQuery.data]);

    /**
     * 改编前历史：H3 节点里 targetId 已不在当前制作稿的 Clip，仍有日志/results[] 的只读投影。
     * 复用首屏已有的日志查询与分集详情，不新增请求；草稿未加载时返回空，避免误判。
     */
    const legacyClipHistory = useMemo<StudioLegacyClipHistory[]>(() => {
        const source = ((productionQuery.data?.draft as Record<string, unknown> | undefined)?.director as Record<string, unknown> | undefined)?.source as Record<string, unknown> | undefined;
        const currentIds = new Set(((Array.isArray(source?.segments) ? source.segments : []) as Array<Record<string, unknown>>).map((seg) => String(seg.id || "")).filter(Boolean));
        return deriveLegacyClipHistory(clipMediaQuery.data?.h3Segments || [], currentIds, (logsQuery.data || []).filter(log => log.projectId === currentCanvasId) as unknown as ReadonlyArray<Record<string, unknown>>, backendMediaUrl);
    }, [clipMediaQuery.data, logsQuery.data, productionQuery.data, currentCanvasId]);

    /** 逐集画布成片真值：storageKey 由后端直接读 canvas_nodes.metadata.segments[].resultStorageKey（按 clipId 去重）。
     *  promptReady 同一次查询带回，提示词分子只认画布 Clip 真值，制作稿 draft 上没有 prompt 字段。 */
    const currentClipVideosQueries = useQueries({
        queries: rawEpisodes.map((ep) => ({
            queryKey: studioEpisodeKey(scope, ep.id, "clip-summary", ep.canvasId),
            enabled: connected && Boolean(ep.canvasId),
            queryFn: async ({ signal }): Promise<{ clipVideos: ClipVideoTruth[]; promptReady?: number }> => {
                const data = await fetchClipVideosCurrent(ep.id, signal);
                return { clipVideos: data.clipVideos || [], promptReady: data.promptReady };
            },
        })),
    });

    /** 复用剧目级最新发布时长；打开历史/比较仍走完整快照列表。 */
    const versionDurationQuery = useQuery({
        queryKey: studioDramaKey(scope, "version-durations"),
        enabled,
        queryFn: async ({ signal }) => {
            try {
                const { durations } = await fetchDramaVersionDurations(dramaId!, signal);
                if (durations) return durations;
            } catch (error) {
                if (!(error instanceof BackendApiError) || error.status !== 404) throw error;
            }
            // 前后端分开升级时仍兼容旧 Backend；不把失败的网络请求伪装成无时长。
            const episodes = queryClient.getQueryData<DramaEpisode[]>(studioDramaKey(scope, "episodes"))
                ?? (await fetchBackendDramaEpisodes(dramaId!, signal)).episodes ?? [];
            const pairs = await Promise.allSettled(episodes.filter((ep) => ep.canvasId).map(async (ep) => {
                const versions = (await fetchVersionCompareVersions(ep.id, signal)).versions || [];
                if (!versions.length) return null;
                const latest = versions.reduce((a, b) => (b.version > a.version ? b : a));
                const summary = latest.summary as unknown as Record<string, unknown> | undefined;
                const sec = Number(summary?.durationSec);
                const source = typeof summary?.durationSource === "string" ? summary.durationSource : null;
                return [ep.id, { durationMs: Number.isFinite(sec) && sec > 0 ? sec * 1000 : null, durationSource: source }] as const;
            }));
            return Object.fromEntries(pairs.flatMap((pair) => pair.status === "fulfilled" && pair.value ? [pair.value] : [])) as Record<string, StudioVersionDuration>;
        },
    });

    const clipVideosData = useStableQueryData(currentClipVideosQueries);
    const productionData = useStableQueryData(productionQueries);

    const clipVideosByEpisodeId = useMemo(() => {
        const map = new Map<string, ClipVideoTruth[]>();
        rawEpisodes.forEach((ep, i) => {
            const data = clipVideosData[i];
            if (data === undefined) return;
            // 后端 ClipVideoTruth 的稳定 id 字段叫 clipId（= 制作稿 segment id），前端统一派生
            // 按 targetId 对齐当前段集合；不补齐会让非当前集的 videoReady 恒为 0。
            map.set(ep.id, data.clipVideos.map((clip) => ({ ...clip, targetId: clip.clipId })));
        });
        return map;
    }, [rawEpisodes, clipVideosData]);

    const promptReadyByEpisodeId = useMemo(() => {
        const map = new Map<string, number>();
        rawEpisodes.forEach((ep, i) => {
            const ready = clipVideosData[i]?.promptReady;
            if (typeof ready === "number") map.set(ep.id, ready);
        });
        return map;
    }, [rawEpisodes, clipVideosData]);

    const versionDurationByEpisodeId = useMemo(
        () => new Map(Object.entries(versionDurationQuery.data || {})),
        [versionDurationQuery.data],
    );

    // production 查询结果按索引对应 rawEpisodes
    const prodByEpisodeId = useMemo(() => {
        const map = new Map<string, EpisodeProduction | undefined>();
        rawEpisodes.forEach((ep, i) => map.set(ep.id, productionData[i]));
        return map;
    }, [rawEpisodes, productionData]);

    /**
     * 当前制作稿段视频失败态：段卡已从 segment.state.videoStatus / 画布 Clip status+errorDetails
     * 显示「视频生成失败」，待处理页必须能看到同一条，不能只依赖可能尚未到达的 generation_logs。
     * 只取当前 source.segments 里仍存在的段；有真实失败原因才入账，不编造 detail。
     */
    const segmentFailureStates = useMemo(() => {
        const map = new Map<string, InboxSegmentFailureState[]>();
        for (const ep of rawEpisodes) {
            const prod = prodByEpisodeId.get(ep.id);
            const draft = (prod?.draft || {}) as Record<string, any>;
            const source = ((draft.director as Record<string, any> | undefined)?.source || {}) as Record<string, any>;
            const clips = (ep.id === episodeId ? clipMedia : clipVideosByEpisodeId.get(ep.id) || []) as ReadonlyArray<Record<string, unknown>>;
            const clipByTarget = new Map(clips
                .filter((clip) => Boolean(clip.targetId || clip.segmentId))
                .map((clip) => [String(clip.targetId || clip.segmentId), clip]));
            const states: InboxSegmentFailureState[] = [];
            for (const seg of (Array.isArray(source.segments) ? source.segments : []) as Array<Record<string, any>>) {
                const segmentId = String(seg?.id || "").trim();
                if (!segmentId) continue;
                const segState = (seg.state && typeof seg.state === "object" && !Array.isArray(seg.state) ? seg.state : {}) as Record<string, unknown>;
                const clip = clipByTarget.get(segmentId);
                // 提示词撰写失败与视频失败同为段级失败：刷新后待处理页必须能看到「撰写失败」，
                // 同一段的提示词与视频是两种操作；分别保留证据，不能互相覆盖。
                const ps = String(segState.promptStatus || "").toLowerCase();
                if (ps === "failed") {
                    const error = String(segState.promptError || "").trim();
                    if (error && error !== "[object Object]") states.push({ segmentId, step: "prompt", status: "failed", error });
                }
                const rawStatus = String(segState.videoStatus || clip?.status || "").toLowerCase();
                // 同一单一派生：canvas 子任务终态覆盖后端 state.videoStatus（loading 残留对账后不误判失败/进行中）。
                const status = clip
                    ? resolveEffectiveClipStatus({
                        clipStatus: String((clip as { status?: string }).status || "") || rawStatus,
                        taskStatus: String((clip as StudioClipMedia).pipelineVideoJob?.status || (clip as StudioClipMedia).canvasTaskStatus || ""),
                        inputOutdated: Boolean((clip as { inputOutdated?: boolean }).inputOutdated),
                        hasVideo: Boolean(String((clip as { storageKey?: string }).storageKey || "").startsWith("video:")),
                        taskLookupComplete: Boolean((clip as { canvasTaskLookupComplete?: boolean }).canvasTaskLookupComplete),
                    })
                    : rawStatus;
                if (status !== "failed" && status !== "error") continue;
                const error = String(segState.videoError || clip?.errorDetails || "").trim();
                states.push({ segmentId, status, error });
            }
            map.set(ep.id, states);
        }
        return map;
    }, [rawEpisodes, prodByEpisodeId, episodeId, clipMedia, clipVideosByEpisodeId]);

    /** 每集当前仍在制作链路的引用集合（来自 production 快照，真值非编造）。
     *  用于过滤已被新资产体系取代的旧 image-canvas 失败日志；只为已加载 production 的集建 key，
     *  未加载的集不建 key，避免 production 尚未到达时误杀真实失败。 */
    const inboxActiveRefs: InboxActiveRefMap = useMemo(() => {
        const map: InboxActiveRefMap = new Map();
        for (const ep of rawEpisodes) {
            const prod = prodByEpisodeId.get(ep.id);
            if (!prod?.draft) continue;
            const draft = prod.draft as unknown as Record<string, any>;
            const director = (draft.director || {}) as Record<string, any>;
            const source = (director.source || {}) as Record<string, any>;
            const nodes = new Set<string>();
            const segments = new Set<string>();
            for (const asset of Object.values(director.assets || {})) {
                const a = asset as Record<string, any>;
                if (a?.nodeId) nodes.add(String(a.nodeId));
                if (a?.sourceNodeId) nodes.add(String(a.sourceNodeId));
            }
            for (const seg of (source.segments || []) as Array<Record<string, any>>) {
                if (seg?.id) segments.add(String(seg.id));
                for (const binding of (seg?.referenceBindings || []) as Array<Record<string, any>>) {
                    if (binding?.sourceNodeId) nodes.add(String(binding.sourceNodeId));
                    if (binding?.nodeId) nodes.add(String(binding.nodeId));
                }
            }
            const clips = new Map<string, string>();
            const currentCanvas = ep.id === episodeId ? clipMediaQuery.data : undefined;
            if (currentCanvas) {
                for (const clip of currentCanvas.clips) {
                    if (clip.targetId && segments.has(clip.targetId) && clip.nodeId) clips.set(inboxClipKey(clip.nodeId, clip.id), clip.targetId);
                }
            } else for (const group of Array.isArray(draft.clipGroups) ? draft.clipGroups : []) {
                if (segments.has(String(group.id || "")) && group.nodeId && group.segmentId) {
                    clips.set(inboxClipKey(String(group.nodeId), String(group.segmentId)), String(group.id));
                }
            }
            map.set(ep.id, { nodes, segments, clips, clipBindingsPending: !currentCanvas && !Array.isArray(draft.clipGroups) });
        }
        return map;
    }, [rawEpisodes, prodByEpisodeId, episodeId, clipMediaQuery.data]);

    // 先按当前节点、段和操作取尚未恢复的失败，再由同一份记录派生集卡与待处理。
    // 不用这些日志的历史失败总数反向制造一个独立的分集错误。
    const logFailures = useMemo(() => deriveInboxFailureItems(
        rawEpisodes.filter(ep => !prodByEpisodeId.get(ep.id)?.archivedAt).map(ep => ({
            id: ep.id, no: ep.episodeNumber, canvasId: ep.canvasId, title: ep.title || `第 ${ep.episodeNumber} 集`,
        })),
        logsQuery.data || [],
        inboxActiveRefs,
    ), [rawEpisodes, prodByEpisodeId, logsQuery.data, inboxActiveRefs]);

    const logStatByCanvas = useMemo(() => {
        const map = new Map<string, LogStat>();
        const archived = new Set<string>();
        for (const ep of rawEpisodes) {
            if (!ep.canvasId) continue;
            map.set(ep.canvasId, { ...emptyLogStat });
            if (prodByEpisodeId.get(ep.id)?.archivedAt) archived.add(ep.canvasId);
        }
        // 成功仍统计全部历史。归档集只保留成功记录，不计运行与失败。
        for (const log of logsQuery.data || []) {
            const stat = map.get(log.projectId);
            if (!stat) continue;
            const status = String(log.status || "").toLowerCase();
            if (status === "success" || status === "succeeded") stat.succeeded += 1;
            else if (!archived.has(log.projectId) && ["running", "pending", "queued"].includes(status)) stat.running += 1;
        }
        for (const item of logFailures) {
            const stat = map.get(item.canvasId || "");
            if (!stat) continue;
            stat.failed += 1;
            stat.lastError ??= item.detail;
        }
        return map;
    }, [logsQuery.data, rawEpisodes, prodByEpisodeId, logFailures]);

    const episodes: StudioEpisode[] = useMemo(() => {
        const stageByNo = new Map<number, { episodeNumber: number; stage: string | null; done: string[] }>();
        for (const item of stageQuery.data?.episodes || []) stageByNo.set(item.episodeNumber, item);
        return rawEpisodes.slice().sort((a, b) => a.episodeNumber - b.episodeNumber).map((ep) => {
            const synopsis = String(ep.synopsis || "").trim();
            const hasScript = Boolean(String(ep.fullPlot || "").trim()) || (synopsis.length >= 40 && !synopsis.startsWith(SOURCE_PREFIX));
            const derive = deriveStageFromProduction(prodByEpisodeId.get(ep.id), hasScript);
            const stat = (ep.canvasId && logStatByCanvas.get(ep.canvasId)) || emptyLogStat;
            // 新字段真值：当前集优先用已成形的 clipMedia，其余集用后端逐集 canvas 段结果；
            // 时长回退链走「版本快照成片 → 当前 finalResource.durationSec → shots 帧数/fps」。
            const production = prodByEpisodeId.get(ep.id);
            const draft = (production?.draft || {}) as Record<string, any>;
            const director = (draft.director || {}) as Record<string, any>;
            const source = (director.source || draft.source || {}) as Record<string, unknown>;
            const versionDuration = versionDurationByEpisodeId.get(ep.id);
            const truth: EpisodeTruthInput = {
                clips: (ep.id === episodeId && clipMediaQuery.data ? clipMedia : clipVideosByEpisodeId.get(ep.id)),
                // 只数当前制作稿 segments 的产物：改编后画布残留的旧段 video 不能算本集就绪。
                currentSegmentIds: new Set((Array.isArray(source.segments) ? source.segments : []).map((s: Record<string, unknown>) => String(s.id || ""))),
                versionDurationMs: versionDuration?.durationMs,
                versionDurationSource: versionDuration?.durationSource,
                finalResource: (director.workflow as Record<string, any> | undefined)?.finalResource as { storageKey?: string; durationSec?: unknown } | undefined,
                source,
                promptReady: promptReadyByEpisodeId.get(ep.id),
            };
            // 当前选片与已归档成片不一致才提示待重新合成。
            truth.outputCounts = authoritativeEpisodeOutputs(truth.currentSegmentIds!, clipVideosByEpisodeId.get(ep.id),
                ep.id === episodeId && clipMediaQuery.data ? clipMedia : undefined);
            const stale = deriveFinalStale(production, truth.clips ?? [], ep.id === episodeId && Boolean(clipMediaQuery.data));
            const derived = deriveEpisode(ep, stageByNo.get(ep.episodeNumber), stat, derive, truth, stale);
            // 段卡已显示失败但该集日志尚未到达时，集卡也不能继续显示「制作中」。
            const hasSegmentFailure = (segmentFailureStates.get(ep.id) || []).length > 0;
            return hasSegmentFailure && derived.status !== "已完成" ? { ...derived, status: "需要处理" as StudioStatus } : derived;
        });
    }, [rawEpisodes, stageQuery.data, prodByEpisodeId, logStatByCanvas, episodeId, clipMediaQuery.data, clipMedia, clipVideosByEpisodeId, promptReadyByEpisodeId, versionDurationByEpisodeId, segmentFailureStates]);

    const assets: StudioAsset[] = useMemo(() => (assetsQuery.data || []).map(toAsset).filter((item): item is StudioAsset => Boolean(item)), [assetsQuery.data]);

    /**
     * 运行期自动刷新：只复用现有 query 的 refetch，不新增请求类型。
     * 有排队/运行中的作业（流水线、日志、段视频、资产出图、批次）时每 4s 轮询一次；
     * 全部空闲（含失败/成功终态）立即停表，避免空闲时无谓请求与重渲染。
     * 不使用 setState 驱动，数据身份不变时 react-query 结构共享会让卡片 props 保持原引用。
     */
    const busyNow = useMemo(() => {
        const BUSY = new Set(["queued", "running", "loading", "pending", "generating", "checking", "compiling", "applying", "awaiting_confirmation"]);
        const clipsBusy = (clipMediaQuery.data?.clips || []).some((clip) => BUSY.has(String(clip.status || "").toLowerCase()))
            || (clipTaskIndex?.runningChildren.length || 0) > 0
            || (clipTaskIndex?.queuedChildren.length || 0) > 0
            || (clipTaskIndex?.activeParents.length || 0) > 0;
        const assetsBusy = (assetsQuery.data || []).some((raw) => {
            const item = (raw || {}) as Record<string, unknown>;
            const data = (item.data && typeof item.data === "object" ? item.data : {}) as Record<string, unknown>;
            const meta = (item.metadata && typeof item.metadata === "object" ? item.metadata : {}) as Record<string, unknown>;
            return BUSY.has(String(data.status || "").toLowerCase()) || BUSY.has(String(meta.generation_status || "").toLowerCase());
        });
        const batchesBusy = (batchesQuery.data || []).some((batch) => BUSY.has(String(batch.status || "").toLowerCase()));
        // 同源轮询：段提示词撰写中（后端 promptStatus queued/running 或画布 canvas-text 日志进行中）也必须算忙碌，
        // 否则段卡转圈时底部停表，刷新对账永远等不到后端真值。刚提交时日志还没到，由 pollActive 页面级开关兜底。
        const logsBusy = (logsQuery.data || []).some((log) => ["queued", "running", "pending"].includes(String(log.status || "").toLowerCase())
            && (String(log.platform || "").toLowerCase() === "canvas-text" || Boolean(String(log.segmentId || "").trim())));
        const promptBusy = (() => {
            const draft = (productionQuery.data?.draft || {}) as Record<string, any>;
            const segs = Array.isArray(draft.director?.source?.segments) ? draft.director.source.segments : [];
            return segs.some((seg: any) => {
                const ps = String(seg?.state?.promptStatus || "").toLowerCase();
                return ps === "queued" || ps === "running";
            });
        })();
        return {
            any: Boolean(options?.pollActive) || clipsBusy || batchesBusy || assetsBusy || logsBusy || promptBusy,
            assets: assetsBusy,
        };
    }, [clipMediaQuery.data, assetsQuery.data, batchesQuery.data, options?.pollActive, logsQuery.data, productionQuery.data, clipTaskIndex]);
    useStudioPoll(enabled && busyNow.any, (poll) => {
        if (document.hidden) return;
        void episodesQuery.refetch(poll);
        void stageQuery.refetch(poll);
        void logsQuery.refetch(poll);
        if (detailReady) {
            void productionQuery.refetch(poll);
            if (currentCanvasId) void clipMediaQuery.refetch(poll);
            void batchesQuery.refetch(poll);
            if (currentCanvasId) void canvasTasksQuery.refetch(poll);
        }
        if (busyNow.assets) void assetsQuery.refetch(poll);
    });

    /** 制作台开场四步卡真值：章节字数来自 source_chapters.chars（正文真实字符数），无章节则不编造字数。 */
    const sourceChapterTruth = useMemo<{ count: number; wordCount?: number } | null>(() => {
        const chapters = sourceChaptersQuery.data;
        if (!chapters?.length) return null;
        return {
            count: chapters.length,
            wordCount: chapters.every(chapter => Number.isFinite(chapter.chars) && chapter.chars >= 0)
                ? chapters.reduce((sum, chapter) => sum + chapter.chars, 0) : undefined,
        };
    }, [sourceChaptersQuery.data]);

    /** 第 1 集样片完成：第 1 集制作稿持有真实 finalResource.storageKey（成片地址），无成片不标 done。 */
    const firstSampleReady = useMemo(() => {
        const first = episodes.find((ep) => ep.no === 1) || episodes[0];
        if (!first) return false;
        const firstProduction = prodByEpisodeId.get(first.id);
        const final = (((firstProduction?.draft as Record<string, any> | undefined)?.director as Record<string, any> | undefined)?.workflow as Record<string, any> | undefined)?.finalResource as { storageKey?: string } | undefined;
        return Boolean(final?.storageKey);
    }, [episodes, prodByEpisodeId]);

    const stage: DramaStageReport | undefined = stageQuery.data;
    const production: EpisodeProduction | undefined = useMemo(
        () => withSegmentDurations(productionQuery.data),
        [productionQuery.data],
    );
    const batches: ProductionBatch[] = batchesQuery.data || [];

    const counts = useMemo(() => {
        const byStatus: Record<StudioStatus, number> = { 待生成: 0, 需要处理: 0, 制作中: 0, 已完成: 0 };
        for (const ep of episodes) byStatus[ep.status] += 1;
        return byStatus;
    }, [episodes]);

    /** 手动归档集：其历史失败日志一律不再进待处理（归档即「视为已完成」，见 stageFills/状态派生）。 */
    const archivedEpisodeIds = useMemo(() => new Set(episodes.filter((ep) => ep.archived).map((ep) => ep.id)), [episodes]);

    const inbox: StudioInboxItem[] = useMemo(() => {
        const fromState = deriveInboxSegmentFailureItems(episodes, segmentFailureStates);
        const seen = new Set(logFailures.filter((item) => item.kind === "segment_failed").map(inboxSegmentFailureKey));
        return [...logFailures, ...fromState.filter((item) => !seen.has(inboxSegmentFailureKey(item)))]
            .filter((item) => !item.episodeId || !archivedEpisodeIds.has(String(item.episodeId)));
    }, [episodes, logFailures, segmentFailureStates, archivedEpisodeIds]);

    /** 当前选中集是否已归档：归档集的历史批次（含 failed）不再计入底部队列的「待重试」。 */
    const currentEpisodeArchived = Boolean(episodeId && prodByEpisodeId.get(episodeId)?.archivedAt);

    const queue = useMemo(() => {
        let running = 0, queued = 0, done = 0, retry = 0;
        for (const batch of batches) {
            const status = (batch.status || "").toLowerCase();
            if (["running", "checking", "compiling", "applying"].includes(status)) running += 1;
            else if (["queued", "pending", "paused"].includes(status)) queued += 1;
            else if (["succeeded", "completed", "done"].includes(status)) done += 1;
            // 归档集的失败批次不计「待重试」，但历史成功批次照常计入「已完成」——成就不抹掉，红字不再挂。
            else if (["failed", "blocked", "interrupted"].includes(status) && !currentEpisodeArchived) retry += 1;
        }
        return { running, queued, done, retry };
    }, [batches, currentEpisodeArchived]);

    const refreshAll = () => refreshStudioQueries(queryClient, scope);
    const refreshEpisode = (id: string) => refreshStudioQueries(queryClient, scope, { episodeId: id });
    const refreshEpisodeList = (...resources: string[]) => refreshStudioQueries(queryClient, scope, {
        dramaResources: ["episodes", ...resources],
    });

    const addEpisode = async (title?: string, source?: EpisodeSourcePayload) => {
        if (!dramaId) throw new Error("尚未选择剧目");
        const nextNo = episodes.reduce((max, ep) => Math.max(max, ep.no), 0) + 1;
        const result = await createBackendDramaEpisode(dramaId, {
            episodeNumber: nextNo,
            title: title || `第 ${nextNo} 集`,
            ...(source ? { sourceFormat: source.sourceFormat, sourceText: source.sourceText } : {}),
        });
        await refreshEpisodeList("stage");
        return result.episode || null;
    };

    /** 影策「批量建集」：读剧目章节真值 → 同一份编组口径 → 循环建集并建画布。返回新建集数。 */
    const batchCreateEpisodes = async () => {
        if (!dramaId) throw new Error("尚未选择剧目");
        // 原文真值只取 source_chapters.body（按章改过的正文），不再回退 planning.sourceScript 全文。
        // 对齐影策：导入后即成章节，章节是唯一制作输入；全文仅留档。
        const stored = await fetchDramaSourceChapters(dramaId);
        const chapters = (Array.isArray(stored?.chapters) ? stored.chapters : []).filter((ch) => String(ch?.body || "").trim());
        if (!chapters.length) throw new Error("剧目还没有章节原文，请先在「原剧本」导入并按章保存");
        const rows = toChapterRows(chapters.map((ch, index) => ({
            index: index + 1,
            title: String(ch.title || `第 ${index + 1} 章`),
            body: String(ch.body),
            startOffset: 0,
            bytes: new TextEncoder().encode(String(ch.body)).length,
            explicit: true,
            continued: false,
        })));
        const perEpisode = useCanvasStore.getState().folders.find((folder) => folder.id === dramaId)?.productionPlan?.sourceSplit?.perEpisode ?? 1;
        const groups = buildEpisodeGroups(rows, { perEpisode, startNumber: 1 });
        const existing = new Set(episodes.map((ep) => ep.no));
        const pending = groups.filter((g) => !existing.has(g.episodeNumber));
        if (!pending.length) return 0;
        let created = 0;
        for (const group of pending) {
            try {
                const result = await createBackendDramaEpisode(dramaId, {
                    episodeNumber: group.episodeNumber,
                    title: String(group.title || "").slice(0, 60),
                    synopsis: groupSynopsis(rows, group),
                    chapterIds: group.chapterPositions.map((position) => chapters[position]!.id),
                });
                if (result.episode && !result.episode.canvasId) await ensureEpisodeCanvas(result.episode.id).catch(() => undefined);
                created += 1;
            } catch (error) {
                if (created) await refreshAll();
                const detail = error instanceof Error ? error.message : String(error);
                throw new Error(`已建 ${created} 集，第 ${group.episodeNumber} 集创建失败：${detail}`);
            }
        }
        if (created) await refreshAll();
        else await refreshEpisodeList("stage");
        return created;
    };

    /** 影策：在指定集前/后插入，后面集号顺延（逐个 PATCH episodeNumber） */
    const insertEpisode = async (atNo: number, position: "before" | "after", title?: string, synopsis?: string, source?: EpisodeSourcePayload) => {
        if (!dramaId) throw new Error("尚未选择剧目");
        const targetNo = position === "before" ? atNo : atNo + 1;
        const toShift = episodes.filter((ep) => ep.no >= targetNo).sort((a, b) => b.no - a.no);
        // 从后往前腾出集号，避免唯一约束冲突（若有）
        for (const ep of toShift) await updateBackendDramaEpisode(ep.id, { episodeNumber: ep.no + 1 });
        const result = await createBackendDramaEpisode(dramaId, {
            episodeNumber: targetNo,
            title: title || `第 ${targetNo} 集`,
            ...(synopsis ? { synopsis } : {}),
            ...(source ? { sourceFormat: source.sourceFormat, sourceText: source.sourceText } : {}),
        });
        await refreshEpisodeList("stage");
        return result.episode || null;
    };

    /** 影策：删除本集，后面集号前移。typedText 是服务端 409 要求的「第 N 集」确认文字。 */
    const removeEpisode = async (episodeId: string, typedText?: string) => {
        // 未带/错带确认文字时后端回 409 EPISODE_CONFIRM_REQUIRED，原样抛给 UI 动态切弹窗。
        // 集号连续前移与在途作业取消已由后端 deleteDramaEpisode 在同一事务内完成；
        // 这里不再逐集 PATCH（非原子、且会与后端前移叠加造成二次偏移），只刷新视图。
        await deleteBackendDramaEpisode(episodeId, typedText);
        await refreshEpisodeList("stage", "logs");
    };

    const adaptEpisode = async (targetId: string, instruction?: string, model?: string) => {
        const proposal = await requestEpisodeScriptProposal(targetId, {
            ...(instruction ? { instruction } : {}),
            ...(model ? { model } : {}),
        });
        const text = String(proposal.text || "").trim();
        if (!text) throw new Error(proposal.error || "改编没有返回内容");
        await updateBackendDramaEpisode(targetId, { synopsis: text });
        await refreshEpisode(targetId);
        return text;
    };

    /**
     * 影策资产段：从本集分场剧本提取角色/道具/场景并即时建档（对应 applyScriptShots 的 resolve）。
     * 一次文本 LLM（同拆镜的 startCanvasGeneration）产出 {characters,props,scenes}，
     * 再映射为 create_manual_director_asset op 写入制作稿；已有同名设定跳过（只填空不覆盖）。
     * 返回新建档数量和可能的降级原因；仅建档，不提交参考图。
     */
    const extractEpisodeAssets = async (targetId: string, instruction?: string, opts?: { model?: string; reasoningEffort?: string; sharedCanvasId?: string; onSourceRecovery?: HandleSourceRecovery }) => {
        const ep = rawEpisodes.find((item) => item.id === targetId);
        const prod = (prodByEpisodeId.get(targetId) || (await fetchEpisodeProduction(targetId)).production);
        if (!ep || !prod) throw new Error("制作稿尚未就绪");
        const draft = (prod.draft || {}) as Record<string, any>;
        const source = (draft.director?.source || {}) as Record<string, any>;
        // 尚未改编的批量分集，使用当前章节正文，不再把建集时的简介快照当原文。
        const linkedChapters = (ep.chapterIds?.length && (!ep.synopsis?.trim() || ep.synopsis.trim().startsWith("【章】")))
            ? (await getEpisodeChapters(targetId)).chapters
            : [];
        const synopsis = linkedChapters.length
            ? linkedChapters.map((chapter) => chapter.body).join("\n\n")
            : selectAssetExtractionText(ep);
        if (!synopsis) throw new Error("本集没有可提取的剧本，请先导入本集原文或保存分场剧本");

        // 已建档名（避免重复）+ 草案线索（说话人/场景）。
        const existingNames = [
            ...(Array.isArray(source.character_registry) ? source.character_registry : []).map((c: any) => String(c.name || "")),
            ...(Array.isArray(source.scene_registry) ? source.scene_registry : []).map((s: any) => String(s.name || "")),
            ...(Array.isArray(source.asset_plan) ? source.asset_plan : []).map((a: any) => String(a.asset_name || "")),
        ].filter(Boolean);
        const shots = Array.isArray(source.shots) ? source.shots : [];
        const speakers = Array.from(new Set(shots.map((s: any) => String(s.speaker || "")).filter(Boolean))) as string[];
        const sceneNames = new Map<string, string>((Array.isArray(source.scene_registry) ? source.scene_registry : [])
            .map((scene: any) => [String(scene.id || ""), String(scene.name || scene.scene_name || "").trim()]));
        const scenes = Array.from(new Set<string>(shots.map((shot: any) =>
            String(shot.scene || "").trim() || sceneNames.get(String(shot.scene_id || "")) || "").filter(Boolean)));

        const prompt = buildAssetExtractPrompt({ chapterTitle: ep.title || `第 ${ep.episodeNumber} 集`, synopsis, speakers, scenes, existingNames });
        // 设置页「提取设定」步骤选中的写作技能，取其 SKILL.md 方法要点注入 system，让选择真实影响提取。
        if (instruction && instruction.trim()) {
            prompt.system = `${prompt.system}\n\n【写作技能要求（须遵守）】\n${instruction.trim().slice(0, 2000)}`;
        }
        // 「提取设定」模型：优先用制作设置里选的 assetExtractModel（前端直传，真实生效）；
        // 未选时退回导演引擎/文本模型，不再从 /settings 读那个并不存在的 key。
        let model = resolveModelForCapability(config, config.textModel, "text");
        const chosen = String(opts?.model || "").trim();
        if (chosen && resolveModelForCapability(config, chosen, "text") === chosen) model = chosen;
        if (!model) throw new Error("没有可用的文本模型");

        const { assets: extracted, warning } = await readStudioAssetExtraction(async () => {
            const started = await startCanvasGeneration({
                mode: "text", model,
                prompt: [prompt.system, "", prompt.user].join("\n"), count: 1,
                ...(opts?.reasoningEffort ? { params: { reasoningEffort: opts.reasoningEffort } } : {}),
            });
            const deadline = Date.now() + 180_000;
            let text = "";
            for (;;) {
                const { task } = await fetchBackendTask(started.taskId);
                if (!task) throw new Error("提取任务不存在");
                if (task.status === "succeeded") { text = ((task.result?.texts || []) as any[]).map((t: any) => String(t.content || "")).join("\n").trim(); break; }
                if (task.status === "failed" || task.status === "cancelled") throw new Error(task.error || "提取失败");
                if (Date.now() > deadline) throw new Error("提取超时");
                await new Promise((r) => setTimeout(r, 1500));
            }
            return text;
        }, { chapterTitle: ep.title || "", synopsis, speakers, scenes, existingNames });

        // 映射为 create_manual_director_asset op：逐条建，每条重取 revision（乐观锁）。
        let created = 0, skipped = 0;
        const nameSet = new Set(existingNames.map((n) => n.trim()));
        for (const item of extracted) {
            if (nameSet.has(item.name.trim())) continue;
            const stamp = `${Date.now().toString(36)}_${created}`;
            const assetId = `SCRIPT_${item.kind.toUpperCase()}_${stamp}`;
            const entityId = item.kind === "prop" ? undefined : `${item.kind === "character" ? "CHAR" : "SCENE"}_SCRIPT_${stamp}`;
            const fresh = (await fetchEpisodeProduction(targetId)).production;
            const s = ((fresh.draft as any)?.director?.source || {}) as Record<string, any>;
            const built = createManualDirectorAsset(s, {
                id: assetId, ...(entityId ? { entityId } : {}), kind: item.kind, name: item.name,
                description: item.appearance, prompt: item.appearance, purpose: "从剧本提取的设定参考图",
                ...(item.voice ? { voiceDescription: item.voice } : {}),
                registerSubject: false, ownerKind: "episode", ownerId: targetId,
            });
            const operation = {
                type: "create_manual_director_asset" as const,
                assetPlan: built.assetPlan, assetCard: built.assetCard,
                ...(built.registryKind && built.registryEntity ? { registryKind: built.registryKind, registryEntity: built.registryEntity } : {}),
            } as Extract<ProductionOperation, { type: "create_manual_director_asset" }>;
            const operations: ProductionOperation[] = fresh.draft.director ? [operation] : [
                { type: "set_director_brief", brief: `《${ep.title || `第 ${ep.episodeNumber} 集`}》；本集设定从已保存剧本中提取。` },
                operation,
            ];
            const original: SourceCommand = { episodeId: targetId, expectedRevision: fresh.revision, ops: operations, operationId: nanoid() };
            const submit = (cmd: SourceCommand) => editEpisodeProduction(targetId, cmd.expectedRevision, cmd.ops, cmd.operationId);
            try { await submit(original); } catch (error) {
                const scope = { dramaId: dramaId || "", projectId: opts?.sharedCanvasId || "" };
                const options = error instanceof BackendApiError && [400, 409].includes(error.status) && !error.details.committed
                    ? sourceOptions(error.details, original.ops, scope) : undefined;
                if (!options || !opts?.onSourceRecovery) throw error;
                const t = (key: string) => getI18n().t(key);
                let refreshedByWrite: typeof options | undefined;
                let current = options;
                let uncertain: SourceCommand | undefined;
                const unverified = (key: string) => Object.assign(new Error(t(key)), { unverified: true });
                const resolveReceipt = async (command: SourceCommand) => {
                    const found = await fetchProductionOperationReceipt(targetId, command.operationId);
                    if (found.ok !== true) throw unverified("studioSource.uncertain");
                    if (!found.found) return false;
                    if (!receiptContainsSource(command, found.production)) throw unverified("studioSource.mismatch");
                    return true;
                };
                const apply = async (choice: SourceChoice) => {
                    const checking = Boolean(uncertain);
                    const cmd = uncertain || selectedSourceCommand(original, current, choice, nanoid());
                    if (checking) {
                        try { if (await resolveReceipt(cmd)) { uncertain = undefined; return; } }
                        catch (e) { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { unverified: true }); }
                        // After a negative read the only permitted retry is the identical command and original ID.
                    }
                    let response: Awaited<ReturnType<typeof submit>>;
                    try { response = await submit(cmd); }
                    catch (e) {
                        if (e instanceof BackendApiError && e.status >= 400 && e.status < 500 && !e.details.committed) {
                            uncertain = undefined;
                            refreshedByWrite = sourceOptions(e.details, original.ops, scope);
                            throw new Error(String(e.details.error || e.message));
                        }
                        uncertain = cmd;
                        try { if (await resolveReceipt(cmd)) { uncertain = undefined; return; } } catch { /* keep the exact command */ }
                        throw unverified("studioSource.uncertain");
                    }
                    if (response.ok !== true || !receiptContainsSource(cmd, response.production)) { uncertain = cmd; throw unverified("studioSource.mismatch"); }
                    uncertain = undefined;
                };
                const decision = await opts.onSourceRecovery({ episodeId: targetId, name: item.name, options, apply,
                    refresh: async () => {
                        if (uncertain) throw unverified("studioSource.uncertain");
                        if (refreshedByWrite) { current = refreshedByWrite; refreshedByWrite = undefined; return current; }
                        const check = await preflightStudioAssetCreate(targetId, original);
                        const next = sourceOptions(check.preflight, original.ops, scope);
                        if (!next) throw Error(t("studioSource.refreshFailed"));
                        current = next; return next;
                    } });
                if (decision === "skip") { skipped++; continue; }
            }
            nameSet.add(item.name.trim());
            created += 1;
        }
        await refreshEpisode(targetId);
        return { created, warning, skipped };
    };

    /**
     * 把一段的完整视频提示词写回画布 H3 clip.prompt（视频生成真正读取的字段）。
     * 供「段编辑弹窗」手动保存与 writeSegmentPrompt 的 LLM 撰写共用同一条真实写回链路。
     */
    const saveSegmentPrompt = async (episodeId: string, segmentId: string, promptText: string, custom: boolean, write?: SegmentPromptWrite, baseline?: string) => {
        try {
            const { canvasId, nodeId, canvasSegmentId, project, draft } = await resolveSegmentCanvasTarget(episodeId, segmentId);
            const node = (project.nodes as any[] || []).find((n) => String(n.id) === nodeId);
            // 六段完整性闸（手动保存落点，与段卡入口同判据）：该段当前正文是六段式（或有投影）时，
            // 新正文必须六段完整；不合规时抛错且不写画布，编辑框原文由调用方保留。
            // LLM 撰写路径（custom=false）已在 writeSegmentPrompt 调 assertCompleteH3SixSectionPrompt，
            // 此处对 custom=true 与写回重试同样生效，同判据不重复拦截合规正文。
            {
                const currentSegment = ((node?.metadata?.segments || []) as any[]).find((s: any) => String(s?.id || "") === canvasSegmentId);
                if (!currentSegment) throw new Error("Clip 已移除或移动，请核对目标；编辑框原文已保留");
                const currentPrompt = String(currentSegment.prompt || "");
                if (custom) assertStudioPromptBaseline(baseline, currentPrompt);
                const hasProjection = Boolean(currentSegment?.productionClipProjection?.targetId);
                if (custom === true && (hasProjection || /^subject_definitions:/m.test(currentPrompt))) {
                    assertManualSaveSixSectionPrompt(hasProjection && !/^subject_definitions:/m.test(currentPrompt) ? "subject_definitions:\n" : currentPrompt, promptText);
                }
            }
            // 记录写入时的源稿哈希：之后镜头/台词再改，后端据此把提示词标成「已过期，需要重新撰写」。
            const sourceHashAtWrite = String((draft?.director as any)?.sourceHash || "");
            const patch = buildSegmentPromptPatch(promptText, custom, write?.sourceHash ?? sourceHashAtWrite);
            const receipt = await applyBackendCanvasOperations(canvasId, [{
                type: "update_h3_segment", nodeId, segmentId: canvasSegmentId, patch,
                ...(write ? { promptWriteTaskId: write.promptWriteTaskId } : {}),
            }], Number(project.revision || 0), undefined, undefined, { strictRevision: true }).catch(async error => {
                if (custom && error instanceof BackendApiError && error.status === 409
                    && ["REVISION_CONFLICT", "FIELD_CONFLICT"].includes(String(error.details.code))) {
                    // Prefer the conflict receipt; older servers can omit the snapshot. Neither path writes.
                    const remote = (error.details.project ?? (await fetchBackendProject(canvasId).catch(() => null))?.project) as Record<string, unknown> | undefined;
                    if (remote?.id === canvasId) {
                        const target = studioLiveClipIndex(remote.nodes, episodeId, draft).byTarget.get(segmentId);
                        if (target?.nodeId === nodeId && target.segmentId === canvasSegmentId)
                            assertStudioPromptBaseline(baseline, String(target.clip.prompt ?? ""));
                    }
                }
                throw error;
            });
            const applied = receipt.ok && (receipt.operationResults || []).some(value => {
                const item = value as { ok?: boolean; skipped?: boolean; updatedSegmentIds?: string[] };
                return item.ok === true && !item.skipped && item.updatedSegmentIds?.includes(canvasSegmentId);
            });
            if (!applied) throw new Error("后端没有确认本段提示词已写入");
        } catch (error) {
            if (custom) throw error;
            throw new SegmentPromptWritebackError(error, promptText, write);
        }
        // A subsequent display refresh cannot undo the already confirmed Clip write.
        await refreshEpisode(episodeId).catch(() => undefined);
    };

    /**
     * 影策 prompts 阶段：为某段用一次文本 LLM 撰写完整视频提示词，写回画布 H3 clip.prompt
     * （视频生成真正读取的字段）。镜头时间码与台词取制作稿，参考编号取当前 H3 Clip。
     * 返回写入的提示词与校验告警。
     */
    const writeSegmentPrompt = async (
        episodeId: string,
        segmentId: string,
        options?: { artStyle?: string; skillContent?: string; skillName?: string; previousEnding?: string; performanceIntensity?: number; cameraDynamics?: number; independent?: boolean; model?: string; reasoningEffort?: string; maxChars?: number },
    ) => {
        const ep = rawEpisodes.find((item) => item.id === episodeId);
        if (!ep?.canvasId) throw new Error("本集画布尚未就绪，请先在画布中打开本集");
        const { canvasId, project, draft, live } = await resolveSegmentCanvasTarget(episodeId, segmentId);
        const dir = draft.director || {};
        const source = (dir.source || {}) as Record<string, any>;
        const scenes = (Array.isArray(source.scene_registry) ? source.scene_registry : []) as any[];
        const fps = authorFps(source);

        // 段与所属镜头
        const groups = (Array.isArray(draft.clipGroups) ? draft.clipGroups : []) as any[];
        const group = groups.find((g) => String(g.id) === segmentId) || null;
        const segs = (Array.isArray(source.segments) ? source.segments : []) as any[];
        const segIndex = segs.findIndex((s) => String(s.id) === segmentId);
        const seg = segs[segIndex] || null;
        if (!seg && !group) throw new Error("找不到该段制作数据");
        const shotIds: string[] = (Array.isArray(seg?.shot_ids) ? seg.shot_ids : Array.isArray(group?.shot_ids) ? group.shot_ids : [])
            .map(String).filter(Boolean);
        const shotById = new Map<string, any>(((Array.isArray(source.shots) ? source.shots : []) as any[]).map((s) => [String(s.id), s]));
        if (new Set(shotIds).size !== shotIds.length || shotIds.some(id => !shotById.has(id)))
            throw new Error("CLIP_SHOT_SCHEDULE_MISMATCH: 正式镜头缺失或重复，无法撰写该段");
        const segShots = shotIds.map((id) => shotById.get(id)) as any[];

        // 写作者使用当前 Clip 的已解析 Picture 序号，不读旧编译产物。
        const references = studioClipReferences(project, live.clip);
        const slots: Array<Record<string, unknown> & {ordinal:number}> = (references.referenceBindings || []).flatMap((binding) => {
            const ordinal = references.authoredOrdinals?.[String(binding.id || "")];
            return ordinal ? [{ ...binding, ordinal }] : [];
        }).sort((a, b) => a.ordinal - b.ordinal);
        const refNums = slots.map(binding => binding.ordinal);
        const formalSubjects = Array.isArray(source.subject_registry) ? source.subject_registry : [];
        const referenceLegend = writerPictureLegend(slots, {}, formalSubjects);
        const subjectsById = new Map<string, any>(formalSubjects.map((subject: any) => [String(subject.id),subject]));
        const shotReferenceNumbers = (shot: any) => {
            const usages = Array.isArray(shot.subject_usages) ? shot.subject_usages : [];
            if (!usages.length) return refNums; // legacy unstructured source
            const allowed = new Set<string>();
            for (const usage of usages) {
                if (usage.presentation === "offscreen_voice") continue;
                const subject = subjectsById.get(String(usage.subjectId));
                if (!subject) continue;
                for (const id of resolveSubjectPictureBindingIds(subject,usage).bindingIds)
                    allowed.add(JSON.stringify([String(subject.id),String(id)]));
            }
            // Only exact formal slots can be attributed to a shot; legacy or
            // storyboard slots remain available as segment-level references.
            return slots.filter(slot => slot.subjectId && slot.pictureBindingId &&
                allowed.has(JSON.stringify([String(slot.subjectId),String(slot.pictureBindingId)]))).map(slot=>slot.ordinal);
        };
        const firstShot = segShots[0] || {};
        const scene = scenes.find((sc) => String(sc.id) === String(firstShot.scene_id));
        const title = String(seg?.summary || seg?.title || firstShot.title || scene?.name || `第 ${segIndex + 1} 段`);

        // 段内镜头时间码：按 duration_frames 累计（shot 无全局起始帧字段）。
        const dialoguePlan = projectWriterDialogue(source, segShots, fps);
        const writerShots: SegmentWriterShot[] = segShots.map((sh, i) => {
            const cam = sh.camera && typeof sh.camera === "object" ? sh.camera : {};
            const cameraText = [cam.framing && `景别 ${cam.framing}`, cam.movement && `运镜 ${cam.movement}`, cam.angle && `机位 ${cam.angle}`].filter(Boolean).join("，");
            return {
                ...dialoguePlan[i],
                visual: String(sh.visual || "").trim() || title,
                features: sh.features && typeof sh.features === "object" ? sh.features : undefined,
                camera: [String(cam.description || "").trim(), cameraText].filter(Boolean).join("，") || undefined,
                action: String(sh.action || "").trim() || undefined,
                imagePrompt: String(sh.imagePrompt || "").trim() || undefined,
                videoPrompt: String(sh.videoPrompt || "").trim() || undefined,
                sourceQuote: String(sh.sourceQuote || "").trim() || undefined,
                references: shotReferenceNumbers(sh),
            };
        });
        if (!writerShots.length) throw new Error("该段没有可用镜头，无法撰写提示词");
        const totalSec = writerShots.reduce((sum, s) => sum + (s.endSec - s.startSec), 0);

        // 表演强度 / 运镜动感：设置页 1-10 档映射为 segment-writer 的表演/运镜风格文字（后端契约 style/cameraMotion 已支持，此前设置存了没人读）。
        const perf = Math.max(1, Math.min(10, Number(options?.performanceIntensity ?? 5)));
        const cam = Math.max(1, Math.min(10, Number(options?.cameraDynamics ?? 5)));
        const styleText = perf <= 2 ? "表演克制内敛，情绪只在眼神与细微表情变化"
            : perf <= 4 ? "表演自然收敛，情绪变化有分寸不夸张"
            : perf <= 6 ? "表演自然到位，情绪变化落在线条与呼吸上，像在演戏"
            : perf <= 8 ? "表演投入饱满，情绪外放但有层次，面部表情与肢体同步"
            : "表演强烈张力，情绪大幅起伏，表情与身体语言充分夸张";
        const cameraText = cam <= 2 ? "运镜以稳定静态机位为主，几乎不运动"
            : cam <= 4 ? "运镜克制，仅缓慢推拉，稳而有分寸"
            : cam <= 6 ? "运镜有明确动机，稳中带动感，跟随人物动作"
            : cam <= 8 ? "运镜灵活，推拉摇移配合节奏，增强画面动势"
            : "运镜强烈动感，跟拍环绕甩镜并用，节奏凌厉";

        const previous = segs[segIndex - 1];
        const boundary = previous && (Array.isArray(dir.boundaries) ? dir.boundaries : [])
            .find((edge: any) => String(edge.from) === String(previous.id) && String(edge.to) === segmentId);
        const independent = Boolean(options?.independent)
            || !(boundary?.tailFrame === true || boundary?.videoContinuation === true || boundary?.motionContext === true);
        const assignedVideoModel = await fetchStudioClipVideoModels(episodeId)
            .then(result => result.models[segmentId]).catch(() => undefined);
        const knownMax = assignedVideoModel ? modelVideoCapabilitiesOf(config,assignedVideoModel).promptMaxChars : undefined;
        const maxChars = Number(options?.maxChars || 0);
        const input: SegmentWriterInput = {
            maxChars: maxChars || knownMax,
            index: Math.max(0, segIndex),
            count: segs.length || groups.length,
            title,
            totalSec,
            shots: writerShots,
            // 制作台默认输出 H3 六段式（缺省已是六段式，这里显式写清与后端流水线同口径）。
            outputFormat: "h3-six-section",
            artStyle: options?.artStyle || "",
            style: styleText,
            cameraMotion: cameraText,
            skillContent: options?.skillContent,
            directorMethods: await fetchDirectorPromptMethods().catch(() => ({})),
            skillName: options?.skillName,
            previousEnding: independent ? undefined : options?.previousEnding || String(previous?.ending || ""),
            tailFrameReference: !independent && boundary?.tailFrame === true,
            independent,
            referenceCount: refNums.length,
            referenceLegend,
            noReferenceBindings: refNums.length === 0,
        };
        const built = buildSegmentWriterPrompt(input);

        // 「视频提示词」模型优先级与拆镜口径对齐（adapt-storyboard-panel）：
        // 本集制作设置所选 videoPromptModel > 导演引擎当前渠道模型
        // （settings.agentModelByEngine[agentEngine]，再退 settings.agentModel；
        //   须登记为 text 能力）> 全局 textModel。
        // 此前撰写链只有前者与全局兜底：本集没选时设置页「导演渠道=Hermes」
        // 的选择完全不被消费，会静默回落全局 textModel（如 loop-local::local）。
        // 本集显式所选被能力校验拒绝时直接报错，不再静默改用全局模型；
        // 导演引擎模型不合能力要求时回落全局，但把所选/实际模型带进结果告警。
        const chosen = String(options?.model || "").trim();
        const settingsModel = await fetchSettings().then((settings) => {
            const engine = String(settings.agentEngine || "").trim();
            const byEngine = settings.agentModelByEngine?.[engine as "hermes" | "codex" | "loop"];
            return String(byEngine || settings.agentModel || "").trim();
        }).catch(() => "");
        const picked = resolvePreferredTextModel(config, [chosen, settingsModel, config.textModel]);
        if (chosen && picked.rejected.includes(chosen)) {
            throw new Error(`本集「视频提示词」所选文本模型 ${chosen} 未登记为文本能力，已拒绝撰写；请在制作设置里改选文本模型，或把该模型登记为 text 能力`);
        }
        const model = picked.model;
        if (!model) throw new Error("没有可用的文本模型");

        const sourceHash = String(dir.sourceHash || "");
        const started = await startBrowserAwareCanvasGeneration({
            mode: "text", model, projectId: canvasId, segmentId,
            prompt: [built.system, "", built.user].join("\n"), count: 1,
            // Standard Studio writes are committed by Backend when the text arrives.
            // An explicitly requested optional condensation still commits only its final draft.
            params: {
                ...(options?.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
                ...(maxChars > 0 ? {} : { studioPromptTarget: { nodeId: live.nodeId, clipId: live.segmentId, sourceHash } }),
            },
        });
        const deadline = Date.now() + 180_000;
        const { text: raw, writeback } = await waitForStudioPromptTask(started.taskId, deadline);
        if (!raw) throw new Error("模型没有返回提示词");
        // 先拦残稿，再精简。精简是主撰写任务的辅助调用，不抢占该 Clip 的写入归属。
        let promptText = assertCompleteH3SixSectionPrompt(cleanWrittenPrompt(raw));
        try { promptText = renderWriterClipSchedule(source, segmentId, promptText); }
        catch (error) { throw new SegmentPromptWritebackError(error, promptText, { promptWriteTaskId: started.taskId, sourceHash }); }
        if (maxChars > 0 && Array.from(promptText).length > maxChars) {
            const condensed = await startBrowserAwareCanvasGeneration({
                mode: "text", model, projectId: canvasId,
                prompt: buildH3SixSectionCondensePrompt(promptText, maxChars), count: 1,
                ...(options?.reasoningEffort ? { params: { reasoningEffort: options.reasoningEffort } } : {}),
            }).then(({ taskId }) => waitForStudioPromptTask(taskId, deadline)).then(result => result.text).catch(() => "");
            try { promptText = selectCondensedSegmentPrompt(promptText, renderWriterClipSchedule(source, segmentId, cleanWrittenPrompt(condensed))); }
            catch { /* The shorter candidate changed the cut. Keep the validated original. */ }
        }
        const warnings = [...writerQualityWarnings(promptText, refNums.length), ...writerDialogueWarnings(writerShots)];
        if (maxChars > 0 && Array.from(promptText).length > maxChars) warnings.push(`提示词仍超过当前模型的 ${maxChars} 字上限，已保留完整正文，请出片前精简`);
        // 实际所用模型可见性：导演引擎模型被能力校验拒绝回落后，在告警里点名，禁止静默。
        if (picked.rejected.length) warnings.push(`撰写模型回落：${picked.rejected.join("、")} 未登记为文本能力，实际使用 ${model}`);

        const write = { promptWriteTaskId: started.taskId, sourceHash };
        if (writeback?.ok === false) {
            throw new SegmentPromptWritebackError(new Error(writeback.error || "后端拒绝写回当前段"), promptText, write);
        }
        if (writeback?.ok === true) {
            // The saved result stands even if this tab fails to refresh.
            await refreshEpisode(episodeId).catch(() => {});
        } else {
            // Compatibility with older Backend, and the optional two-step condensation.
            await saveSegmentPrompt(episodeId, segmentId, promptText, false, write);
        }
        return { text: promptText, warnings };
    };

    const saveFinalResource = async (episodeId: string, input: StudioFinalCompose) => {
        try { await commitStudioFinal(episodeId, input); }
        finally { await refreshEpisode(episodeId); }
    };

    /** 影策：改本集标题（后端 PATCH /drama/episodes/:id 已支持 title，仅 UI 未接）。 */
    const renameEpisode = async (episodeId: string, title: string) => {
        const clean = String(title || "").trim();
        if (!clean) throw new Error("标题不能为空");
        await updateBackendDramaEpisode(episodeId, { title: clean });
        await refreshEpisodeList();
    };

    /**
     * 段 → 画布 H3 目标解析。generation_logs.segmentId 用的是画布 Clip id（clip-xxx），
     * 而制作台 card.id 是制作稿 segment id（productionClipProjection.targetId）——两者不同，
     * 必须先解析再查日志/写回，否则查到 0 条（本地真实数据已核实）。
     */
    const resolveSegmentCanvasTarget = async (episodeId: string, segmentId: string) => {
        const ep = rawEpisodes.find((item) => item.id === episodeId);
        if (!ep?.canvasId) throw new Error("本集画布尚未就绪，请先在画布中打开本集");
        const projectRes = await fetchBackendProject(ep.canvasId);
        const project = ((projectRes as any).project || projectRes) as Record<string, any>;
        const draft = (((await fetchEpisodeProduction(episodeId)).production?.draft || {}) as Record<string, any>);
        const target = requireStudioLiveClip(studioLiveClipIndex(project.nodes, episodeId, draft), segmentId);
        return { canvasId: ep.canvasId, nodeId: target.nodeId, canvasSegmentId: target.segmentId, project, draft, live: target };
    };

    /** 段视频版本列表：真实 generation_logs + 画布当前 resultStorageKey，按 startedAt 倒序。 */
    const listSegmentVideoVersions = async (episodeId: string, segmentId: string): Promise<StudioSegmentVersion[]> => {
        const canvasId = rawEpisodes.find((item) => item.id === episodeId)?.canvasId;
        if (!canvasId) throw new Error("本集画布尚未就绪，请先在画布中打开本集");
        // The open storyboard already subscribes to both primary reads. History only fetches its own log projection.
        const [canvas, episodeProduction] = await Promise.all([
            queryClient.ensureQueryData(studioEpisodeCanvasQuery(scope, episodeId, canvasId)),
            queryClient.ensureQueryData(studioProductionQuery(scope, episodeId)),
        ]);
        const draft = (episodeProduction?.draft || {}) as Record<string, unknown>;
        const nodes = Array.isArray(canvas?.nodes) ? canvas.nodes as Array<Record<string, unknown>> : [];
        const target = requireStudioLiveClip(studioLiveClipIndex(nodes, episodeId, draft), segmentId);
        const clip = target.clip;
        const selected = selectedH3Take(clip);
        const logs = await queryClient.fetchQuery(studioSegmentHistoryQuery(scope, episodeId, canvasId, target.nodeId, target.segmentId));
        // 无成片时长时的兜底真值：本段涉及镜头的 duration_frames / fps（只从真实制作稿派生，段未记录则 null）。
        const draftSource = (draft.director as Record<string, unknown> | undefined)?.source ?? draft.source;
        const draftGroups = Array.isArray(draft.clipGroups) ? draft.clipGroups as Array<Record<string, unknown>> : [];
        const draftGroup = draftGroups.find((g) => String(g?.id) === segmentId);
        const sourceSegments = Array.isArray((draftSource as Record<string, unknown> | undefined)?.segments)
            ? ((draftSource as Record<string, unknown>).segments as Array<Record<string, unknown>>) : [];
        const shotIds = (Array.isArray(draftGroup?.shotIds) ? draftGroup.shotIds : Array.isArray(draftGroup?.shot_ids) ? draftGroup.shot_ids
            : Array.isArray(sourceSegments.find((s) => String(s?.id) === segmentId)?.shot_ids) ? sourceSegments.find((s) => String(s?.id) === segmentId)!.shot_ids : []) as string[];
        const shotsSec = shotsDurationSecOf(draftSource, shotIds.map(String));
        // Vn 编号按时间升序打在「成功且有视频产物」的日志上，再整体倒序展示（最新在前）。
        let successNo = 0;
        const rows = logs.slice().sort((a, b) => String(a.startedAt || "").localeCompare(String(b.startedAt || ""))).map((log) => {
            const outputs = Array.isArray(log.outputs) ? log.outputs : [];
            const videoOutput = outputs.find(o => log.id === selected?.generationLogId && o.storageKey === clip.resultStorageKey)
                ?? outputs.find((o) => String((o as any)?.mimeType || "").startsWith("video/")
                || String((o as any)?.storageKey || "").startsWith("video:")) as Record<string, unknown> | undefined;
            const status = String(log.status || "").toLowerCase();
            const success = (status === "success" || status === "succeeded") && Boolean(videoOutput);
            if (success) successNo += 1;
            const storageKey = String(videoOutput?.storageKey || "");
            // 顶层 log.durationMs 是生成耗时，不是视频时长；视频时长只取产物 durationMs（媒体真值）或镜头帧数兜底。
            const duration = deriveSegmentVersionDuration(videoOutput?.durationMs, shotsSec);
            return {
                id: String(log.id),
                version: success ? successNo : null,
                startedAt: String(log.startedAt || ""),
                model: String(log.model || ""),
                taskMode: String(log.taskMode || ""),
                status: String(log.status || ""),
                error: log.error ? String(log.error) : "",
                source: deriveGenerationSource(log),
                ...(success ? { evidence: takePromptEvidence(log) } : {}),
                ...(success && !log.runtimeTaskId ? { previewOnlyReason: "仅可预览：此版本没有关联生成任务" } : {}),
                storageKey,
                url: storageKey ? backendMediaUrl(storageKey) : "",
                current: false,
                durationSec: duration.durationSec,
                durationSource: duration.durationSource,
            } satisfies StudioSegmentVersion;
        });
        return markCurrentVideoTake(clip, rows, backendMediaUrl);
    };

    /** A formal take restores its archived prompt and shots in the same production transaction. */
    const setSegmentCurrentVideo = async (episodeId: string, segmentId: string, version: StudioSegmentVersion) => {
        if (version.previewOnlyReason) throw new Error(version.previewOnlyReason);
        if (!version.storageKey) throw new Error("该版本没有可用的视频产物，不能设为当前");
        const target = await resolveSegmentCanvasTarget(episodeId, segmentId);
        // Once the formal operation is attempted, a rejected or lost response
        // cannot authorize a second independent canvas write.
        // The visible page is bounded. A retained log ID can still have the full
        // original take further back in history; check it before using video-only restore.
        const formalLogId = version.canvasKept ? version.retainedLogId && (await findHistoricalSelectionReceipt(version.retainedLogId,
            { projectId: target.canvasId, nodeId: target.nodeId, segmentId: target.canvasSegmentId, storageKey: version.storageKey })).exists
            ? version.retainedLogId : undefined : version.id;
        if (formalLogId) {
            const prod = (await fetchEpisodeProduction(episodeId)).production;
            const receipt = await editEpisodeProduction(episodeId, Number(prod?.revision || 0), [{
                type: "select_director_result", targetKind: "segment", targetId: segmentId,
                nodeId: target.nodeId, generationLogId: formalLogId, storageKey: version.storageKey,
                canvasRevision: Number(target.project.revision || 0),
            }]);
            await refreshEpisode(episodeId);
            const warnings = (receipt.production as { writeDiagnostics?: Array<{ code: string; message: string }> }).writeDiagnostics;
            return warnings?.find(item => item.code === "HISTORY_INPUT_SNAPSHOT_INCOMPLETE")?.message;
        }
        await applyBackendCanvasOperations(target.canvasId, [{
            type: "restore_h3_output",
            nodeId: target.nodeId,
            segmentId: target.canvasSegmentId,
            generationLogId: version.retainedLogId || "",
            storageKey: version.storageKey,
            settings: {},
        }], Number(target.project.revision || 0));
        await refreshEpisode(episodeId);
        return "此版本只留存了视频，未保存提示词或分镜快照";
    };

    /** 首屏/详情加载门控：React Query v5 中 enabled=false（未连接/无 id）的 query 也处于 isPending，
     *  所以只有「真正启用」的 query 才算未就绪，避免断线时永久 loading。
     *  episodes[]/assets/inbox 等派生在数据未到时仍是空数组（保持调用方类型不变），
     *  调用方用下面的 loading/detailLoading 做门控，不要把空数组当成「确认无数据」。 */
    const pendingWhenEnabled = (query: { isPending: boolean }, queryEnabled: boolean): boolean =>
        queryEnabled && query.isPending;
    const episodeListLoading = productionQueries.some(
        (q, i) => connected && Boolean(rawEpisodes[i]?.canvasId) && q.isPending,
    );

    // 首屏并发查询全部扇入：任一尚未回包就保持 loading=true，消除「数据全空但 loading=false」窗口。
    const dataPending =
        pendingWhenEnabled(episodesQuery, enabled)
        || pendingWhenEnabled(stageQuery, enabled)
        || pendingWhenEnabled(sourceChaptersQuery, enabled)
        || pendingWhenEnabled(assetsQuery, enabled)
        || pendingWhenEnabled(logsQuery, enabled)
        || pendingWhenEnabled(clipMediaQuery, detailReady && Boolean(currentCanvasId));
    // 只等当前集。未指定集时由页面根据进度选集，不提前挂载第一集的空编辑器。
    const detailPending =
        pendingWhenEnabled(productionQuery, detailReady)
        || pendingWhenEnabled(batchesQuery, detailReady)
        || pendingWhenEnabled(clipMediaQuery, detailReady && Boolean(currentCanvasId))
        || (enabled && !episodeId && rawEpisodes.length > 0);

    // 待处理只消费分集、制作稿、失败日志和 Clip 状态。不要让素材库、章节或批次详情挡住它。
    const inboxSources = [
        ...(enabled ? [episodesQuery, logsQuery] : []),
        ...(detailReady && currentCanvasId ? [clipMediaQuery] : []),
        ...productionQueries.filter((_query, i) => connected && Boolean(rawEpisodes[i]?.canvasId)),
        ...currentClipVideosQueries.filter((_query, i) => connected && Boolean(rawEpisodes[i]?.canvasId) && rawEpisodes[i].id !== episodeId),
    ];
    const inboxLoading = inboxSources.some((query) => query.isPending);
    const inboxUnavailable = !connected || inboxSources.some((query) => query.isLoadingError);

    return {
        dramaId, episodeId, episodes, rawEpisodes, assets, stage, stageReport: stageQuery.data, production, batches, counts, queue,
        batchesRead: batchesQuery.isError ? "error" as const : batchesQuery.isSuccess ? "ready" as const : "pending" as const,
        inbox, clipMedia, ambiguousClipTargets, clipFailureByTarget, legacyClipHistory, clipTaskIndex, currentSegmentJobs, segmentFailureStates, prodByEpisodeId,
        sourceChapterTruth, firstSampleReady,
        loading: dataPending, episodeListLoading,
        inboxLoading, inboxUnavailable,
        detailLoading: detailPending,
        error: episodesQuery.error || stageQuery.error || productionQuery.error || batchesQuery.error,
        connected,
        refreshAll, addEpisode, batchCreateEpisodes, insertEpisode, removeEpisode, adaptEpisode, extractEpisodeAssets, writeSegmentPrompt, saveSegmentPrompt, saveFinalResource, renameEpisode,
        listSegmentVideoVersions, setSegmentCurrentVideo, listSegmentVideoModels: fetchStudioClipVideoModels, setSegmentVideoModels: saveStudioClipVideoModels,
    };
}

/** Single data seam for the original studio: database and folder storage share one component tree. */
export function useStudioData(dramaId: string | null, episodeId: string | null, options?: { pollActive?: boolean; segmentJobs?: readonly Record<string, unknown>[] }) {
    const source = useStudioProjectSource();
    const folderData = useFolderStudioData(source.folder, episodeId);
    const databaseData = useDatabaseStudioData(source, dramaId, episodeId, options);
    return source.kind === "folder" ? folderData as unknown as ReturnType<typeof useDatabaseStudioData> : databaseData;
}

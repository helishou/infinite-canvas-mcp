import { useWorkbenchCanvas } from "@/lib/canvas/canvas-host";
import { FolderClipRefinement } from "./folder-clip-refinement";
import { folderModels, setFolderSegmentArchive, setFolderSegmentInputLock, type SourceFile } from "@/services/folder-project-api";
import { CHAPTER_SOURCE_CHARS, EPISODE_SOURCE_CHARS } from "@basketikun/canvas-agent/drama/chapter-episodes";
import { FolderBatchExecutionPanel } from "../folder-project/batch-execution-panel";
import {parseFolderPrompt} from "@basketikun/canvas-agent/drama/folder-prompt-timing";
import {ClipSpeechEditor} from "./clip-speech-editor";
import {resolveDirectingRules,type DirectingRules} from "@basketikun/canvas-agent/drama/directing-rules";
import {auditStoryboardRhythm} from "@basketikun/canvas-agent/drama/folder-rhythm-audit";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { authorFps, authorDurationSeconds, authorDurationFrames } from "@basketikun/canvas-agent/drama/author-timing";
import type { EpisodeReviewReadiness } from "./studio-review-banner";
import { Fragment, memo, useCallback, useMemo, useRef, useState, useEffect, useLayoutEffect, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type SyntheticEvent } from "react";
import { useTranslation } from "react-i18next";
import { replaceEqualDeep, useQuery, useQueryClient } from "@tanstack/react-query";
import { refreshStudioClipInputs, refreshStudioQueries, studioEpisodeCanvasQuery, studioSharedCanvasQuery } from "./studio-queries";
import { useBackendStore } from "@/stores/use-backend-store";
import { settleStudioClipStop, studioClipStopIntent, verifyStudioClipStopTarget } from "./studio-clip-cancel";
import { StudioEpisodeIssues, type EpisodeIssue } from "./studio-episode-issues";
import type { InboxSegmentFocus } from "./studio-inbox-failures";
import { App, Button, Modal, Input, Tooltip, Dropdown, Popconfirm, Popover, Checkbox, type MenuProps } from "antd";
import {
    BookOpen, Sparkles, RefreshCw, Clapperboard, Download, Film, Play, FileUp,
    AlertCircle, LoaderCircle, Loader2, Check, Eye, Info, Scissors, Wand2, Pencil, Quote, Save, ScanSearch,
    ArrowUpToLine, ArrowDownToLine, ArrowUp, ArrowDown, RotateCcw, Wrench,
    Trash2, AlertTriangle, CheckCircle2, MessageCircle, Volume2, VolumeX,
    ListChecks, PanelRightClose, PanelRightOpen, FolderOpen, Upload, Maximize2, Search, ChevronLeft, ChevronRight, ChevronDown, Pause, Link2,
    Lock, LockOpen, Archive, ArchiveRestore,
} from "lucide-react";
import type { EpisodeProduction, SegmentVideoReprocessPreview, DramaSourceFormat, StudioClipVideoModels, StudioClipVideoModelReceipt } from "@/services/backend-api";
import { BackendApiError, backendMediaUrl, backendThumbUrl, backendVideoPosterUrl, editEpisodeProduction, fetchEpisodeProduction, fetchBackendProject, fetchBackendTasks, fetchBackendTaskStatus, cancelBackendTask, cancelDramaPipelineJob, prepareProductionTargets, startCanvasGeneration, startCanvasGenerationBatch, applyBackendCanvasOperations, confirmBackendH3Output, getSegmentVideoReprocessStatus, reprocessSegmentVideo, getEpisodeChapters, getChapter, patchChapter, upsertProjectReferenceAssets, prerunEpisode, saveStudioClipVideoResolutions, type VideoPrerunReport, type CanvasGenerationBatchOutcome } from "@/services/backend-api";
import { useStudioSourceApi } from "./studio-source-api";
import { FolderQualityReviewPanel } from "../folder-project/quality-review-panel";
import { FolderReviewPanel } from "../folder-project/review-panel";
import { FolderDeliveryPanel } from "../folder-project/delivery-panel";
import { folderReviewSlots } from "../folder-project/folder-review-slots";
import { useStudioProjectSource } from "./studio-project-source";
import { nanoid } from "nanoid";
import { isPausedVideoQueueJob, resolveEffectiveClipStatus, segmentPillToneClass } from "./studio-clip-task-state";
import { uploadImage } from "@/services/image-storage";
import { useAssetStore } from "@/stores/use-asset-store";
import { clipReferencePolicyBaseline, observedSegmentLook } from "@basketikun/canvas-agent/reference-contract";
import { isSubjectPromptAssembly, readEpisodeStoryBeats, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { canEditStudioReference, confirmedStudioSlot, studioAppendPicturesOp, studioDisabledReferenceIds, studioEditFailure, studioReferencePolicyOp, studioReferenceSlotOp, type StudioArchivedPicture, type StudioReferenceEditBase } from "./studio-clip-edit";
import { StudioPromptConflict } from "./studio-segment-prompt-writeback";
import { StudioShotReferences } from "./studio-shot-references";
import { StudioSceneReference, shotSceneNameResolver } from "./studio-scene-reference";
import { StudioScriptReviewPanel } from "./studio-script-review-panel";
import type { ScriptReviewTarget } from "./studio-script-review";
import { StudioShotStoryboardFrame } from "./studio-shot-storyboard";
import { StudioDialogueAudit } from "./studio-dialogue-audit";
import { StudioCutpointReview, type CutpointSelection } from "./studio-cutpoint-review";
import type { CutpointReview } from "./studio-cutpoint";
import { StudioClipBoundaries } from "./studio-clip-boundaries";
import { batchContinuityLabel, batchContinuityMode, batchContinuityOps, type BatchContinuityMode } from "./studio-batch-continuity";
import { folderClipResolution, folderContinuityDraft, folderSizeChange } from "./folder-segment-settings";
import { saveFolderSegmentSizes } from "@/services/folder-project-api";
import { StudioSegmentResolution } from "./studio-segment-resolution";
import { previewStudioSubmission, fetchStudioSubmissionReceipt, fetchDirectorPromptAudit, type DirectorPromptReport, type StudioSubmissionImage, type StudioSubmissionPreview, type StudioSubmissionReceipt } from "@/services/backend-api";
import { StudioSubmissionDetail } from "./studio-submission-detail";
import { StudioVisualReview } from "./studio-visual-review";
import { StudioQualityReview, type QualityCue, type QualitySlot } from "./studio-quality-review";
import { studioEditorNeighbors, studioEditorVisibleSegments } from "./studio-editor-filter";
import { studioPromptDrafts } from "./studio-prompt-drafts";
import { SegmentEditorSplit } from "./studio-segment-editor-layout";
import { nextPlayablePreviewIndex, previewSourceReady, readPreviewPlayback, restorePreviewPlayback, resumePreviewPlayback, usePreviewVideoDeck, type PreviewPlayback } from "./studio-preview-playback";
import { StudioTakeComparison } from "./studio-take-comparison";
import { listPlayableSegmentVersions, shouldFetchSegmentVersionHistory } from "./studio-version-clip-videos";
import type { StudioClipMedia, StudioSegmentState, StudioSegmentVersion, StudioVideoDimensions } from "./use-studio-data";
import type { StudioLegacyClipHistory } from "./studio-legacy-history";
import { matchingSubmissionPlan, reorderReferenceIds, studioClipReferences } from "./studio-clip-references";
import { assignReferenceOrdinals, referenceMediaTypeOf, type ReferenceMediaType } from "./studio-reference-ordinals";
import { batchForcePrompt, batchGenerationFlags, forcedBatchResult } from "./studio-batch-force";
import { batchPrerunTargetKey, reviewStudioBatchPrerun, sameBatchPrerunTargets, type BatchPrerunTarget } from "./studio-batch-prerun";
import { requireStudioLiveClip, studioLiveClipIndex, uniqueClipMediaByTarget } from "./studio-live-clips";
import type { StudioCanvasTarget } from "./studio-canvas-target";
import type { StudioEpisode } from "./use-studio-data";
import { episodeFinalInputSummary } from "@basketikun/canvas-agent/drama/clip-freshness";
import { deriveFinalStale, SOURCE_LABEL } from "./use-studio-data";
import { activePreviewShotIndex, finalClipSlots, finalPreviewTimeline, formatPreviewTimecode, previewShotWindow, playablePreviewClip, type FinalPreviewShot } from "./studio-final-preview";
import { StudioFinalSegmentTimeline } from "./studio-final-segment-timeline";
import { studioShotNumbers } from "./studio-shot-numbering";
import { activeReviewNotes, collectReviewNotes, FINAL_REVIEW_NOTES_KEY, formatReviewFocus, parseReviewNotes } from "./studio-final-review-notes";
import { launchPlanningDirector, planningPrompt } from "@/pages/drama/planning-director-launch";
// 设置的真值读取放在轻模块里：studio-settings-tab 是大组件（按需 chunk），
// 这里只需要 loadStudioSettings，静态从 tab 模块导入会把整个设置页拉回首屏。
import { loadStudioSettings, resolutionTierMatches, VIDEO_RESOLUTION_OPTIONS } from "./studio-settings-store";
import type { DramaVideoResolutionTier } from "@basketikun/canvas-agent/drama/video-resolution";
import { batchResolutionParam } from "./studio-batch-resolution";
import { PRERUN_TONE_CLASS, PRERUN_TONE_LABEL, prerunBanner, prerunBlockedMessage, prerunCardId, prerunItemLabel, prerunTone } from "./studio-prerun";
import { projectVoiceReferenceNotes, VOICE_NOTE_LABEL, VOICE_NOTE_STYLE, type VoiceReferenceNoteView } from "./voice-reference-note-view";
import { isSegmentPromptWritebackError, segmentPromptFailureLabel, segmentPromptWritebackRetry, assertManualSaveSixSectionPrompt } from "./studio-segment-prompt-writeback";
import { dialogueShotLinesOf, speakerRegistryOf, utterancesOfShot, type ShotUtteranceLine } from "./studio-utterance";
import { cn } from "@/lib/utils";
import { modelOptionLabel, modelVideoCapabilitiesOf, selectableModelsByCapability, segmentAudioLimitOf, useConfigStore } from "@/stores/use-config-store";

/** 视频模型列表可达数十项，限制弹出菜单高度并允许滚动，避免超出屏幕看不到后面的模型。 */
const VIDEO_MODEL_MENU_STYLE: CSSProperties = { maxHeight: "min(60vh, 420px)", overflowY: "auto" };

/** 影策 segment-dialog.tsx:442-459 HighlightCast：镜头正文里的设定名高亮，名字来自 assetNames 真值。 */
function highlightAssetNames(text: string, names: readonly string[]): ReactNode {
    const valid = names.filter((n) => n.trim().length >= 2);
    if (!valid.length) return text;
    const escaped = valid.map((n) => n.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const parts = text.split(new RegExp(`(${escaped.join("|")})`, "g"));
    return parts.map((part, i) => valid.includes(part)
        ? <mark key={i} className="rounded-[3px] bg-emerald-500/15 px-0.5 text-emerald-700 dark:text-emerald-400">{part}</mark>
        : part);
}

/** H3 的默认出片模型（新/未配置的段回落到这里），与后端 h3-runner 的同名常量一致。 */
const DEFAULT_SEGMENT_VIDEO_MODEL = "engine-local::H3展开流tela";

/** 段视频版本列表默认展示上限（对齐影策 take-list.tsx limit=6，更早的版本用计数文案提示）。 */
const SEGMENT_VERSION_LIMIT = 6;

/**
 * 版本行里的模型名去掉渠道前缀，避免右侧窄栏被长 id 撑出横向滚动（对齐影策 take-list.tsx shortModelName）。
 * 纯字符串处理：去 local:: / engine-local:: 等渠道前缀与 wb-/minimax- 等旧前缀，不动真实模型名主体。
 */
function shortModelName(model: string): string {
    return String(model || "")
        .replace(/^(engine-local|local|hermes-local)::/i, "")
        .replace(/^(wb-|wb_|ohmybb-)/i, "")
        .replace(/^minimax-/i, "");
}

/** 版本行里的模型展示名：本地模型值是权重路径，只留文件名并裁掉超长后缀（完整值留在 title）。 */
function prettyModelName(model: string): string {
    const base = shortModelName(model).split(/[\\/]/).pop()!.replace(/\.(safetensors|ckpt|pt|gguf)$/i, "");
    return base.length > 26 ? `${base.slice(0, 24)}…` : base;
}

/** 按章编辑原文的文件导入：与建集弹窗（index.tsx importEpisodeFile）完全同一口径。 */
const CHAPTER_FILE_MAX_BYTES = 2 * 1024 * 1024;
const CHAPTER_TEXT_FILE = /\.(txt|md|markdown|csv|tsv)$/i;
/** 去空白字数（含空格/换行/全角空格 \u3000），与后端和建集弹窗字数口径一致。 */
const sourceCharCount = (text: string) => [...text.replace(/\s/g, "")].length;
/** TXT/MD/CSV/TSV ≤2MB，UTF-8 失败回退 GBK，去 BOM 并统一换行；空文件/超限/类型不符直接报错。 */
async function parseSourceTextFile(file: File): Promise<string> {
    if (!CHAPTER_TEXT_FILE.test(file.name)) throw new Error("支持 TXT、Markdown、CSV、TSV 文本文件");
    if (file.size > CHAPTER_FILE_MAX_BYTES) throw new Error("单章文件不超过 2MB");
    let text = await file.text();
    if (text.includes("\uFFFD")) {
        try { text = new TextDecoder("gbk").decode(await file.arrayBuffer()); } catch { /* 保留 UTF-8 解码结果 */ }
    }
    text = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    if (!text.trim()) throw new Error("文件内容为空");
    return text;
}

/** 段卡片预览的镜头数上限（对齐影策 SHOT_PREVIEW）。 */
const SHOT_PREVIEW = 3;

/** 影策 final-view STAGE_LABEL 的本地对齐（StudioStage=draft/script/assets/shots/video，无 render 阶段）。 */
const STAGE_LABEL: Record<string, string> = {
    draft: "改编剧本", script: "改编剧本", assets: "资产建档", shots: "镜头设计",
    video: "生成视频", render: "合成成片", done: "已完成",
};
/**
 * 素材类型真值源，与影策 drama-shared.tsx 的 SOURCE_FORMAT_LABEL 对齐：title/detail/placeholder/guide 文案照搬影策。
 * 本地 episode 目前不带 sourceFormat，读不到时回落「小说原文」，不伪造。
 * guide 即原文弹窗的「怎么写」指引，placeholder 即各类型的类型专属占位，避免各类型共用一句占位。
 */
export const SOURCE_FORMAT_LABEL: Record<string, { title: string; detail: string; placeholder: string; guide: string[] }> = {
    novel: {
        title: "小说原文",
        detail: "按原文改编成镜头，引号里的对白逐字保留",
        placeholder: "粘贴小说正文。对白放在引号里，会逐字保留为台词。",
        guide: ["引号“”「」里的对白逐字保留为台词", "叙述与心理描写改成可拍到的动作和表情", "需要旁白时只摘原文句子，不另写"],
    },
    script: {
        title: "剧本",
        detail: "已写好的剧情与台词，只拆镜头，台词一字不改",
        placeholder: "粘贴本集剧本，例如：\n第1场 内景 客厅 夜\n△林晚推门而入。\n林晚（冷笑）：你怎么还在这里？\n顾言：我等你很久了。",
        guide: ["一行一句：角色：台词，或 角色（表情）：台词", "△ 开头的行写动作与画面", "旁白写成 旁白：……；台词一字不改"],
    },
    storyboard: {
        title: "分镜",
        detail: "已做好的分镜表，按原镜头转录",
        placeholder: "粘贴分镜表（Markdown 表格或从表格软件复制的内容），第一行为表头，例如：\n| 场景 | 角色 | 景别 | 画面 | 台词 | 时长 |\n| 客厅 | 林晚 | 近景 | 林晚推门而入 | 林晚：你怎么还在这里？ | 3 |",
        guide: ["第一行是表头：场景、角色、景别、运镜、画面、台词、时长、转场", "Markdown 表格或从 Excel 复制的内容直接导入，不经过模型", "一格多句台词用 <br> 分开，会拆成连续镜头"],
    },
};
/** 原文弹窗提交文案随素材类型切换，照搬影策 AddEpisodeModal 的真实文案：分镜=导入这一集，小说/剧本=添加并开始拆镜。 */
const chapterCommitLabel = (format: string): string => format === "storyboard" ? "导入这一集" : "添加并开始拆镜";
/** 取素材类型对应的真值；未知类型一律回落小说原文，不伪造。 */
export const formatTruthOf = (format: string) => SOURCE_FORMAT_LABEL[format] || SOURCE_FORMAT_LABEL.novel;
/**
 * 本地运镜词表：高频常用子集，
 * 只做下拉建议，不强改 shot.camera 里已有的自由文本（自由值会作为额外 option 保留）。
 * 选词原则：基础运动 + 高频叙事语法 + 常用视角，避免词表过长导致难以选择。
 */
const CAMERAS = [
    // 基础运动（camera-moves basic）
    "固定", "推", "拉", "横摇", "竖摇", "横移", "升降", "环绕", "跟随",
    // 高频经典（classic / fast）
    "急推", "甩摇", "荷兰角", "手持", "变焦推", "变焦拉", "眩晕变焦", "急拉变焦", "快速横移",
    // 叙事语法（film_grammar / practical）
    "拉开揭示", "缓慢逼近", "反打", "过肩", "越肩窥视", "主观行进", "主观环视", "深焦", "微距特写", "低角度英雄",
    "定场拉远", "反应镜头", "视线匹配", "插入细节", "上摇揭示", "升起揭示", "背跟", "前导", "侧移跟拍",
];

/** 成片播放器画幅：设置页 videoAspectRatio 真值（16:9/9:16 走 Tailwind，其余比例用 inline aspect-ratio，缺省 16:9）。 */
function finalAspectOf(ratio: unknown): { className: string; style?: CSSProperties } {
    const r = typeof ratio === "string" ? ratio.trim() : "";
    if (r === "9:16") return { className: "aspect-[9/16]" };
    if (r === "16:9" || !r) return { className: "aspect-video" };
    const m = /^([1-9]\d*):([1-9]\d*)$/.exec(r);
    return m ? { className: "", style: { aspectRatio: `${m[1]} / ${m[2]}` } } : { className: "aspect-video" };
}

/**
 * 影策制作台「详情区」原生复刻（对照 tmp/oac/scrape/detail-*.png + y-detailhead.png）。
 * 三个 tab 的内容是影策独有的原生面板：
 * - 剧本：本集梗概卡 + 开场钩子/结尾悬念 + 分镜规则 + 失败提示/重新改编 + 右侧原文对照
 * - 分镜：剧情段→镜头表，点镜头联动右侧原文；段提示词 + @引用资产
 * - 成片：播放器 + 集信息 + 合成成品/下载/导出剪映
 * 分集节拍来自分集草稿；分镜与 Clip 来自导演源稿。
 */

type Source = Record<string, any>;
type Row = Record<string, any>;

const rows = (v: unknown): Row[] => Array.isArray(v) ? v.filter((x): x is Row => Boolean(x) && typeof x === "object" && !Array.isArray(x)) : [];

/** 参考图角色分类（对齐影策 @引用三色：角色蓝/环境绿/道具黄，规则同 canvas-agent inferReferenceRole）。 */
function referenceKindOf(text: string): "character" | "scene" | "prop" | "other" {
    const t = text.toLowerCase();
    if (/人物|角色|定妆|形象|identity|portrait|character/.test(t)) return "character";
    if (/场景|环境|scene|room|interior|exterior/.test(t)) return "scene";
    if (/道具|prop|ticket|phone/.test(t)) return "prop";
    return "other";
}
const REF_KIND_LABEL: Record<ReturnType<typeof referenceKindOf>, string> = {
    character: "角色",
    scene: "场景",
    prop: "道具",
    other: "参考",
};
/** 影策引用 chip 文案：`角色1 / 场景2 / 道具3`（种类取 referenceKindOf 真值，编号取 ordinal）；种类不明时用原始 label。 */
export function refChipLabel(t: { roleKind?: string; ordinal?: number; label?: string }) {
    const kind = t.roleKind as ReturnType<typeof referenceKindOf> | undefined;
    if (kind && kind !== "other" && t.ordinal) return `${REF_KIND_LABEL[kind]}${t.ordinal}`;
    return String(t.label || "");
}
const REF_KIND_STYLE: Record<ReturnType<typeof referenceKindOf>, string> = {
    character: "border-sky-400 bg-sky-500/10 text-sky-300",
    scene: "border-emerald-400 bg-emerald-500/10 text-emerald-300",
    prop: "border-amber-400 bg-amber-500/10 text-amber-300",
    other: "border-border bg-muted/40 text-muted-foreground",
};

/** 富提示词编辑器用的彩色 token 样式（原型同 REF_KIND_STYLE，描边+浅底+彩色文字）。 */
const PROMPT_TOKEN_STYLE: Record<string, string> = {
    character: "border-sky-400/60 bg-sky-500/10 text-sky-300",
    scene: "border-emerald-400/60 bg-emerald-500/10 text-emerald-300",
    prop: "border-amber-400/60 bg-amber-500/10 text-amber-300",
    other: "border-border bg-muted/40 text-muted-foreground",
};

/** innerHTML 片段用的转义（正文 pill 只能拼字符串：contentEditable 里不能放 React 节点）。 */
const escapeHtmlText = (v: unknown): string => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeHtmlAttr = (v: unknown): string => escapeHtmlText(v).replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** 引用缩略图：有真实 url 用圆图；没有就用资产名首字占位，不伪造图片。 */
function RefThumb({ url, name, size = 20 }: { url?: unknown; name?: unknown; size?: number }) {
    const src = str(url).trim();
    const style = { width: size, height: size };
    if (src) return <img src={src} alt="" className="shrink-0 rounded-full object-cover" style={style} />;
    return (
        <span className="inline-grid shrink-0 place-items-center rounded-full bg-foreground/10 text-[10px] font-semibold" style={style}>
            {(str(name).trim() || "图").slice(0, 1)}
        </span>
    );
}
/** 与 RefThumb 同口径的 innerHTML 版本（正文 pill 用）。 */
function refThumbHtml(url: unknown, name: unknown, size = 20): string {
    const src = str(url).trim();
    const style = `width:${size}px;height:${size}px`;
    if (src) return `<img src="${escapeHtmlAttr(src)}" alt="" class="shrink-0 rounded-full object-cover" style="${style}" />`;
    return `<span class="inline-grid shrink-0 place-items-center rounded-full bg-foreground/10 text-[10px] font-semibold" style="${style}">${escapeHtmlText((str(name).trim() || "图").slice(0, 1))}</span>`;
}

/**
 * 引用 chip 文案的口径见 studio-reference-ordinals：视频/音频不占 `<Picture N>` 编号。
 */
const MEDIA_LABEL: Record<ReferenceMediaType, string> = { image: "参考图", video: "视频", audio: "音频" };

/** 视频和音频不送进 img 解码。只有用户点开引用条时才挂载真正的播放器。 */
function ReferenceMediaIcon({ media }: { media: "audio" | "video" }) {
    const Icon = media === "audio" ? Volume2 : Film;
    return <span className="grid size-full place-items-center text-muted-foreground" aria-label={MEDIA_LABEL[media]}><Icon className="size-4" /></span>;
}

/** 引用的参考图短文案：有资产真名才带名字，没有就只写编号（不编名）；非图片引用不显示 Picture 编号。 */
const refCaptionOf = (t: { n: number; name?: unknown; media?: string }): string => {
    const name = str(t.name).trim();
    const label = MEDIA_LABEL[(str(t.media) || "image") as "image" | "video" | "audio"] || "参考图";
    if (!t.n || t.n <= 0) return name ? `${label} · ${name}` : label;
    return name ? `${label} ${t.n} · ${name}` : `${label} ${t.n}`;
};

/**
 * 正文内联引用 pill（对齐影策 canvas-resource-inline-mention）：
 * `(@` + 20px 圆缩略图 + `参考图 N · 名称` + 类型小标。仍是 contenteditable=false 的叶子节点，
 * 序列化（editableText）还原成 `<Picture N>`，存回画布/字数口径不变。
 * `stale`：正文写了 `<Picture N>` 但本段已经没有第 N 张图（参考被移除/换编号），灰显并说明原因。
 */
function pictureTokenHtml(t: { n: number; kind?: string; url?: unknown; name?: unknown; media?: string; stale?: boolean }): string {
    const kind = str(t.kind) || "other";
    const caption = t.stale ? `参考图 ${t.n} · 本段已无此图` : refCaptionOf(t);
    const kindLabel = t.stale ? "失效" : (REF_KIND_LABEL[kind as ReturnType<typeof referenceKindOf>] || "参考");
    const title = t.stale
        ? `提示词里的 Picture ${t.n} 在本段参考里已不存在（参考图被移除或编号变了）；保存前请重写这一处`
        : caption;
    return `<span contenteditable="false" data-picture-token="${t.n}"${t.stale ? ' data-picture-stale="true"' : ""} title="${escapeHtmlAttr(title)}" class="mx-0.5 inline-flex items-center gap-1 rounded-full border px-1 py-[1px] align-middle text-[11px] leading-none ${PROMPT_TOKEN_STYLE[kind] || PROMPT_TOKEN_STYLE.other}">${t.stale ? "" : `<span class="opacity-75">(@</span>${refThumbHtml(t.url, t.name, 20)}`}<span class="font-medium">${escapeHtmlText(caption)}</span><span class="rounded-sm border border-current/40 px-1 text-[10px] opacity-80">${escapeHtmlText(kindLabel)}</span>${t.stale ? "" : '<span class="opacity-75">)</span>'}</span>`;
}

function tokenizedPromptHtml(text: string, tokens: Array<{ n: number; kind: string; url?: string; name?: string; media?: string }>): string {
    return escapeHtmlText(text).replace(/&lt;Picture\s+(\d+)&gt;/g, (_all, raw: string) => {
        const n = Number(raw);
        const t = tokens.find((x) => n > 0 && x.n === n);
        return pictureTokenHtml({ n, kind: t?.kind, url: t?.url, name: t?.name, media: t?.media, stale: !t });
    });
}

/** contentEditable 的 innerHTML → 纯文本（保留换行，不丢 <Picture N> 原文）。 */
function editableText(el: HTMLElement): string {
    let out = "";
    const walk = (node: Node) => {
        if (node.nodeType === Node.TEXT_NODE) { out += node.textContent || ""; return; }
        // 引用 pill 只负责显示（缩略图+名称+类型），序列化必须还原成 <Picture N>，不许把富 HTML 存回画布。
        const tokenN = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement).getAttribute("data-picture-token") : null;
        if (tokenN) { out += `<Picture ${tokenN}>`; return; }
        if (node.nodeName === "BR") { out += "\n"; return; }
        const isBlock = node.nodeName === "DIV" || node.nodeName === "P";
        if (isBlock && out && !out.endsWith("\n")) out += "\n";
        node.childNodes.forEach(walk);
        if (isBlock && !out.endsWith("\n")) out += "\n";
    };
    el.childNodes.forEach(walk);
    return out.replace(/\n+$/, "");
}

/**
 * 影策「完整视频提示词」富编辑器（对齐 segment-dialog.tsx SegmentPrompt）：
 * 标题/说明在卡片头，编辑器内依次是资产类型图例 → 提交口径 + 查看原文 → 引用条 → 正文。
 * 引用条每个参考图一个 chip（20px 圆缩略图 + 类型 + 参考图 N · 名称），单击在光标处插入引用，双击看原图；
 * 存回的仍是含 <Picture N> 的原文，不引入富文本协议。
 */
function RichPromptEditor({ value, onChange, tokens, onEscape, placeholder, originalText, enabled = true }: {
    value: string;
    onChange: (next: string) => void;
    tokens: Array<{ n: number; kind: string; url?: string; name?: string; media?: string }>;
    onEscape?: () => void;
    placeholder?: string;
    originalText?: string;
    enabled?: boolean;
}) {
    const ref = useRef<HTMLDivElement | null>(null);
    const lastValue = useRef<string | null>(null);
    const caret = useRef<Range | null>(null);
    // 单击 chip 插入引用，240ms 内的第二击按双击处理（预览原图），因此插入要等一个短窗。
    const insertTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [preview, setPreview] = useState<{ url: string; caption: string; media?: string } | null>(null);

    // 外部改写（重新撰写 / 恢复模型版本）才重绘；用户打字时不重绘，避免光标跳动。
    useEffect(() => {
        const el = ref.current;
        if (!el) return;
        if (value === lastValue.current) return;
        lastValue.current = value;
        el.innerHTML = tokenizedPromptHtml(value, tokens);
    }, [value, tokens]);

    useEffect(() => () => { if (insertTimer.current) clearTimeout(insertTimer.current); }, []);

    const commit = () => {
        const el = ref.current;
        if (!el) return;
        const text = editableText(el);
        lastValue.current = text;
        onChange(text);
    };
    const rememberCaret = () => {
        const sel = window.getSelection();
        if (sel && sel.rangeCount && ref.current?.contains(sel.anchorNode)) caret.current = sel.getRangeAt(0).cloneRange();
    };
    /** 按引用原始地址预览，缩略图或占位不替代原始媒体。 */
    const openPreview = (t: { n: number; url?: string; name?: string; media?: string }) => {
        const url = str(t.url).trim();
        if (!url) return;
        setPreview({ url, caption: refCaptionOf(t), media: t.media });
    };
    const insertToken = (n: number) => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        const sel = window.getSelection();
        const range = caret.current && el.contains(caret.current.startContainer) ? caret.current : null;
        if (range) { sel?.removeAllRanges(); sel?.addRange(range); }
        else {
            const r = document.createRange();
            r.selectNodeContents(el);
            r.collapse(false);
            sel?.removeAllRanges();
            sel?.addRange(r);
        }
        const t = tokens.find((x) => n > 0 && x.n === n);
        const holder = document.createElement("div");
        holder.innerHTML = pictureTokenHtml({ n, kind: t?.kind, url: t?.url, name: t?.name, media: t?.media });
        const span = holder.firstElementChild;
        const r = sel?.getRangeAt(0);
        if (span && r) {
            r.deleteContents();
            r.insertNode(span);
            r.setStartAfter(span);
            r.collapse(true);
            sel?.removeAllRanges();
            sel?.addRange(r);
        }
        commit();
    };
    const activateChip = (t: { n: number; url?: string; name?: string; media?: string }) => {
        // 视频/音频不占 <Picture N>：单击预览，避免插出 <Picture 0>。
        if (!t.n || t.n <= 0) { openPreview(t); return; }
        if (insertTimer.current) {
            clearTimeout(insertTimer.current);
            insertTimer.current = null;
            openPreview(t);
            return;
        }
        insertTimer.current = setTimeout(() => { insertTimer.current = null; insertToken(t.n); }, 240);
    };

    return (
        <div className="rounded-[8px] border border-border bg-background" data-studio-seg-prompt-rich>
            {/* 第二行：资产类型图例（影策 drama-asset-legend 是类型图例，不是筛选 tab）+ 正文可直接修改。 */}
            <div className="flex flex-wrap items-center gap-2 border-b border-border px-2 py-1.5">
                {(["角色", "环境", "道具", "素材"] as const).map((g) => {
                    const kind = g === "角色" ? "character" : g === "环境" ? "scene" : g === "道具" ? "prop" : "other";
                    return (
                        <span key={g} data-studio-prompt-group={g}
                            className={cn("inline-flex h-[18px] items-center rounded-[4px] border px-1 text-[11px]", PROMPT_TOKEN_STYLE[kind])}>{g}</span>
                    );
                })}
                <span className="flex-1" />
                <span className="text-[11px] text-muted-foreground/80" data-studio-prompt-editable-hint>正文可直接修改</span>
            </div>
            {/* 第三行：提交口径说明 + 查看原文（本地不显示提交头，原文弹层保留）。 */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-2 py-1">
                <span className="text-[10px] text-muted-foreground">提交时附加，参考编号按模型收到的图片顺序对齐</span>
                <Popover trigger="click" placement="bottomRight"
                    content={<div className="max-h-64 max-w-[420px] overflow-y-auto whitespace-pre-wrap text-[12px] leading-relaxed" data-studio-prompt-original>{originalText?.trim() || "本段镜头没有原文回指"}</div>}>
                    <button type="button" className="h-6 rounded-md px-1.5 text-[11px] text-muted-foreground transition hover:text-foreground" data-studio-prompt-view-original>查看原文</button>
                </Popover>
            </div>
            {/* 引用条：一行（可横向滚动）chip，单击插引用，双击看原图。 */}
            <div className="thin-scrollbar flex flex-nowrap items-center gap-1.5 overflow-x-auto border-b border-border px-2 py-2" data-studio-ref-bar>
                {tokens.length ? tokens.map((t, index) => {
                    const kind = (t.kind || "other") as ReturnType<typeof referenceKindOf>;
                    const caption = refCaptionOf(t);
                    const playable = t.media === "video" || t.media === "audio";
                    return (
                        <button key={playable ? `${t.media}:${index}` : t.n} type="button" data-studio-prompt-token={t.n} data-studio-ref-chip={t.n}
                            onClick={() => activateChip(t)}
                            onDoubleClick={() => openPreview(t)}
                            title={str(t.url).trim() ? `${caption} · ${playable ? "点击预览" : "双击查看原图"}` : caption}
                            className={cn("inline-flex h-[26px] shrink-0 items-center gap-1.5 rounded-full border pl-[3px] pr-2 text-[12px] transition hover:opacity-85", PROMPT_TOKEN_STYLE[kind] || PROMPT_TOKEN_STYLE.other)}>
                            {t.media === "video" || t.media === "audio"
                                ? <span className="size-5 shrink-0"><ReferenceMediaIcon media={t.media} /></span>
                                : <RefThumb url={t.url} name={t.name} size={20} />}
                            <span className="font-semibold">{REF_KIND_LABEL[kind] || "参考"}</span>
                            <span className="opacity-80">{caption}</span>
                        </button>
                    );
                }) : <span className="text-[11px] text-muted-foreground">本段没有参考图，正文可先手写</span>}
            </div>
            <div
                ref={ref}
                contentEditable={enabled}
                suppressContentEditableWarning
                role="textbox"
                aria-multiline="true"
                data-studio-seg-prompt-input
                data-placeholder={placeholder}
                onInput={commit}
                onKeyUp={rememberCaret}
                onMouseUp={rememberCaret}
                onDoubleClick={(e) => {
                    const pill = (e.target as HTMLElement | null)?.closest?.("[data-picture-token]") as HTMLElement | null;
                    if (!pill) return;
                    const n = Number(pill.getAttribute("data-picture-token") || 0);
                    const t = tokens.find((x) => n > 0 && x.n === n);
                    if (t) openPreview(t);
                }}
                onKeyDown={(e) => {
                    if (e.key === "Escape" && onEscape) { e.stopPropagation(); e.preventDefault(); onEscape(); }
                }}
                style={{ fontSize: 14, lineHeight: 1.85, whiteSpace: "pre-wrap" }}
                className="min-h-[420px] min-w-0 [overflow-wrap:anywhere] px-[14px] py-3 outline-none empty:before:pointer-events-none empty:before:text-muted-foreground/70 empty:before:content-[attr(data-placeholder)]"
            />
            <Modal open={Boolean(preview)} destroyOnHidden onCancel={() => setPreview(null)} centered width={760} title={preview?.caption || "参考图原图"}
                footer={<button type="button" onClick={() => setPreview(null)} className="h-8 rounded-md bg-primary px-3 text-xs text-primary-foreground">关闭</button>}
                data-studio-ref-preview-modal>
                {preview?.media === "video" ? <video src={preview.url} aria-label={preview.caption} controls playsInline preload="metadata" className="max-h-[70vh] w-full rounded-lg" />
                    : preview?.media === "audio" ? <audio src={preview.url} aria-label={preview.caption} controls preload="metadata" className="w-full" />
                    : preview ? <img src={preview.url} alt={preview.caption} className="max-h-[70vh] w-full rounded-lg object-contain" /> : null}
            </Modal>
        </div>
    );
}
const str = (v: unknown): string => (typeof v === "string" || typeof v === "number") ? String(v) : "";

/** 参考图分类：优先用绑定自身 role（character_identity/scene/prop），label 只有 <Picture N> 时按它兜底。 */
function refBindingKind(binding: { role?: unknown; label?: unknown }): "character" | "scene" | "prop" | "other" {
    const role = str(binding?.role).toLowerCase();
    if (role.includes("character")) return "character";
    if (role === "scene" || role === "environment") return "scene";
    if (role === "prop") return "prop";
    return referenceKindOf(str(binding?.label));
}

/** 音色派生绑定（role=character_voice / mediaType=audio）不是一张参考图：不进参考卡分组，音色由角色卡内的音色行承载。 */
function isVoiceReferenceBinding(binding: { role?: unknown; mediaType?: unknown }): boolean {
    return str(binding?.mediaType).toLowerCase() === "audio" || str(binding?.role).toLowerCase().includes("voice");
}

/**
 * 参考图绑定的 name 在历史数据里可能是空的（只存了 `<Picture N>`）：用资产真名表兜底。
 * 绑定 id 可能带实例后缀（`asset-character-526xuk-f7f8ca75d0`），先整体匹配，再逐段去掉尾部片段匹配。
 */
function resolveAssetName(id: string, names: Readonly<Record<string, string>> | undefined): string {
    const key = str(id);
    if (!key || !names) return "";
    if (names[key]) return names[key];
    // 资产真名表的 id 与参考绑定 id 同源但前缀/后缀不同（`shared-image-asset-character-526xuk`
    // vs `asset-character-526xuk-f7f8ca75d0`）：按「类型-编号」签名匹配。
    const signature = (value: string) => {
        const hit = value.match(/(character|scene|prop)-([a-z0-9]+)/i);
        return hit ? `${hit[1].toLowerCase()}-${hit[2].toLowerCase()}` : "";
    };
    const wanted = signature(key);
    if (wanted) {
        const found = Object.keys(names).find((k) => signature(k) === wanted);
        if (found) return names[found];
    }
    const parts = key.split("-");
    for (let i = parts.length - 1; i >= 3; i -= 1) {
        const candidate = parts.slice(0, i).join("-");
        if (names[candidate]) return names[candidate];
    }
    const hit = Object.keys(names).find((k) => k && (key.startsWith(k) || k.startsWith(key)));
    return hit ? names[hit] : "";
}

/** 等待原因的短标签：取冒号或括号前的部分，完整原因放 detail（对齐影策 videoWaitLabel，segment-parts.tsx:17-20）。 */
export function videoWaitLabel(wait: string) {
    return wait.split(/[:：，,（(]/)[0] || wait;
}

/** 参考图标号真值：兼容 Picture N / 参考图N / 图N；取不到返回 0，不猜。 */
function referenceOrdinalOf(label: unknown): number {
    return Number(str(label).match(/(?:Picture|参考图|图)\s*(\d+)/i)?.[1] || 0) || 0;
}

/**
 * 未附图文案（对齐影策 SegmentInputs：ref.sent=false 时显示「未附图：<reason>」）：
 * 只展示后端 state.references 下发的真值；missingReason 缺失时只说「未附图」，不编造原因。
 */
export function referenceMissingLabel(ref: { sent?: unknown; missingReason?: unknown }): string | null {
    if (ref?.sent !== false) return null;
    const reason = str(ref.missingReason).trim();
    return reason ? `未附图：${reason}` : "未附图";
}

/** hover 类型段：角色/环境/道具（影策口径）；种类不明时整段省略，不用「参考」占位。 */
export function referenceHoverKindLabel(kind: unknown): string {
    const key = typeof kind === "string" ? kind : referenceKindOf(str(kind));
    return key === "character" ? "角色" : key === "scene" ? "环境" : key === "prop" ? "道具" : "";
}

/**
 * 参考图 hover 文案（对齐影策 `参考图2 · 角色 · 蛇妻`）：只写编号/类型/名称。
 * assetId/nodeId/storageKey 等内部来源与点击行为留在元素上，不进提示；
 * 名称是「<图N>」占位编号时视为无名；只有后端真值 sent=false 才追加一行未附图说明。
 */
export function referenceHoverText(t: { ordinal?: unknown; label?: unknown; name?: unknown; roleKind?: unknown; role?: unknown; sent?: unknown; missingReason?: unknown }): string {
    const ordinal = Number(t.ordinal) > 0 ? Number(t.ordinal) : referenceOrdinalOf(t.label);
    const kindKey = str(t.roleKind) || referenceKindOf(`${str(t.label)} ${str(t.role)} ${str(t.name)}`);
    const name = str(t.name).trim();
    const head = [ordinal > 0 ? `参考图 ${ordinal}` : "参考图", referenceHoverKindLabel(kindKey), /^<图\d+>$/.test(name) ? "" : name]
        .filter(Boolean).join(" · ");
    const missing = referenceMissingLabel(t);
    return missing ? `${head}\n${missing}` : head;
}

/**
 * 段卡片状态：后端派生真值 segment.state（promptStatus/promptError/waitReason/upstreamStage/
 * references/videoStatus/videoError/request）按影策 segmentState 的 6 态（failed/blocked/busy/stale/ready/idle）
 * 细分；画布 H3 段 status/errorDetails/inputOutdated 是本地真实字段，原有分支全部保留。
 * 任何字段缺失都只回落到本地真能证实的态，不编造等待原因、上游阶段或失败原因。
 */
export type SegmentCardTone = "idle" | "busy" | "failed" | "stale" | "ready" | "blocked" | "review";
export type SegmentCardState = { tone: SegmentCardTone; label: string; detail?: string };
/** 本地提示词撰写的逐段进度：影策服务端 promptStatus 未落地时由发起方就地维护，段卡与按钮共用这份真值。 */
export type PromptWritePhase = "queued" | "running";
/** 串行重写时排队段的真实原因；影策 videoWaitLabel 取冒号前一段作短标签。 */
export const PROMPT_WRITE_WAIT = "排队撰写中：等待前一段提示词撰写完成";
/** 画布 H3 段的真实占用态：段卡的忙碌遮罩、按钮与状态徽标必须共用同一份真值，不能各判各的。 */
const BUSY_VIDEO_STATUSES = new Set(["queued", "running", "loading", "awaiting_confirmation", "pending", "generating"]);
export function segmentCardState(input: {
    prompt: string;
    artStatus?: string;
    outputState?: StudioClipMedia["outputState"];
    outputReviewReason?: StudioClipMedia["outputReviewReason"];
    /** 画布 H3 段的 status（本地真值）；未传 stateVideoStatus 时用它判视频态。 */
    videoStatus?: string;
    inputOutdated?: boolean;
    hasVideo?: boolean;
    /** 画布 H3 节点级 errorDetails（本地真值），失败原因优先级最高。 */
    errorDetails?: string;
    // 以下来自 draft segment.state（后端派生真值，未落地时全部缺省）。
    promptStatus?: StudioSegmentState["promptStatus"];
    promptError?: string;
    waitReason?: string;
    upstreamStage?: string;
    references?: StudioSegmentState["references"];
    custom?: StudioSegmentState["custom"];
    videoReprocessable?: StudioSegmentState["videoReprocessable"];
    /** state.videoStatus：有真值时覆盖画布段 status，失败原因取 state.videoError（无则不编造）。 */
    stateVideoStatus?: StudioSegmentState["videoStatus"];
    /** Exact current video job/receipt, already matched to this Clip. */
    currentVideoExecution?: boolean;
    videoError?: StudioSegmentState["videoError"];
    request?: StudioSegmentState["request"];
}): SegmentCardState {
    const promptStatus = str(input.promptStatus).toLowerCase();
    const writing = promptStatus === "queued" || promptStatus === "running";
    const waitReason = str(input.waitReason).trim();
    const upstreamStage = str(input.upstreamStage).trim();
    const promptError = str(input.promptError).trim();
    // 视频阶段：后端 state 优先，画布 H3 段 status 兜底（兼容历史数据与未落地字段）。
    const stateVideoStatus = str(input.stateVideoStatus).toLowerCase();
    const videoStatus = (input.currentVideoExecution ? str(input.videoStatus).toLowerCase() : stateVideoStatus) || str(input.videoStatus).toLowerCase();
    // 失败原因：画布 errorDetails → state.videoError → 仅画布态可说明「详见生成日志」；state 失败无原因则不带 detail。
    const failureDetail = str(input.errorDetails).trim() || str(input.videoError).trim()
        || (stateVideoStatus ? "" : `画布 H3 段 status=${videoStatus}；未记录具体原因，详见生成日志。`);
    // request.firstFramePending 是后端真值：生成中但首帧还在等上一段，显示 blocked 而不是「生成视频中」。
    const firstFramePending = input.request?.firstFramePending === true;
    // The current video receipt outranks old content and prompt state, so
    // every action and badge reflects the task that can actually be stopped.
    if (input.currentVideoExecution && BUSY_VIDEO_STATUSES.has(videoStatus)) {
        if (videoStatus === "queued" && waitReason) return { tone: "blocked", label: videoWaitLabel(waitReason), detail: waitReason };
        if (videoStatus === "queued") return { tone: "busy", label: "排队提交中" };
        return { tone: "busy", label: "生成视频中" };
    }
    // 影策优先级 1：提示词撰写失败是提示词阶段终态，先于「无提示词」与视频态。
    if (promptStatus === "failed") return { tone: "failed", label: "提示词撰写失败", ...(promptError ? { detail: promptError } : {}) };
    // 影策优先级 2：视频失败（error/failed）；videoReprocessable 真值时成片已在库，重试只重做后处理。
    if (videoStatus === "error" || videoStatus === "failed") {
        return {
            tone: "failed",
            label: input.videoReprocessable ? "视频后处理失败" : "视频生成失败",
            ...(failureDetail ? { detail: failureDetail } : {}),
        };
    }
    // 影策优先级 3：撰写作业已排队但还没提交——显示真实等待原因，不冒充「撰写中」。
    // 必须先于下方视频忙碌分支：影策 segment-parts.tsx:29-30 在视频 queued/busy（:34-40）之前判撰写，
    // 段同时在撰写提示词又在排队/生成视频时以撰写态为准，否则徽标会冒充「生成视频中」盖住撰写进度。
    if (writing && waitReason) return { tone: "blocked", label: videoWaitLabel(waitReason), detail: waitReason };
    // 排队但无具体等待原因（后端 queued 刚落库时常见）：仍须说清是排队，不能冒充「撰写中」让用户以为模型已开跑。
    if (promptStatus === "queued") return { tone: "blocked", label: "排队撰写中" };
    // 影策优先级 4：撰写中；上游阶段是真值时直接展示阶段而非笼统文案。
    if (writing) return upstreamStage ? { tone: "busy", label: upstreamStage, detail: `上游进度：${upstreamStage}` } : { tone: "busy", label: "撰写提示词中" };
    // 影策优先级 2.5：画布段确有视频任务在跑时，视频态是唯一真值，必须压过 promptStatus=stale。
    // 否则「提示词已过期」徽标会和按钮/遮罩的「生成中」同时出现，用户看到互相矛盾的状态。
    if (BUSY_VIDEO_STATUSES.has(videoStatus)) {
        if (videoStatus === "queued" && waitReason) return { tone: "blocked", label: videoWaitLabel(waitReason), detail: waitReason };
        if (videoStatus === "queued") return { tone: "busy", label: "排队提交中" };
        if (firstFramePending) return { tone: "blocked", label: "等待上一段" };
        return upstreamStage ? { tone: "busy", label: upstreamStage, detail: `上游进度：${upstreamStage}` } : { tone: "busy", label: "生成视频中" };
    }
    // 影策优先级 5-6：待撰写 / 提示词已过期。custom（手写）为真时 stale 不显示过期，继续往下判。
    // promptStale 是后端按出处哈希判的真过期（无 artifact 时 promptStatus 也可能由它给出），
    // 此时必须显示过期；但 custom 手写段例外——且只有在有提示词正文时才算数，
    // 否则画布段只有 promptCustom 标记、正文为空时会被误判成「已就绪」盖住「待撰写」。
    if (promptStatus === "none") return { tone: "idle", label: "待撰写提示词" };
    if (promptStatus === "stale" && !(input.custom && str(input.prompt).trim())) return { tone: "stale", label: "提示词已过期" };
    // 本地 H3 段真实取消态（影策无对应字段，保留不回归）。
    if (videoStatus === "cancelled") return { tone: "idle", label: "视频生成已取消", detail: "画布 H3 段 status=cancelled，可重新发起生成。" };
    // 影策视频 stale：需重新生成（state.videoStatus 真值，不伪造输入变更原因）。
    if (videoStatus === "stale") return { tone: "stale", label: "视频需重新生成" };
    // inputOutdated 是 H3 段真实字段：提示词/参考图变更后当前视频为旧版（对齐影策 stale「视频需重新生成」）。
    if (input.inputOutdated) return { tone: "stale", label: "视频需重新生成（输入已更改）", detail: "本段提示词或参考图已变更，当前视频为旧版。" };
    if (input.outputState === "unverified") {
        const reason = input.outputReviewReason;
        const detailByReason: Record<NonNullable<typeof reason>, string> = {
            missing_timing: "当前分镜缺少可用时长。先到分镜检查这一段的镜头时长。",
            schedule_issue: "当前分镜时间未通过校验。先到分镜检查镜头切点和时长。",
            missing_prompt: "没有当前提示词可供比对。先查看本段保存的提示词。",
            missing_fingerprint: "这条视频没有留下生成时的输入记录，无法核对提示词、参考图和生成设置。",
            incomplete_status: "这条视频缺少成功完成的任务记录。可在本段视频版本中查看来源。",
            input_comparison_unavailable: "有生成记录，但无法确认其中的提示词、参考图和生成设置与当前一致。",
            selected_media_changed: "当前视频的归档版本或生成回执与上次确认不一致（旧记录可能未保存视频摘要）。请直接预览本段现行视频后重新确认。",
            evidence_out_of_sync: "当前画布与读到的核验版本不一致。刷新制作台可重新读取同一版本。",
        };
        return { tone: "review", label: "已选视频未核实", detail: (reason ? detailByReason[reason] : "暂未读到可用于核对的视频生成记录。") + " 视频仍可预览，暂不计入当前成片；从头播放到结尾即确认使用此视频；无需仅因此重生成。" };
    }
    if (input.outputState === "history_only") return { tone: "idle", label: "仅有历史视频" };
    if (input.outputState === "archive_missing") return { tone: "blocked", label: "已选视频归档缺失" };
    if (input.outputState === "outdated") return { tone: "stale", label: "已选视频输入已更改" };
    if (str(input.artStatus) === "stale" && !input.outputState) return { tone: "stale", label: "视频需重新生成" };
    if (input.outputState ? input.outputState === "current" : input.hasVideo || ["ready", "success", "succeeded"].includes(videoStatus)) return { tone: "ready", label: "视频已生成" };
    // 即使后端残留 ready 回执，没有已保存的正文也不能进入视频阶段。
    if (!str(input.prompt).trim()) return { tone: "idle", label: "待撰写提示词" };
    return { tone: "idle", label: "待生成视频" };
}

/** 参考图来源只取 artifact.references 里的真字段（assetId / nodeId / storageKey），不用名字猜来源。 */
export function referenceSourceLabel(ref: { assetId?: unknown; nodeId?: unknown; storageKey?: unknown }): string {
    if (str(ref.assetId)) return "项目资产设定";
    if (str(ref.nodeId)) return "画布设定节点";
    if (str(ref.storageKey)) return "制作稿编译参考";
    return "未绑定设定";
}

/** Without a registered model limit, offer only a local draft-length suggestion. */
export const LOCAL_PROMPT_SOFT_LIMIT_CHARS = 40_000;

/** 只认有限正数；undefined / NaN / 0 / 负数一律视为「无真值」，兼容字段未落地的中间态。 */
export function modelPromptMaxChars(capabilities: unknown): number | null {
    const value = (capabilities as { promptMaxChars?: unknown } | null | undefined)?.promptMaxChars;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

/** 影策段卡「上限 15s」：模型声明的单次视频时长上限（/settings/ai-config 已下发的能力真值，无声明则 null）。 */
export function modelMaxVideoSeconds(capabilities: unknown): number | null {
    const value = (capabilities as { maxVideoSeconds?: unknown } | null | undefined)?.maxVideoSeconds;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

/** 与影策同口径按 Unicode 码点计数；maxChars 为 null 时永不拦截。 */
export function isPromptOverModelLimit(text: string, maxChars: number | null): boolean {
    return maxChars !== null && Array.from(text || "").length > maxChars;
}

/** 按 Unicode 码点计提交正文长度（对齐影策 Array.from(...).length 与后端 RuneCount）。 */
export function promptCharStats(text: string, softLimit = LOCAL_PROMPT_SOFT_LIMIT_CHARS): { sentChars: number; overSoftLimit: boolean } {
    const sentChars = Array.from(text || "").length;
    return { sentChars, overSoftLimit: sentChars > softLimit };
}

/**
 * 影策 segment-dialog.tsx:573-586 referenceUsage 的本地对齐（纯前端、不写真值）。
 * 本地提示词用尖括号 <Picture N> 形式引用（富编辑器引用条/pill 序列化后的 token，回执也按此口径统计），
 * 本段可用编号来自 h3 artifact references[].label 派生的 thumbnails[].ordinal。
 * 返回正文引用到的编号，以及不属于本段参考图的非法编号（去重、按出现顺序）。
 */
export function pictureReferenceUsage(text: string, validOrdinals: readonly number[]): { used: Set<number>; unknown: number[] } {
    const valid = new Set(validOrdinals.map(n => Number(n)).filter(n => Number.isFinite(n) && n > 0));
    const used = new Set<number>();
    const unknown: number[] = [];
    for (const match of text.matchAll(/<Picture\s*(\d+)\s*>/gi)) {
        const n = Number(match[1]);
        used.add(n);
        if (!valid.has(n) && !unknown.includes(n)) unknown.push(n);
    }
    return { used, unknown };
}

/**
 * 段级音色真值视图。真值在画布 H3 Clip 的 metadata.segments[].h3CharacterGroups[]：
 * voiceEnabled + voice.url/voice.storageKey 会在 reference-contract.resolveCharacterGroupBindings
 * 里派生出一条 mediaType=audio 的引用，最终由 h3-runner 随本段视频请求发送（上限取自模型 maxAudios）。
 * 制作稿 draft 里没有这份字段，必须定向读画布 project；写回走 update_h3_segment。
 * 段级模式 audioReferenceMode('auto'|'custom') 与 autoVoiceGroupIds(按对白派生的组 ID 列表)
 * 是本段真值的一部分：auto 时 h3-runner 只发送派生组，custom 时只发送 voiceEnabled 组。
 */

type SegmentVoiceView = {
    groupId: string; name: string; enabled: boolean; hasVoice: boolean;
    voiceName: string; storageKey: string; url: string;
    /** 段级音色覆写：本组当前指定的声音样本 storageKey（空表示沿用本体自动音色）。 */
    overrideStorageKey: string; overrideName: string;
};
type SegmentVoiceTruth = {
    canvasId: string; nodeId: string; canvasSegmentId: string; revision: number;
    voices: SegmentVoiceView[]; audioLimit: number; videoModel: string;
    audioReferenceMode: "auto" | "custom"; autoVoiceGroupIds: string[];
    notes: VoiceReferenceNoteView[];
};

/** Pure selection from the same confirmed canvas and production that drive the storyboard. */
function panelSegmentSnapshot(ep: StudioEpisode, segmentId: string, project: Row, draft?: Record<string, unknown>) {
    if (!ep.canvasId) throw new Error("本集画布尚未就绪，请先在画布中打开本集");
    const nodes = (Array.isArray(project.nodes) ? project.nodes : []) as Row[];
    const target = requireStudioLiveClip(studioLiveClipIndex(nodes, ep.id, draft), segmentId);
    return {
        canvasId: ep.canvasId, nodeId: target.nodeId, canvasSegmentId: target.segmentId,
        revision: Number(project.revision || 0), nodes, node: target.node as Row, seg: target.clip as Row, project,
    };
}

/** Before a write, keep reading its latest canvas/revision from the backend. */
async function loadPanelSegment(ep: StudioEpisode, segmentId: string) {
    if (!ep.canvasId) throw new Error("本集画布尚未就绪，请先在画布中打开本集");
    const [project, episode] = await Promise.all([
        fetchBackendProject(ep.canvasId),
        fetchEpisodeProduction(ep.id),
    ]);
    return panelSegmentSnapshot(ep, segmentId, (project.project || project) as Row, episode.production?.draft as Record<string, unknown> | undefined);
}

function projectSegmentVoiceTruth(target: ReturnType<typeof panelSegmentSnapshot>): SegmentVoiceTruth {
    const { canvasId, nodeId, canvasSegmentId, revision, node, seg } = target;
    const groups = (seg?.h3CharacterGroups || {}) as Record<string, Row>;
    const overrides = (seg?.voiceOverrides || {}) as Record<string, unknown>;
    const voices: SegmentVoiceView[] = Object.entries(groups).map(([groupId, g]) => {
        const v = (g?.voice || {}) as Row;
        const ovRaw = overrides[groupId];
        const ov = (ovRaw && typeof ovRaw === "object" ? ovRaw : {}) as Row;
        return {
            groupId,
            name: str(g?.characterName || groupId),
            enabled: g?.voiceEnabled === true,
            // reference-contract.resolveCharacterGroupBindings 只在 voice.url 非空时派生 audio 绑定，
            // 这里的 hasVoice 必须与那个真实条件一致，不能把「有 storageKey 但无 url」误报成会随请求发送。
            hasVoice: Boolean(str(v.url)),
            voiceName: str(v.name),
            storageKey: str(v.storageKey),
            url: str(v.url),
            overrideStorageKey: typeof ovRaw === "string" ? ovRaw : str(ov.storageKey),
            overrideName: str(ov.name),
        };
    });
    const rawMode = str(seg?.taskMode || seg?.mode || "ref2va");
    const mode = ["t2v", "i2v", "fl2v"].includes(rawMode) ? rawMode : "ref2va";
    const autoVoiceGroupIds = (Array.isArray(seg?.autoVoiceGroupIds) ? seg.autoVoiceGroupIds : []).map(str).filter(Boolean);
    // 当前段实际选用的视频模型：段级 → 节点 → 制作设置默认 → H3 默认。
    // 上限按该模型的 maxAudios 真实能力读取（影策 profile.MaxAudios），非 ref2va 模式 0。
    const config = useConfigStore.getState().config;
    const videoModel = str(seg?.selectedVideoModel) || str((node?.metadata as Row | undefined)?.selectedVideoModel)
        || str(config.videoModel) || DEFAULT_SEGMENT_VIDEO_MODEL;
    const audioLimit = segmentAudioLimitOf(config, videoModel, mode);
    // 段级 Note 随段详情从画布 H3 段 voiceReferenceNotes 读出（不只在生成日志 warnings 里）。
    const notes = projectVoiceReferenceNotes(seg?.voiceReferenceNotes);
    return {
        canvasId, nodeId, canvasSegmentId, revision, voices,
        audioLimit, videoModel,
        audioReferenceMode: seg?.audioReferenceMode === "custom" ? "custom" : "auto",
        autoVoiceGroupIds, notes,
    };
}

/**
 * 写回段级音色真值：整张 h3CharacterGroups 映射一起发送，绕过深合并歧义。
 * buildPatch 可同时改 audioReferenceMode 与逐组 voiceEnabled，保证模式与开关一次原子落盘。
 */
async function applySegmentVoicePatch(ep: StudioEpisode, targetId: string, truth: SegmentVoiceTruth, buildPatch: (groups: Record<string, Row>) => Record<string, unknown>): Promise<void> {
    const current = await loadPanelSegment(ep, targetId);
    if (current.canvasId !== truth.canvasId || current.nodeId !== truth.nodeId || current.canvasSegmentId !== truth.canvasSegmentId) {
        throw new Error("段数据已变化，请刷新后重试");
    }
    const { seg } = current;
    const groups = { ...((seg.h3CharacterGroups || {}) as Record<string, Row>) };
    const patch = buildPatch(groups);
    await applyBackendCanvasOperations(truth.canvasId, [{
        type: "update_h3_segment", nodeId: truth.nodeId, segmentId: truth.canvasSegmentId,
        patch: { ...patch, h3CharacterGroups: groups },
    }], current.revision);
}

/** 段 → 画布 H3 Clip 目标解析（参考图策略 / 视频重跑共用；generation_logs.segmentId 用画布 Clip id）。 */
async function resolveSegmentCanvasTargetForPanel(ep: StudioEpisode, segmentId: string) {
    const { canvasId, nodeId, canvasSegmentId, revision, seg, nodes } = await loadPanelSegment(ep, segmentId);
    if (!seg) throw new Error("段数据已变化，请刷新后重试");
    return { canvasId, nodeId, canvasSegmentId, revision, seg, nodes };
}

/**
 * 批量解析段 → 画布 H3 Clip 目标：画布与制作稿各只取一次。
 *
 * 逐段调用上面的单段解析会为每段各拉一张整画布（本集 99 节点 / 500KB+）和一份制作稿，
 * 23 段要发 46 次重请求，进度就卡在「提交中 1/23」。这里一次建索引，只有索引里真没有的段
 * 才回退单段解析，正常路径的请求数从 2N 降到 2。
 */
async function resolveSegmentCanvasTargetsForPanel(ep: StudioEpisode, segmentIds: string[], signal?: AbortSignal) {
    if (!ep?.canvasId) throw new Error("本集画布尚未就绪，请先在画布中打开本集");
    const [projectRes, prodRes] = await Promise.all([
        fetchBackendProject(ep.canvasId, false, signal),
        fetchEpisodeProduction(ep.id as never, signal),
    ]);
    const project = ((projectRes as any).project || projectRes) as Row;
    const draft = ((prodRes?.production?.draft || {}) as Record<string, unknown>);
    const { byTarget } = studioLiveClipIndex(project.nodes, ep.id, draft);
    const resolved = new Map<string, { nodeId: string; segmentId: string }>();
    for (const id of segmentIds) {
        const hit = byTarget.get(id);
        if (hit) resolved.set(id, { nodeId: hit.nodeId, segmentId: hit.segmentId });
    }
    return { targets: resolved, canvasRevision: Number(project.revision || 0) };
}

/** 段级参考图真值：画布 H3 Clip 的 referenceBindings（稳定 id / 顺序 / enabled）+ 制作稿 referenceOverrides。 */
export type SegmentReferenceView = {
    id: string; label: string; role: string; storageKey: string; url: string; ordinal: number; enabled: boolean;
    /** 媒体类型：audio 是角色音色派生的音频绑定，不是一张参考图卡。 */
    mediaType: string;
    /** 角色组 id：与 h3CharacterGroups 的 key 同源，用来把参考卡和音色组对上。 */
    groupId: string;
    /** 绑定自带的名字（多数历史绑定只有 <Picture N>，真名要靠资产名表/本段 thumbnails 兜底）。 */
    name: string;
    /** 制作稿主体 id：段级换造型写 set_segment_subject_look 时用它定位 subject_registry 行。 */
    subjectId: string;
    /** 当前生效的造型绑定 id（制作稿 pictureBinding）；老绑定没有时为空。 */
    pictureBindingId: string;
    lookBaseline?: ReturnType<typeof observedSegmentLook>;
    /** 来源角色节点：造型候选（characterImages）从这个节点读，与造型页同源。 */
    sourceNodeId: string;
};
/** 段级换造型的候选：角色节点 characterImages 里真实归档的造型图。 */
export type SegmentLookOption = { storageKey: string; name: string };
/** 可替换到的角色及其造型（段级换角色/换造型二合一用）。 */
export type SegmentCharacterOption = { subjectId: string; nodeId: string; name: string; looks: SegmentLookOption[] };
export type SegmentReferenceTruth = StudioReferenceEditBase & {
    bindings: SegmentReferenceView[]; mode: "auto" | "manual"; disabled: string[];
    /** 按来源角色节点归并的造型候选（无 characterImages 的节点不出现）。 */
    looksByNode: Record<string, SegmentLookOption[]>;
    /** 本项目全部可替换角色（有造型目录且能对上制作稿主体）。 */
    characters: SegmentCharacterOption[];
};
async function projectSegmentReferenceTruth(
    target: ReturnType<typeof panelSegmentSnapshot>, segmentId: string, production: EpisodeProduction | undefined,
    readSharedCanvas: (id: string) => Promise<Row | null>,
): Promise<SegmentReferenceTruth> {
    if (!target.seg || !production) throw new Error("段数据已变化，请刷新后重试");
    const subjectRegistry = sourceOf(production)?.subject_registry;
    // The editor and the board share the same confirmed project, order and group expansion.
    const raw: Row[] = studioClipReferences(target.project, target.seg).referenceBindings;
    const bindings: SegmentReferenceView[] = raw.map((b, i) => ({
        id: str(b.id),
        label: str(b.label || b.name || `参考 ${i + 1}`),
        role: str(b.role),
        storageKey: str(b.storageKey),
        url: str(b.storageKey) ? backendMediaUrl(str(b.storageKey)) : str(b.url),
        ordinal: b.enabled === false || referenceMediaTypeOf(b) !== "image" ? 0 : Number(b.ordinal) || 0,
        enabled: b.enabled !== false,
        mediaType: str(b.mediaType),
        groupId: str(b.groupId),
        name: str(b.name),
        subjectId: str(b.subjectId),
        pictureBindingId: str(b.pictureBindingId || b.outfitId),
        sourceNodeId: str(b.sourceNodeId || b.nodeId),
    }));
    // 老投影（源稿直投时代）的绑定没有 subjectId/sourceNodeId：按「绑定 storageKey 属于哪个角色节点」
    // 与制作稿 subject_registry 的 sourceNode / entityRef 反推身份，让段级换造型入口立刻可用，不必等一次重投影。
    const subjectByNode = new Map<string, string>();
    const subjectByEntity = new Map<string, string>();
    for (const subject of (Array.isArray(subjectRegistry) ? subjectRegistry : []) as Row[]) {
        const subjectId = str(subject.id);
        const entityId = str((subject.entityRef as Row | undefined)?.id);
        if (entityId && subjectId && !subjectByEntity.has(entityId)) subjectByEntity.set(entityId, subjectId);
        for (const pictureBinding of (Array.isArray(subject.pictureBindings) ? subject.pictureBindings : []) as Row[]) {
            const nodeId = str((pictureBinding.sourceNode as Row | undefined)?.nodeId);
            if (nodeId && subjectId && !subjectByNode.has(nodeId)) subjectByNode.set(nodeId, subjectId);
        }
    }
    const entityIdOfNode = (node: Row) => str(((node.metadata as Row | undefined)?.productionEntity as Row | undefined)?.entityId);
    const subjectIdOfNode = (node: Row) => subjectByNode.get(str(node.id)) || subjectByEntity.get(entityIdOfNode(node)) || "";
    const knownSubjectIds = new Set(((Array.isArray(subjectRegistry) ? subjectRegistry : []) as Row[]).map(subject => str(subject.id)).filter(Boolean));
    const characterNodes = target.nodes.filter(n => str(n.type) === "character");
    for (const binding of bindings) {
        if (binding.sourceNodeId) continue;
        const node = characterNodes.find(n => ((Array.isArray(n.metadata?.characterImages) ? n.metadata.characterImages : []) as Row[])
            .some(image => str(image.storageKey) === binding.storageKey));
        if (node) binding.sourceNodeId = str(node.id);
    }
    for (const binding of bindings) {
        // 历史投影的 binding.subjectId 可能是「制作实体节点 ID」而不是 subject_registry 的 subjectId
        // （clip-inputs 里对 legacy character-group 引用有明确注释）。这种值直接发给 op 会报
        // SEGMENT_LOOK_SUBJECT_UNKNOWN，必须按节点/实体反查回真正的 subjectId。
        if (binding.subjectId && knownSubjectIds.has(binding.subjectId)) continue;
        const node = characterNodes.find(n => str(n.id) === binding.sourceNodeId)
            || characterNodes.find(n => str(n.id) === binding.subjectId);
        binding.subjectId = node ? subjectIdOfNode(node) : "";
    }
    for (const binding of bindings) binding.lookBaseline = observedSegmentLook(target.seg.productionClipProjection, binding.subjectId);
    // 段级换造型候选：从来源角色节点的 characterImages 读（与造型页同一份真值），不造造型表。
    // 共享资产在本集是 writeThrough 投影节点、没有本地目录：按 sharedAssetReference 回读共享画布节点。
    const looksByNode: Record<string, SegmentLookOption[]> = {};
    const sharedProjects = new Map<string, Row | null>();
    const looksOfNode = async (node: Row): Promise<SegmentLookOption[]> => {
        let images = (Array.isArray(node.metadata?.characterImages) ? node.metadata.characterImages : []) as Row[];
        if (!images.length) {
            const shared = (node.metadata?.sharedAssetReference || node.metadata?.sharedAssetOrigin) as Row | undefined;
            const projectId = str(shared?.sourceProjectId), sourceNodeId = str(shared?.sourceNodeId);
            if (projectId && sourceNodeId) {
                if (!sharedProjects.has(projectId)) {
                    try {
                        sharedProjects.set(projectId, await readSharedCanvas(projectId));
                    } catch { sharedProjects.set(projectId, null); }
                }
                const sharedProject = sharedProjects.get(projectId);
                const sharedNode = ((Array.isArray(sharedProject?.nodes) ? sharedProject.nodes : []) as Row[]).find(n => str(n.id) === sourceNodeId);
                images = (Array.isArray(sharedNode?.metadata?.characterImages) ? sharedNode.metadata.characterImages : []) as Row[];
            }
        }
        return images
            .map((image, index) => ({ storageKey: str(image.storageKey), name: str(image.outfit || image.name) || `造型 ${index + 1}` }))
            .filter(option => option.storageKey);
    };
    for (const node of characterNodes) looksByNode[str(node.id)] = await looksOfNode(node);
    // 本项目可替换角色：只列能对上制作稿主体、且真有造型目录的角色节点（换角色/换造型二合一用）。
    const characters: SegmentCharacterOption[] = [];
    for (const node of characterNodes) {
        const subjectId = subjectIdOfNode(node);
        const looks = looksByNode[str(node.id)] || [];
        if (!subjectId || !looks.length) continue;
        characters.push({ subjectId, nodeId: str(node.id), name: str(node.title || node.metadata?.characterName) || str(node.id), looks });
    }
    // Read-only group slots still occupy positions. Omitting them from a scene
    // swap or toggle would move every live outfit to the end of the Clip.
    const order = bindings.map(b => b.id).filter(Boolean);
    // The source owns the policy; only show changes once actually projected into H3.
    const sourceSegment = rows(sourceOf(production)?.segments).find(s => str(s.id) === segmentId);
    const policy = sourceSegment?.referenceOverrides;
    const mode = policy?.mode === "manual" ? "manual" : "auto";
    return {
        canvasId: target.canvasId, nodeId: target.nodeId, canvasSegmentId: target.canvasSegmentId,
        revision: target.revision, productionRevision: production.revision, targetId: segmentId,
        stored: rows(target.seg.referenceBindings), policy: policy ?? {},
        referenceBaseline: sourceSegment ? clipReferencePolicyBaseline(target.seg, sourceSegment) : undefined,
        bindings, mode, order, disabled: studioDisabledReferenceIds(policy, bindings), looksByNode, characters,
    };
}

/** 参考图管理弹窗里的一条候选（全部来自真实素材 / 画布节点，storageKey 为空的条目不可加入）。 */
type ManageImageItem = { key: string; storageKey: string; url: string; label: string; kind?: string };
/** 影策 ASSET_KINDS 的中文标签：参考图管理里给候选卡片打类型角标。 */
const REF_MANAGE_KIND_LABEL: Record<string, string> = { character: "人物", scene: "场景", prop: "道具", image: "图片" };

/** Display the input panels together, without pretending the first panel is the generated sheet. */
function SubmissionSheet({ sheet }: { sheet: { columns: number; urls: string[] } }) {
    return <span className="grid size-full overflow-hidden" style={{ gridTemplateColumns: `repeat(${sheet.columns}, minmax(0, 1fr))`, gridAutoRows: "1fr" }}
        role="img" aria-label="合成分镜图" data-studio-submission-sheet>
        {sheet.urls.map((url, i) => url ? <img key={i} src={url} className="size-full min-h-0 object-contain" alt="" /> : <span key={i} />)}
    </span>;
}

/** Only the server can resolve scene content identity, effective model options and submitted numbering. */
export function buildSegmentSubmissionHeader(refs: StudioSubmissionImage[]): string {
    const lines = refs.map(ref => {
        const label = ref.label || `参考 ${ref.ordinal}`;
        return `Picture ${ref.ordinal}: ${label} · ${ref.storageKey || "暂无归档键"}`;
    });
    return lines.length ? `【本段参考图 · 按提交顺序】\n${lines.join("\n")}` : "";
}

// A confirmed single-shot deletion must not delete shots added while the dialog was open.
async function deleteStudioSingleShotClip(ep: StudioEpisode, clipId: string, shotId: string) {
    const { production } = await fetchEpisodeProduction(ep.id);
    const segment = rows(sourceOf(production).segments).find(item => str(item.id) === clipId);
    if (!segment || !Array.isArray(segment.shot_ids) || segment.shot_ids.length !== 1 || str(segment.shot_ids[0]) !== shotId) {
        throw new Error("该段分镜已变化，请刷新并确认后再删除");
    }
    const canvasRevision = ep.canvasId ? Number((await fetchBackendProject(ep.canvasId, true)).project?.revision ?? NaN) : 0;
    if (!Number.isSafeInteger(canvasRevision) || canvasRevision < 0) throw new Error("无法核对画布版本，请刷新后重试");
    await editEpisodeProduction(ep.id, production.revision, [
        { type: "delete_director_clip", segmentId: clipId, expectedCanvasRevision: canvasRevision, confirmed: true },
    ]);
}

function singleShotClipByShot(source: Source) {
    const owners = new Map<string, Array<{ id: string; count: number }>>();
    for (const segment of rows(source.segments)) {
        if (!Array.isArray(segment.shot_ids)) continue;
        for (const shotId of new Set(segment.shot_ids.map(str) as string[])) {
            const membership = owners.get(shotId) ?? [];
            membership.push({ id: str(segment.id), count: segment.shot_ids.length });
            owners.set(shotId, membership);
        }
    }
    return new Map([...owners].flatMap(([shotId, membership]) =>
        membership.length === 1 && membership[0].id && membership[0].count === 1 ? [[shotId, membership[0].id] as const] : []));
}

function confirmDeleteStudioSingleShotClip(
    modal: ReturnType<typeof App.useApp>["modal"], t: ReturnType<typeof useTranslation>["t"], onConfirm: () => Promise<void>,
) {
    modal.confirm({
        title: t("studioLayout.deleteSingleShotTitle"),
        content: t("studioLayout.deleteSingleShotBody"),
        okText: t("studioLayout.deleteSingleShotConfirm"), cancelText: t("studioLayout.deleteSingleShotCancel"), autoFocusButton: "cancel", okButtonProps: { danger: true },
        onOk: onConfirm,
    });
}

/** 生产稿 op 提交：读最新 revision 作基线；409 REVISION_CONFLICT / 400 SOURCE_CHANGED_DURING_VALIDATION 都回读重试（连续失焦多字段不丢写）。 */
async function commitProductionOps(episodeId: string, ops: ProductionOperation[]): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            const fresh = await fetchEpisodeProduction(episodeId as never);
            await editEpisodeProduction(episodeId as never, fresh.production?.revision ?? 0, ops);
            return;
        } catch (error) {
            lastError = error;
            const conflict = error instanceof BackendApiError && (
                error.status === 409
                || String(error.message || "").includes("SOURCE_CHANGED_DURING_VALIDATION")
                || String((error.details as Row)?.code || "") === "SOURCE_CHANGED_DURING_VALIDATION"
            );
            if (!conflict || (error instanceof BackendApiError && (error.details as Row)?.code === "SEGMENT_LOOK_CONFLICT")) throw error;
        }
    }
    throw lastError;
}

/**
 * 参考真值写回源稿后立刻 prepare 目标段：让 prepare 事务把源稿参考直接投影进画布 Clip 的 referenceBindings，
 * 画布与制作台只读这一份。prepare 受阻时保留已写入的源稿，并返回实际阻碍。
 */
async function prepareSegmentReference(episodeId: string, segmentId: string): Promise<void> {
    const fresh = await fetchEpisodeProduction(episodeId as never);
    const result = await prepareProductionTargets(episodeId as never, Number(fresh.production?.revision || 0), [`segment:${segmentId}`], `studio-ref-prepare-${nanoid()}`);
    const sync = result.referenceSync?.find(item => item.targetId === segmentId);
    if (sync?.projected === false) throw new Error(sync.diagnostics[0]?.message || "未能同步该段参考");
}

/** 段级音色覆写写回：voiceOverrides 走 update_h3_segment.patch（整张对象替换）；恢复自动用 patchDelete。 */
async function applyVoiceOverridePatch(truth: SegmentVoiceTruth, patch: Record<string, unknown>, patchDelete: string[] = []): Promise<void> {
    const projectRes = await fetchBackendProject(truth.canvasId);
    const project = ((projectRes as any).project || projectRes) as Row;
    await applyBackendCanvasOperations(truth.canvasId, [{
        type: "update_h3_segment", nodeId: truth.nodeId, segmentId: truth.canvasSegmentId,
        patch, ...(patchDelete.length ? { patchDelete } : {}),
    }], Number(project?.revision || truth.revision || 0));
}

function sourceOf(production: EpisodeProduction | undefined): Source {
    const draft = (production?.draft || {}) as Record<string, unknown>;
    return ((draft.director as Record<string, unknown> | undefined)?.source as Source) || {};
}

/** 影策 lib/drama/storyboard.ts:56 的 TRANSITION_LABEL（分镜转场码 → 中文），
 *  剧本页 chip 用 `${label}进入` 展示；未收录的码回退显示原码，不编造。 */
const STORYBOARD_TRANSITION_LABEL: Record<string, string> = { cut: "硬切", fadeblack: "黑场过渡", fadewhite: "闪白" };

/** 影策剧本页数据：梗概、钩子、悬念、分镜规则，全部从真实制作稿/分集字段派生。 */
/** 影策 lib/drama/storyboard.ts:23-25 PACING_LABEL/PACING_AVERAGE_SECONDS：
 *  档位→「中文名（平均 N 秒/镜）」。本地值域是中文档位，兼容英文 key。 */
const PACING_SUMMARY: Record<string, string> = {
    rapid: "极快节奏（平均 2 秒/镜）", fast: "快节奏（平均 2.5 秒/镜）",
    standard: "标准节奏（平均 3.5 秒/镜）", relaxed: "舒缓节奏（平均 4.5 秒/镜）", slow: "慢节奏（平均 5.5 秒/镜）",
    极快: "极快节奏（平均 2 秒/镜）", 快: "快节奏（平均 2.5 秒/镜）",
    标准: "标准节奏（平均 3.5 秒/镜）", 舒缓: "舒缓节奏（平均 4.5 秒/镜）", 慢: "慢节奏（平均 5.5 秒/镜）",
};
/** 影策 script-view.tsx:18 dialogue 档位中文映射（本地 dialogue_density 可能是中/英值）。 */
const DIALOGUE_SUMMARY: Record<string, string> = {
    dense: "密集", standard: "标准", sparse: "克制",
    密集: "密集", 标准: "标准", 克制: "克制",
};
/** 已解析的正式导演规则 → 制作台紧凑摘要。 */
export function storyboardRuleSummary(settings: {
    pacing?: string; dialogueDensity?: string;
    segmentRange?: { min?: number; max?: number }; transitionMode?: string;
}): string {
    const parts: string[] = [];
    const pacing = PACING_SUMMARY[String(settings.pacing || "").trim()];
    if (pacing) parts.push(pacing);
    const dialogueRaw = String(settings.dialogueDensity || "").trim();
    if (dialogueRaw) parts.push(`对白${DIALOGUE_SUMMARY[dialogueRaw] || dialogueRaw}`);
    const segMin = Number(settings.segmentRange?.min), segMax = Number(settings.segmentRange?.max);
    if (Number.isFinite(segMin) && Number.isFinite(segMax) && segMin > 0 && segMax > 0) parts.push(`剧情段${segMin}–${segMax}秒`);
    const transitionRaw = String(settings.transitionMode || "").trim();
    if (transitionRaw) parts.push(transitionRaw === "smart" ? "转场智能" : transitionRaw);
    return parts.join(" · ");
}

function scriptData(ep: StudioEpisode, source: Source, projectRules?:DirectingRules, episodeRules?:DirectingRules) {
    const scenes = rows(source.script_scenes);
    const synopsis = String(ep.synopsis || "").trim();
    const effective=resolveDirectingRules(projectRules,episodeRules);
    const rule=storyboardRuleSummary(effective.rules);
    const shots=rows(source.shots).map(sh=>({...sh,id:String(sh.id),duration:authorDurationSeconds(sh,source)}));
    const clips=rows(source.segments).map(clip=>({id:String(clip.id),shotIds:Array.isArray(clip.shot_ids)?clip.shot_ids.map(String):[]}));
    const audit=auditStoryboardRhythm({shots,clips,utterances:rows(source.utterances),fps:source.fps_num&&source.fps_den?Number(source.fps_num)/Number(source.fps_den):undefined},{settings:effective.settings,targetEpisodeSeconds:effective.rules.episodeSeconds});
    return {scenes,synopsis,rule,shotCount:audit.metrics.shotCount,totalSec:audit.metrics.totalSeconds,effective,audit};
}

/**
 * 影策剧本页「按场次组织的镜头列表」数据，全部从真实制作稿 source 派生。
 * - 场次：按 shot.scene_id 分组，连续同 scene_id 合并为一场；场名取自 scene_registry。
 * - 镜头：编号 / 景别·运镜·时长 / 动作(shot.visual) / 台词(utterances.start.shotId 关联)。
 * - 说话人：speakerSubjectId → subject_registry.entityRef.id → character_registry.name，
 *   缺失时回退 speakerName / speakerSubjectId。
 */
type ScreenplayLine = ShotUtteranceLine;

/** 景别码→中文（canvas-agent 真实词表 EWS/WS/FS/MS/MCU/CU/ECU；对齐影策中文标签展示，码保留在 title）。 */
const FRAMING_LABEL: Record<string, string> = {
    EWS: "大远景", WS: "远景", FS: "全景", MS: "中景", MCU: "中近景", CU: "近景", ECU: "特写",
};
const framingLabel = (code: string) => FRAMING_LABEL[code.trim().toUpperCase()] || code;
/** Clip 详情仅展示独立的摄影信息；综合视频提示词不是镜头动作或运镜字段。 */
export function segmentShotCardFields(sh: Row, scene: string, lines: ScreenplayLine[]): Array<[string, string]> {
    const visual = str(sh.visual).trim() || str(sh.imagePrompt).trim();
    const action = str(sh.action).trim();
    const cam = sh.camera || {};
    const framing = framingLabel(str(cam.framing).trim());
    const cameraParts = framing ? [framing] : [];
    const key = (text: string) => text.trim().replace(/\s+/g, " ");
    const seen = new Set([visual, action, framing].map(key));
    for (const value of [str(cam.movement).trim() || str(sh.movement).trim(), str(cam.description).trim()]) {
        const normalized = key(value);
        if (normalized && !seen.has(normalized)) {
            cameraParts.push(value);
            seen.add(normalized);
        }
    }
    return [
        ["景别", cameraParts.join(" · ") || "—"],
        ["场景", scene || "—"],
        ["画面", visual || "—"],
        ["动作", action || "—"],
        ["对白", lines.length ? lines.map(ln => `${ln.speaker ? `${ln.speaker}：` : ""}${ln.text}`).join("；") : "无"],
    ];
}
type ScreenplayShot = {
    no: string; id: string; title: string; visual: string;
    framing: string; movement: string; sec: number; durationFrames: number; lines: ScreenplayLine[];
    /** 影策动作/起幅画面/转场：directorPatchFields.shot 已含 action/imagePrompt/transition，可写回。 */
    action?: string; imagePrompt?: string; transition?: string;
    /** 影策 script-view「有原文出处」：本镜对应的原文小句（shots[].sourceQuote 真值）。 */
    sourceQuote?: string;
};
type ScreenplayScene = { key: string; no: number; name: string; sec: number; shots: ScreenplayShot[] };

/** 画布场景资产节点名带「资产图-」前缀，同步回 scene_registry 后不能当剧本场名展示。 */
export function sceneDisplayName(name: unknown): string {
    return str(name).replace(/^\s*资产图\s*[-－—:：]\s*/, "").trim();
}

function screenplayData(source: Source): { scenes: ScreenplayScene[] } {
    const shots = rows(source.shots);
    const sceneName = new Map<string, string>();
    for (const sc of rows(source.scene_registry)) {
        if (str(sc.id)) sceneName.set(str(sc.id), sceneDisplayName(str(sc.name || sc.heading || sc.title)));
    }
    // 剧本场次真值优先：正式 script_scenes 的 scene_name 才是剧本文字里的场名。
    for (const sc of rows(source.script_scenes)) {
        const id = str(sc.scene_id || sc.id);
        const name = sceneDisplayName(str(sc.scene_name || sc.heading || sc.title));
        if (id && name) sceneName.set(id, name);
    }
    const speakerReg = speakerRegistryOf(source);
    const fps = authorFps(source);
    const shotSec = (sh: Row) => authorDurationSeconds(sh, source);

    const scenes: ScreenplayScene[] = [];
    shots.forEach((sh, idx) => {
        const sceneId = str(sh.scene_id);
        const last = scenes[scenes.length - 1];
        let scene = last && last.key === sceneId ? last : null;
        if (!scene) {
            scene = {
                key: sceneId,
                no: scenes.length + 1,
                name: sceneName.get(sceneId) || sceneId || "未分场",
                sec: 0,
                shots: [],
            };
            scenes.push(scene);
        }
        const cam = (sh.camera || {}) as Row;
        const sec = shotSec(sh);
        const lines = utterancesOfShot(source, sh, speakerReg);
        scene.shots.push({
            no: String(idx + 1).padStart(2, "0"),
            id: str(sh.id),
            title: str(sh.title),
            visual: str(sh.visual),
            framing: str(cam.framing),
            // ShotCamera 只有 description（没有 movement）：先读真字段，再兼容历史/自由文本 movement。
            movement: str(cam.movement) || str(cam.description),
            sec,
            durationFrames: authorDurationFrames(sh, source),
            action: str(sh.action),
            sourceQuote: str(sh.sourceQuote),
            imagePrompt: str(sh.imagePrompt),
            transition: str(sh.transition),
            lines,
        });
        scene.sec += sec;
    });
    return { scenes };
}

/** 景别下拉：canvas-agent 真实七档词表（code 写回，中文 label 仅展示）。 */
const SHOT_FRAMINGS: Array<{ code: string; label: string }> = [
    { code: "EWS", label: "大远景" }, { code: "WS", label: "远景" },
    { code: "FS", label: "全景" }, { code: "MS", label: "中景" },
    { code: "MCU", label: "中近景" }, { code: "CU", label: "近景" },
    { code: "ECU", label: "特写" },
];
const FRAMING_CODES = SHOT_FRAMINGS.map(f => f.code);

/** 转场下拉（照搬影策 lib/drama/storyboard TRANSITION_LABEL：cut/fadeblack/fadewhite）；空值表示不设转场，按硬切处理。 */
const SHOT_TRANSITIONS: Array<{ code: string; label: string }> = [
    { code: "", label: "硬切" },
    { code: "cut", label: "硬切" },
    { code: "fadeblack", label: "黑场过渡" },
    { code: "fadewhite", label: "闪白" },
];

type ShotDraft = { title: string; visual: string; framing: string; movement: string; seconds: string; action: string; imagePrompt: string; transition: string };
type ShotDialogueChange = { utteranceId?: string; dialogueIndex?: number; text: string; speaker?: string };
function shotDraftOf(shot: ScreenplayShot): ShotDraft {
    return { title: shot.title, visual: shot.visual, framing: shot.framing, movement: shot.movement, seconds: shot.sec.toFixed(1), action: shot.action || "", imagePrompt: shot.imagePrompt || "", transition: shot.transition || "" };
}
const dialogueDraftOf = (shot: ScreenplayShot): ShotUtteranceLine[] =>
    shot.lines.length ? shot.lines.map(line => ({ ...line })) : [{ speaker: "", text: "" }];

/**
 * 影策式镜头内联编辑器：镜头字段来自真实 source.shots（title/visual/camera.framing/
 * camera.movement/duration_frames），台词/说话人来自 source.utterances（按 shot.utterance_refs 聚合）。
 * 镜头字段失焦写 patch_director_source；台词失焦写 update_shot_dialogue 真值 op。
 * 保存按钮把本轮全部改动一次写回。camera / performance 由后端深合并，未提交的子字段保留。
 * action/imagePrompt/transition 已进 directorPatchFields.shot allowlist，可直接 patch 写回；首镜无转场，transition 禁用。
 */
function ShotEditor({ shot, fps, busy, isFirst, onPatch, onDialogueSave, onDone }: {
    shot: ScreenplayShot; fps: number; busy: boolean; isFirst: boolean;
    onPatch: (patch: Record<string, unknown>) => void;
    onDialogueSave: (changes: ShotDialogueChange[]) => void; onDone: () => void;
}) {
    const [draft, setDraft] = useState<ShotDraft>(() => shotDraftOf(shot));
    const saved = useRef<ShotDraft>(shotDraftOf(shot));
    const [dialogueDraft, setDialogueDraft] = useState<ShotUtteranceLine[]>(() => dialogueDraftOf(shot));
    const savedDialogue = useRef<ShotUtteranceLine[]>(dialogueDraftOf(shot));
    // 保存后父组件刷新 source → shot.lines 更新；同步基线，避免下一次 flush 把旧值当成新改动重提。
    useEffect(() => {
        const incoming = dialogueDraftOf(shot);
        setDialogueDraft(incoming);
        savedDialogue.current = incoming;
    }, [shot.id, JSON.stringify(shot.lines)]);
    const change = (key: keyof ShotDraft) => (e: { target: { value: string } }) =>
        setDraft(d => ({ ...d, [key]: e.target.value }));

    const flush = () => {
        const base = saved.current;
        const patch: Record<string, unknown> = {};
        if (draft.title !== base.title) patch.title = draft.title;
        if (draft.visual !== base.visual) patch.visual = draft.visual;
        if (draft.action !== base.action) patch.action = draft.action;
        if (draft.imagePrompt !== base.imagePrompt) patch.imagePrompt = draft.imagePrompt;
        if (draft.transition !== base.transition) patch.transition = draft.transition;
        const sec = Number(draft.seconds);
        if (Number.isFinite(sec) && sec > 0 && Math.abs(sec - Number(base.seconds)) >= 0.05) {
            patch.duration_frames = Math.round(sec * fps);
        }
        const camera: Record<string, unknown> = {};
        if (draft.framing !== base.framing && FRAMING_CODES.includes(draft.framing)) camera.framing = draft.framing;
        if (draft.movement !== base.movement) camera.movement = draft.movement;
        if (Object.keys(camera).length) patch.camera = camera;
        if (!Object.keys(patch).length) return;
        saved.current = draft;
        onPatch(patch);
    };
    const flushDialogue = () => {
        const changes: ShotDialogueChange[] = [];
        dialogueDraft.forEach((line, i) => {
            const text = line.text.trim();
            if (!text) return; // 空行不下发，后端 schema 要求非空台词
            const base = savedDialogue.current[i];
            if (base && base.text === text && base.speaker === line.speaker) return;
            const speaker = line.speaker.trim();
            changes.push({
                dialogueIndex: i,
                ...(line.utteranceId ? { utteranceId: line.utteranceId } : {}),
                text,
                ...(speaker && (!base || base.speaker !== line.speaker) ? { speaker } : {}),
            });
        });
        if (!changes.length) return;
        savedDialogue.current = dialogueDraft.map(line => ({ ...line }));
        onDialogueSave(changes);
    };
    const enterBlur = (e: ReactKeyboardEvent<HTMLInputElement>) => { if (e.key === "Enter") e.currentTarget.blur(); };

    // 影策 drama.css:4993-5011 .drama-sd-form：grid gap-8、字段 grid gap-4、两列/三列 gap-8。
    return (
        <div className="grid gap-2">
            {/* 影策 ShotEditor：台词通栏在上，说话人+时长两列在下，扁平无分隔标题。 */}
            <div className="grid gap-2" data-studio-shot-dialogue>
                <div className="mb-1 flex items-center justify-between">
                    <span className="text-[11px] font-semibold text-muted-foreground">台词</span>
                    <button type="button" onClick={() => setDialogueDraft(lines => [...lines, { speaker: "", text: "" }])}
                        style={{ fontSize: 11 }} className="h-6 rounded-[8px] border border-border px-2 font-normal text-muted-foreground transition hover:bg-muted/60">+ 添加一句</button>
                </div>
                {dialogueDraft.map((line, i) => (
                    <div key={i} className="grid gap-1">
                        <label className="grid gap-1">
                            <textarea value={line.text} data-studio-shot-dialogue-text={i} rows={2} aria-label="台词"
                                title="Ctrl+Enter 保存"
                                onChange={e => setDialogueDraft(lines => lines.map((x, j) => j === i ? { ...x, text: e.target.value } : x))}
                                onBlur={flushDialogue}
                                onKeyDown={e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.blur(); }}
                                style={{ fontSize: 13, lineHeight: "21px" }} className="w-full resize-y rounded-[12px] border border-border bg-background px-3 py-[5.5px] outline-none focus:border-primary"
                                placeholder="无台词" />
                        </label>
                        <div className="grid grid-cols-2 gap-2">
                            <label className="grid gap-1">
                                <span className="text-[11px] font-semibold text-muted-foreground">说话人</span>
                                <input value={line.speaker} data-studio-shot-speaker={i} aria-label="说话人"
                                    onChange={e => setDialogueDraft(lines => lines.map((x, j) => j === i ? { ...x, speaker: e.target.value } : x))}
                                    onBlur={flushDialogue} onKeyDown={enterBlur}
                                    style={{ fontSize: 13 }} className="h-[34px] w-full rounded-[12px] border border-border bg-background px-3 outline-none focus:border-primary"
                                    placeholder="旁白" />
                            </label>
                            {i === 0 ? (
                                <label className="grid gap-1" data-studio-shot-field="seconds">
                                    <span className="text-[11px] font-semibold text-muted-foreground">时长</span>
                                    <span className="relative block">
                                        <input type="number" min={1} max={60} step={0.5} value={draft.seconds} onChange={change("seconds")} onBlur={flush} onKeyDown={enterBlur}
                                            aria-label="镜头时长"
                                            style={{ fontSize: 13 }} className="h-[34px] w-full rounded-[12px] border border-border bg-background px-3 pr-7 outline-none focus:border-primary" />
                                        <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[11px] text-muted-foreground">秒</span>
                                    </span>
                                </label>
                            ) : null}
                        </div>
                    </div>
                ))}
            </div>
            {/* 影策 segment-dialog 的 景别/运镜/转场 三联动：directorPatchFields.shot 已含三字段，
                随 patch_director_source 真写回制作稿；首镜无转场，transition 禁用。 */}
            <div className="grid grid-cols-3 gap-2" data-studio-shot-extra>
                <label className="grid gap-1" data-studio-shot-field="framing">
                    <span className="text-[11px] font-semibold text-muted-foreground">景别</span>
                    <select value={draft.framing} onChange={change("framing")} onBlur={flush} aria-label="景别"
                        style={{ fontSize: 13 }} className="h-[34px] w-full rounded-[8px] border border-border bg-background px-[11px] outline-none focus:border-primary">
                        {!FRAMING_CODES.includes(draft.framing) ? <option value={draft.framing}>{draft.framing || "自动"}</option> : null}
                        {SHOT_FRAMINGS.map(f => <option key={f.code} value={f.code}>{f.label}</option>)}
                    </select>
                </label>
                <label className="grid gap-1" data-studio-shot-field="movement">
                    <span className="text-[11px] font-semibold text-muted-foreground">运镜</span>
                    <select value={draft.movement} onChange={change("movement")} onBlur={flush} aria-label="运镜"
                        style={{ fontSize: 13 }} className="h-[34px] w-full rounded-[8px] border border-border bg-background px-[11px] outline-none focus:border-primary">
                        <option value="">自动</option>
                        {/* 已存在的自由文本保留为可选项，不静默丢掉 shot.camera 里的旧值。 */}
                        {draft.movement && !CAMERAS.includes(draft.movement) ? <option value={draft.movement}>{draft.movement}</option> : null}
                        {CAMERAS.map((value) => <option key={value} value={value}>{value}</option>)}
                    </select>
                </label>
                <label className="grid gap-1" data-studio-shot-field="transition" title={isFirst ? "首镜无转场" : undefined}>
                    <span className="text-[11px] font-semibold text-muted-foreground">转场</span>
                    <select value={draft.transition} disabled={isFirst} onChange={change("transition")} onBlur={flush} aria-label="转场"
                        style={{ fontSize: 13 }} className="h-[34px] w-full rounded-[8px] border border-border bg-background px-[11px] outline-none focus:border-primary disabled:opacity-50">
                        <option value="">{isFirst ? "首镜无转场" : "硬切"}</option>
                        {draft.transition && !SHOT_TRANSITIONS.some(t => t.code === draft.transition) ? <option value={draft.transition}>{draft.transition}</option> : null}
                        {SHOT_TRANSITIONS.filter(t => t.code).map(t => <option key={t.code} value={t.code}>{t.label}</option>)}
                    </select>
                </label>
            </div>
            {/* 影策 ShotEditor 没有「画面描述」栏：画面写在动作/起幅，visual 仅兼容读取不再提供编辑。 */}
            <label className="grid gap-1" data-studio-shot-field="action">
                <span className="text-[11px] font-semibold text-muted-foreground">动作</span>
                <textarea value={draft.action} onChange={change("action")} onBlur={flush} rows={2}
                    style={{ fontSize: 13, lineHeight: "21px" }} className="w-full resize-y rounded-[12px] border border-border bg-background px-3 py-[5.5px] outline-none focus:border-primary" />
            </label>
            <label className="grid gap-1" data-studio-shot-field="imagePrompt">
                <span className="text-[11px] font-semibold text-muted-foreground">起幅画面</span>
                <textarea value={draft.imagePrompt} onChange={change("imagePrompt")} onBlur={flush} rows={2}
                    style={{ fontSize: 13, lineHeight: "21px" }} className="w-full resize-y rounded-[12px] border border-border bg-background px-3 py-[5.5px] outline-none focus:border-primary" />
            </label>
            {/* 影策 segment-dialog.tsx:841-848：编辑态最后一块是「原文」引用（shot.sourceQuote 真值），
                没有出处就不渲染。 */}
            {shot.sourceQuote ? (
                <div className="grid gap-1 rounded-[12px] bg-foreground/[0.04] px-3 py-2" data-studio-shot-field="sourceQuote">
                    <span className="text-[11px] font-semibold text-muted-foreground">原文</span>
                    <p style={{ fontSize: 12, lineHeight: "19px" }} className="whitespace-pre-wrap text-muted-foreground">「{shot.sourceQuote}」</p>
                </div>
            ) : null}
            {/* 影策 ShotEditor 里没有「保存/完成」按钮：失焦即保存，收起靠卡片头部的「编辑/收起」或再次点该镜头。 */}
        </div>
    );
}

/** 点选只改变新旧两行；按章编辑不应重绘后台的整集镜头。编辑器和写操作始终由当前面板维护。 */
const ScriptShotSummary = memo(function ScriptShotSummary({ shot, isSelected, onToggle }: {
    shot: ScreenplayShot; isSelected: boolean; onToggle: (id: string) => void;
}) {
    const body = shot.action || shot.visual;
    return (
        <div
            role="button"
            tabIndex={0}
            aria-current={isSelected}
            onClick={() => onToggle(shot.id)}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(shot.id); } }}
            className="flex w-full cursor-pointer gap-2 px-2.5 py-2 text-left transition hover:bg-foreground/[0.03]"
            data-studio-script-shot={shot.id}
        >
            <span className="mt-0.5 shrink-0 font-mono text-[11px] font-semibold text-muted-foreground">{shot.no}</span>
            <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
                    {shot.framing ? <span className="rounded bg-foreground/[0.06] px-1.5 py-0.5 font-medium" title={shot.framing}>{framingLabel(shot.framing)}</span> : null}
                    {shot.movement ? <span className="rounded bg-foreground/[0.06] px-1.5 py-0.5">{shot.movement}</span> : null}
                    <span className="rounded bg-foreground/[0.06] px-1.5 py-0.5 tabular-nums">{shot.sec.toFixed(1)}s</span>
                    {shot.transition && shot.transition !== "cut" ? <span className="rounded bg-foreground/[0.06] px-1.5 py-0.5" title={shot.transition}>{STORYBOARD_TRANSITION_LABEL[shot.transition] ?? shot.transition}进入</span> : null}
                    {shot.sourceQuote ? <span className="inline-flex items-center gap-1 rounded bg-foreground/[0.06] px-1.5 py-0.5" title={shot.sourceQuote} data-studio-shot-source-quote><Quote className="size-3" />有原文出处</span> : null}
                    {shot.title ? <span className="min-w-0 truncate">{shot.title}</span> : null}
                </span>
                {body ? <span title={body} className={cn("mt-1 block whitespace-pre-wrap text-[12px] leading-5 text-foreground/80", !isSelected && "line-clamp-1")}>{body}</span> : null}
                {shot.lines.length ? (
                    <span className="mt-1.5 block space-y-1">
                        {shot.lines.map((ln, li) => (
                            // 影策 drama.css:4156-4172 .drama-screenplay-line：台词是独立描边卡，
                            // 说话人用强调色单独一列，不是挤在画面描述里的一行小字。
                            <span key={li} className="flex items-start gap-2 rounded-md border border-border bg-background/60 px-2 py-1.5">
                                <b className="shrink-0 text-[12px] font-semibold text-foreground/70">{ln.speaker || "旁白"}</b>
                                <span className="min-w-0 flex-1 text-[12px] leading-5 text-foreground/85">{ln.text}</span>
                            </span>
                        ))}
                    </span>
                ) : null}
                {/* 影策 script-view.tsx:234：空镜头占位提示（原有字段派生，不新增假数据） */}
                {!body && !shot.lines.length ? (
                    <span className="mt-1 block text-[11px] italic leading-5 text-muted-foreground/60">空镜头，点击填写动作或台词</span>
                ) : null}
            </span>
            {!isSelected ? <Pencil className="mt-0.5 size-3 shrink-0 text-muted-foreground/40" /> : null}
        </div>
    );
}, (prev, next) => prev.isSelected === next.isSelected && prev.onToggle === next.onToggle
    // 保存回读时 screenplayData 会重建每行。只比较这一镜的投影（含台词），源稿未变时直接按引用命中。
    && replaceEqualDeep(prev.shot, next.shot) === prev.shot);

/** 只把展开的编辑器传给它所在的场次，其余场次无需反复构造镜头列表。 */
const ScriptScene = memo(function ScriptScene({ scene, selectedShot, onToggle, children }: {
    scene: ScreenplayScene; selectedShot?: ScreenplayShot; onToggle: (id: string) => void; children: ReactNode;
}) {
    return (
        <div className="rounded-md border border-border">
            {/* 影策 drama.css:4075-4102：场头吸顶 + 场号 accent 徽章 + 右侧「N 镜 · N 秒」。 */}
            <div className="sticky top-0 z-10 flex items-center gap-2 rounded-t-md border-b border-border bg-card/95 px-2.5 py-1.5 text-[11px] backdrop-blur">
                <span className="rounded-md bg-foreground/[0.07] px-2 py-0.5 font-semibold text-foreground/80">场 {scene.no}</span>
                <strong className="min-w-0 truncate font-medium" title={scene.name}>{scene.name || "未命名场景"}</strong>
                <span className="ml-auto shrink-0 font-normal tabular-nums text-muted-foreground">{scene.shots.length} 镜 · {Math.round(scene.sec)} 秒</span>
            </div>
            <div className="divide-y divide-border">
                {scene.shots.map((shot) => {
                    const isSelected = selectedShot === shot;
                    return (
                        <div key={shot.id} className={cn(isSelected && "bg-foreground/[0.04] ring-1 ring-inset ring-foreground/15")}>
                            <ScriptShotSummary shot={shot} isSelected={isSelected} onToggle={onToggle} />
                            {isSelected ? children : null}
                        </div>
                    );
                })}
            </div>
        </div>
    );
});

type ChapterSourceRow = { no: number; title: string; body: string; id?: string; sourceFormat?: string };
type SourceSnapshot = { chapterSource: string; sourceChapters: ChapterSourceRow[]; activeChapter: number | null };
/**
 * 原文对照最近一次成功读到的正文快照。后台暂时不可用（章节/剧目原文接口失败）时复用它，
 * 避免面板从章节原文跳回 ep.fullPlot（分场稿）造成正文突跳。切页重挂载也保留同一份快照。
 */
const lastGoodSourceByEpisode = new Map<string, SourceSnapshot>();
const rememberSourceSnapshot = (key: string, snapshot: SourceSnapshot) => {
    lastGoodSourceByEpisode.delete(key);
    lastGoodSourceByEpisode.set(key, snapshot);
    // 分集数量有限，仅兜住异常增长；正常操作不会触发淘汰。
    while (lastGoodSourceByEpisode.size > 40) {
        const oldest = lastGoodSourceByEpisode.keys().next().value as string | undefined;
        if (oldest == null) break;
        lastGoodSourceByEpisode.delete(oldest);
    }
};

function ScriptPanel({ ep, production, dramaId, episodeError, onRescript, onChanged, rescripting, scriptReview, onScriptReviewChanged, scriptProcessJob, onOpenScriptProcess, onDiscussShot }: { ep: StudioEpisode; production: EpisodeProduction | undefined; dramaId?: string | null; episodeError: string; onRescript: () => void; onChanged?: () => void; rescripting?: boolean; scriptReview?: ScriptReviewTarget; onScriptReviewChanged?: () => void | Promise<void>; /** 影策 detail.scriptJob：本集 script 作业存在才显示「改编过程」。 */ scriptProcessJob?: { id: string; label: string } | null; onOpenScriptProcess?: (jobId: string) => void; onDiscussShot?: (shot: { title?: string; visual?: string; camera?: unknown; duration_seconds?: number; dialogues?: unknown }) => void }) {
    const studioSource = useStudioProjectSource();
    const { message, modal } = App.useApp();
    // 原文栏显隐（影策 script-view.tsx:80,126-135 sourceOpen；纯 UI，不影响原文真值）。
    const { t } = useTranslation();
    // 和剧集列表共用 lg 断点：宽屏并排看，单栏默认先看剧本，旋转屏幕时重新选择合适的布局。
    const [sourceOpen, setSourceOpen] = useState(() => typeof window === "undefined" || window.matchMedia("(min-width: 64rem)").matches);
    useEffect(() => {
        const media = window.matchMedia("(min-width: 64rem)");
        const resetColumns = () => setSourceOpen(media.matches);
        media.addEventListener("change", resetColumns);
        return () => media.removeEventListener("change", resetColumns);
    }, []);
    const source = useMemo(() => sourceOf(production), [production]);
    // The candidate may need review; keep rendering persisted shots until the server actually changes them.
    const displayedSource = source;
    const databaseRules=useCanvasStore(state=>state.folders.find(f=>f.id===dramaId)?.productionPlan as {directingRules?:DirectingRules}|undefined)?.directingRules;
    const snapshot=studioSource.kind==="folder"?studioSource.folder.snapshot:undefined;
    const projectRules=studioSource.kind==="folder"?snapshot?.project.directingRules:databaseRules;
    const episodeRules=studioSource.kind==="folder"?snapshot?.episodes[ep.id]?.directingRules:(production?.draft.settings as {directingRules?:DirectingRules}|undefined)?.directingRules;
    const d = useMemo(() => scriptData(ep, displayedSource, projectRules,episodeRules), [ep, displayedSource,projectRules,episodeRules]);
    const { hook, cliffhanger } = readEpisodeStoryBeats(production?.draft);
    const sp = useMemo(() => screenplayData(displayedSource), [displayedSource]);
    // 素材类型：episode 真有 sourceFormat 才读（novel/script/storyboard），本地当前无此字段则回落小说原文。
    const sourceFormat = String((ep as unknown as Record<string, unknown>).sourceFormat || "");
    const formatInfo = SOURCE_FORMAT_LABEL[sourceFormat] || SOURCE_FORMAT_LABEL.novel;
    const [selectedShot, setSelectedShot] = useState<string | null>(null);
    const toggleShot = useCallback((id: string) => setSelectedShot(prev => prev === id ? null : id), []);
    const [savingShot, setSavingShot] = useState(false);
    // 原文真值只在 source_chapters.body：按章编辑改它，改编链直接读。剧目级全文仅导入留档，不参与制作。
    // 按章编辑弹窗（对齐影策 SourceEditModal）：每章一行 body/title/sourceFormat，PATCH 带 revision 乐观锁。
    type EditableChapter = { id: string; no: number; title: string; body: string; sourceFormat: string; revision: number; dirty: boolean; folderFile?:SourceFile; folderOwn?:boolean };
    const [chapterEditOpen, setChapterEditOpen] = useState(false);
    const [chapterRows, setChapterRows] = useState<EditableChapter[]>([]);
    const [chapterLoading, setChapterLoading] = useState(false);
    const [chapterSavingId, setChapterSavingId] = useState<string | null>(null);
    const [chapterSavingAll, setChapterSavingAll] = useState(false);
    const [rescriptAfterSave, setRescriptAfterSave] = useState(true);
    const [chapterEditTip, setChapterEditTip] = useState("");
    /** 保存成功后递增，强制重读本集章节：原文对照与重新改编都用新正文。 */
    const [chapterEditVersion, setChapterEditVersion] = useState(0);
    // 按章文件导入：与建集弹窗同一个隐藏 input，按点选/拖入的目标章行导入正文。
    const chapterFileInputRef = useRef<HTMLInputElement>(null);
    const chapterImportTarget = useRef<string | null>(null);
    // 原文对照只读本集关联章节（与 pipeline.runScript 同源）；手工加集的原文由后端合成为该集章节，不再跨集派生。
    const sourceKey = `${studioSource.kind}\u0000${dramaId || ""}\u0000${ep?.id || ""}\u0000${ep?.no ?? ""}`;
    const cachedSource = lastGoodSourceByEpisode.get(sourceKey);
    const [chapterSource, setChapterSource] = useState(cachedSource?.chapterSource ?? "");
    const [sourceChapters, setSourceChapters] = useState<ChapterSourceRow[]>(cachedSource?.sourceChapters ?? []);
    /** 原文对照首次读取指示：只有手上完全没有正文时才进 loading，避免重读时先闪空态或分场稿。 */
    const [sourceLoading, setSourceLoading] = useState(!cachedSource);
    const [activeChapter, setActiveChapter] = useState<number | null>(cachedSource?.activeChapter ?? null);
    useEffect(() => {
        let alive = true;
        // 有上次成功快照就继续展示，重读期间不进 loading；失败时也不清空，避免正文跳回 ep.fullPlot。
        if (!cachedSource) setSourceLoading(true);
        const commit = (snapshot: SourceSnapshot) => {
            rememberSourceSnapshot(sourceKey, snapshot);
            setSourceChapters(snapshot.sourceChapters);
            setActiveChapter((prev) => (prev != null && snapshot.sourceChapters.some((r) => r.no === prev) ? prev : null)
                ?? snapshot.activeChapter ?? snapshot.sourceChapters[0]?.no ?? null);
            setChapterSource(snapshot.chapterSource);
            setSourceLoading(false);
        };
        // 明确无原文（成功返回空）才清掉旧快照；后台暂时不可用时保留最近一次成功正文，不闪空态。
        const clearSource = () => {
            lastGoodSourceByEpisode.delete(sourceKey);
            setChapterSource(""); setSourceChapters([]); setActiveChapter(null); setSourceLoading(false);
        };
        if (!ep?.id) { clearSource(); return () => { alive = false; }; }
        // 文件工程原文是 story/chapters 下的正式章节文件；script.md 是分场稿，不能冒充原文。
        if (studioSource.kind === "folder") {
            const chapters = ep.sourceChapters ?? [];
            if (chapters.length) commit({ sourceChapters: chapters, chapterSource: chapters.map(row => row.body).join("\n\n"), activeChapter: chapters[0].no });
            else clearSource();
            return () => { alive = false; };
        }
        void getEpisodeChapters(ep.id).then((res) => {
            if (!alive) return;
            const chapters = Array.isArray(res?.chapters) ? res.chapters : [];
            // 影策 SourcePane：本集没有关联章节就如实显示空。不再按集号从剧目级 sourceScript
            // 派生（那会把别的集章节当成手工加集的原文，正是「原文对照」错乱的根因）。
            if (!chapters.length) { clearSource(); return; }
            const rows = chapters.map((ch) => ({
                no: Number(ch.chapterIndex ?? 0),
                id: ch.id,
                title: String(ch.title || `第 ${ch.chapterIndex} 章`),
                body: String(ch.body || ""),
                sourceFormat: String(ch.sourceFormat || "novel"),
            }));
            commit({ chapterSource: rows.map((r) => r.body).join("\n\n"), sourceChapters: rows, activeChapter: rows[0]?.no ?? null });
        }).catch(() => { if (alive) setSourceLoading(false); });
        return () => { alive = false; };
    }, [sourceKey, chapterEditVersion, studioSource.kind, ep.sourceChapters]);
    /** 切章同时更新缓存，后台暂时不可用时重挂载也停在同一章。 */
    const selectChapter = (no: number) => {
        setActiveChapter(no);
        const snapshot = lastGoodSourceByEpisode.get(sourceKey);
        if (snapshot) rememberSourceSnapshot(sourceKey, { ...snapshot, activeChapter: no });
    };
    // 原文对照优先显示派生的章节原文；没有才回退分场正文（fullPlot）。绝不再用 synopsis（那是梗概）。
    const fullText = (activeChapter != null
        ? (sourceChapters.find((ch) => ch.no === activeChapter)?.body || "")
        : "") || (chapterSource || String(ep.fullPlot || "").trim());
    // 对白逐字核查：原文引号台词 vs 导演源稿台词（shot.utterance_refs → source.utterances，兼容老剧目 dialogues）。
    const dialogueSourceLines = useMemo(() => quotedSourceLines(fullText), [fullText]);
    const dialogueShotLines = useMemo(() => dialogueShotLinesOf(source), [source]);
    // 原文对照定位：点镜头时在其所在章节原文里尽力定位出处（台词逐字优先，其次画面描述）。
    const markRef = useRef<HTMLElement>(null);
    const { sourceHit, sourceHitLen } = useMemo(() => {
        if (!selectedShot || !fullText) return { sourceHit: -1, sourceHitLen: 0 };
        const shot = (source?.shots as Array<Record<string, unknown>> | undefined)?.find((s) => String(s.id) === selectedShot);
        if (!shot) return { sourceHit: -1, sourceHitLen: 0 };
        const lines = utterancesOfShot(source, shot);
        const candidates = [...lines.map(u => u.text), String(shot.visual || "")];
        const norm = (s: string) => s.replace(/[\s，。！？、；：""''「」『』（）()]/g, "");
        const nText = norm(fullText);
        for (const raw of candidates) {
            const key = norm(raw).slice(0, 12);
            if (key.length < 4) continue;
            const at = nText.indexOf(key);
            if (at < 0) continue;
            let seen = 0; let idx = 0;
            for (; idx < fullText.length && seen <= at; idx++) if (!/[\s，。！？、；：""''「」『』（）()]/.test(fullText[idx])) seen++;
            const start = Math.max(0, idx - 1);
            return { sourceHit: start, sourceHitLen: Math.min(key.length, fullText.length - start) };
        }
        return { sourceHit: -1, sourceHitLen: 0 };
    }, [selectedShot, fullText, source]);
    useEffect(() => { if (sourceOpen && sourceHit >= 0) markRef.current?.scrollIntoView({ block: "center", behavior: "smooth" }); }, [sourceHit, activeChapter, sourceOpen]);
    /** 按章编辑原文的文件导入：与建集弹窗同一解析口径，真写本地章草稿，随「保存本章/保存并重新改编」落库。 */
    const importChapterFile = async (file: File, rowId: string) => {
        try {
            const text = await parseSourceTextFile(file);
            const row = chapterRows.find((r) => r.id === rowId);
            setChapterRows((rows) => rows.map((r) => r.id === rowId ? { ...r, body: text, dirty: true } : r));
            message.success(`已将 ${file.name} 导入第 ${row?.no ?? ""} 章正文（${sourceCharCount(text).toLocaleString()} 字，去空白口径）`);
        } catch (error) {
            message.error(`导入失败：${(error as Error).message}`);
        }
    };

    /** 按章编辑：列本集覆盖章节，真值来自 GET /drama/episodes/:id/chapters（非剧目全文派生）。 */
    const openChapterEdit = async () => {
        if(ep.archived)return;
        if (studioSource.kind === "folder") {
            const folder=studioSource.folder.snapshot,current=folder?.episodes[ep.id];
            if(!folder||!current)return;
            const own=current.sourceText!==undefined;
            const manifest=folder.files.find(row=>row.file===`episodes/${ep.id}/episode.json`);
            const rows:EditableChapter[]=own&&manifest?[{id:`episode:${ep.id}`,no:ep.no,title:current.title,body:current.sourceText!,sourceFormat:current.sourceFormat??"novel",revision:0,dirty:false,folderFile:manifest,folderOwn:true}]:
                (current.sourceChapterFiles??[]).flatMap(binding=>{const file=folder.files.find(row=>row.file===binding.file);return file?[{id:binding.file,no:binding.no,title:binding.title,body:file.text,sourceFormat:binding.sourceFormat,revision:0,dirty:false,folderFile:file}]:[];});
            // A fresh hand-authored episode with no legacy provenance can own
            // its own original. Never attach unproven positional chapters.
            if(!rows.length&&manifest&&!current.legacyEpisodeId&&current.sourceChapterFiles===undefined&&!ep.sourceChapters?.length)rows.push({id:`episode:${ep.id}`,no:ep.no,title:current.title,body:"",sourceFormat:"novel",revision:0,dirty:false,folderFile:manifest,folderOwn:true});
            if(!rows.length){message.warning("本集原文归属尚未核实，请在工程中明确绑定章节，避免编辑另一集原文");return;}
            setChapterRows(rows);setRescriptAfterSave(false);setChapterEditTip("文件工程原文保存不会改写分镜、提示词或选片。已绑定章节可编辑正文；章节标题/素材类型保留原登记信息。");setChapterEditOpen(true);return;
        }
        if (!ep?.id) { message.warning("请先选中本集中的一集"); return; }
        setChapterLoading(true);
        try {
            const res = await getEpisodeChapters(ep.id);
            const stored: EditableChapter[] = (Array.isArray(res?.chapters) ? res.chapters : []).map((ch) => ({
                id: ch.id,
                no: Number(ch.chapterIndex ?? 0),
                title: String(ch.title || `第 ${ch.chapterIndex} 章`),
                body: String(ch.body || ""),
                sourceFormat: String(ch.sourceFormat || "novel"),
                revision: Number(ch.revision ?? 0),
                dirty: false,
            }));
            // 手工加集未绑章节且没写过原文时后端回空列表：合成同一条可写行
            // （保存走 PATCH episode-source:<epId>，真值落 drama_episodes.sourceText）。
            const wasEmpty = !stored.length;
            const rows = wasEmpty ? [{
                id: `episode-source:${ep.id}`,
                no: Number(ep.no || 1),
                title: `第 ${ep.no} 集原文`,
                body: "",
                sourceFormat: ["novel", "script", "storyboard"].includes(String(ep.sourceFormat)) ? String(ep.sourceFormat) : "novel",
                revision: 0,
                dirty: false,
            } satisfies EditableChapter] : stored;
            setChapterRows(rows);
            setRescriptAfterSave(true);
            setChapterEditTip(wasEmpty
                ? "本集还没有原文：在下方直接粘贴正文，或点「从文件导入」/拖入 TXT / Markdown；保存后勾选「保存后重新改编本集」即按新正文改编。"
                : "");
            setChapterEditOpen(true);
        } catch (error) {
            message.error(`读取章节原文失败：${error instanceof Error ? error.message : String(error)}`);
        } finally { setChapterLoading(false); }
    };

    const patchChapterRow = async (row: EditableChapter): Promise<boolean> => {
        if (!row.body.trim()) { message.error(`第 ${row.no} 章正文不能为空`); return false; }
        const buildPatch = (revision: number) => ({
            body: row.body,
            title: row.title.trim() || `第 ${row.no} 章`,
            sourceFormat: (["novel", "script", "storyboard"].includes(row.sourceFormat) ? row.sourceFormat : "novel") as DramaSourceFormat,
            expectedRevision: revision,
        });
        setChapterSavingId(row.id);
        try {
            if(studioSource.kind==="folder"){
                const folderFile=row.folderFile;
                if(!folderFile)throw Error("未核实原文文件归属");
                const max=row.folderOwn?EPISODE_SOURCE_CHARS:CHAPTER_SOURCE_CHARS;
                if(sourceCharCount(row.body)>max)throw Error(`原文超出 ${max} 字，请拆分后再保存`);
                const cleanTitle=row.title.trim();if(row.folderOwn&&(!cleanTitle||cleanTitle.length>60))throw Error("集标题不能为空且不超过60字");
                const text=row.folderOwn?JSON.stringify({...JSON.parse(folderFile.text),sourceText:row.body,sourceFormat:row.sourceFormat,title:cleanTitle},null,2)+"\n":row.body;
                const next=await studioSource.folder.saveFile({file:folderFile.file,baseline:folderFile.text,baselineHash:folderFile.sha256,text,...(!row.folderOwn?{sourceEpisodeId:ep.id}:{})});
                const saved=next.files.find(entry=>entry.file===folderFile.file);
                if(!saved)throw Error("保存回执缺少正式原文文件");
                setChapterRows(rows=>rows.map(r=>r.id===row.id?{...r,folderFile:saved,dirty:false}:r));
                return true;
            }
            let res: Awaited<ReturnType<typeof patchChapter>>;
            try {
                res = await patchChapter(row.id, buildPatch(row.revision));
            } catch (error) {
                if (!(error instanceof BackendApiError) || error.status !== 409) throw error;
                // 409：回读单章拿最新 revision，保留本地草稿重试一次（真冲突仍由后端拦截并报错）。
                const fresh = await getChapter(row.id, dramaId || undefined);
                const freshRevision = Number(fresh?.chapter?.revision ?? 0);
                setChapterRows((rows) => rows.map((r) => r.id === row.id ? { ...r, revision: freshRevision } : r));
                setChapterEditTip("检测到其他窗口修改，已回读最新版本并重试保存本章正文");
                res = await patchChapter(row.id, buildPatch(freshRevision));
            }
            const server = res.chapter;
            setChapterRows((rows) => rows.map((r) => r.id === row.id ? {
                ...r,
                title: String(server?.title ?? r.title),
                body: String(server?.body ?? r.body),
                sourceFormat: String(server?.sourceFormat ?? r.sourceFormat),
                revision: Number(server?.revision ?? r.revision),
                dirty: false,
            } : r));
            if (res.message) setChapterEditTip(res.message);
            return true;
        } catch (error) {
            message.error(`第 ${row.no} 章保存失败：${error instanceof Error ? error.message : String(error)}`);
            return false;
        } finally { setChapterSavingId(null); }
    };

    const saveChaptersAndClose = async () => {
        if (chapterSavingAll) return;
        const dirty = chapterRows.filter((r) => r.dirty);
        setChapterSavingAll(true);
        try {
            for (const row of dirty) {
                if (!await patchChapterRow(row)) return; // 单章失败留在弹窗里，不误报整体成功
            }
            setChapterEditOpen(false);
            setChapterEditVersion((v) => v + 1); // 触发原文对照重读，与改编链同一份真值
            onChanged?.();
            if (studioSource.kind === "folder") {
                message.success(dirty.length ? "原文已保存，现有制作稿与视频保持不变" : "原文未变化");
            } else if (dirty.length && rescriptAfterSave && !scriptReview) {
                message.success("原文已保存，正在按新原文重新改编");
                onRescript();
            } else {
                message.success(dirty.length ? (scriptReview ? "原文已保存；请先处理待确认的改编候选" : "原文已保存，点「重新改编」后生效") : "原文未变化");
            }
        } finally { setChapterSavingAll(false); }
    };

    const fps = authorFps(source);
    const singleShotClips = useMemo(() => singleShotClipByShot(source), [source]);

    /** 写回单镜头：commitProductionOps 读最新 revision 并做 409 回读重试，连续失焦多字段不丢写；camera 由后端深合并。 */
    const patchShot = async (shotId: string, patch: Record<string, unknown>) => {
        if (!ep?.id) return;
        setSavingShot(true);
        try {
            await commitProductionOps(ep.id as never, [{ type: "patch_director_source", entity: "shot", id: shotId, patch }]);
            message.success("镜头已保存，本段提示词与视频已标记为过期");
            onChanged?.();
        } catch (error) {
            message.error(`保存失败：${(error as Error).message}`);
        } finally {
            setSavingShot(false);
        }
    };

    /** 镜头级操作：insert_shot / delete_shot 经真实 production op 写回，成功后触发上层刷新。 */
    const submitShotOp = async (ops: ProductionOperation[], ok: string, keepOpen = false) => {
        if(ep.archived)return;
        if (!ep?.id) return;
        setSavingShot(true);
        try {
            await commitProductionOps(ep.id as never, ops);
            message.success(ok);
            if (!keepOpen) setSelectedShot(null);
            onChanged?.();
        } catch (error) {
            message.error(`操作失败：${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setSavingShot(false);
        }
    };
    const insertShot = (shotId: string, position: "before" | "after") =>
        void submitShotOp([{ type: "insert_shot", id: shotId, position }], position === "before" ? "已在前面插入镜头" : "已在后面插入镜头");
    const deleteShot = (shotId: string) => {
        const clipId = singleShotClips.get(shotId);
        if (clipId) return confirmDeleteStudioSingleShotClip(modal, t, async () => {
            setSavingShot(true);
            try {
                await deleteStudioSingleShotClip(ep, clipId, shotId);
                setSelectedShot(null);
                message.success(t("studioLayout.deleteSingleShotSuccess"));
                onChanged?.();
            } catch (error) {
                message.error(t("studioLayout.deleteSingleShotError", { error: error instanceof Error ? error.message : String(error) }));
            } finally { setSavingShot(false); }
        });
        const shot = (source?.shots as Array<Record<string, unknown>> | undefined)?.find(s => String(s.id) === shotId);
        const title = String(shot?.title || "该镜头").slice(0, 24);
        const lineCount = shot ? utterancesOfShot(source, shot).length : 0;
        const dialogue = lineCount ? `该镜头引用的 ${lineCount} 句台词会从镜头上移除。` : "";
        modal.confirm({
            title: `删除镜头「${title}」？`,
            // 影策 segment-dialog.tsx:538 的删除语义 + 本地真值（制作稿标记过期、写入 draft）。
            content: `${dialogue}删除后本段提示词与视频需要重新生成；本地制作稿会把本段标记为过期。此操作写入制作稿。`,
            okText: "删除镜头",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: () => submitShotOp([{ type: "delete_shot", id: shotId }], "镜头已删除，本段提示词与视频已标记为过期"),
        });
    };

    const confirmRescript = () => {
        if(ep.archived)return;
        if (scriptReview || rescripting) return;
        if(studioSource.kind==="folder"){onRescript();return;}
        return modal.confirm({
        title: `重新改编第 ${ep.no} 集？`,
        // 影策 script-view.tsx:101：已生成的段视频保留在版本记录中；本地真值补充制作稿段标记为过期。
        content: "会基于原文重新生成剧本、镜头与剧情段，各段提示词与视频都需要重新生成；已生成的段视频保留在版本记录中（本地制作稿会把相关段标记为过期）。",
        okText: "重新改编",
        cancelText: "取消",
        onOk: () => onRescript(),
        });
    };

    return (
        <>
        <div className={cn("grid min-h-0 flex-1 grid-cols-1 grid-rows-1 gap-3 p-2 lg:p-3", sourceOpen && "lg:grid-cols-[minmax(0,1fr)_minmax(300px,0.75fr)]")} data-studio-panel="script">
            {/* 左：本集梗概 + 钩子/悬念 + 分镜规则 + 状态 */}
            <div className={cn("min-w-0 space-y-3 overflow-y-auto [overflow-wrap:anywhere] lg:pr-1", sourceOpen && "max-lg:hidden")}>

                {scriptReview && onScriptReviewChanged ? <StudioScriptReviewPanel key={JSON.stringify([scriptReview.episodeId, scriptReview.jobId, scriptReview.operationId])} target={scriptReview} onChanged={onScriptReviewChanged} /> : null}
                <section className="rounded-lg border border-border bg-card/60 p-3 lg:p-4" data-studio-script-synopsis>
                    <div className="mb-2 flex flex-wrap items-center gap-2 text-xs font-semibold">
                        <BookOpen className="size-3.5 text-muted-foreground" /> 本集梗概
                        <Tooltip title={formatInfo.detail}>
                            <span className="cursor-help whitespace-nowrap font-normal text-muted-foreground" data-studio-source-format>素材：{formatInfo.title}</span>
                        </Tooltip>
                        <div className="ml-auto flex max-w-full flex-wrap items-center gap-3 text-[11px] font-normal text-muted-foreground max-lg:gap-2 max-lg:text-xs max-lg:[&_button]:min-h-10">
                            {scriptProcessJob ? (
                                <button type="button" onClick={() => onOpenScriptProcess?.(scriptProcessJob.id)} className="flex items-center gap-1 whitespace-nowrap transition hover:text-foreground" data-studio-process-open>
                                    <ScanSearch className={cn("size-3")} /> 改编过程
                                </button>
                            ) : null}
                            <button type="button" onClick={confirmRescript} disabled={ep.archived || rescripting || Boolean(scriptReview)} className="flex items-center gap-1 whitespace-nowrap transition hover:text-foreground disabled:opacity-50">
                                {rescripting ? <LoaderCircle className="size-3 animate-spin" /> : <Wand2 className="size-3" />} {studioSource.kind==="folder"?"交给当前 Agent 改编":rescripting ? "改编中…" : "重新改编"}
                            </button>
                            <button type="button" aria-pressed={sourceOpen} aria-label={sourceOpen ? "收起原文" : "对照原文"}
                                onClick={() => setSourceOpen((open) => !open)}
                                className="flex items-center gap-1 whitespace-nowrap transition hover:text-foreground" data-studio-source-toggle>
                                {sourceOpen ? <PanelRightClose className="size-3.5" /> : <PanelRightOpen className="size-3.5" />}
                                <span>{sourceOpen ? "收起原文" : "对照原文"}</span>
                            </button>
                        </div>
                    </div>
                    <p className="text-[13px] leading-6 text-foreground/90">
                        {d.synopsis || "改编完成后显示本集梗概。"}
                    </p>

                    {/* 影策 script-view.tsx:139-148：钩子/悬念卡常显，空值显示「—」 */}
                    <div className="mt-4 grid grid-cols-2 gap-2" data-studio-script-beats>
                        <div className="rounded-md border border-border bg-background/60 p-2.5">
                            <div className="mb-1 text-[11px] font-medium text-muted-foreground">开场钩子</div>
                            <div className="text-xs leading-5">{hook || "—"}</div>
                        </div>
                        <div className="rounded-md border border-border bg-background/60 p-2.5">
                            <div className="mb-1 text-[11px] font-medium text-muted-foreground">结尾悬念</div>
                            <div className="text-xs leading-5">{cliffhanger || "—"}</div>
                        </div>
                    </div>

                    {/* 对齐影策 script-view.tsx:149-155 的「标签 + 加粗规则 + 实际统计」三段式：
                        规则是这一行真正要读的内容，单独提亮加粗；实际统计维持辅助色，避免整行同色糊成一片。 */}
                    <div className="mt-3 flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 border-t border-border pt-2.5 text-[11px] text-muted-foreground">
                        <Clapperboard className="size-3 shrink-0 self-center" />
                        <span className="font-medium">分镜规则</span>
                        {d.rule ? <b className="font-medium text-foreground/80">{d.rule}</b> : null}<span>· {d.effective.formal?"正式规则":"尚未保存正式规则，按默认评估"} · 历史创作规则未知</span>
                        <span>· 实际 {d.shotCount} 镜 · {d.totalSec} 秒{d.shotCount ? ` · 平均 ${d.audit.metrics.averageShotSeconds?.toFixed(2)} 秒/镜 · 目标 ${d.audit.metrics.targetAverageSeconds} 秒/镜` : ""}</span>
                        {d.audit.metrics.averageDeviationPercent!==null&&Math.abs(d.audit.metrics.averageDeviationPercent)>15&&<span className="text-amber-500">偏差 {d.audit.metrics.averageDeviationPercent}% · 建议约 {d.audit.metrics.targetShotCount} 镜</span>}
                        {d.audit.findings.length>0&&<details className="w-full"><summary>查看异常镜头（{d.audit.findings.length}）</summary><div className="max-h-36 overflow-auto">{d.audit.findings.map((f,i)=><p key={i}>{f.shotId&&<button type="button" className="mr-1 underline" onClick={()=>setSelectedShot(f.shotId!)}>{f.shotId}</button>}{f.code} · {f.message}</p>)}</div></details>}
                    </div>
                </section>

                {/* 对白逐字核查（影策 script-view.tsx:271-308）：原文引号台词逐句核对镜头台词 */}
                <DialogueCheckNotice sourceLines={dialogueSourceLines} shotLines={dialogueShotLines} busy={Boolean(ep.archived || rescripting || scriptReview)} onRescript={confirmRescript} />

                {/* 按场次组织的镜头列表（对齐影策 ScriptView）：点镜头联动右侧原文定位 */}
                {sp.scenes.length ? (
                    <section className="rounded-lg border border-border bg-card/60 p-3" data-studio-script-screenplay>
                        <div className="mb-2 flex items-center gap-2 text-xs font-semibold">
                            <Clapperboard className="size-3.5 text-muted-foreground" /> 镜头列表
                            <span className="font-normal text-muted-foreground">按场次组织 · 点选镜头定位原文并原地编辑</span>
                        </div>
                        <div className="space-y-2">
                            {sp.scenes.map((scene) => {
                                const shot = scene.shots.find(item => item.id === selectedShot);
                                return (
                                    <ScriptScene key={`${scene.key}-${scene.no}`} scene={scene} selectedShot={shot} onToggle={toggleShot}>
                                        {shot ? (
                                            <div className="border-t border-border px-2.5 pb-2 pt-4" data-studio-shot-editor onClick={(e) => e.stopPropagation()}>
                                                <ShotEditor
                                                    key={shot.id}
                                                    shot={shot}
                                                    fps={fps}
                                                    busy={Boolean(ep.archived||savingShot)}
                                                    isFirst={sp.scenes[0]?.shots[0]?.id === shot.id}
                                                    onPatch={(patch) => void patchShot(shot.id, patch)}
                                                    onDialogueSave={(changes) => void submitShotOp(
                                                        changes.map(change => ({
                                                            type: "update_shot_dialogue" as const,
                                                            shotId: shot.id,
                                                            ...(change.dialogueIndex !== undefined ? { dialogueIndex: change.dialogueIndex } : {}),
                                                            ...(change.utteranceId ? { utteranceId: change.utteranceId } : {}),
                                                            text: change.text,
                                                            ...(change.speaker ? { speaker: change.speaker } : {}),
                                                        })),
                                                        "台词已保存，本段提示词与视频已标记为过期",
                                                        true,
                                                    )}
                                                    onDone={() => setSelectedShot(null)}
                                                />
                                                <StudioSceneReference ep={ep} dramaId={dramaId} shotId={shot.id} disabled={Boolean(ep.archived||savingShot)} onChanged={onChanged} />
                                                <StudioShotReferences ep={ep} dramaId={dramaId} shotId={shot.id} disabled={Boolean(ep.archived||savingShot)} />
                                                {/* 对齐影策 ScriptView：选中镜头展开后的 4 个操作中的 3 个（前插/后插/删除），写回真实 production op。 */}
                                                <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border pt-2" data-studio-shot-actions>
                                                    <button type="button" disabled={savingShot} onClick={() => insertShot(shot.id, "before")}
                                                        className="flex h-6 items-center gap-1 rounded border border-border px-1.5 text-[10px] text-muted-foreground transition hover:bg-muted/60 disabled:opacity-50"
                                                        data-studio-shot-insert-before>
                                                        <ArrowUpToLine className="size-3" /> 在前面插入镜头
                                                    </button>
                                                    <button type="button" disabled={savingShot} onClick={() => insertShot(shot.id, "after")}
                                                        className="flex h-6 items-center gap-1 rounded border border-border px-1.5 text-[10px] text-muted-foreground transition hover:bg-muted/60 disabled:opacity-50"
                                                        data-studio-shot-insert-after>
                                                        <ArrowDownToLine className="size-3" /> 在后面插入镜头
                                                    </button>
                                                    {onDiscussShot ? (
                                                        <button type="button" onClick={() => onDiscussShot(shot as unknown as { title?: string; visual?: string; camera?: unknown; duration_seconds?: number; dialogues?: unknown })}
                                                            className="flex h-6 items-center gap-1 rounded border border-border px-1.5 text-[10px] text-muted-foreground transition hover:bg-muted/60"
                                                            data-studio-shot-discuss>
                                                            <MessageCircle className="size-3" /> 跟导演讨论
                                                        </button>
                                                    ) : null}
                                                    <button type="button" disabled={savingShot} onClick={() => deleteShot(shot.id)}
                                                        className="flex h-6 items-center gap-1 rounded border border-rose-200 px-1.5 text-[10px] text-rose-600 transition hover:bg-rose-50 disabled:opacity-50 dark:border-rose-500/30 dark:hover:bg-rose-500/10"
                                                        data-studio-shot-delete>
                                                        <Trash2 className="size-3" /> {singleShotClips.has(shot.id) ? t("studioLayout.deleteSingleShotAction") : "删除镜头"}
                                                    </button>
                                                </div>
                                            </div>
                                        ) : null}
                                    </ScriptScene>
                                );
                            })}
                        </div>
                    </section>
                ) : null}

                {/* 影策 detail.tsx:374-408 的结构化待机态：改编中/失败/未开始各给对应标题与下一步。
                    本地无 production.status（暂停/排队在影策是后端记录），故只做有真值的三态。 */}
                {!sp.scenes.length ? (
                    <section className="flex flex-col items-center rounded-lg border border-border bg-card/40 px-4 py-10 text-center" data-studio-script-empty>
                        <div className="mb-3 flex size-14 items-center justify-center rounded-full border border-border">
                            {rescripting ? <LoaderCircle className="size-6 animate-spin text-muted-foreground/50" /> : <Clapperboard className="size-6 text-muted-foreground/50" />}
                        </div>
                        <div className="text-sm font-medium">{scriptReview ? t("studioScriptReview.pending") : episodeError ? "本集改编未完成" : rescripting ? "正在编写剧本与分镜" : "本集剧本尚未编写"}</div>
                        <p className="mt-1.5 max-w-xs text-[11px] leading-5 text-muted-foreground">
                            {episodeError ? "改编失败，原因见「本集异常」；可重新改编本集，或在底部队列重试。" : rescripting ? "剧本按场次切分，每场列出镜头与台词；右侧可以先读本集对应的小说原文。" : "改编完成后这里会按场次列出镜头与台词；右侧可以先读本集对应的小说原文。"}
                        </p>
                        <button type="button" onClick={confirmRescript} disabled={rescripting || Boolean(scriptReview)} className="mt-4 flex h-8 items-center gap-1.5 rounded-md bg-foreground px-4 text-xs font-medium text-background transition hover:opacity-90 disabled:opacity-60">
                            {rescripting ? <LoaderCircle className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                            {studioSource.kind==="folder"?"交给当前 Agent 改编":rescripting ? "改编中…" : "重新改编本集"}
                        </button>
                    </section>
                ) : null}
            </div>

            {/* 右：原文对照（影策 sourceOpen：可收起整栏，不影响原文真值） */}
            {sourceOpen ? (
            <section className="flex min-h-0 min-w-0 flex-col rounded-lg border border-border bg-card/40" data-studio-script-source>
                <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1 text-xs font-medium lg:py-2">
                    <span className="hidden items-center gap-2 lg:flex"><BookOpen className="size-3.5 text-muted-foreground" /> 原文对照</span>
                    <button type="button" data-studio-source-back onClick={() => setSourceOpen(false)}
                        className="flex h-10 items-center gap-1 text-sm font-medium text-primary lg:hidden">
                        <ChevronLeft className="size-4" /> {t("studioLayout.backToScript")}
                    </button>
                    {sourceChapters.length > 1 ? (
                        <select aria-label="原文章节" value={activeChapter ?? ""} onChange={event => selectChapter(Number(event.target.value))}
                            className="h-10 min-w-0 flex-1 truncate rounded-md border border-border bg-background px-1.5 text-xs lg:hidden">
                            {sourceChapters.map(ch => <option key={ch.no} value={ch.no}>{ch.title} · {ch.body.length.toLocaleString()} 字</option>)}
                        </select>
                    ) : null}
                    <div className="ml-auto flex shrink-0 items-center gap-2">
                        <button type="button" disabled={ep.archived} onClick={() => void openChapterEdit()} className="text-[11px] font-medium text-muted-foreground transition hover:text-foreground max-lg:min-h-10 max-lg:text-xs" data-studio-chapter-edit-open>按章编辑</button>
                    </div>
                </div>
                {sourceChapters.length > 1 ? (
                    <div className="hidden shrink-0 gap-1 overflow-x-auto border-b border-border px-2 py-1.5 lg:flex" role="tablist" aria-label="原文章节" data-studio-source-tabs>
                        {sourceChapters.map((ch) => (
                            <button key={ch.no} type="button" role="tab" aria-selected={activeChapter === ch.no} onClick={() => selectChapter(ch.no)}
                                className={cn("shrink-0 rounded px-2 py-0.5 text-[11px] transition", activeChapter === ch.no ? "bg-primary/15 text-foreground" : "text-muted-foreground hover:bg-muted/50")}>
                                {ch.title}
                                {/* 影策 script-view.tsx:351：章节 tab 带字数（从本文 body 派生，真值不是伪造字段） */}
                                <span className="ml-1 font-normal opacity-60">{ch.body.length.toLocaleString()} 字</span>
                            </button>
                        ))}
                    </div>
                ) : null}
                <div className={cn("flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5 text-[11px] text-muted-foreground", sourceChapters.length > 1 && !selectedShot && "max-lg:hidden")}>
                    <span>{activeChapter != null ? `第 ${activeChapter} 章` : `第 ${ep.no} 段`}</span><span>{fullText.length.toLocaleString()} 字</span>
                    {selectedShot ? <span className="ml-auto min-w-0 truncate text-rose-500">已定位镜头 {selectedShot}</span> : null}
                </div>
                <div key={sourceKey + ":" + activeChapter} className="min-h-0 flex-1 overflow-y-auto px-3 py-2 [overflow-wrap:anywhere]" data-studio-source-text aria-busy={sourceLoading}>
                    {fullText ? (
                        <p className="whitespace-pre-wrap text-sm leading-6 text-foreground/85 lg:text-xs">
                            {sourceHit >= 0 ? (
                                <>{fullText.slice(0, sourceHit)}<mark ref={markRef} className="rounded bg-amber-500/30 px-0.5 text-inherit">{fullText.slice(sourceHit, sourceHit + sourceHitLen)}</mark>{fullText.slice(sourceHit + sourceHitLen)}</>
                            ) : fullText}
                        </p>
                    ) : sourceLoading ? (
                        <div className="flex h-full items-center justify-center gap-2 text-center text-xs text-muted-foreground" role="status" data-studio-source-loading>
                            <LoaderCircle className="size-3.5 animate-spin" aria-hidden /> 正在读取章节原文…
                        </div>
                    ) : (
                        <div className="flex h-full items-center justify-center text-center text-xs text-muted-foreground">
                            本集还没有关联原文章节。可在「按章编辑」补充原文。
                        </div>
                    )}
                </div>
                <div className={cn("shrink-0 border-t border-border px-3 py-1.5 text-[10px] text-muted-foreground", !selectedShot && "max-lg:hidden")}>
                    {selectedShot && fullText && sourceHit < 0 ? "当前镜头的出处不在这一章，可切换章节查看" : sourceHit >= 0 ? "已高亮当前镜头的原文出处" : "点选左侧镜头，自动定位对应原文"}
                </div>
            </section>
            ) : null}
            {/* 影策 episode-source.tsx:298 SourceEditModal okText：保存并重新改编 / 保存原文（建集按钮文案不适用于编辑）。 */}
            <Modal
                title="按章编辑原文"
                open={chapterEditOpen}
                data-studio-chapter-edit-modal
                onCancel={() => setChapterEditOpen(false)}
                onOk={() => void saveChaptersAndClose()}
                okText={rescriptAfterSave && !scriptReview ? "保存并重新改编" : "保存原文"}
                okButtonProps={{ disabled: chapterLoading || chapterSavingAll || !chapterRows.length }}
                confirmLoading={chapterSavingAll || chapterLoading}
                width={980}
                destroyOnClose
            >
                {/* 影策 SourceComposer：标题 + 一句副标题，操作方法放控件本身；
                    不再把「改的是 source_chapters.body、拖入规则、切换后如何」写成一大段说明。 */}
                <p className="mb-2 text-xs text-muted-foreground">改的是本集各章原文；已写好的剧本不变，重新改编后才按新正文重写。可直接粘贴，或把 TXT / Markdown / CSV / TSV 拖进正文框（≤2MB）。</p>
                {chapterEditTip ? <p className="mb-2 rounded border border-border bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground" data-studio-chapter-edit-tip>{chapterEditTip}</p> : null}
                {chapterLoading ? <p className="py-6 text-center text-xs text-muted-foreground">读取章节原文…</p> : null}
                {/* 影策 episode-source.tsx:110-120：左栏只有一份「{素材类型}怎么写」，逐章重复会把正文挤到折叠线以下。
                    这里按整集口径（首章素材类型）放一份；某章被单独改成其它类型时，才在该章内补它自己的指南。 */}
                {!chapterLoading && chapterRows.length ? (
                    <div className="mb-2 rounded border border-border/60 bg-muted/30 px-2 py-1.5 text-[10px] leading-5 text-muted-foreground" data-studio-chapter-guide-top>
                        <span className="font-semibold text-foreground/80">{formatTruthOf(chapterRows[0].sourceFormat).title}怎么写</span>
                        <ul className="ml-4 list-disc">
                            {formatTruthOf(chapterRows[0].sourceFormat).guide.map((line) => <li key={line}>{line}</li>)}
                        </ul>
                    </div>
                ) : null}
                <div className="max-h-[58vh] space-y-3 overflow-y-auto pr-1" data-studio-chapter-edit-list>
                    {chapterRows.map((row) => (
                        <div key={row.id} className="rounded-md border border-border bg-background/40 p-2.5" data-studio-chapter-row={row.id}>
                            <div className="mb-1.5 flex items-center gap-2 text-[11px]">
                                <span className="shrink-0 font-semibold">第 {row.no} 章</span>
                                <Input
                                    value={row.title}
                                    disabled={studioSource.kind==="folder"&&!row.folderOwn}
                                    onChange={(e) => setChapterRows((rows) => rows.map((r) => r.id === row.id ? { ...r, title: e.target.value, dirty: true } : r))}
                                    maxLength={row.folderOwn?60:200}
                                    aria-label={`第 ${row.no} 章标题`}
                                    className="h-6 max-w-[240px] flex-1 text-[11px]"
                                />
                                <select
                                    value={row.sourceFormat}
                                    disabled={studioSource.kind==="folder"&&!row.folderOwn}
                                    onChange={(e) => setChapterRows((rows) => rows.map((r) => r.id === row.id ? { ...r, sourceFormat: e.target.value, dirty: true } : r))}
                                    aria-label={`第 ${row.no} 章素材类型`}
                                    className="h-6 rounded border border-border bg-background px-1 text-[11px] text-foreground"
                                    data-studio-chapter-format={row.id}
                                >
                                    <option value="novel">小说原文</option>
                                    <option value="script">剧本</option>
                                    <option value="storyboard">分镜</option>
                                </select>
                                <span className="shrink-0 text-muted-foreground" data-studio-chapter-chars={row.id}>{sourceCharCount(row.body).toLocaleString()} 字</span>
                                <button
                                    type="button"
                                    onClick={() => { chapterImportTarget.current = row.id; chapterFileInputRef.current?.click(); }}
                                    title="从 TXT/Markdown/CSV/TSV 文件导入本章正文（≤2MB）"
                                    className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground transition hover:bg-muted/60"
                                    data-studio-chapter-import={row.id}
                                >
                                    <FileUp className="mr-0.5 inline size-3" />从文件导入
                                </button>
                                {row.dirty ? <span className="shrink-0 text-amber-500">未保存</span> : null}
                                <button
                                    type="button"
                                    disabled={Boolean(chapterSavingId) || !row.dirty}
                                    onClick={() => void patchChapterRow(row)}
                                    title="保存本章原文与素材类型；配合下方勾选可立即重新改编本集"
                                    className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground transition hover:bg-muted/60 disabled:opacity-40"
                                    data-studio-chapter-save={row.id}
                                >
                                    {chapterSavingId === row.id ? "保存中…" : chapterCommitLabel(row.sourceFormat)}
                                </button>
                            </div>
                            {/* 与整集口径不同才在本章内单独提示写法（常规情况顶部已有一份）。 */}
                            {row.sourceFormat !== chapterRows[0]?.sourceFormat ? (
                                <div className="mb-1.5 rounded border border-border/60 bg-muted/30 px-2 py-1.5 text-[10px] leading-5 text-muted-foreground" data-studio-chapter-guide={row.id}>
                                    <span className="font-semibold text-foreground/80">{formatTruthOf(row.sourceFormat).title}怎么写</span>
                                    <ul className="ml-4 list-disc">
                                        {formatTruthOf(row.sourceFormat).guide.map((line) => <li key={line}>{line}</li>)}
                                    </ul>
                                </div>
                            ) : null}
                            <Input.TextArea
                                value={row.body}
                                onChange={(e) => setChapterRows((rows) => rows.map((r) => r.id === row.id ? { ...r, body: e.target.value, dirty: true } : r))}
                                autoSize={{ minRows: 5, maxRows: 12 }}
                                placeholder={`${formatTruthOf(row.sourceFormat).placeholder}\n\n也可以把 TXT / Markdown 文件拖到这里。`}
                                onDragOver={(e) => e.preventDefault()}
                                onDrop={(e) => { e.preventDefault(); const file = e.dataTransfer.files?.[0]; if (file) void importChapterFile(file, row.id); }}
                                aria-label={`第 ${row.no} 章正文`}
                                data-studio-chapter-body={row.id}
                            />
                        </div>
                    ))}
                    {!chapterRows.length && !chapterLoading ? <p className="py-6 text-center text-xs text-muted-foreground">本集没有可编辑的章节原文</p> : null}
                </div>
                <input ref={chapterFileInputRef} type="file" accept=".txt,.md,.markdown,.csv,.tsv,text/plain,text/markdown" className="hidden" data-studio-chapter-file
                    onChange={(e) => { const file = e.target.files?.[0]; const rowId = chapterImportTarget.current; e.target.value = ""; if (file && rowId) void importChapterFile(file, rowId); }} />
                {studioSource.kind!=="folder"&&<div className="mt-3 flex items-center gap-2 border-t border-border pt-2">
                    <Checkbox checked={rescriptAfterSave && !scriptReview} disabled={Boolean(scriptReview)} onChange={(e) => setRescriptAfterSave(e.target.checked)} data-studio-chapter-rescript>
                        保存后重新改编本集
                    </Checkbox>
                    <span className="text-[10px] text-muted-foreground">勾选才按新正文重新改编</span>
                </div>}
            </Modal>
        </div>
        </>
    );
}

/** 影策 dialogue_check.go 的前端等价：去引号/空白/标点后小写，用于逐字比对。 */
function dialogueKey(line: string): string {
    return String(line || "").replace(/[\s"'“”"'「」『』《》〈〉,，。.!！?？:：;；、\u2014\u2026\-]/g, "").toLowerCase();
}
/** 从小说原文提取引号台词，去重、过滤元指令（对齐影策 quotedLines）。 */
function quotedSourceLines(text: string): string[] {
    const result: string[] = [];
    const re = /[「『“"]([^「」『』“”"]{2,120})[」』”"]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
        const line = m[1].trim();
        const key = dialogueKey(line);
        if (!key) continue;
        if (/第.章|本节|此处|如下|台词如下|旁白说明/.test(line)) continue;
        // 对齐影策 dialogue_check.go:72：不足 4 字且不带句读的引号多是专有名词/强调/拟声
        // （所谓的"天才"、"哐当"），不算台词，不参与逐字核查告警。
        if ([...key].length < 4 && !/[，。！？…!?,~～、；]/.test(line)) continue;
        result.push(line);
    }
    return result;
}
/** 没在镜头台词里逐字出现的原文台词（镜头台词按顺序拼接，长句拆镜不算缺失）。 */
function missingDialogue(sourceLines: string[], shotLines: string[]): string[] {
    const all = shotLines.map(dialogueKey).join("");
    let cursor = 0;
    return sourceLines.filter(line => {
        const key = dialogueKey(line);
        if (!key) return false;
        const at = all.indexOf(key, cursor);
        if (at < 0) return true;
        cursor = at + key.length;
        return false;
    });
}
/** 对白逐字核查告警条：数据来自本集原文引号台词 + 镜头 dialogues（影策 script-view.tsx:271-308）。 */
function DialogueCheckNotice({ sourceLines, shotLines, busy, onRescript }: { sourceLines: string[]; shotLines: string[]; busy: boolean; onRescript: () => void }) {
    const [expanded, setExpanded] = useState(false);
    const missing = useMemo(() => missingDialogue(sourceLines, shotLines), [sourceLines, shotLines]);
    if (!sourceLines.length) return null;
    if (!missing.length) {
        return <div className="flex items-center gap-2 rounded-md border border-border bg-foreground/[0.02] px-3 py-2 text-[11px] text-muted-foreground" data-studio-dialogue-check="ok">
            <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-500" /> 原文 {sourceLines.length} 句台词都已逐字保留在镜头对白里
        </div>;
    }
    const shown = expanded ? missing : missing.slice(0, 3);
    return <div className="rounded-md border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-[11px]" role="status" data-studio-dialogue-check="missing">
        <div className="flex items-center gap-2 font-medium text-amber-600 dark:text-amber-400">
            <AlertTriangle className="size-4 shrink-0" />
            <strong>原文 {sourceLines.length} 句台词中 {missing.length} 句未逐字保留在镜头对白里</strong>
            <span className="flex-1" />
            <button type="button" disabled={busy} onClick={onRescript} className="rounded border border-amber-500/40 px-2 py-0.5 text-[10px] transition hover:bg-amber-500/10 disabled:opacity-50">重新改编</button>
        </div>
        <p className="mt-1 text-[10px] text-muted-foreground">可能被删掉或改写了。可以点镜头直接改台词、插入镜头补上，或重新改编本集。</p>
        <ul className="mt-1 space-y-0.5">{shown.map((line, i) => <li key={i} className="text-amber-700 dark:text-amber-300">「{line}」</li>)}</ul>
        {missing.length > 3 ? <button type="button" onClick={() => setExpanded(v => !v)} className="mt-1 text-[10px] text-amber-600 underline-offset-2 hover:underline dark:text-amber-400">{expanded ? "收起" : `展开全部（显示前 3 句）`}</button> : null}
    </div>;
}

/** 影策 drama-shared.tsx:168-171 formatClock：保留一位小数（0:33.5），不是整数秒。 */
function formatSec(sec: number): string {
    const seconds = Math.max(0, sec);
    return `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, "0")}`;
}
/** 影策 segment-parts.tsx:10 secondsLabel：整数秒不带 .0（3s），小数才保留一位（3.5s）。 */
function formatClipSec(sec: number): string {
    const seconds = Math.round(Math.max(0, Number(sec) || 0) * 10) / 10;
    return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}
/** 影策 lib/relative-time.ts:14-25 formatRelativeTime：版本行相对时间，绝对时间放 title。 */
function formatRelativeTime(value: string | undefined, now: number = Date.now()): string {
    if (!value) return "未知时间";
    const ts = Date.parse(value);
    if (!Number.isFinite(ts)) return "未知时间";
    const elapsed = Math.max(0, now - ts);
    if (elapsed < 60_000) return "刚刚";
    if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} 分钟前`;
    if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)} 小时前`;
    if (elapsed < 7 * 86_400_000) return `${Math.floor(elapsed / 86_400_000)} 天前`;
    return new Date(ts).toLocaleDateString("zh-CN", { month: "long", day: "numeric" });
}

/** Use the archived size without opening the video. Legacy archives probe
 * only once the poster settles; the same element provides the fallback frame. */
export function SegmentCoverImage({ url, index, dimensions }: { url: string; index: number; dimensions?: StudioVideoDimensions }) {
    const [target, visible] = useNearStudioList<HTMLSpanElement>(index < 3);
    const [state, setState] = useState<"loading" | "ready" | "fallback" | "missing">("loading");
    const [fallbackReady, setFallbackReady] = useState(false);
    const [decodedSize, setDecodedSize] = useState<StudioVideoDimensions | undefined>();
    const size = dimensions ?? decodedSize;
    const fallback = state === "fallback";
    const showProbe = visible && (fallback || (state === "ready" && !dimensions));
    return (
        <span ref={target} className="absolute inset-0">
            {state === "loading" || state === "ready" ? (
                <img src={visible ? `${url}&poster=1` : undefined} alt="" loading={index < 3 ? "eager" : "lazy"} decoding="async"
                    className="pointer-events-none size-full object-cover"
                    onLoad={() => setState("ready")}
                    onError={() => setState("fallback")}
                    data-studio-segment-poster />
            ) : null}
            {showProbe && <video src={url} preload={fallback ? "auto" : "metadata"} muted playsInline aria-hidden tabIndex={-1}
                className={fallback && fallbackReady
                    ? "pointer-events-none absolute inset-0 size-full object-cover"
                    : "pointer-events-none absolute left-0 top-0 size-px opacity-0"}
                data-studio-segment-resolution-probe data-studio-cover-fallback={fallback && fallbackReady ? "" : undefined}
                onLoadedMetadata={({ currentTarget: { videoWidth, videoHeight } }) =>
                    setDecodedSize(videoWidth > 0 && videoHeight > 0 ? { width: videoWidth, height: videoHeight } : undefined)}
                onLoadedData={() => { if (fallback) setFallbackReady(true); }}
                onError={() => { setDecodedSize(undefined); if (fallback) setState("missing"); }} />}
            <span data-studio-segment-resolution
                className={cn("pointer-events-none absolute left-1 top-1 z-[1] rounded px-1 text-[11px] font-semibold leading-[15px] tabular-nums text-white",
                    size && state !== "missing" ? "bg-black/60" : "bg-transparent")}>{size && state !== "missing" ? `${size.width} × ${size.height}` : null}</span>
            {state === "loading" || (fallback && !fallbackReady) ? (
                <span className="pointer-events-none absolute inset-0 animate-pulse bg-gradient-to-r from-muted/20 via-muted/50 to-muted/20" aria-hidden data-studio-cover-shimmer />
            ) : state === "missing" ? (
                <span className="pointer-events-none absolute inset-0 flex items-center justify-center gap-1.5 bg-muted/40 text-[10px] text-muted-foreground" data-studio-cover-error>
                    <Film className="size-3.5" aria-hidden /> 暂无封面
                </span>
            ) : null}
        </span>
    );
}

/** Only mounted visible/nearby cells ask the backend to decode a frame. */
function FinalShotPoster({ clipKey, localStart, seconds }: { clipKey: string; localStart: number; seconds: number }) {
    const [target, visible] = useNearStudioList<HTMLSpanElement>();
    const [failed, setFailed] = useState(false);
    const sampleTime = localStart + Math.min(0.12, Math.max(0, seconds / 2));
    return <span ref={target} className="block size-full">
        {visible && !failed ? <img src={backendVideoPosterUrl(clipKey, sampleTime)} alt="" decoding="async"
            className="size-full object-cover" onError={() => setFailed(true)} data-studio-shot-poster />
            : failed ? <span className="grid size-full place-items-center text-[9px] text-muted-foreground">暂无画面</span> : null}
    </span>;
}

/** 两个滚动区复用同一预取距离；浏览器原生 lazy 在长分镜表中还会取数屏外的图。 */
function useNearStudioList<T extends HTMLElement>(eager = false) {
    const target = useRef<T>(null);
    const [visible, setVisible] = useState(false);
    useEffect(() => {
        if (eager || visible) return;
        const cell = target.current;
        if (!cell) return;
        if (typeof IntersectionObserver === "undefined") { setVisible(true); return; }
        const observer = new IntersectionObserver(([entry]) => {
            if (entry?.isIntersecting) { setVisible(true); observer.disconnect(); }
        }, { root: cell.closest("[data-studio-preview-list], [data-studio-board-list]"), rootMargin: "100px 0px" });
        observer.observe(cell);
        return () => observer.disconnect();
    }, [eager, visible]);
    return [target, eager || visible] as const;
}

function BoardThumb({ storageKey, url, label, dim, firstFrame }: {
    storageKey: string; url: string; label: string; dim?: boolean; firstFrame?: boolean;
}) {
    const [target, visible] = useNearStudioList<HTMLSpanElement>();
    return <span ref={target} className="block size-full">
        {visible && <img src={storageKey ? backendThumbUrl(storageKey, 160) : url} alt={label}
            className={cn("size-full object-cover", dim && "opacity-45")} decoding="async" loading="lazy"
            data-studio-card-first-frame-thumb={firstFrame} />}
    </span>;
}

/** 影策「分镜/board」页数据：统计条 + 剧情段卡片 + 参考图，全部从真实制作稿派生。 */
/** 段卡片镜头预览：画面描述与台词分成两栏真值。
 *  影策 storyboard.tsx:163-172 单镜卡片是「画面描述一行 + 台词一行」，不是二选一；
 *  之前只有台词时把画面描述吞掉了，卡片就只剩台词。 */
function shotPreview(sh: Row, lines: ShotUtteranceLine[], no: number, effectiveSceneName: string) {
    const first = lines[0];
    const dialogue = String(first?.text || "").trim();
    const speaker = dialogue ? String(first?.speaker || "旁白") : "";
    const action = str(sh.visual || sh.action || sh.imagePrompt || "");
    return {
        shot: sh, lines, effectiveSceneName,
        no,
        speaker,
        action: action || "未描述画面",
        dialogue,
    };
}

/** 把制作稿 draft 投影成段卡片数据（含后端 segment.state 真值接线）；导出供 gap C 契约测试直接验证。 */
/** 卡片徽标的紧凑文案（影策 .drama-sg-status 只有 2-4 个字）：去掉「视频」前缀与括号原因，完整文案留在 Tooltip。 */
export function compactStateLabel(label: string) {
    return label.replace(/（[^）]*）/g, "").replace(/^视频/, "").trim() || label;
}

export function boardData(production: EpisodeProduction | undefined, clipMedia: readonly StudioClipMedia[] = [], clipFailureByTarget: Readonly<Record<string, string>> = {}, assetNames: Readonly<Record<string, string>> = {}, promptWritingById: Readonly<Record<string, PromptWritePhase>> = {}, promptWriteErrorsById: Readonly<Record<string, string>> = {}, reviewReadiness?: EpisodeReviewReadiness) {
    const draft = (production?.draft || {}) as Record<string, unknown>;
    const director = (draft.director || {}) as Record<string, unknown>;
    const source = (director.source || {}) as Source;
    const shots = rows(source.shots);
    const segments = rows(source.segments);
    const artifacts = rows(director.artifacts);
    const h3ByTarget = new Map<string, Row>();
    for (const a of artifacts) if (str(a.kind) === "h3" && str(a.targetId)) h3ByTarget.set(str(a.targetId), a);
    // 段卡片视频主视觉：clipMedia.targetId 是画布 H3 段的 draft 段 id（segId），按它关联真实产物。
    // 没匹配到就不填 URL——卡片显示占位，不拿别段视频冒充。
    const clipByTarget = uniqueClipMediaByTarget(clipMedia);
    const shotById = new Map<string, Row>();
    const numberByShot = studioShotNumbers(shots);
    const shotsBySegment = new Map<string, Row[]>();
    for (const sh of shots) {
        if (str(sh.id)) shotById.set(str(sh.id), sh);
        const group = shotsBySegment.get(str(sh.segment_id));
        if (group) group.push(sh);
        else shotsBySegment.set(str(sh.segment_id), [sh]);
    }
    const subjects = rows(source.subject_registry);
    const scenes = rows(source.scene_registry);
    const speakers = speakerRegistryOf(source, subjects);
    const effectiveSceneName = shotSceneNameResolver(source, (director.shotInputs || {}) as Row, subjects, scenes);
    const sceneName = new Map<string, string>();
    for (const sc of scenes) if (str(sc.id)) sceneName.set(str(sc.id), sceneDisplayName(str(sc.name || sc.heading || sc.title)));
    for (const sc of rows(source.script_scenes)) {
        const id = str(sc.scene_id || sc.id);
        const name = sceneDisplayName(str(sc.scene_name || sc.heading || sc.title));
        if (id && name) sceneName.set(id, name);
    }
    const fps = authorFps(source);
    const shotSec = (sh: Row) => authorDurationSeconds(sh, source);
    const totalSec = shots.reduce((s, sh) => s + shotSec(sh), 0);

    const currentReview = new Map(reviewReadiness?.segments.map(segment => [segment.segmentId, segment]));
    const cards = segments.map((seg, idx) => {
        const segId = str(seg.id);
        const ids = (Array.isArray(seg.shot_ids) ? seg.shot_ids : []).map(str).filter(Boolean);
        const segShots = ids.map(id => shotById.get(id)).filter(Boolean) as Row[];
        const shotsList = segShots.length ? segShots : shotsBySegment.get(segId) || [];
        // 与卡片一起派生，预览和段编辑器复用同一份对白；输入提示词、切换选区不再扫描源稿。
        const shotViews = shotsList.map(sh => shotPreview(sh, utterancesOfShot(source, sh, speakers), numberByShot.get(sh)!, effectiveSceneName(sh)));
        const sec = shotsList.reduce((s, sh) => s + shotSec(sh), 0);
        const art = h3ByTarget.get(segId);
        const clip = clipByTarget.get(segId);
        const clipKey = str(clip?.storageKey);
        // 只有本段真实 video: 产物才给 URL；其余段保持空串走占位分支。
        const videoUrl = clip?.folderVideoUrl || (clip?.outputState !== "archive_missing" && clipKey.startsWith("video:")
            ? backendMediaUrl(clipKey) + (clip?.reviewOutputSha256 ? `&reviewSha256=${encodeURIComponent(clip.reviewOutputSha256)}` : "") : "");
        const videoInputOutdated = Boolean(clip?.inputOutdated || clip?.outputState === "outdated");
        const rawClipStatus = str(clip?.status);
        // 单一派生：最新子任务终态覆盖画布 status（loading 残留不再让卡片冒充生成中）。
        const effectiveVideoStatus = clip
            ? resolveEffectiveClipStatus({
                clipStatus: rawClipStatus,
                taskStatus: clip.pipelineVideoJob?.status || str(clip.canvasTaskStatus),
                inputOutdated: videoInputOutdated,
                hasVideo: clip.outputState === "current",
                taskLookupComplete: clip.canvasTaskLookupComplete === true,
            })
            : rawClipStatus;
        const currentVideoExecution = Boolean(clip?.pipelineVideoJob || clip?.canvasTaskId);
        const backendVideoStatus = str((seg.state as StudioSegmentState | undefined)?.videoStatus);
        const verifiedTaskState = currentVideoExecution || Boolean(clip?.canvasTaskLookupComplete && (BUSY_VIDEO_STATUSES.has(backendVideoStatus)
            || effectiveVideoStatus === "cancelled"));
        // Backend state is a separate read and can lag a current task's transition.
        // A complete disambiguated task read retires stale busy; terminal states
        // still depend on verified media, never on task success alone.
        const videoStatus = verifiedTaskState ? effectiveVideoStatus
            : str(backendVideoStatus || effectiveVideoStatus);
        // 画布 H3 节点级失败原因是本地真值，命名与 state.videoError 区分开，避免两处失败原因混淆。
        const clipError = str(clip?.errorDetails).trim() || str(clipFailureByTarget[segId]).trim();
        const videoDuration = Number(clip?.duration || 0) || sec;
        // 生成和编辑使用同一份画布正文。历史编译快照不能覆盖空画布段。
        const prompt = str(clip?.prompt).trim() ? str(clip?.prompt) : "";
        const canvasRefs = Array.isArray(clip?.referenceBindings) ? rows(clip.referenceBindings).filter(ref => ref.enabled !== false) : undefined;
        // 后端派生真值：draft segment.state 挂 promptStatus/wait/upstream/references；无 state 时全部缺省，不编造。
        const segState = seg.state && typeof seg.state === "object" && !Array.isArray(seg.state) ? seg.state as StudioSegmentState : undefined;
        const stateRefs: StudioSegmentState["references"] = Array.isArray(segState?.references) ? segState!.references! : [];
        // 影策语义：拆镜完成就有「参考图N」占位 chip。画布绑定优先，未写入时回退后端读时占位投影，
        // 再回退 artifact 编译快照；占位条目的 storageKey 为空，前端不伪造 URL。
        const refs = canvasRefs !== undefined ? canvasRefs
            : stateRefs.length ? stateRefs.map((ref) => ({
                id: str(ref.assetId) || str(ref.label), label: str(ref.label),
                storageKey: str(ref.storageKey), ordinal: ref.ordinal,
                order: typeof ref.ordinal === "number" ? ref.ordinal - 1 : undefined,
                assetId: str(ref.assetId), nodeId: "", sourceNodeId: "", url: "", role: "", name: "",
            }))
                : rows(art?.references);
        // 编号真值见 studio-reference-ordinals：编译序号 > label 编号 > 最大号 +1，非图片不占号。
        // 之前用数组下标兜底，视频/音频绑定和没有编译条目的绑定会撞号（实测 445 段里 102 段出现
        // 「两个参考图 2」），正文 <Picture 3> 因此匹配不到引用条、灰显成「参考」。
        const assigned = assignReferenceOrdinals(refs as Array<Record<string, unknown>>, clip?.authoredOrdinals);
        const mediaTypes = assigned.map(item => item.media);
        const ordinals = assigned.map(item => item.ordinal);
        const submission = matchingSubmissionPlan(clip, segState) ?? clip?.localSceneSubmission;
        const sheet = submission?.sheet;
        const cardSceneAliases = submission?.aliases ?? clip?.localSceneAliases;
        const thumbnails = refs.map((r, ri) => {
            const rawLabel = str(r.label);
            const bindingId = str(r.id || ("bindingId" in r ? r.bindingId : undefined));
            const sceneAliases = submission?.aliases;
            const sceneAlias = !!sceneAliases && Object.hasOwn(sceneAliases, bindingId);
            const media = mediaTypes[ri];
            const storageKey = str(r.storageKey);
            const missing = canvasRefs !== undefined && !storageKey && !str(r.url);
            const ordinal = missing ? 0 : clip?.authoredOrdinals?.[bindingId] ?? ordinals[ri];
            const assetId = str(r.assetId);
            const nodeId = str(r.nodeId || r.sourceNodeId);
            // A Picture number is a position, not identity. Never pin stale errors to a new image.
            const stateRef = canvasRefs !== undefined
                ? stateRefs.find(sr => assetId && sr.assetId === assetId && str(sr.storageKey) === storageKey)
                : stateRefs.find(sr => ordinal > 0 && referenceOrdinalOf(sr.label) === ordinal)
                    || stateRefs.find(sr => str(sr.label) === rawLabel);
            const resolvedName = str(r.name || "") || resolveAssetName(assetId || nodeId, assetNames) || rawLabel.replace(/[<>]/g, "").trim();
            return {
                label: media !== "image" ? MEDIA_LABEL[media] : missing ? "待补图" : ordinal > 0 ? `图 ${ordinal}` : rawLabel.replace(/[<>]/g, "").trim() || "参考图",
                media,
                storageKey,
                url: storageKey ? backendMediaUrl(storageKey) : str(r.url),
                role: str(r.role),
                name: resolvedName,
                assetId,
                nodeId,
                source: referenceSourceLabel({ assetId, nodeId, storageKey }),
                ordinal,
                roleKind: referenceKindOf(`${rawLabel} ${str(r.role)} ${str(r.name || "")}`),
                bindingId, sceneAlias, sheet: null as { columns: number; urls: string[] } | null,
                submitOrdinal: submission?.ordinals[bindingId] ?? ordinal,
                sent: missing ? false : stateRef?.sent,
                missingReason: str(stateRef?.missingReason),
            };
        });
        // 段卡同图只画一次，但仍展示正文/H3 的两个编号；正文编辑和提交编号各自不变。
        const aliasesByBinding = new Map<string, number[]>();
        for (const thumb of thumbnails) {
            const target = cardSceneAliases?.[thumb.bindingId];
            if (!target || thumb.ordinal < 1) continue;
            const aliases = aliasesByBinding.get(target) ?? [];
            aliases.push(thumb.ordinal);
            aliasesByBinding.set(target, aliases);
        }
        const cardThumbnails = thumbnails.filter(thumb => !cardSceneAliases || !Object.hasOwn(cardSceneAliases, thumb.bindingId)).map(thumb => ({
            ...thumb,
            aliasOrdinals: aliasesByBinding.get(thumb.bindingId) ?? [],
        }));
        // 提交预览继续按真正提交的 Picture 顺序与拼图显示。
        let submittedThumbnails = thumbnails;
        if (sheet || thumbnails.some(t => t.sceneAlias)) {
            const kept = thumbnails.filter(t => !t.sceneAlias && (!sheet || sheet.panelIds.indexOf(t.bindingId) < 1));
            submittedThumbnails = kept.map(t => {
                if (t.media !== "image") return t;
                const item = t.ordinal === t.submitOrdinal ? t : { ...t, ordinal: t.submitOrdinal, label: `图 ${t.submitOrdinal}` };
                if (!sheet || sheet.panelIds[0] !== t.bindingId) return item;
                const urls = sheet.panelIds.map(id => thumbnails.find(row => row.bindingId === id)?.url || "");
                return { ...item, sheet: { columns: sheet.columns, urls }, name: "合成分镜图", storageKey: "", url: "", assetId: "", nodeId: "" };
            });
        }
        // 视频真值只认画布 H3 段上真实关联到的 video: 产物（clip.storageKey → videoUrl）。
        // 编译回执 art.receipt 只证明「提示词编译过」，不代表这段出过片——之前拿它兜底，
        // 分镜重建后段 id 变了、媒体关联丢了，卡片却仍写「视频已生成」，点开却没有视频。
        const hasVideo = Boolean(videoUrl) && clip?.outputState === "current";
        // 影策优先级真值来自 segment.state；画布 H3 段 status/errorDetails/inputOutdated 仍是本地真实字段，一并传入。
        // 画布段已成为创作真值（prompt/refs 优先取画布）：当画布段确有提示词且生成成功时，
        // artifact 的 stale 只是过时编译快照，不该再显示「提示词已过期」；仅画布无提示词时才沿用 artifact 状态派生。
        const canvasHasPrompt = Boolean(prompt);
        const canvasOk = canvasHasPrompt && ["success", "ready", "succeeded"].includes(videoStatus);
        // 本次会话内正在撰写/排队的段优先于服务端 promptStatus：一点击段卡就进 busy/blocked，
        // 不再只把按钮置灰、段卡却仍显示「待撰写提示词」（影策 segment-parts.tsx:23-45 的逐段态）。
        const localWrite = promptWritingById[segId];
        // 本地撰写失败是终态：后端 promptStatus 只认编译 artifact，前端直写链的 canvas-text 失败
        // 不会落到 artifact/promptError，必须由发起方把真实错误带回同一份段卡真值，
        // 否则失败后只剩旧 stale/ready（或假活 queued/running），用户看不到原因。
        const localWriteError = str(promptWriteErrorsById[segId]).trim();
        // 后端 promptStaleBySource 只在 promptSourceHash 与当前源稿不一致时为真；
        // 但画布段的 promptSourceHash 在投影/直写里会被补成现行哈希（clip-inputs.ts:1364），
        // 于是「有提示词」不能再当作「提示词还对」。区分两件事：
        // - serverPromptStatus === "stale" 是后端按出处哈希判的真过期，必须原样透传给段卡；
        // - 只有 none（刚重拆镜、后端快照还没认领画布新稿）才允许被画布提示词顶掉。
        const projectedPrompt = currentReview.get(segId);
        const projectedStatus = projectedPrompt?.promptState === "missing" ? "none" : projectedPrompt?.promptState === "writing" ? "running"
            : projectedPrompt?.promptState === "unverifiable" ? "stale" : projectedPrompt?.promptState;
        const serverPromptStatus = str(projectedStatus || segState?.promptStatus).toLowerCase();
        const writingStatus = serverPromptStatus === "queued" || serverPromptStatus === "running" || serverPromptStatus === "failed";
        // 后端对账优先于本地残留：本地正在撰写时只信本地（它最先知道）；本地已结束（finally 清理后无 writing 且无本地错误）
        // 而后端已下发 failed/queued/running 时，effective 必须取后端——否则刷新后本地空态会把
        // 后端 failed 盖回 stale/none。本地错误仍在时优先本地错误（同源同因，后端终态迟到时以本地为准不冲突）。
        const settledServerWrite = !localWrite && serverPromptStatus === "failed" ? "failed"
            : !localWrite && (serverPromptStatus === "queued" || serverPromptStatus === "running") ? serverPromptStatus : undefined;
        const effectivePromptStatus = projectedStatus && !localWrite && !localWriteError ? projectedStatus as StudioSegmentState["promptStatus"]
            : localWriteError && !localWrite
            ? "failed"
            : (settledServerWrite || localWrite || (canvasHasPrompt && !writingStatus && serverPromptStatus !== "stale" ? undefined : segState?.promptStatus));
        const promptDisplayStatus = str(effectivePromptStatus).toLowerCase();
        const state = segmentCardState({
            prompt, artStatus: canvasOk ? "ready" : str(art?.status), videoStatus, outputState: clip?.outputState ?? (videoUrl ? "unverified" : "none"), outputReviewReason: clip?.outputReviewReason, inputOutdated: videoInputOutdated, hasVideo, errorDetails: clipError,
            promptStatus: effectivePromptStatus,
            promptError: localWriteError && !localWrite ? localWriteError : localWrite ? undefined : settledServerWrite === "failed" ? str(segState?.promptError) || undefined : segState?.promptError,
            waitReason: currentVideoExecution ? (clip?.pipelineVideoJob?.waitReason || clip?.canvasTaskWaitReason)
                : localWrite === "queued" ? PROMPT_WRITE_WAIT : localWrite ? undefined : segState?.waitReason,
            upstreamStage: localWrite ? undefined : segState?.upstreamStage,
            references: stateRefs,
            custom: segState?.custom,
            videoReprocessable: segState?.videoReprocessable,
            // state 新字段有真值时优先于画布段 status；失败原因保留两条真值来源，互不覆盖。
            stateVideoStatus: verifiedTaskState ? undefined : segState?.videoStatus,
            currentVideoExecution,
            videoError: segState?.videoError,
            request: segState?.request,
        });
        // 说明：影策段卡 footer 左侧的「H3 展开流」不是入口，而是**模型显示名**（storyboard.tsx:197-200
        // 的 .drama-sg-model 显示 segment.videoModel.label；本地默认模型名就是 engine-local::H3展开流tela）。
        // 影策没有额外的「逐镜明细」入口，本地也不做（别的入口只会和段弹窗重复）。
        const first = shotsList[0];
        const effectiveScenes = [...new Set(shotViews.map(view => view.effectiveSceneName || sceneName.get(str(view.shot.scene_id)) || "").filter(Boolean))];
        const scene = effectiveScenes.join(" / ");
        const shotTitle = str(first?.title || "");
        const title = [scene, shotTitle].filter(Boolean).join(" / ") || str(seg.summary || seg.title || `第 ${idx + 1} 段`);
        // Same formal pair as preflight/dispatch, even when Clips are in different H3 nodes.
        const prevSeg = idx > 0 ? segments[idx - 1] : undefined;
        const prevClip = prevSeg ? clipByTarget.get(str(prevSeg.id)) : undefined;
        const boundary = prevSeg && rows(director.boundaries).find(edge => edge.from === prevSeg.id && edge.to === segId);
        const tailFromPrev = boundary?.tailFrame === true;
        const tailAnchorKey = tailFromPrev ? str(prevClip?.tailFrameAnchorKey) : "";
        const firstFrame = tailFromPrev ? {
            fromSegment: idx,
            storageKey: tailAnchorKey,
            url: tailAnchorKey ? backendMediaUrl(tailAnchorKey) : "",
        } : undefined;
        return {
            id: segId, index: idx, title,
            // 模式标签以画布段真实 taskMode 为准：拆镜/绑定会更新画布段，source.segment.mode 可能过时（T2VA）。
            prompt, mode: str(clip?.taskMode || seg.mode || ""), shots: shotsList, shotViews, sec, thumbnails, cardThumbnails, submittedThumbnails, hasVideo,
            firstShot: first, state, waitingToSubmit: videoStatus.toLowerCase() === "queued",
            // 手写改写标记：模型稿无独立保存位置，这是唯一双轨信号。
            promptCustom: clip?.promptCustom === true,
            // 影策 segment-dialog.tsx:399 promptText 六态（custom 优先），facts 区显示，不再只有「已就绪/未就绪」。
            promptStateText: clip?.promptCustom === true && canvasHasPrompt ? "已手动改写"
                : ({ none: "未撰写", queued: "排队撰写", running: "撰写中", ready: "已就绪", stale: "已过期，需要重新撰写", failed: "撰写失败" } as Record<string, string>)[promptDisplayStatus === "ready" && !canvasHasPrompt ? "none" : promptDisplayStatus] || (prompt ? "已就绪" : "未撰写"),
            // 影策 storyboard.tsx:60-62 writable：排队/撰写中的段不可重复提交重写（双真值：本地实时 + 后端 promptStatus）。
            promptBusy: Boolean(localWrite) || serverPromptStatus === "queued" || serverPromptStatus === "running",
            // 段卡片视频封面（影策 SegmentVideo 对齐）：无匹配 clipMedia 时 videoUrl 为空，走占位。
            videoUrl, videoDimensions: clip?.videoDimensions, videoInputOutdated, videoStatus, videoDuration,
            // 段级锁/归档真值（画布段字段，selectStudioClipMedia 已透传）。
            inputLocked: clip?.inputLocked === true,
            archived: clip?.archived === true,
            inputLockedAt: clip?.inputLockedAt,
            archivedAt: clip?.archivedAt,
            reviewOutputSha256: clip?.reviewOutputSha256, reviewTakeIdentity: clip?.reviewTakeIdentity,
            videoWaitKind: clip?.pipelineVideoJob?.waitKind,
            firstFrame,
            tailBoundary: prevClip && clip && prevSeg ? {
                from: str(prevSeg.id), to: segId, enabled: tailFromPrev,
                alternate: boundary?.videoContinuation === true ? "视频续写" : boundary?.motionContext === true ? "潜空间续写" : "",
            } : undefined,
            tailFrameContinuation: clip?.tailFrameContinuation === true,
        };
    });
    const promptReady = reviewReadiness?.counts.ready ?? cards.filter(c => c.prompt).length;
    const videoReady = cards.filter(c => c.hasVideo).length;
    return { shots, segments, cards, totalSec, promptReady, videoReady, fps };
}

type StudioPromptWrite = { promptWriteTaskId: string; sourceHash: string };

function ShotsPanel({ ep, issues, production, reviewReadiness, inboxSegmentFocus, onInboxSegmentFocusHandled, clipMedia, clipFailureByTarget, legacyClipHistory, dramaId, assetNames, onRescript, onOpenCanvas, onGenerateSegment, generatingSegmentIds, onSwitchToScript, onWriteSegmentPrompt, onFolderAuthorPrompt, onSaveSegmentPrompt, onRestoreSegmentPrompt, onSwitchToAssets, onListSegmentVersions, onSetSegmentCurrentVideo, onListSegmentVideoModels, onSetSegmentVideoModels, onChanged, paused, onDiscussShot, onOpenShotContinuity, segmentFilter = "all", onSegmentFilterChange }: {
    ep: StudioEpisode;
    segmentFilter?: "all" | "outdated";
    onSegmentFilterChange?: (filter: "all" | "outdated") => void;
    issues: EpisodeIssue[]; production: EpisodeProduction | undefined; reviewReadiness?: EpisodeReviewReadiness; clipMedia: StudioClipMedia[]; clipFailureByTarget?: Readonly<Record<string, string>>; legacyClipHistory?: StudioLegacyClipHistory[]; dramaId?: string | null;
    inboxSegmentFocus?: InboxSegmentFocus | null;
    onInboxSegmentFocusHandled?: () => void;
    /** 资产真名表：参考图绑定缺 name 时用它兜底显示「角色 参考图 2 · 崇良」。 */
    assetNames?: Readonly<Record<string, string>>;
    onRescript: () => void; onOpenCanvas: (target?: string | StudioCanvasTarget) => void; onSwitchToScript: () => void;
    /** 段卡「生成」直接提交视频任务；未提供时退回打开画布定位（兼容旧调用）。 */
    onGenerateSegment?: (segmentId: string) => void | Promise<void>;
    /** 正在提交 segments/generate 的段（请求在途、防连点）：按钮 disabled +「提交中…」，与已入队 videoBusy 的「停止生成」区分。 */
    generatingSegmentIds?: ReadonlySet<string>;
    /** 整剧暂停不阻止明确选中的局部手动任务。 */
    paused?: boolean;
    onWriteSegmentPrompt?: (segmentId: string) => Promise<{ text: string; warnings: string[] }>;
    onFolderAuthorPrompt?: (clipIds:string[])=>void;
    onSaveSegmentPrompt?: (segmentId: string, text: string, write?: StudioPromptWrite, baseline?: string) => Promise<void>;
    onRestoreSegmentPrompt?: (segmentId: string) => Promise<void>;
    /** 未附图 chip 点击：带资产身份跳到资产库并聚焦该资产（影策 segment-parts.tsx:143-150 的 onOpenCast 同语义）。 */
    onSwitchToAssets?: (asset?: { assetId: string; name: string; kind: string; role?: string }) => void;
    onListSegmentVersions?: (segmentId: string) => Promise<StudioSegmentVersion[]>;
    onSetSegmentCurrentVideo?: (segmentId: string, version: StudioSegmentVersion) => Promise<string | void>;
    onListSegmentVideoModels?: () => Promise<StudioClipVideoModels>;
    onSetSegmentVideoModels?: (segmentIds: string[], model: string | null) => Promise<StudioClipVideoModelReceipt>;
    onChanged?: () => void;
    /** 段弹窗「本段镜头 · 与小影讨论」：复用剧本页同一个讨论入口。 */
    onOpenShotContinuity?: (shotId: string) => void;
    onDiscussShot?: (shot: { title?: string; visual?: string; camera?: unknown; duration_seconds?: number; dialogues?: unknown }) => void;
}) {
    const sourceApi = useStudioSourceApi();
    const { message, modal } = App.useApp();
    // 同文案 toast 去重：停止链等幂等提示 3s 内只弹一条（防双击/重渲染重复叠弹）。
    const toastSeenRef = useRef<Map<string, number>>(new Map());
    // 播放结束即确认：同一选中视频只发一次确认请求，防止 ended 重入。
    const confirmingOutputRef = useRef<Set<string>>(new Set());
    const toastOnce = (key: string, kind: "warning" | "error" | "success" | "info", text: string) => {
        const now = Date.now();
        const seen = toastSeenRef.current.get(key) || 0;
        if (now - seen < 3000) return;
        toastSeenRef.current.set(key, now);
        if (kind === "warning") message.warning(text);
        else if (kind === "error") message.error(text);
        else message.success(text);
    };
    const speechProject = useStudioProjectSource();
    const refinementHost = useWorkbenchCanvas();
    const [refinementReviewTarget,setRefinementReviewTarget]=useState<string|null>(null);
    const speechEpisode = speechProject.kind === "folder" ? speechProject.folder.snapshot?.episodes[ep.id] : undefined;
    const speechCounts = useMemo(() => {
        const counts = new Map<string, number>();
        for (const [id, text] of Object.entries(speechEpisode?.prompts ?? {})) {
            try {
                const n = parseFolderPrompt(text)?.crossShotDialogue?.filter(line => line.parts.length > 1).length;
                if (n) counts.set(id, n);
            } catch { /* The prompt editor reports malformed source without disabling the board. */ }
        }
        return counts;
    }, [speechEpisode]);
    const config = useConfigStore((state) => state.config);
    const folderModelSession = speechProject.kind === "folder" ? speechProject.folder.snapshot?.sessionId : undefined;
    const [folderVideoModels, setFolderVideoModels] = useState<{session:string;ids:string[]}>();
    useEffect(() => {
        if (!folderModelSession) return;
        let active = true;
        void folderModels(folderModelSession).then(result => {
            if (active) setFolderVideoModels({session:folderModelSession,ids:result.models.map(model=>model.id)});
        }).catch(() => { if(active)setFolderVideoModels(undefined); });
        return () => { active = false; };
    },[folderModelSession,config]);
    const videoModelOptions = useMemo(() => speechProject.kind === "folder"
        ? (folderVideoModels?.session===folderModelSession?folderVideoModels?.ids:[])??[]
        : selectableModelsByCapability(config, "video"), [config,speechProject.kind,folderVideoModels,folderModelSession]);
    const modelLabel = (value: string) => modelOptionLabel(config, value || config.videoModel || DEFAULT_SEGMENT_VIDEO_MODEL).replace(/（[^）]*）$/, "");
    // 生成控制条只读剧目级设置真值（段级模型另取 segmentVideoModels），不伪造段级参数。
    const studioGenSettings = useMemo(() => loadStudioSettings(dramaId ?? null), [dramaId]);
    // 逐段撰写进度必须声明在 boardData 之前：段卡状态由它派生，按钮与卡片不能各判各的。
    const [promptWritingById, setPromptWritingById] = useState<Readonly<Record<string, PromptWritePhase>>>({});
    const [promptWriteErrorsById, setPromptWriteErrorsById] = useState<Readonly<Record<string, string>>>({});
    /** 写回失败留存的正文：模型已成功、仅画布 ops 被拒时保留，点「重试写回」直接走手动保存链，不重调模型。 */
    const [promptWritebackRetryById, setPromptWritebackRetryById] = useState<Readonly<Record<string, { promptText: string; write?: StudioPromptWrite }>>>({});
    // 阶段4本地态降级：服务端已落该段终态（failed/ready）时清本地 writing/error，以服务端为准；刷新后段卡仅服务端驱动。
    useEffect(() => {
        const segs = rows((production?.draft as any)?.director?.source?.segments);
        if (!segs.length) return;
        setPromptWritingById((prev) => { let next = prev; for (const s of segs) { const id = str(s.id); const ps = str((s.state as any)?.promptStatus || "").toLowerCase(); if (id && prev[id] && ["failed", "ready"].includes(ps) && next === prev) { next = { ...prev }; } if (id && next !== prev && next[id] && ["failed", "ready"].includes(ps)) delete (next as any)[id]; } return next; });
        setPromptWriteErrorsById((prev) => { let next: any = prev; for (const s of segs) { const id = str(s.id); const ps = str((s.state as any)?.promptStatus || "").toLowerCase(); if (id && prev[id] && ["failed", "ready"].includes(ps)) { if (next === prev) next = { ...prev }; delete next[id]; } } return next; });
    }, [production]);
    const { cards, shots, segments, promptReady, videoReady, fps } = useMemo(() => boardData(production, clipMedia, clipFailureByTarget, assetNames, promptWritingById, promptWriteErrorsById, reviewReadiness), [production, clipMedia, clipFailureByTarget, assetNames, promptWritingById, promptWriteErrorsById, reviewReadiness]);
    /** 段弹窗镜头正文高亮用的设定名（角色/场景/道具真名，长度≥2，长名优先）。 */
    const castNames = useMemo(() => Array.from(new Set(Object.values(assetNames || {}).map((n) => str(n)).filter((n) => n.length >= 2))).sort((a, b) => b.length - a.length), [assetNames]);
    const [localFilter, setLocalFilter] = useState<"all" | "outdated">(segmentFilter);
    const effectiveFilter = onSegmentFilterChange ? segmentFilter : localFilter;
    // 段归档视图：归档段默认从主列表隐藏，单独成视图，可一键恢复（不影响画布与成片）。
    const [showArchived, setShowArchived] = useState(false);
    // 段级锁 / 归档批量写在途动作（防连点 + 按钮转圈）。
    const [flagBusy, setFlagBusy] = useState<"" | "lock" | "unlock" | "archive" | "unarchive">("");
    const activeCards = useMemo(() => cards.filter(c => !c.archived), [cards]);
    const archivedCards = useMemo(() => cards.filter(c => c.archived), [cards]);
    const outdatedCards = studioEditorVisibleSegments(activeCards, "outdated");
    const visibleCards = showArchived
        ? archivedCards
        : effectiveFilter === "outdated" ? outdatedCards : activeCards;
    const [active, setActive] = useState<string | null>(cards[0] ? cards[0].id : null);
    const [wideCardDetails, setWideCardDetails] = useState(false);
    const [showBoundaries, setShowBoundaries] = useState(false);
    const [directorAuditOpen, setDirectorAuditOpen] = useState(false);
    const directorAudit = useQuery({
        queryKey: ["director-prompt-audit", ep.id, production?.revision, directorAuditOpen],
        queryFn: ({ signal }) => fetchDirectorPromptAudit(ep.id, undefined, signal),
        enabled: directorAuditOpen, staleTime: 0,
    });
    const directorAuditData: DirectorPromptReport | undefined = directorAudit.data?.episodeId === ep.id ? directorAudit.data : undefined;
    useEffect(() => { setDirectorAuditOpen(false); }, [ep.id]);
    const canAdjustBoundaries = (segments.length > 1 || segments.some(segment => Array.isArray(segment.shot_ids) && segment.shot_ids.length > 1)) && isSubjectPromptAssembly(production?.draft.director?.source ?? {});
    // Use the current cards' resolved state (including live task receipts), not a second queue query.
    const activity = useMemo(() => cards.reduce((totals, card) => {
        if (card.state.tone === "blocked" || card.state.tone === "busy" && card.waitingToSubmit) totals.waiting++;
        else if (card.state.tone === "busy") totals.running++;
        else if (card.state.tone === "stale") totals.stale++;
        return totals;
    }, { waiting: 0, running: 0, stale: 0 }), [cards]);
    const episodeIssues = useMemo(() => [
        ...issues, ...cards.filter(c => c.state.tone === "failed").map(c => ({reason: c.state.detail || c.state.label, segment: c.index + 1})),
    ], [issues, cards]);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    // Filter transitions cannot leave invisible targets in a batch.
    useLayoutEffect(() => {
        const allowed = new Set(visibleCards.map(c => c.id));
        setSelected(prev => [...prev].some(id => !allowed.has(id)) ? new Set([...prev].filter(id => allowed.has(id))) : prev);
        if (active && !allowed.has(active)) setActive(visibleCards[0]?.id ?? null);
    }, [effectiveFilter, showArchived, cards, active]);
    const [includeCompleted, setIncludeCompleted] = useState(false);
    // 生成前只读体检：结果只在本组件展示，不回写制作稿/画布，也不触发任何生成任务。
    const [batchReceipt, setBatchReceipt] = useState<{ owner: string; rows: Array<{ targetId: string; outcome: CanvasGenerationBatchOutcome }> } | null>(null);
    const [batchReview, setBatchReview] = useState<{ owner: string; report: VideoPrerunReport } | null>(null);
    type BatchApproval = { scope: string; targets: BatchPrerunTarget[]; force?: boolean; planHash?: string };
    const [batchApproval, setBatchApproval] = useState<BatchApproval | null>(null);
    const [batchSettingsRevision, setBatchSettingsRevision] = useState(0);
    const batchSettingsRevisionRef = useRef(0);
    const invalidateBatchApproval = () => {
        // Do not revive a prior approval if a control is changed back, or if
        // a model save finishes before its refreshed model map is available.
        batchSettingsRevisionRef.current += 1;
        setBatchSettingsRevision(batchSettingsRevisionRef.current);
        setBatchApproval(null);
        setBatchReview(null);
        setBatchReceipt(null);
    };
    // 影策「段编辑弹窗」：点「打开剧情段」进这里，不再只跳画布
    const [editorTab, setEditorTab] = useState<"shots" | "prompt" | "references">("shots");
    const [editorRatio, setEditorRatio] = useState(65);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [promptFocusMode, setPromptFocusMode] = useState(false);
    const [referenceExpanded, setReferenceExpanded] = useState(false);
    const [draftReady, setDraftReady] = useState(false);
    const segmentPlayerRef = useRef<HTMLVideoElement>(null);
    const [editorTarget, setEditorTarget] = useState<string | null>(null);
    const locatedIndex = editorTarget === null ? -1 : cards.findIndex(card => card.id === editorTarget);
    const editIdx = locatedIndex >= 0 ? locatedIndex : null;
    const [editPrompt, setEditPrompt] = useState("");
    const latestDraft = useRef(editPrompt);
    latestDraft.current = editPrompt;
    // 正式保存与生成分离；基线在开段、保存成功或恢复模型版时更新。
    const [promptBaseline, setPromptBaseline] = useState("");
    const [savingPrompt, setSavingPrompt] = useState(false);
    const pendingPrompt = useRef<Promise<boolean> | null>(null);
    const [promptConflict, setPromptConflict] = useState<StudioPromptConflict | null>(null);
    const promptDirty = editIdx !== null && editPrompt !== promptBaseline;
    const editingCard = editIdx !== null ? cards[editIdx] : undefined;
    const editorNeighbors = studioEditorNeighbors(visibleCards, editingCard);
    const editorReadOnly = Boolean(ep.archived || editingCard?.archived);
    // 影策 referenceUsage 的本地对齐：正文 <Picture N> 必须落在本段 thumbnails[].ordinal 内，缺失时提示生成前补齐，允许先保存正文。
    // 只把图片引用的编号算进来：视频/音频不占 Picture 号（ordinal = 0）。
    const promptRefUsage = pictureReferenceUsage(editPrompt, editingCard ? editingCard.thumbnails.filter(t => t.media !== "video" && t.media !== "audio" && t.ordinal > 0).map(t => t.ordinal) : []);
    const promptRefInvalid = promptRefUsage.unknown.length > 0;
    // 影策 SegmentPrompt 的 unmentioned：正文已写但没引用到的本段参考图（真值=thumbnails.ordinal）。
    const promptUnmentioned = editingCard && editPrompt.trim()
        ? editingCard.thumbnails.filter((t) => t.media !== "video" && t.media !== "audio" && t.ordinal > 0 && !promptRefUsage.used.has(Number(t.ordinal)))
        : [];
    // 字数只做统计显示 + 本地软提醒；不据此禁止保存（见 promptCharStats 注释）。
    const { sentChars, overSoftLimit } = promptCharStats(editPrompt);
    // 影策段视频版本：所有 Hooks 必须在下面「还没有分镜」的早退之前声明。
    const [versionRead, setVersionRead] = useState<{ owner: string; rows: StudioSegmentVersion[]; error?: string }>();
    const [versionReload, setVersionReload] = useState(0);
    const [previewVersion, setPreviewVersion] = useState<StudioSegmentVersion | null>(null);
    const [compareTake, setCompareTake] = useState(false);
    const [previewTakeOwner, setPreviewTakeOwner] = useState<string | null>(null);
    const takePreviewFocusGuard = useRef(false);
    /** 预览来源是改编前遗留 Clip 时，弹窗标题不能冒充「第 N 段」。 */
    const [previewLegacy, setPreviewLegacy] = useState(false);
    const [versionsExpanded, setVersionsExpanded] = useState(false);
    const [settingVersionId, setSettingVersionId] = useState<string | null>(null);
    const versionsLoaderRef = useRef(onListSegmentVersions);
    versionsLoaderRef.current = onListSegmentVersions;
    const editingSegmentId = editingCard?.id;
    useEffect(()=>{setRefinementReviewTarget(null);},[ep.id,editingSegmentId]);
    const studioClient = useQueryClient();
    const backendUrl = useBackendStore(state => state.url);
    const promptDraftOwner = JSON.stringify([backendUrl, dramaId, ep.id, ep.canvasId]);
    const draftKey = (id: string) => JSON.stringify([promptDraftOwner, id]);
    const latestEditorOwner = useRef("");
    latestEditorOwner.current = editingSegmentId ? draftKey(editingSegmentId) : "";
    const editorLoadSequence = useRef(0);
    const studioScope = useMemo(() => [backendUrl, dramaId ?? null] as const, [backendUrl, dramaId]);
    const panelCanvas = useQuery({
        ...studioEpisodeCanvasQuery(studioScope, ep.id, ep.canvasId ?? null),
        // The workbench already owns fetching and refreshing this query. Here we observe its raw fields.
        enabled: false,
    });
    const panelSnapshot = useMemo(() => {
        if (!editingSegmentId || !panelCanvas.data) return { target: null, error: "" };
        try {
            return { target: panelSegmentSnapshot(ep, editingSegmentId, panelCanvas.data, production?.draft as Record<string, unknown> | undefined), error: "" };
        } catch (error) {
            return { target: null, error: (error as Error).message };
        }
    }, [editingSegmentId, ep.id, ep.canvasId, panelCanvas.data, production?.draft]);
    // A successful reorder updates the confirmed Clip and its Picture numbers
    // together. Only follow it in a clean editor still showing that same Clip.
    const lastConfirmed = useRef<{ nodeId: string; segmentId: string; revision: number; prompt: string } | null>(null);
    useLayoutEffect(() => {
        const target = panelSnapshot.target, prior = lastConfirmed.current;
        const prompt = target?.seg?.prompt;
        if (!target || typeof prompt !== "string") { lastConfirmed.current = null; return; }
        lastConfirmed.current = { nodeId: target.nodeId, segmentId: target.canvasSegmentId, revision: target.revision, prompt };
        if (!prior || target.nodeId !== prior.nodeId || target.canvasSegmentId !== prior.segmentId
            || target.revision <= prior.revision || prior.prompt !== promptBaseline || prompt === prior.prompt
            || editPrompt !== promptBaseline || savingPrompt) return;
        setEditPrompt(prompt);
        setPromptBaseline(prompt);
    }, [panelSnapshot.target, promptBaseline, editPrompt, savingPrompt]);
    // File refinement may commit a new formal prompt without a database
    // canvas revision. Follow the exact current file while the editor is
    // clean; retain a competing draft and display the same conflict UI.
    const formalFolderPrompt = editingSegmentId ? speechEpisode?.prompts[editingSegmentId] : undefined;
    useLayoutEffect(() => {
        if (formalFolderPrompt === undefined || !editingSegmentId || !draftReady || savingPrompt || formalFolderPrompt === promptBaseline) return;
        if (editPrompt === promptBaseline || editPrompt === formalFolderPrompt) {
            studioPromptDrafts.confirm(draftKey(editingSegmentId), formalFolderPrompt);
            setEditPrompt(formalFolderPrompt); setPromptBaseline(formalFolderPrompt); setPromptConflict(null);
        } else if (promptConflict?.current !== formalFolderPrompt) {
            setPromptConflict(new StudioPromptConflict(formalFolderPrompt));
        }
    }, [formalFolderPrompt, editingSegmentId, draftReady, savingPrompt, promptBaseline, editPrompt, promptConflict, promptDraftOwner]);
    // A late preview must not overwrite a newer raw copy, draft or another Clip's clipboard.
    const pendingCopy = useRef<AbortController | null>(null);
    const [submissionDetailOpen,setSubmissionDetailOpen]=useState(false);
    const [submissionDetail,setSubmissionDetail]=useState<{preview:StudioSubmissionPreview|null;receipt:StudioSubmissionReceipt|null;error:string;loading:boolean}>({preview:null,receipt:null,error:"",loading:false});
    const submissionDetailAbort=useRef<AbortController|null>(null);
    const submissionDetailFocusGuard=useRef(false);
    useLayoutEffect(()=>{
        submissionDetailAbort.current?.abort();
        setSubmissionDetailOpen(false);
        submissionDetailFocusGuard.current=false;
        return ()=>submissionDetailAbort.current?.abort();
    },[ep.id,editingSegmentId,panelSnapshot.target?.revision,editPrompt]);
    const openSubmissionDetail=async()=>{
        const target=panelSnapshot.target;
        if(!editingSegmentId||!target?.seg)return message.error(panelSnapshot.error||"本段画布尚未就绪");
        submissionDetailAbort.current?.abort();
        const abort=new AbortController();submissionDetailAbort.current=abort;
        submissionDetailFocusGuard.current=true;
        setSubmissionDetailOpen(true);setSubmissionDetail({preview:null,receipt:null,error:"",loading:true});
        const result=await Promise.allSettled([
            previewStudioSubmission(ep.id,{canvasId:target.canvasId,targetId:editingSegmentId,nodeId:target.nodeId,segmentId:target.canvasSegmentId,expectedCanvasRevision:target.revision,prompt:editPrompt},abort.signal),
            fetchStudioSubmissionReceipt(ep.id,editingSegmentId,abort.signal)
        ]);
        if(abort.signal.aborted)return;
        const errors=result.flatMap(item=>item.status==="rejected"?[item.reason instanceof Error?item.reason.message:String(item.reason)]:[]);
        setSubmissionDetail({preview:result[0].status==="fulfilled"?result[0].value:null,receipt:result[1].status==="fulfilled"?result[1].value:null,error:errors.join("；"),loading:false});
    };
    useLayoutEffect(() => () => pendingCopy.current?.abort(), [
        ep.id, ep.canvasId, editingSegmentId, panelSnapshot.target?.nodeId, panelSnapshot.target?.canvasSegmentId,
        panelSnapshot.target?.revision, editPrompt,
    ]);
    const copySegmentPrompt = async (full: boolean) => {
        pendingCopy.current?.abort();
        const copy = new AbortController();
        pendingCopy.current = copy;
        try {
            let text = editPrompt;
            let inputWarnings: string[] = [];
            if (full) {
                const target = panelSnapshot.target;
                if (!editingSegmentId || !target?.seg) throw new Error(panelSnapshot.error || "本段画布尚未就绪，请刷新后重试");
                if (str(target.seg.prompt).trim() !== promptBaseline.trim()) throw new Error("段提示词已变化，请重新打开本段核对");
                const preview = await previewStudioSubmission(ep.id, {
                    canvasId: target.canvasId, targetId: editingSegmentId, nodeId: target.nodeId, segmentId: target.canvasSegmentId,
                    expectedCanvasRevision: target.revision, prompt: editPrompt,
                }, copy.signal);
                if (copy.signal.aborted) return;
                if (!preview.ok || preview.mediaSubmitted !== false || !preview.compiledPrompt?.trim() || !Array.isArray(preview.images)
                    || preview.images.some((image, i) => image.ordinal !== i + 1 || typeof image.label !== "string" || typeof image.storageKey !== "string")) {
                    throw new Error("未取得完整的提交预览，请刷新后重试");
                }
                inputWarnings = (preview.warnings ?? []).map(item => item.message);
                if (preview.tailFrameConstraint === "soft_reference") inputWarnings.push("尾帧为运动参考，不锁定首帧");
                text = [buildSegmentSubmissionHeader(preview.images), preview.compiledPrompt].filter(Boolean).join("\n\n");
            }
            await navigator.clipboard.writeText(text);
            if (!copy.signal.aborted) {
                if (inputWarnings.length) message.warning(`提交全文已复制，请核对：${inputWarnings.join("；")}`);
                else message.success(full ? "提交全文已复制" : "提示词已复制");
            }
        } catch (error) {
            const reason = error instanceof BackendApiError ? str(error.details.error) : (error as Error)?.message;
            if (!copy.signal.aborted) message.error(`复制${full ? "提交全文" : "提示词"}失败：${reason || "请检查连接后重试"}`);
        } finally {
            if (pendingCopy.current === copy) pendingCopy.current = null;
        }
    };
    const refreshPanelSnapshot = () => refreshStudioQueries(studioClient, studioScope, { episodeId: ep.id, dramaResources: [] });
    /** 未核实视频播放到结尾即视为用户确认；服务端把当前输入指纹一起记下，之后改输入会自动失效。 */
    const confirmPlayedOutput = async (card: { archived?:boolean; state: { label: string }; reviewOutputSha256?: string; reviewTakeIdentity?: string }) => {
        if (ep.archived||card.archived||card.state.label !== "已选视频未核实") return;
        const target = panelSnapshot.target;
        const storageKey = str(target?.seg?.resultStorageKey);
        if (!ep.canvasId || !target || !storageKey) return;
        if (!card.reviewOutputSha256 || !card.reviewTakeIdentity) {
            message.warning("当前视频核验证据尚未就绪，请刷新后重新播放");
            refreshPanelSnapshot();
            return;
        }
        const key = `${target.nodeId}:${target.canvasSegmentId}:${storageKey}:${card.reviewOutputSha256}`;
        if (confirmingOutputRef.current.has(key)) return;
        confirmingOutputRef.current.add(key);
        try {
            const receipt = await confirmBackendH3Output(ep.canvasId, {
                nodeId: target.nodeId, segmentId: target.canvasSegmentId, storageKey, expectedRevision: target.revision,
                expectedOutputSha256: card.reviewOutputSha256, expectedTakeIdentity: card.reviewTakeIdentity,
            });
            if (receipt.confirmed) message.success("视频已播放完，确认计入当前成片");
            else if (receipt.alreadyCounted) message.info("该视频已核实并计入当前成片");
            void panelCanvas.refetch();
            refreshPanelSnapshot();
            onChanged?.();
        } catch (error) {
            message.error(`确认视频失败：${(error as Error).message}`);
        } finally {
            confirmingOutputRef.current.delete(key);
        }
    };
    const [savingTailBoundary, setSavingTailBoundary] = useState(false);
    const tailBoundaryPending = useRef(false);
    const saveTailBoundary = async (boundary: NonNullable<(typeof cards)[number]["tailBoundary"]>, mode: Exclude<BatchContinuityMode, "">) => {
        if (!production || ep.archived || production.archivedAt || tailBoundaryPending.current) return;
        tailBoundaryPending.current = true;
        setSavingTailBoundary(true);
        try {
            const op = batchContinuityOps([boundary], mode)[0];
            if (op.type !== "set_director_boundary") return;
            if (speechProject.kind === "folder") {
                const folder = speechProject.folder;
                if (!folder.snapshot || folder.loading || folder.error || folder.conflict) throw new Error("文件工程尚未就绪");
                const draft=folderContinuityDraft(folder.snapshot,ep.id,[op]);
                if(draft.text===draft.baseline)return;
                await folder.saveFile(draft);
            } else {
                const saved = await editEpisodeProduction(ep.id, production.revision, [op]);
                if (!saved.ok) throw new Error("设置未保存");
            }
            invalidateBatchApproval();
            await refreshPanelSnapshot();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存承接方式失败");
        } finally {
            tailBoundaryPending.current = false;
            setSavingTailBoundary(false);
        }
    };
    const historyTruth = editingSegmentId ? clipMedia.find((clip) => clip.targetId === editingSegmentId) : undefined;
    const takeOwner = JSON.stringify([backendUrl, ep.id, ep.canvasId, editingSegmentId, historyTruth?.nodeId, historyTruth?.id]);
    const versionOwner = JSON.stringify([takeOwner, historyTruth?.storageKey, historyTruth?.generationLogId, historyTruth?.folderSelectedTakeId, versionReload]);
    const activeVersionRead = versionRead?.owner === versionOwner ? versionRead : undefined;
    const segmentVersions = listPlayableSegmentVersions(activeVersionRead?.rows ?? []);
    const activeTakes = segmentVersions.filter(row => row.current);
    const currentTake = activeTakes.length === 1 ? activeTakes[0] : undefined;
    const activePreviewVersion = previewTakeOwner === takeOwner || previewLegacy ? previewVersion : null;
    const previewedTake = !previewLegacy && activePreviewVersion ? segmentVersions.find(row => row.id === activePreviewVersion.id && row.storageKey === activePreviewVersion.storageKey) : undefined;
    useEffect(() => {
        if (previewVersion && !previewLegacy && previewTakeOwner !== takeOwner) {
            setPreviewVersion(null); setCompareTake(false); takePreviewFocusGuard.current = false;
        }
    }, [previewVersion, previewLegacy, previewTakeOwner, takeOwner]);
    const canCompareTake = Boolean(previewedTake && currentTake && previewedTake.id !== currentTake.id);
    const comparingTake = canCompareTake && compareTake ? previewedTake : undefined;
    const versionsError = activeVersionRead?.error ?? "";
    const shouldLoadVersions = shouldFetchSegmentVersionHistory(historyOpen, editingSegmentId, versionOwner, activeVersionRead?.owner);
    const versionsLoading = Boolean(historyOpen && editingSegmentId && !activeVersionRead);
    useEffect(() => {
        if (!shouldLoadVersions || !editingSegmentId) return;
        let cancelled = false;
        Promise.resolve(versionsLoaderRef.current?.(editingSegmentId) ?? [])
            .then((rows) => { if (!cancelled) setVersionRead({ owner: versionOwner, rows }); })
            .catch((error: unknown) => {
                if (!cancelled) setVersionRead({ owner: versionOwner, rows: [], error: (error as Error)?.message || "读取生成历史失败" });
            });
        return () => { cancelled = true; };
    }, [editingSegmentId, shouldLoadVersions, versionOwner]);
    // Backend 提供模型解析，制作段与画布 Clip 不互猜 ID。
    const [segmentVideoModelRead, setSegmentVideoModelRead] = useState<{ episodeId: string; value: StudioClipVideoModels }>();
    const { models: segmentVideoModels, explicit: segmentModelOverrides } =
        segmentVideoModelRead?.episodeId === ep.id ? segmentVideoModelRead.value : { models: {}, explicit: {} };
    const { t } = useTranslation();
    const followDefaultModel = t("director.studio.clipModel.followDefault");
    /** 段模型映射读取态：初值 true，回包前不把默认模型当作本段真值展示。 */
    const [modelsLoading, setModelsLoading] = useState(true);
    const [modelReload, setModelReload] = useState(0);
    const [changingModel, setChangingModel] = useState<string | null>(null);
    // 影策批量出片：批选工具栏选视频模型 + 真提交 h3-run 的进度。
    const selectedModels = new Set([...selected].map(id => segmentModelOverrides[id] || ""));
    const batchVideoModel = selectedModels.size === 1 ? ([...selectedModels][0] || "") : "";
    /** 批选分辨率档位：""=本次请求不带标准尺寸参数，沿用各段与模型默认。 */
    const [batchVideoResolution, setBatchVideoResolution] = useState("");
    /** 批选承接方式：由所选段的正式上一段边界推导，写入时统一改这些边界。 */
    const [batchContinuityBusy, setBatchContinuityBusy] = useState(false);
    const batchContinuity = batchContinuityMode(cards.filter(card => selected.has(card.id)));
    /** 正在把工具栏选中的模型写到各段（一次画布 ops），期间禁用下拉避免连点。 */
    const [batchModelBusy, setBatchModelBusy] = useState(false);
    const [batchGenerating, setBatchGenerating] = useState(false);
    /** 正在停止某段的生成（取消本集正在跑的 H3 任务）。 */
    const [cancellingSegment, setCancellingSegment] = useState<string | null>(null);
    // 批量提交进度与中止：逐段真提交可能要几十秒，按钮必须显示「第几段」并且可中止，
    // 否则一个请求卡住就永远停在「提交中…」（用户实测）。
    const [batchProgress, setBatchProgress] = useState<{ done: number; total: number } | null>(null);
    // 批量提交的当前阶段：体检 → 解析目标 → 写模型 → 提交。只显示「提交中 1/23」会让人以为卡死。
    const [batchPhase, setBatchPhase] = useState("");
    const batchAbortRef = useRef<AbortController | null>(null);
    // 已登记能力不匹配时提醒，实际逐段预检验证；不允许静默降档。
    const batchFallback = useMemo(() => {
        const model = batchVideoModel || config.videoModel;
        const registered = modelVideoCapabilitiesOf(config, model).videoResolutions;
        if (!batchVideoResolution || !registered) return false; // 未登记能力或沿用默认，不判断
        return !registered.some((r) => resolutionTierMatches(r, batchVideoResolution));
    }, [batchVideoModel, batchVideoResolution, config]);
    const modelsLoaderRef = useRef(onListSegmentVideoModels);
    modelsLoaderRef.current = onListSegmentVideoModels;
    useEffect(() => {
        let cancelled = false;
        setModelsLoading(true);
        Promise.resolve(modelsLoaderRef.current?.())
            .then((modelState) => {
                // A partial/old read cannot erase a confirmed selection or blank the storyboard.
                if (cancelled || !modelState?.models || !modelState.explicit
                    || typeof modelState.models !== "object" || typeof modelState.explicit !== "object"
                    || Array.isArray(modelState.models) || Array.isArray(modelState.explicit)) return;
                setSegmentVideoModelRead({ episodeId: ep.id, value: modelState });
            })
            .catch(() => { /* Endpoint is optional for rendering; keep this episode's latest confirmed values. */ })
            .finally(() => { if (!cancelled) setModelsLoading(false); });
        return () => { cancelled = true; };
    }, [ep.id, production?.revision, speechProject.folder.snapshot?.revision, modelReload]);
    // Show the selected model’s declared submission limit without restricting draft persistence.
    const editingSegModel = editingCard ? (segmentVideoModels[editingCard.id] || config.videoModel || DEFAULT_SEGMENT_VIDEO_MODEL)
        : (config.videoModel || DEFAULT_SEGMENT_VIDEO_MODEL);
    const promptMaxChars = modelPromptMaxChars(modelVideoCapabilitiesOf(config, editingSegModel));
    // 影策生成控制条「模型单次最长 N 秒」真值：与本段出片模型同源的能力字段，无声明则 null。
    const editingSegMaxSeconds = modelMaxVideoSeconds(modelVideoCapabilitiesOf(config, editingSegModel));
    const overModelLimit = isPromptOverModelLimit(editPrompt, promptMaxChars);
    const reportVideoModelSave = (receipt: StudioClipVideoModelReceipt, model: string | null) => {
        const failures = receipt.failures.map(({ segmentId, reason }) => {
            const card = cards.find(c => c.id === segmentId);
            return `${card ? t("director.studio.clipModel.segment", { index: card.index + 1 }) : segmentId}：${reason}`;
        });
        const saved = receipt.applied.length;
        const pending = receipt.applied.filter(item => item.binding === "draft").length;
        if (saved) {
            setModelReload(n => n + 1);
            if (saved > pending) onChanged?.();
        }
        const label = model === null ? followDefaultModel : modelLabel(model);
        const success = t("director.studio.clipModel.saved", { count: saved, label });
        if (failures.length) {
            const details = failures.slice(0, 3).join("；");
            const failed = t("director.studio.clipModel.failedTargets", { count: failures.length, details });
            if (saved) message.warning(`${success} ${failed}`);
            else message.error(failed);
        } else if (saved) {
            message.success(model !== null && pending ? `${success} ${t("director.studio.clipModel.pendingHandoff", { count: pending })}` : success);
        }
    };
    const handleChangeVideoModel = async (segmentId: string, model: string | null) => {
        if (ep.archived || cards.find(c=>c.id===segmentId)?.archived || !onSetSegmentVideoModels || changingModel || batchModelBusy) return;
        invalidateBatchApproval();
        setChangingModel(segmentId);
        try {
            reportVideoModelSave(await onSetSegmentVideoModels([segmentId], model), model);
        } catch (error) {
            message.error(t("director.studio.clipModel.saveError", { error: (error as Error).message }));
        } finally { setChangingModel(null); }
    };
    // 影策 generatable：提示词已就绪且不在生成中的段才提交，其余跳过并计数（busy 真值与段卡共用模块级集合）。
    // busy 必须走有效状态（resolveEffectiveClipStatus 已派生进 c.videoStatus）且 tone 为 busy/blocked：
    // residual loading 已被派生降级，stale（需重新生成）绝不进 busy——它业务上就是要重拍。
    const isVideoBusyCard = (c: { videoStatus?: string; state?: { tone?: string } }) => {
        const status = String(c.videoStatus || "").toLowerCase();
        return BUSY_VIDEO_STATUSES.has(status);
    };
    const toGenerate = cards.filter((c) => !ep.archived && !c.archived && selected.has(c.id) && Boolean(c.prompt) && !isVideoBusyCard(c));
    // 影策 storyboard.tsx:60-62,260,401：批量重写只提交 writable 段（排除排队/撰写中），按钮计数同源。
    // 锁定段的创作输入受保护，批量重写不纳入（用户可在段卡/弹窗显式解锁后再改）。
    const toWrite = cards.filter((c) => !ep.archived && !c.archived && selected.has(c.id) && !c.promptBusy && !c.inputLocked);
    const batchSkipped = selected.size - toGenerate.length;
    // 选中段的锁/归档聚合态：全部处于同一态时，主按钮才显示反向动作（混合态按「执行正向动作」处理，幂等）。
    const selectedCards = useMemo(() => cards.filter(c => selected.has(c.id)), [cards, selected]);
    const selectedAllLocked = selectedCards.length > 0 && selectedCards.every(c => c.inputLocked);
    const selectedAllArchived = selectedCards.length > 0 && selectedCards.every(c => c.archived);

    /**
     * 段级锁 / 归档统一写入口：card.id（=制作稿 targetId）→ 画布 H3 node/segment，
     * 一个事务提交多个 update_h3_segment。锁的强制在后端 project-ops 咽喉（系统同步/投影/
     * 对账同样绕不过），这里只负责用户显式操作；归档保护创作输入和选片，取消归档后恢复编辑。
     */
    const handleSetSegmentFlags = async (
        action: "lock" | "unlock" | "archive" | "unarchive",
        explicitIds?: string[],
    ) => {
        if(ep.archived)return;
        const ids = explicitIds && explicitIds.length ? explicitIds : [...selected];
        if (!ids.length) { message.info("请先选择段落"); return; }
        if(speechProject.kind==="folder"){
            const folder=speechProject.folder,snapshot=folder.snapshot;
            const locking=action==="lock"||action==="unlock";
            if(!snapshot||folder.loading||folder.error||folder.conflict)return;
            setFlagBusy(action);
            try{
                const expected=Object.fromEntries(cards.filter(c=>ids.includes(c.id)).map(c=>[c.id,locking?c.inputLocked:c.archived]));
                const next=locking?await setFolderSegmentInputLock(snapshot.sessionId,{episodeId:ep.id,segmentIds:ids,inputLocked:action==="lock",expected}):await setFolderSegmentArchive(snapshot.sessionId,{episodeId:ep.id,segmentIds:ids,archived:action==="archive",expected});
                folder.acceptSnapshot(next);
                setSelected(prev=>new Set([...prev].filter(id=>!ids.includes(id))));
                message.success(({lock:"已锁定 ",unlock:"已解锁 ",archive:"已归档 ",unarchive:"已恢复 "}[action])+ids.length+" 段");
            }catch(error){message.error(error instanceof Error?error.message:String(error));}
            finally{setFlagBusy("");}
            return;
        }
        if (!ep.canvasId) { message.error("本集画布尚未就绪，请先在画布中打开本集"); return; }
        const lockValue = action === "lock" ? true : action === "unlock" ? false : undefined;
        const archiveValue = action === "archive" ? true : action === "unarchive" ? false : undefined;
        setFlagBusy(action);
        try {
            const resolved = await resolveSegmentCanvasTargetsForPanel(ep, ids);
            const ops: Array<Record<string, unknown>> = [];
            const unresolved: number[] = [];
            for (const id of ids) {
                const target = resolved.targets.get(id);
                if (!target) {
                    const card = cards.find(c => c.id === id);
                    if (card) unresolved.push(card.index + 1);
                    continue;
                }
                const patch: Record<string, unknown> = {};
                if (lockValue !== undefined) {
                    patch.inputLocked = lockValue;
                    // 加锁时间仅作审计/提示，不参与任何派生哈希。
                    if (lockValue) patch.inputLockedAt = new Date().toISOString();
                }
                if (archiveValue !== undefined) {
                    patch.archived = archiveValue;
                    if (archiveValue) patch.archivedAt = new Date().toISOString();
                }
                ops.push({ type: "update_h3_segment", nodeId: target.nodeId, segmentId: target.segmentId, patch });
            }
            if (!ops.length) {
                message.error(`第 ${unresolved.filter(Boolean).join("、")} 段还没有同步到画布 H3 节点，本次未操作`);
                return;
            }
            await applyBackendCanvasOperations(ep.canvasId, ops, resolved.canvasRevision);
            // 真值在画布：刷新制作台查询，让锁/归档态与后端一致（不做本地派生缓存）。
            await Promise.resolve(onChanged?.());
            const verb = action === "lock" ? "锁定" : action === "unlock" ? "解锁" : action === "archive" ? "归档" : "取消归档";
            message.success(`已${verb} ${ops.length} 段${unresolved.length ? `；第 ${unresolved.filter(Boolean).join("、")} 段未同步已跳过` : ""}`);
            // 归档后段离开当前视图、锁/归档后批量栏不再需要保留这些目标，统一清选择。
            setSelected(prev => {
                const next = new Set(prev);
                for (const id of ids) next.delete(id);
                return next;
            });
        } catch (error) {
            const verb = action === "lock" || action === "unlock" ? "锁定/解锁" : "归档/恢复";
            message.error(`${verb}失败：${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setFlagBusy("");
        }
    };
    /**
     * 用户在段弹窗显式保存 / AI 撰写 / 重试写回 = 明确修改意图：锁定段先静默解锁再放行，
     * 否则后端锁会剥离 prompt，造成「提示保存成功、刷新后被还原」。不弹 toast、不清选择，
     * 紧随其后的写入链会自行刷新；解锁本身是一次已确认的画布写（revision 由写入链重新拉取）。
     */
    const ensureSegmentUnlockedForEdit = async (segmentId: string): Promise<void> => {
        const card = cards.find(c => c.id === segmentId);
        if (!card?.inputLocked) return;
        // File mode unlocks atomically with the explicit prompt save.
        if(speechProject.kind==="folder")return;
        if (!ep.canvasId) return;
        const resolved = await resolveSegmentCanvasTargetsForPanel(ep, [segmentId]);
        const target = resolved.targets.get(segmentId);
        if (!target) return; // 无画布绑定：后续写入链会给出自己的目标错误，这里不抢先失败
        await applyBackendCanvasOperations(ep.canvasId, [{
            type: "update_h3_segment", nodeId: target.nodeId, segmentId: target.segmentId,
            patch: { inputLocked: false },
        }], resolved.canvasRevision);
    };
    const batchOwner = JSON.stringify([backendUrl, dramaId, ep.id, ep.canvasId]);
    const batchIntent = JSON.stringify([batchOwner, batchVideoResolution, batchContinuity, includeCompleted, batchSettingsRevision, [...selected].sort()]);
    const batchScope = JSON.stringify([batchIntent, production?.revision,
        toGenerate.map(card => [card.id, segmentVideoModels[card.id]]), config.videoModel]);
    const batchScopeRef = useRef(batchScope);
    const batchIntentRef = useRef(batchIntent);
    const batchPausedRef = useRef(Boolean(paused));
    useLayoutEffect(() => {
        batchScopeRef.current = batchScope;
        batchIntentRef.current = batchIntent;
        batchPausedRef.current = Boolean(paused);
    }, [batchScope, batchIntent, paused]);
    useLayoutEffect(() => () => batchAbortRef.current?.abort(), [batchOwner]);
    const batchOutcomeByTarget = new Map((batchReceipt?.owner === batchOwner ? batchReceipt.rows : []).map(({ targetId, outcome }) => [targetId, outcome]));
    const prerunReport = batchReview?.owner === batchOwner ? batchReview.report : null;
    const approvalForBatch = batchApproval?.scope === batchScope ? batchApproval : null;
    const prerunBannerView = prerunReport ? prerunBanner(prerunReport.failed, prerunReport.warnings, prerunReport.total) : null;
    // 选择模型只保存配置。生成按钮消费保存值，不再把此前工具栏的选择重新写回。
    const applyBatchVideoModel = async (model: string | null) => {
        if (ep.archived || !onSetSegmentVideoModels || batchModelBusy || changingModel || !selected.size) return;
        invalidateBatchApproval();
        setBatchModelBusy(true);
        try {
            reportVideoModelSave(await onSetSegmentVideoModels([...selected], model), model);
        } catch (error) {
            message.error(t("director.studio.clipModel.saveError", { error: (error as Error).message }));
        } finally { setBatchModelBusy(false); }
    };
    const folderBatchSizeLabel = (() => {
        const snapshot=speechProject.folder.snapshot;
        if(speechProject.kind!=="folder"||!snapshot||!selected.size)return "";
        const sizes=new Set(cards.filter(c=>selected.has(c.id)).map(c=>folderClipResolution(snapshot,ep.id,c.id).explicit));
        if(sizes.size!==1)return "各段已保存";
        return [...sizes][0]??"跟随默认";
    })();
    const applyFolderBatchSize = async (tier:string) => {
        const folder=speechProject.folder,snapshot=folder.snapshot;
        if(!snapshot||folder.loading||folder.error||folder.conflict||batchModelBusy||!selected.size)return;
        setBatchModelBusy(true);
        try{
            const result=await saveFolderSegmentSizes(snapshot.sessionId,folderSizeChange(snapshot,ep.id,[...selected],tier||null));
            folder.acceptSnapshot(result);invalidateBatchApproval();message.success("已保存所选段分辨率");
        }catch(e){message.error(e instanceof Error?e.message:String(e));}
        finally{setBatchModelBusy(false);}
    };
    const applyBatchContinuity = async (mode: string) => {
        if (!production || production.archivedAt || batchContinuityBusy || batchGenerating || batchModelBusy || Boolean(changingModel) || !selected.size) return;
        const boundaries = cards.filter(card => selected.has(card.id) && card.tailBoundary).map(card => card.tailBoundary!);
        if (!boundaries.length) return void message.warning("所选段没有可设置的上一段边界");
        setBatchContinuityBusy(true);
        try {
            const ops = batchContinuityOps(boundaries, mode as Exclude<typeof batchContinuity, "">);
            if (!ops.length) return void message.warning("所选段没有可设置的上一段边界");
            if(speechProject.kind==="folder"){
                const folder=speechProject.folder,snapshot=folder.snapshot;
                if(!snapshot||folder.loading||folder.error||folder.conflict)throw Error("文件工程尚未就绪");
                const draft=folderContinuityDraft(snapshot,ep.id,ops);
                if(draft.text===draft.baseline)return;
                await folder.saveFile(draft);
            }else{
                const saved = await editEpisodeProduction(ep.id, production.revision, ops);
                if (!saved.ok) throw new Error("设置未保存");
            }
            invalidateBatchApproval();
            await refreshPanelSnapshot();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存承接方式失败");
            await refreshPanelSnapshot().catch(() => undefined);
        } finally {
            setBatchContinuityBusy(false);
        }
    };
    const handleBatchGenerate = async (approval?: BatchApproval, force = approval?.force === true) => {
        if (ep.archived || batchAbortRef.current || batchGenerating || batchModelBusy || changingModel) return;
        if (!toGenerate.length) return void message.warning("选中的段尚无提示词或正在生成，请重新选择");
        if (!ep.canvasId) return void message.warning("本集画布尚未就绪，请先在画布中打开本集");
        if (batchScopeRef.current !== batchScope || batchSettingsRevisionRef.current !== batchSettingsRevision
            || (approval && approval.scope !== batchScope)) return void message.warning("所选段或设置已变化，请重新体检");
        const resolution = batchVideoResolution ? batchResolutionParam(batchVideoResolution) : null;
        if (batchVideoResolution && !resolution) return void message.error("分辨率档位无法解析，请重新选择");
        const execution = { manualSavedInput: true as const, ...batchGenerationFlags(force), ...(resolution ? { params: { resolution: resolution.resolution } } : {}) };

        const controller = new AbortController();
        batchAbortRef.current = controller;
        setBatchGenerating(true);
        setBatchApproval(null);
        if (!approval) setBatchReview(null);
        setBatchReceipt(null);
        setBatchProgress(null);
        setBatchPhase("解析画布目标…");
        const errors: string[] = [];
        let confirmedPlans = 0;
        const targetKey = batchPrerunTargetKey;
        const assertIntentCurrent = () => {
            controller.signal.throwIfAborted();
            if (batchIntentRef.current !== batchIntent || batchSettingsRevisionRef.current !== batchSettingsRevision) {
                throw new Error("所选段或设置已变化，请重新体检");
            }
        };
        const assertCurrent = () => {
            assertIntentCurrent();
            if (batchScopeRef.current !== batchScope) throw new Error("所选段或设置已变化，请重新体检");
        };
        try {
            // Always resolve on the current production/Canvas snapshot. A previous
            // selection or an old report cannot authorize a remapped target.
            const chosen = approval ? new Set(approval.targets.map(target => target.targetId)) : null;
            const requested = toGenerate.filter(card => !chosen || chosen.has(card.id));
            const currentClips = await resolveSegmentCanvasTargetsForPanel(ep, requested.map(card => card.id), controller.signal);
            assertCurrent();
            const targetsForReview: BatchPrerunTarget[] = [];
            const cardByTarget = new Map<string, (typeof toGenerate)[number]>();
            const unresolved: number[] = [];
            for (const card of requested) {
                const target = currentClips.targets.get(card.id);
                if (!target) { unresolved.push(card.index + 1); continue; }
                targetsForReview.push({ ...target, targetId: card.id });
                cardByTarget.set(targetKey(target), card);
            }
            if (unresolved.length) throw new Error(`第 ${unresolved.join("、")} 段还没有同步到画布 H3 节点，本次未提交`);
            if (approval && !sameBatchPrerunTargets(targetsForReview, approval.targets)) {
                throw new Error("所选段的画布目标已变化，请重新体检");
            }
            if (resolution) {
                setBatchPhase("保存分辨率…");
                const saved = await saveStudioClipVideoResolutions(ep.id, {
                    targetIds: requested.map(card => card.id), expectedCanvasRevision: currentClips.canvasRevision,
                    tier: batchVideoResolution as DramaVideoResolutionTier,
                });
                assertCurrent();
                if (saved.pending?.length) message.info(`${saved.pending.length} 段已保存 ${batchVideoResolution}，尺寸能力将在生成预检核对`);
                if (saved.fallback.length) throw new Error("后端未保存所有选择的档位，请更新后端再生成；未提交视频");
            }
            setBatchPhase(`体检中…（${targetsForReview.length} 段）`);
            const review = await reviewStudioBatchPrerun(ep.id, targetsForReview,
                targets => prerunEpisode(ep.id, { targets, execution }, controller.signal), assertCurrent);
            if (review.eligible.length && !review.planHash) throw new Error("后端未返回本次生成计划确认，请刷新制作台或更新后端后重试；未提交任务");
            if (approval?.planHash && review.planHash && review.planHash !== approval.planHash) {
                throw new Error("已通过体检的 Clip 输入有变化，请重新体检；未提交任务");
            }
            if (review.failures.length) {
                setBatchReview({ owner: batchOwner, report: review.report });
                if (review.eligible.length) {
                    setBatchApproval({ scope: batchScope, targets: review.eligible, force, planHash: review.planHash });
                    message.warning(`体检有 ${review.failures.length} 段未通过，尚未提交视频。可确认后只提交通过的 ${review.eligible.length} 段`);
                } else {
                    message.error(prerunBlockedMessage(ep.no ? `第${ep.no}集` : "", review.failures));
                }
                return;
            }
            const targets = review.eligible;
            // Never turn a just-paused production back on based on an older click.
            if (batchPausedRef.current !== Boolean(paused)) throw new Error("制作暂停状态已变化，请重新确认");
            // Resuming the production queue is not part of read-only preflight.

            assertCurrent();
            setBatchPhase("提交中");
            setBatchProgress({ done: 0, total: targets.length });
            if (controller.signal.aborted) {
                message.info("已中止提交");
                return;
            }
            // Keep the selected Clips in one run so the backend can account for
            // predecessors that will be regenerated before tail-frame consumers.
            const batchTaskId = `studio-h3-batch-${nanoid()}`;
            const result = await startCanvasGenerationBatch({
                mode: "video", operation: "h3-run", projectId: ep.canvasId, ...execution, idempotencyKey: batchTaskId,
                expectedPlanHash: review.planHash, ...(review.report.executionOnly ? { executionOnly: true } : {}),
            }, targets.map(({ nodeId, segmentId }) => ({ nodeId, segmentId })), controller.signal).catch(error => {
                // The batch route reports explicit per-target rejections with HTTP 400.
                if (error instanceof BackendApiError && error.status === 400 && Array.isArray(error.details.failures)) {
                    return { tasks: [], failures: error.details.failures as Awaited<ReturnType<typeof startCanvasGenerationBatch>>["failures"] };
                }
                if (!controller.signal.aborted) setBatchReceipt({ owner: batchOwner, rows: targets.map(({ targetId, nodeId, segmentId }) => ({
                    targetId, outcome: { nodeId, segmentId, status: "unconfirmed" },
                })) });
                throw new Error(`提交回执未确认（任务 ${batchTaskId}），请先按任务标识检查队列，避免重复生成：${(error as Error).message}`);
            });
            confirmedPlans = result.tasks.reduce((sum, task) => sum + Number(task.plans ?? 0), 0);
            const outcomes = new Map(result.tasks.flatMap(task => task.outcomes ?? []).map(outcome => [targetKey(outcome), outcome]));
            for (const failure of result.failures) outcomes.set(targetKey(failure), { ...failure, status: "blocked", reason: failure.error });
            const receiptRows = targets.map(target => ({
                targetId: target.targetId,
                outcome: outcomes.get(targetKey(target)) ?? { nodeId: target.nodeId, segmentId: target.segmentId, status: "unconfirmed" as const },
            }));
            const reused = receiptRows.filter(({ outcome }) => outcome.status === "reused").length;
            const confirmedIds = new Set(receiptRows.filter(({ outcome }) => outcome.status === "scheduled" || outcome.status === "reused").map(({ targetId }) => targetId));
            if (!controller.signal.aborted) setBatchReceipt({ owner: batchOwner, rows: receiptRows });
            setBatchProgress({ done: targets.length, total: targets.length });
            const plannedClips = result.tasks.reduce((sum, task) => sum + Number(task.plans ?? 0), 0);
            for (const failure of result.failures) {
                const card = cardByTarget.get(targetKey(failure));
                errors.push(`第 ${card ? card.index + 1 : "?"} 段：${failure.error}`);
            }
            const forcePrompt = controller.signal.aborted || force || reused !== targets.length
                ? null : batchForcePrompt({ ok: reused, plannedClips });
            if (controller.signal.aborted) {
                message.info(`已中止：已确认提交 ${plannedClips}/${targets.length} 段，已提交的段照常执行`);
            } else if (forcePrompt) {
                // 全部已完成：任务建了但计划为空（skipCompleted）。用户点「生成视频」就是要出片，
                // 所以在这里直接给强制重拍，不让人再去单段里找开关。
                setModelReload((n) => n + 1);
                onChanged?.();
                modal.confirm({
                    title: forcePrompt.title,
                    content: forcePrompt.content,
                    okText: forcePrompt.okText,
                    cancelText: "不用了",
                    onOk: () => handleBatchGenerate({ scope: batchScope, targets, force: true }),
                });
            } else if (force) {
                const notScheduled = Math.max(0, targets.length - plannedClips - result.failures.length);
                const summary = forcedBatchResult({ plannedClips, failures: result.failures.length, notScheduled });
                message[summary.tone](summary.text);
                if (plannedClips) {
                    setSelected(previous => new Set([...previous].filter(id => !confirmedIds.has(id))));
                    setModelReload(n => n + 1);
                    onChanged?.();
                }
            } else if (plannedClips > 0) {
                const other = Math.max(0, targets.length - plannedClips - reused);
                message[other ? "warning" : "success"](`已提交 ${plannedClips} 段视频生成${reused ? `，${reused} 段复用已有成片` : ""}${other ? `，${other} 段未确认入队，见段卡回执` : ""}（画布 H3 执行）`);
                setSelected(previous => new Set([...previous].filter(id => !confirmedIds.has(id))));
                setModelReload((n) => n + 1);
                onChanged?.();
            } else if (!result.failures.length) {
                message.warning("后端未确认有可执行的视频计划。请先查看队列，再决定是否重新提交。");
            }
            if (errors.length) message.warning(`${errors.length} 段提交失败：${errors.slice(0, 3).join("；")}${errors.length > 3 ? "…" : ""}`);
        } catch (error) {
            if (!controller.signal.aborted) message.error(confirmedPlans
                ? `已确认提交 ${confirmedPlans} 段；其余提交未确认：${(error as Error).message}`
                : (error as Error).message);
        } finally {
            setBatchGenerating(false);
            setBatchProgress(null);
            setBatchPhase("");
            batchAbortRef.current = null;
        }
    };
    const confirmBatchGeneration = () => {
        if (!includeCompleted) return void handleBatchGenerate();
        const scope = batchScope;
        modal.confirm({
            title: `重新生成所选的 ${toGenerate.length} 段？`,
            content: "已有成片的段也会重新生成并消耗额度。新结果成功后才会更新当前成片，历史结果保留。",
            okText: "确认重新生成",
            cancelText: "取消",
            onOk: () => {
                if (batchScopeRef.current !== scope || batchSettingsRevisionRef.current !== batchSettingsRevision) {
                    return void message.warning("所选段或设置已变化，请重新确认");
                }
                return handleBatchGenerate(undefined, true);
            },
        });
    };
    const handleCancelSegmentGeneration = async (card: { id: string; index: number }) => {
        if (!ep.canvasId || cancellingSegment) return;
        const job = clipMedia.find(clip => clip.targetId === card.id)?.pipelineVideoJob;
        if (job?.jobId && job.stopVersion && dramaId) {
            const owner = backendUrl;
            setCancellingSegment(card.id);
            modal.confirm({
                title: `停止第 ${ep.no} 集第 ${card.index + 1} 段的生成？`,
                content: "停止当前调度作业，本段之前的视频保留。",
                okText: "停止生成", cancelText: "继续生成", okButtonProps: { danger: true },
                afterClose: () => setCancellingSegment(null),
                onOk: async () => {
                    if (useBackendStore.getState().url !== owner) return;
                    try {
                        const receipt = await cancelDramaPipelineJob(dramaId, job.jobId, job.stopVersion);
                        if (receipt.canceled) toastOnce("cancel-success", "success", "已停止本段生成");
                        else toastOnce("cancel-unconfirmed", "warning", receipt.message || "作业已变化，请刷新");
                    } catch (error) {
                        toastOnce("cancel-unconfirmed", "warning", (error as Error).message);
                    } finally { onChanged?.(); }
                },
            });
            return;
        }
        const intent = studioClipStopIntent(ep.canvasId, card.id, production?.draft?.clipGroups, clipMedia);
        const unconfirmed = () => toastOnce("cancel-unconfirmed", "warning", "无法确认本段正在执行的任务。请刷新，或到画布任务中心核对后再停止");
        if (!intent) { unconfirmed(); return; }
        const verify = () => verifyStudioClipStopTarget(intent, async (taskId, summary) => {
            if (useBackendStore.getState().url !== backendUrl) return [];
            // A task-id lookup does not contact the live engine or reuse a pre-confirmation in-flight read.
            return (await sourceApi.fetchBackendTasks({ taskId, summary }, new AbortController().signal)).tasks || [];
        });
        setCancellingSegment(card.id);
        let confirming = false;
        try {
            const target = await verify();
            if (!target) { unconfirmed(); onChanged?.(); return; }
            modal.confirm({
                title: target.batch ? `停止第 ${ep.no} 集中第 ${card.index + 1} 段所属的整批生成？` : `停止第 ${ep.no} 集第 ${card.index + 1} 段的生成？`,
                content: target.batch
                    ? `${target.plannedClips ? `本批计划 ${target.plannedClips} 段。` : ""}未开始的段不会再提交。已发送的引擎任务可能继续，但不会自动回写。`
                    : "画布立即停止。已发送的引擎任务可能继续，但不会自动回写。",
                okText: target.batch ? "停止整批" : "停止生成",
                okButtonProps: { danger: true },
                cancelText: "继续生成",
                afterClose: () => setCancellingSegment(null),
                onOk: async () => {
                    try {
                        const current = await verify();
                        if (!current || current.taskId !== target.taskId || current.batch !== target.batch || current.scope !== target.scope
                            || useBackendStore.getState().url !== backendUrl) { unconfirmed(); return; }
                        const receipt = await cancelBackendTask(target.taskId, { ...intent, scope: target.scope }).then(
                            ({ task }) => task,
                            (error: unknown) => {
                                if (error instanceof BackendApiError && error.status === 409
                                    && ["TASK_TERMINAL", "TASK_CANCEL_NOT_APPLIED"].includes(String(error.details.code))) {
                                    return error.details.task as Record<string, unknown> | undefined;
                                }
                                throw error;
                            },
                        );
                        const result = await settleStudioClipStop(target.taskId, receipt, async (id) => {
                            if (useBackendStore.getState().url !== backendUrl) return;
                            return (await fetchBackendTaskStatus(id)).task;
                        });
                        if (result === "cancelled") {
                            toastOnce("cancel-success", "success", target.batch ? "已停止本批生成" : "已停止本段生成");
                        } else if (result === "already_terminal") {
                            toastOnce("cancel-already-terminal", "info", "这次生成已结束");
                        } else {
                            toastOnce("cancel-legacy", "warning", "当前运行的是旧版 Backend，任务尚未停止。请更新并重启 Backend。");
                        }
                        setModelReload((n) => n + 1);
                    } catch (error) {
                        toastOnce(`cancel-fail:${(error as Error).message}`, "error", `停止生成失败：${(error as Error).message}`);
                    } finally { onChanged?.(); }
                },
            });
            confirming = true;
        } catch (error) {
            toastOnce(`cancel-fail:${(error as Error).message}`, "error", `停止生成失败：${(error as Error).message}`);
        } finally {
            if (!confirming) setCancellingSegment(null);
        }
    };
    const handleSetCurrentVersion = async (version: StudioSegmentVersion) => {
        if(editorReadOnly)return;
        if (!editingSegmentId || !onSetSegmentCurrentVideo) return void message.warning("版本写回入口尚未就绪");
        if (promptDirty || savingPrompt || settingVersionId) return void message.warning("请先保存当前提示词，再切换版本");
        setSettingVersionId(version.id);
        try {
            const warning = await onSetSegmentCurrentVideo(editingSegmentId, version);
            if (warning) message.warning(warning);
            else message.success(version.version ? `已设为当前：V${version.version}` : "已设为当前版本");
            setVersionReload((n) => n + 1);
            if (ep.canvasId) void panelCanvas.refetch();
            onChanged?.();
        } catch (error) {
            message.error(`设为当前失败：${(error as Error).message}`);
        } finally { setSettingVersionId(null); }
    };
    /** 分镜卡里点某个镜头时带过来的镜头 id：弹窗打开后展开并滚到该镜（对齐影策 ?shot= 定位）。 */
    const focusShotRef = useRef<string | null>(null);
    /** 开段/切段：提示词正文与 dirty 基线一起重置，避免把上一段的改动带到下一段。 */
    const openPromptSegment = (idx: number, shotId?: string) => {
        if (savingPrompt) return;
        const text = cards[idx]?.prompt || "";
        const nextId = cards[idx]?.id;
        const switching = nextId !== editingSegmentId;
        focusShotRef.current = shotId || null;
        if (!nextId) return;
        const key = draftKey(nextId);
        latestEditorOwner.current = key;
        const cachedValue = studioPromptDrafts.peek(key);
        const cached = cachedValue?.text === text ? null : cachedValue;
        const sequence = ++editorLoadSequence.current;
        setDraftReady(Boolean(cached));
        const openedText = cached?.text ?? text;
        setPromptConflict(cached && cached.baseline !== text && cached.text !== text ? new StudioPromptConflict(text) : null);
        setEditorTarget(nextId);
        setEditPrompt(openedText);
        setPromptBaseline(cached?.baseline ?? text);
        setEditorTab(shotId ? "shots" : cached?.tab ?? (editingSegmentId ? editorTab : "shots"));
        setPromptFocusMode(false);
        setReferenceExpanded(cached?.tab === "references" || editorTab === "references");
        void studioPromptDrafts.read(key).then(restored => {
            if (sequence !== editorLoadSequence.current || latestEditorOwner.current !== key) return;
            setDraftReady(true);
            if (!restored) return;
            if (cached && latestDraft.current !== openedText) return;
            if (restored.text === text) { studioPromptDrafts.clear(key); setPromptBaseline(text); setPromptConflict(null); return; }
            setEditPrompt(restored.text);
            setPromptBaseline(restored.baseline);
            setPromptConflict(restored.baseline !== text ? new StudioPromptConflict(text) : null);
            setEditorTab(shotId ? "shots" : restored.tab ?? "prompt");
        });
        if (switching) {
            setHistoryOpen(false); setVersionsExpanded(false);
            setRefEditIssue(""); setReplacement(null); setRefManageOpen(false);
            // 切段同帧清掉上一段的异步读数（effect 在提交后才跑），否则首帧旧列表配新段标题闪一次。
            setVersionRead(undefined); setPreviewVersion(null); setCompareTake(false); takePreviewFocusGuard.current = false;
            setSegmentVoices([]); setVoiceTruth(null); setVoicesError("");
            setRefTruth(null); setRefError(""); setRefLoading(true);
        }
    };
    /** 切段 / 关闭保留本地草稿，正式保存由显式保存入口完成。 */
    const switchEditorTab = (tab: typeof editorTab) => {
        setEditorTab(tab);
        setPromptFocusMode(false);
        if (editingSegmentId && promptDirty) studioPromptDrafts.write(draftKey(editingSegmentId), { text: editPrompt, baseline: promptBaseline, tab });
        if (tab === "references") setReferenceExpanded(true);
    };
    const guardPromptDiscard = (next: () => void) => {
        // Drafts already belong to the exact segment. Browsing does not submit or discard them.
        if (savingPrompt) return;
        if (editingSegmentId && promptDirty) studioPromptDrafts.write(draftKey(editingSegmentId), { text: editPrompt, baseline: promptBaseline, tab: editorTab });
        next();
    };
    const navigateEditor = (delta: number) => {
        if (editIdx === null || savingPrompt) return;
        const next = delta < 0 ? editorNeighbors.previous : editorNeighbors.next;
        if (next) guardPromptDiscard(() => { setActive(next.id); openPromptSegment(next.index); });
    };

    // Keep the editor focused until this action owns saving; blur would start another save before click.
    const keepPromptFocusForCanvas = (event: React.MouseEvent<HTMLButtonElement>) => { if (promptDirty) event.preventDefault(); };
    const openEditingSegmentInCanvas = async () => {
        if (editorReadOnly || !editingSegmentId || savingPrompt) return;
        if (promptDirty) studioPromptDrafts.write(draftKey(editingSegmentId), {text: editPrompt, baseline: promptBaseline, tab: editorTab});
        setSelected(new Set([editingSegmentId]));
        // Canvas may fail to locate an ambiguous target; retain editor and draft in that case.
        if (!panelSnapshot.target) { onOpenCanvas(editingSegmentId); return; }
        setEditorTarget(null);
        onOpenCanvas(editingSegmentId);
    };

    // ===== #8 段级音色：真值在画布 H3 段 h3CharacterGroups[].voiceEnabled，随本段视频请求发送 =====
    const [segmentVoices, setSegmentVoices] = useState<SegmentVoiceView[]>([]);
    const voicesLoading = Boolean(editingSegmentId && panelCanvas.isFetching && !panelSnapshot.target);
    const [voicesError, setVoicesError] = useState("");
    const [voiceTruth, setVoiceTruth] = useState<SegmentVoiceTruth | null>(null);
    const [voiceBusy, setVoiceBusy] = useState<string | null>(null);
    const [voiceModeBusy, setVoiceModeBusy] = useState(false);
    useEffect(() => {
        const truth = panelSnapshot.target ? projectSegmentVoiceTruth(panelSnapshot.target) : null;
        setVoiceTruth(truth);
        setSegmentVoices(truth?.voices || []);
        setVoicesError(editingSegmentId ? panelSnapshot.error || (panelCanvas.error?.message ?? "") : "");
    }, [editingSegmentId, panelSnapshot, panelCanvas.error]);
    const handleSetVoiceMode = async (mode: "auto" | "custom") => {
        if (!voiceTruth) return void message.warning("本段音色数据尚未就绪，请稍后刷新重试");
        if (voiceTruth.audioReferenceMode === mode) return;
        setVoiceModeBusy(true);
        try {
            await applySegmentVoicePatch(ep, editingSegmentId!, voiceTruth, (groups) => {
                if (mode === "auto") {
                    // 恢复自动：把编译期从台词派生的组重新写回 voiceEnabled，让下游派生链一致。
                    const autoIds = new Set(voiceTruth.autoVoiceGroupIds);
                    for (const [groupId, group] of Object.entries(groups)) groups[groupId] = { ...group, voiceEnabled: autoIds.has(groupId) };
                }
                return { audioReferenceMode: mode };
            });
            const enabledById = mode === "auto" ? voiceTruth.autoVoiceGroupIds : null;
            setSegmentVoices(prev => prev.map(v => enabledById ? { ...v, enabled: enabledById.includes(v.groupId) } : v));
            setVoiceTruth(prev => prev ? { ...prev, audioReferenceMode: mode, voices: prev.voices.map(v => enabledById ? { ...v, enabled: enabledById.includes(v.groupId) } : v) } : prev);
            message.success(mode === "auto" ? "已恢复按对白自动音色" : "已切换为手动指定音色");
        } catch (error) {
            message.error(`音色模式切换失败：${(error as Error).message}`);
        } finally { setVoiceModeBusy(false); }
    };
    const handleToggleVoice = async (groupId: string, enabled: boolean) => {
        if (!voiceTruth) return void message.warning("本段音色数据尚未就绪，请稍后刷新重试");
        // 影策式手工校验：提交前按当前模型的 maxAudios 拦截超限，而不是等运行时静默跳过。
        if (enabled) {
            if (voiceTruth.audioLimit <= 0) return void message.warning(`当前段模式或模型「${voiceTruth.videoModel}」不支持参考音色`);
            const enabledCount = voiceTruth.voices.filter(v => v.enabled).length;
            if (enabledCount >= voiceTruth.audioLimit) return void message.warning(`当前视频模型每段最多 ${voiceTruth.audioLimit} 段参考音色，请先关闭一个再开启`);
        }
        setVoiceBusy(groupId);
        try {
            await applySegmentVoicePatch(ep, editingSegmentId!, voiceTruth, (groups) => {
                const current = groups[groupId];
                if (!current) throw new Error("角色组已变化，请刷新后重试");
                groups[groupId] = { ...current, voiceEnabled: enabled };
                // 逐组开关是手动行为，落盘时切到 custom，避免下次编译被 auto 派生覆盖。
                return { audioReferenceMode: "custom" };
            });
            setSegmentVoices(prev => prev.map(v => v.groupId === groupId ? { ...v, enabled } : v));
            setVoiceTruth(prev => prev ? { ...prev, audioReferenceMode: "custom", voices: prev.voices.map(v => v.groupId === groupId ? { ...v, enabled } : v) } : prev);
            message.success(enabled ? "音色已开启（手动模式），将随本段视频请求发送" : "音色已关闭（手动模式），不再随本段视频请求发送");
        } catch (error) {
            message.error(`音色切换失败：${(error as Error).message}`);
        } finally { setVoiceBusy(null); }
    };

    // ===== #10 段级参考图排序/启停（真值：director.source.segments[].referenceOverrides + 画布 referenceBindings）=====
    const [refTruth, setRefTruth] = useState<SegmentReferenceTruth | null>(null);
    const [projectingRefs, setRefLoading] = useState(false);
    const refLoading = projectingRefs || Boolean(editingSegmentId && panelCanvas.isFetching && !panelSnapshot.target);
    const [refError, setRefError] = useState("");
    const [refBusy, setRefBusy] = useState<string | null>(null);
    // 参考卡右上角放大镜：点开弹窗看原图（原来是 hover 小图、点击无反应）。
    const [refPreviewImage, setRefPreviewImage] = useState<{ url: string; caption: string } | null>(null);
    // 提交预览拖动排序：正在拖的绑定 id 与当前悬停目标（只做高亮，不写数据）。
    const [refDragId, setRefDragId] = useState<string | null>(null);
    const [refDragOverId, setRefDragOverId] = useState<string | null>(null);
    useEffect(() => {
        if (!editingSegmentId || !panelSnapshot.target) {
            setRefTruth(null);
            setRefError(editingSegmentId ? panelSnapshot.error || (panelCanvas.error?.message ?? "") : "");
            setRefLoading(false);
            return;
        }
        let cancelled = false;
        setRefLoading(true); setRefError("");
        projectSegmentReferenceTruth(panelSnapshot.target, editingSegmentId, production, async (projectId) =>
            (await studioClient.ensureQueryData(studioSharedCanvasQuery(studioScope, projectId))) as Row | null)
            .then(t => { if (!cancelled) setRefTruth(t); })
            .catch((error: unknown) => { if (!cancelled) { setRefTruth(null); setRefError((error as Error)?.message || "读取参考图策略失败"); } })
            .finally(() => { if (!cancelled) setRefLoading(false); });
        return () => { cancelled = true; };
    }, [editingSegmentId, panelSnapshot, production, panelCanvas.error, studioClient, studioScope]);

    const saveReferencePolicy = async (truth: SegmentReferenceTruth, op: ReturnType<typeof studioReferencePolicyOp>) => {
        if (!production || truth.targetId !== editingSegmentId || truth.canvasId !== ep.canvasId
            || useBackendStore.getState().url !== backendUrl) throw new Error("该制作段已变化，请核对后再改");
        const saved = await editEpisodeProduction(ep.id, truth.productionRevision, [op]);
        if (!saved.ok) throw new Error(t("studioLayout.referenceUnconfirmed"));
        return saved;
    };
    const refreshReferences = (truth: SegmentReferenceTruth) =>
        refreshStudioClipInputs(studioClient, studioScope, ep.id, truth.canvasId, true);
    const finishReferenceRefresh = async (truth: SegmentReferenceTruth) => {
        try { await refreshReferences(truth); }
        catch { message.warning(t("studioLayout.referenceSavedRefresh")); }
    };
    const saveReferenceOrder = (truth: SegmentReferenceTruth, order: string[], disabled: string[]) =>
        saveReferencePolicy(truth, studioReferencePolicyOp(truth, { mode: "manual", order, disabled }));
    /** 组内上移/下移：改 order（稳定 binding id 数组），保留当前 disabled，写 mode=manual。 */
    const handleReferenceMove = async (index: number, delta: number) => {
        if (!refTruth || !editingSegmentId) return void message.warning("本段参考图数据尚未就绪，请稍后刷新重试");
        const ids = [...refTruth.order];
        const target = index + delta;
        if (index < 0 || index >= ids.length || target < 0 || target >= ids.length) return;
        [ids[index], ids[target]] = [ids[target], ids[index]];
        setRefBusy(`move:${index}`); setRefEditIssue("");
        try {
            await saveReferenceOrder(refTruth, ids, refTruth.disabled);
            message.success(delta < 0 ? "参考图已上移，画布已按新顺序投影" : "参考图已下移，画布已按新顺序投影");
            await finishReferenceRefresh(refTruth);
        } catch (error) { setRefEditIssue(studioEditFailure(error)); void refreshReferences(refTruth).catch(() => {}); }
        finally { setRefBusy(null); }
    };
    /** 提交预览拖动排序：dragId 移到 overId 的位置，写同一份 order（mode=manual），画布按新顺序投影。 */
    const handleReferenceReorder = async (dragId: string, overId: string) => {
        if (!refTruth || !editingSegmentId) return void message.warning("本段参考图数据尚未就绪，请稍后刷新重试");
        const ids = reorderReferenceIds(refTruth.order, dragId, overId);
        if (!ids) return;
        setRefBusy(`move:${refTruth.order.indexOf(dragId)}`); setRefEditIssue("");
        try {
            await saveReferenceOrder(refTruth, ids, refTruth.disabled);
            message.success("参考图顺序已更新，画布已按新顺序投影");
            await finishReferenceRefresh(refTruth);
        } catch (error) { setRefEditIssue(studioEditFailure(error)); void refreshReferences(refTruth).catch(() => {}); }
        finally { setRefBusy(null); }
    };
    const handleReferenceToggle = async (bindingId: string, enabled: boolean) => {
        if (!refTruth || !editingSegmentId) return void message.warning("本段参考图数据尚未就绪，请稍后刷新重试");
        if (!bindingId || !refTruth.bindings.some(b => b.id === bindingId && !b.groupId)) return;
        const disabled = enabled ? refTruth.disabled.filter(id => id !== bindingId) : [...new Set([...refTruth.disabled, bindingId])];
        setRefBusy(`toggle:${bindingId}`); setRefEditIssue("");
        try {
            await saveReferenceOrder(refTruth, refTruth.order, disabled);
            message.success(enabled ? "参考图已启用，画布已同步" : "参考图已禁用，不随本段视频请求发送");
            await finishReferenceRefresh(refTruth);
        } catch (error) { setRefEditIssue(studioEditFailure(error)); void refreshReferences(refTruth).catch(() => {}); }
        finally { setRefBusy(null); }
    };
    const handleReferenceRestoreAuto = async () => {
        if (!refTruth || !editingSegmentId) return void message.warning("请先打开一个剧情段");
        setRefBusy("restore"); setRefEditIssue("");
        try {
            await saveReferencePolicy(refTruth, studioReferencePolicyOp(refTruth, { mode: "auto" }));
            message.success("已恢复自动参考图：画布已按源稿重新投影");
            await finishReferenceRefresh(refTruth);
        } catch (error) { setRefEditIssue(studioEditFailure(error)); void refreshReferences(refTruth).catch(() => {}); }
        finally { setRefBusy(null); }
    };
    /**
     * 段级换造型：把本段该角色的参考切到所选造型图。
     * 真值写源稿 shot.subject_usages（set_segment_subject_look 幂等复用/补一条造型绑定），
     * 再 prepare 投影进画布 Clip 的 referenceBindings —— 制作稿仍是唯一权威，画布只是投影。
     */
    const [lookBusy, setLookBusy] = useState<string | null>(null);
    const handleSetSegmentLook = async (binding: SegmentReferenceView, subjectId: string, storageKey: string) => {
        if (!refTruth || refTruth.targetId !== editingSegmentId || refLoading) return;
        if (!subjectId || !storageKey) return;
        const refreshLook = (requireFresh = false) => refreshStudioClipInputs(studioClient, studioScope, ep.id, refTruth.canvasId, requireFresh);
        const { lookBaseline, subjectId: fromSubjectId, storageKey: fromStorageKey } = binding;
        if (!lookBaseline) return void message.warning("该参考的造型基线不可用；请刷新制作段后重新选择。");
        const swap = fromSubjectId !== subjectId;
        setLookBusy(subjectId);
        try {
            const ops: ProductionOperation[] = swap
                ? [{ type: "set_segment_subject_replacement", segmentId: editingSegmentId, subjectId: String(fromSubjectId), replacementSubjectId: subjectId, storageKey, lookBaseline, ...(fromStorageKey ? { fromStorageKey } : {}) }]
                : [{ type: "set_segment_subject_look", segmentId: editingSegmentId, subjectId, storageKey, lookBaseline, ...(fromStorageKey ? { fromStorageKey } : {}) }];
            try {
                await commitProductionOps(ep.id as never, ops);
            } catch (error) {
                if (!(error instanceof BackendApiError) || error.details.code !== "SEGMENT_LOOK_CONFLICT") throw error;
                // A GET cannot repair an obsolete persisted projection. Reproject
                // this Clip before rereading it; never replay a rejected choice.
                await prepareSegmentReference(ep.id as never, editingSegmentId);
                await refreshLook(true);
                message.warning("本段参考已同步，请核对当前造型后再选一次。");
                return;
            }
            try {
                await prepareSegmentReference(ep.id as never, editingSegmentId);
            } catch {
                await refreshLook();
                message.warning("造型已写入制作稿，但未确认画布同步。请核对本段参考。");
                return;
            }
            await refreshLook();
            message.success(swap ? "已更换本段角色和造型" : "已更换本段造型");
            onChanged?.();
        } catch (error) { message.error(`换造型失败：${studioEditFailure(error)}`); }
        finally { setLookBusy(null); }
    };

    // ===== #11 段级指定音色（voiceOverrides：groupId → 声音样本 storageKey）=====
    const allAssets = useAssetStore(s => s.assets);
    const addAsset = useAssetStore(s => s.addAsset);

    // ===== 参考图管理统一入口：本项目资产 / 本集分集图 / 上传，三者都落到画布 H3 段真实 referenceBindings =====
    const [refManageOpen, setRefManageOpen] = useState(false);
    const [replacement, setReplacement] = useState<{ truth: SegmentReferenceTruth; id: string } | null>(null);
    const [refEditIssue, setRefEditIssue] = useState("");
    const replacementCurrent = replacement && refTruth?.targetId === replacement.truth.targetId
        && refTruth.canvasId === replacement.truth.canvasId && refTruth.nodeId === replacement.truth.nodeId
        && refTruth.canvasSegmentId === replacement.truth.canvasSegmentId
        && (refTruth.revision !== replacement.truth.revision || refTruth.productionRevision !== replacement.truth.productionRevision)
        ? refTruth.bindings.find(row => row.id === replacement.id && canEditStudioReference(refTruth.stored.find(stored => stored.id === row.id)))
        : undefined;
    const commitReferenceSlot = async (truth: SegmentReferenceTruth, id: string, picture?: StudioArchivedPicture) => {
        if (truth.targetId !== editingSegmentId || !ep.canvasId || truth.canvasId !== ep.canvasId || refBusy) return false;
        setRefBusy(id); setRefEditIssue("");
        try {
            const op = studioReferenceSlotOp(truth, id, picture);
            const saved = await saveReferencePolicy(truth, op);
            if (!confirmedStudioSlot(saved.production, truth, id, picture)) throw new Error(t("studioLayout.referenceUnconfirmed"));
            await finishReferenceRefresh(truth);
        } catch (error) {
            setRefEditIssue(studioEditFailure(error));
            void refreshReferences(truth).catch(() => {});
            return false;
        } finally { setRefBusy(null); }
        message.success(t(picture ? "studioLayout.referenceReplaced" : "studioLayout.referenceRemoved"));
        return true;
    };
    const [refManageSource, setRefManageSource] = useState<"project" | "episode" | "upload">("project");
    const [refManageSelected, setRefManageSelected] = useState<Record<string, ManageImageItem>>({});
    const [refManageEpisodeItems, setRefManageEpisodeItems] = useState<ManageImageItem[]>([]);
    const [refManageLoading, setRefManageLoading] = useState(false);
    const [refManageBusy, setRefManageBusy] = useState(false);
    // 影策 segment-references.tsx:462-467 AssetMenu：一个搜索框（人物名/别名/造型/场景/道具）+ 分类分段控件。
    const [refManageQuery, setRefManageQuery] = useState("");
    const [refManageKind, setRefManageKind] = useState<"all" | "character" | "scene" | "prop" | "image">("all");
    const refUploadRef = useRef<HTMLInputElement>(null);

    // 本项目资产：与创作输入框素材库同口径，只列带 storageKey/url 的真实图片类资产，不造占位图。
    const refManageProjectItems = useMemo<ManageImageItem[]>(() => {
        const out: ManageImageItem[] = [];
        const seen = new Set<string>();
        for (const asset of allAssets) {
            const a = asset as unknown as Row;
            const data = (a.data || {}) as Row;
            let storageKey = "", url = "";
            if (a.kind === "image") {
                storageKey = str(data.storageKey); url = str(data.dataUrl || data.url);
            } else if (["character", "scene", "prop"].includes(str(a.kind))) {
                const images = (Array.isArray(data.images) ? data.images : []) as Row[];
                const img = images[Number(data.primaryIndex) || 0] || images[0] || {};
                storageKey = str(img.storageKey); url = str(img.url || data.coverUrl);
            } else continue;
            if (!storageKey && !url) continue;
            const key = storageKey || url;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({ key, storageKey, url: storageKey ? backendMediaUrl(storageKey) : url, label: str(a.title) || key, kind: str(a.kind) });
        }
        return out;
    }, [allAssets]);

    // 本集分集图：从本集画布工程的真实图片节点读取，storageKey/URL 都是节点上的既有值。
    useEffect(() => {
        if (!refManageOpen || refManageSource !== "episode" || !ep?.canvasId) return;
        let cancelled = false;
        setRefManageLoading(true);
        sourceApi.fetchBackendProject(ep.canvasId)
            .then((res) => {
                const project = ((res as any).project || res) as Row;
                const nodes = (Array.isArray(project?.nodes) ? project.nodes : []) as Row[];
                const items: ManageImageItem[] = [];
                const seen = new Set<string>();
                for (const node of nodes) {
                    const meta = (node.metadata || {}) as Row;
                    const key = str(meta.storageKey);
                    const urls = [meta.content, meta.url, meta.localUrl, meta.sourceUrl]
                        .filter((v): v is string => typeof v === "string" && Boolean(v));
                    const type = str(node.type);
                    const isImage = /image/i.test(type) || key.startsWith("image:") || /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(urls[0] || "");
                    if (!isImage) continue;
                    const storageKey = key || (urls[0]?.startsWith("image:") ? urls[0] : "");
                    const itemKey = storageKey || urls[0] || "";
                    if (!itemKey || seen.has(itemKey)) continue;
                    seen.add(itemKey);
                    items.push({
                        key: itemKey, storageKey,
                        url: storageKey ? backendMediaUrl(storageKey) : urls[0],
                        label: str(meta.title || meta.name || `画布图 ${items.length + 1}`),
                    });
                }
                if (!cancelled) setRefManageEpisodeItems(items);
            })
            .catch(() => { if (!cancelled) setRefManageEpisodeItems([]); })
            .finally(() => { if (!cancelled) setRefManageLoading(false); });
        return () => { cancelled = true; };
    }, [refManageOpen, refManageSource, ep.id, ep.canvasId]);

    /** 影策 AssetMenu 的筛选：先按分类，再按关键词匹配名称（本地资产标题即人物/场景/道具名）。 */
    const refManageVisibleItems = useMemo<ManageImageItem[]>(() => {
        const base = refManageSource === "project" ? refManageProjectItems : refManageEpisodeItems;
        const needle = refManageQuery.trim().toLocaleLowerCase();
        return base.filter((item) => {
            if (refManageKind !== "all") {
                if (refManageSource === "episode") { if (refManageKind !== "image") return false; }
                else if ((item.kind || "image") !== refManageKind) return false;
            }
            return !needle || item.label.toLocaleLowerCase().includes(needle);
        });
    }, [refManageProjectItems, refManageEpisodeItems, refManageSource, refManageKind, refManageQuery]);

    /** 分类计数（影策 app-segmented-count 同口径）。 */
    const refManageKindCounts = useMemo(() => {
        const base = refManageSource === "project" ? refManageProjectItems : refManageEpisodeItems;
        const counts = { all: base.length, character: 0, scene: 0, prop: 0, image: 0 };
        for (const item of base) {
            const kind = (refManageSource === "episode" ? "image" : (item.kind || "image")) as keyof typeof counts;
            if (kind in counts) counts[kind] += 1;
        }
        return counts;
    }, [refManageProjectItems, refManageEpisodeItems, refManageSource]);

    /** 上传：真实写入图片存储并登记到本项目资产，再用其 storageKey 作为候选，绝不伪造媒体字段。 */
    const handleManageUpload = async (file?: File) => {
        if (!file) return;
        if (!file.type.startsWith("image/")) return void message.warning("只支持上传图片文件");
        setRefManageBusy(true);
        try {
            const image = await uploadImage(file, { category: "library" });
            const title = file.name.replace(/\.[^.]+$/, "") || file.name;
            await addAsset({
                kind: "image", title, coverUrl: image.url, tags: [], source: "本地上传", note: "",
                data: { dataUrl: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType },
            });
            const key = image.storageKey || image.url;
            if (key) setRefManageSelected(prev => ({ ...(replacement ? {} : prev), [key]: { key, storageKey: image.storageKey || "", url: image.url, label: title } }));
            message.success("已上传并加入本项目资产，点「加入本段参考」写入");
        } catch (error) {
            message.error(`上传失败：${(error as Error).message}`);
        } finally {
            setRefManageBusy(false);
            if (refUploadRef.current) refUploadRef.current.value = "";
        }
    };

    /** 统一落盘：候选以 ReferenceBinding 写入制作稿 referenceOverrides.additions + 登记参考资产；画布段由读时派生投影，不再双写。 */
    const handleReferenceManageApply = async () => {
        if (!refTruth || !editingSegmentId) return void message.warning("本段参考图数据尚未就绪，请稍后重试");
        if (replacement) {
            const items = Object.values(refManageSelected);
            if (items.length !== 1 || !items[0].storageKey) return void message.warning(t("studioLayout.selectArchivedPicture"));
            setRefManageBusy(true);
            try {
                if (await commitReferenceSlot(replacement.truth, replacement.id, items[0])) {
                    setRefManageOpen(false); setReplacement(null); setRefManageSelected({});
                }
            } finally { setRefManageBusy(false); }
            return;
        }
        const boundKeys = new Set(refTruth.bindings.map(b => b.storageKey).filter(Boolean));
        const selected = Object.values(refManageSelected);
        if (selected.some(item => !item.storageKey)) return void message.warning(t("studioLayout.selectArchivedPicture"));
        const chosen = selected.filter(item => !boundKeys.has(item.storageKey));
        if (!chosen.length) return void message.info("所选图片已在本段参考图中，无需重复加入");
        setRefManageBusy(true);
        try {
            // Append only what the user picked; do not replay a captured mode/order/disabled list.
            const saved = await saveReferencePolicy(refTruth, studioAppendPicturesOp(refTruth, chosen));
            const additions = rows(rows(sourceOf(saved.production).segments).find(s => str(s.id) === refTruth.targetId)?.referenceOverrides?.additions);
            if (!chosen.every(item => additions.some(row => row.storageKey === item.storageKey)))
                throw new Error(t("studioLayout.referenceUnconfirmed"));
            try {
                await upsertProjectReferenceAssets(refTruth.canvasId, chosen.map(item => ({
                    id: `asset-${item.storageKey}`, label: item.label, mediaType: "image", role: "other",
                    tags: [], storageKey: item.storageKey, url: item.url, mimeType: "image/*",
                })));
                message.success(`已加入 ${chosen.length} 张本段参考图`);
            } catch {
                message.warning("参考图已加入本段，但未确认项目参考素材目录同步；不用重复加入。");
            }
            setRefManageOpen(false);
            setRefManageSelected({});
            await finishReferenceRefresh(refTruth);
        } catch (error) {
            setRefEditIssue(studioEditFailure(error));
            message.error(studioEditFailure(error)); void refreshReferences(refTruth).catch(() => {});
        } finally {
            setRefManageBusy(false);
        }
    };
    const voiceSamples = useMemo(() => {
        const out = new Map<string, { storageKey: string; name: string; url: string }>();
        for (const asset of allAssets) {
            const a = asset as unknown as Row;
            const kind = str(a.kind);
            const data = (a.data || {}) as Row;
            if (kind === "audio") {
                const key = str(data.storageKey);
                if (key) out.set(key, { storageKey: key, name: str(a.title) || key, url: str(data.url) });
            } else if (kind === "character") {
                const key = str(data.voiceStorageKey);
                if (key) out.set(key, { storageKey: key, name: str(data.voiceName) || str(a.title) || key, url: str(data.voice) });
            }
        }
        for (const v of segmentVoices) {
            if (v.overrideStorageKey && !out.has(v.overrideStorageKey)) out.set(v.overrideStorageKey, { storageKey: v.overrideStorageKey, name: v.overrideName || v.name, url: v.url });
            if (v.storageKey && !out.has(v.storageKey)) out.set(v.storageKey, { storageKey: v.storageKey, name: v.voiceName || v.name, url: v.url });
        }
        return [...out.values()];
    }, [allAssets, segmentVoices]);
    const [overrideBusy, setOverrideBusy] = useState<string | null>(null);
    /** 指定/清除某角色组的声音样本：整张 voiceOverrides 对象替换写回；空 storageKey = 去掉该组覆写。 */
    const handleSetVoiceOverride = async (groupId: string, storageKey: string) => {
        if (!voiceTruth) return void message.warning("本段音色数据尚未就绪，请稍后刷新重试");
        const overrides: Record<string, { storageKey: string; name?: string }> = {};
        for (const v of voiceTruth.voices) {
            if (v.groupId === groupId) {
                if (storageKey) {
                    const name = voiceSamples.find(s => s.storageKey === storageKey)?.name;
                    overrides[groupId] = { storageKey, ...(name ? { name } : {}) };
                }
                continue;
            }
            if (v.overrideStorageKey) overrides[v.groupId] = { storageKey: v.overrideStorageKey, ...(v.overrideName ? { name: v.overrideName } : {}) };
        }
        setOverrideBusy(groupId);
        try {
            await applyVoiceOverridePatch(voiceTruth, { voiceOverrides: overrides });
            message.success(storageKey ? "已为该角色指定声音样本（段级覆写）" : "已清除该角色的段级音色覆写");
            onChanged?.();
        } catch (error) { message.error(`指定音色失败：${(error as Error).message}`); }
        finally { setOverrideBusy(null); }
    };
    const handleRestoreVoiceOverrides = async () => {
        if (!voiceTruth) return void message.warning("本段音色数据尚未就绪，请稍后刷新重试");
        setOverrideBusy("restore");
        try {
            await applyVoiceOverridePatch(voiceTruth, {}, ["voiceOverrides"]);
            message.success("已恢复自动音色：段级覆写已清除，沿用角色本体声音");
            onChanged?.();
        } catch (error) { message.error(`恢复自动音色失败：${(error as Error).message}`); }
        finally { setOverrideBusy(null); }
    };

    // ===== #12 视频后处理重跑（GET 判定 reprocessable，POST 用冻结参数核验并回写，不调模型不扣费）=====
    const [reprocessStatus, setReprocessStatus] = useState<Record<string, SegmentVideoReprocessPreview>>({});
    const [reprocessBusy, setReprocessBusy] = useState<string | null>(null);
    const [reprocessResult, setReprocessResult] = useState<{ code: string; message: string } | null>(null);
    const reprocessOwner = JSON.stringify([ep.id, ep.canvasId, editingSegmentId, historyTruth?.nodeId, historyTruth?.id]);
    const reprocessPreview = editingSegmentId ? reprocessStatus[reprocessOwner] : undefined;
    useEffect(() => {
        if (!editingSegmentId) return;
        let cancelled = false;
        const physicalId = panelSnapshot.target?.canvasSegmentId;
        if (!physicalId) return;
        getSegmentVideoReprocessStatus(ep.id as never, physicalId)
            .then(preview => { if (!cancelled) setReprocessStatus(prev => ({ ...prev, [reprocessOwner]: preview })); })
            .catch(() => { if (!cancelled) setReprocessStatus(prev => ({ ...prev, [reprocessOwner]: { ok: false, reprocessable: false } })); });
        return () => { cancelled = true; };
    }, [editingSegmentId, ep.id, panelSnapshot.target?.canvasSegmentId, reprocessOwner, versionReload]);
    const handleReprocess = async () => {
        if (!editingSegmentId || !reprocessStatus[reprocessOwner]?.reprocessable) return;
        setReprocessBusy(editingSegmentId);
        setReprocessResult(null);
        try {
            const target = await resolveSegmentCanvasTargetForPanel(ep, editingSegmentId);
            const result = await reprocessSegmentVideo(ep.id as never, target.canvasSegmentId);
            setReprocessResult({ code: result.code, message: result.message || "" });
            message.success(`视频后处理完成：${result.code}（未重新生成、未扣费）`);
            setReprocessStatus(prev => ({ ...prev, [reprocessOwner]: { ok: true, reprocessable: false, alreadyReady: true } }));
            setVersionReload(n => n + 1);
            onChanged?.();
        } catch (error) {
            const code = error instanceof BackendApiError ? str((error.details as Row)?.code) : "";
            setReprocessResult({ code: code || "REPROCESS_FAILED", message: (error as Error).message });
            message.error(`重新处理失败：${code || (error as Error).message}`);
        } finally { setReprocessBusy(null); }
    };

    // ===== #9 分镜键盘快捷键（影策 storyboard.tsx:296-343），基于已有 selected 多选状态 =====
    const anchorRef = useRef<string | null>(null);
    const cardsRef = useRef<HTMLDivElement>(null);
    const handledInboxFocus = useRef<InboxSegmentFocus | null>(null);
    useEffect(() => {
        if (!inboxSegmentFocus || handledInboxFocus.current === inboxSegmentFocus
            || inboxSegmentFocus.episodeId !== ep.id || production?.episodeId !== ep.id) return;
        const target = cards.find(card => card.id === inboxSegmentFocus.segmentId);
        if (!target) return;
        if (effectiveFilter === "outdated" && !visibleCards.some(card => card.id === target.id)) {
            onSegmentFilterChange ? onSegmentFilterChange("all") : setLocalFilter("all");
            return;
        }
        handledInboxFocus.current = inboxSegmentFocus;
        setActive(target.id);
        const card = cardsRef.current?.querySelector<HTMLElement>(`[data-segment="${CSS.escape(target.id)}"]`);
        card?.scrollIntoView({ block: "nearest" });
        if (inboxSegmentFocus.step === "prompt") { openPromptSegment(target.index); setEditorTab("prompt"); }
        else card?.focus({ preventScroll: true });
        onInboxSegmentFocusHandled?.();
    });
    const toggleSel = (id: string) => setSelected(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
    // 影策 storyboard.tsx:262-266：additive=false 时替换选区（键盘 Shift+方向键），true 时累加（点击连选）。
    const selectRange = (fromId: string, toId: string, additive = true) => {
        const a = visibleCards.findIndex(c => c.id === fromId);
        const b = visibleCards.findIndex(c => c.id === toId);
        if (a < 0 || b < 0) return;
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        const range = new Set(visibleCards.slice(lo, hi + 1).map(c => c.id));
        setSelected(prev => additive ? new Set([...prev, ...range]) : range);
    };
    const openSegmentEditor = (id: string) => {
        const idx = cards.findIndex(c => c.id === id);
        if (idx < 0) return;
        setActive(id);
        openPromptSegment(idx);
    };
    useEffect(() => {
        // 弹窗打开时交给 antd / 输入框处理键盘，避免破坏现有输入行为（Enter blur、textarea 换行）。
        if (!visibleCards.length || editIdx !== null || Boolean(previewVersion)) return;
        // 影策 storyboard.tsx:299-303、328-329：上下方向键按网格列数跨整行，而不是固定 ±1。
        // 本地段卡片当前是纵向单列堆叠（space-y-2），读不到 gridTemplateColumns 时回落 1，行为与现有一致；
        // 若容器改为多列网格，这里按浏览器算出的真实列数跨行。
        const columns = () => {
            const grid = cardsRef.current;
            if (!grid) return 1;
            const template = getComputedStyle(grid).gridTemplateColumns;
            if (!template || template === "none") return 1;
            return Math.max(1, template.split(" ").filter(Boolean).length);
        };
        const onKey = (event: KeyboardEvent) => {
            const el = event.target as HTMLElement | null;
            // Native controls outside the storyboard own their keystrokes, including
            // Enter/Space on the queue and workspace switcher. Body-level shortcuts
            // remain available before a card is focused.
            if (event.defaultPrevented || el && el !== document.body && el !== document.documentElement && !cardsRef.current?.contains(el)) return;
            // 对齐影策 use-studio.ts isTypingTarget：只有真正吃键的输入类目标（含 antd 弹层）才让开；
            // 卡内的按钮（标题/封面/镜头行）不作为屏蔽条件，否则点过按钮后快捷键就全失效。
            if (el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)
                || el.closest("[data-studio-adjust-boundaries], [data-studio-boundaries], .ant-select, .ant-modal, .ant-drawer, .ant-popover, .ant-dropdown, [role=dialog], [aria-haspopup], [role=listbox]:not([data-studio-segment-board])"))) return;
            if (event.altKey) return;
            const key = event.key.toLowerCase();
            if ((event.metaKey || event.ctrlKey) && key === "a") {
                event.preventDefault();
                setSelected(new Set(visibleCards.map(c => c.id)));
                return;
            }
            if (event.metaKey || event.ctrlKey) return;
            const position = active ? visibleCards.findIndex(c => c.id === active) : -1;
            const move = (delta: number) => {
                event.preventDefault();
                const nextIdx = Math.min(visibleCards.length - 1, Math.max(0, position < 0 ? (delta > 0 ? 0 : visibleCards.length - 1) : position + delta));
                const next = visibleCards[nextIdx].id;
                // 影策 storyboard.tsx:317-320：Shift+方向键以锚点替换选区（additive=false），锚点保持。
                if (event.shiftKey) selectRange(anchorRef.current ?? active ?? next, next, false);
                else anchorRef.current = next;
                setActive(next);
                cardsRef.current?.querySelector<HTMLElement>(`[data-segment="${CSS.escape(next)}"]`)?.focus({ preventScroll: true });
            };
            // 左右/J/K 逐段，上下按真实列数跨行（对齐影策 storyboard.tsx:326-329）。
            if (key === "j" || event.key === "ArrowRight") move(1);
            else if (key === "k" || event.key === "ArrowLeft") move(-1);
            else if (event.key === "ArrowDown") move(columns());
            else if (event.key === "ArrowUp") move(-columns());
            else if (event.key === "Home") move(-cards.length);
            else if (event.key === "End") move(cards.length);
            else if (event.key === "Escape") setSelected(new Set());
            else if ((key === "x" || event.key === " ") && active) { event.preventDefault(); toggleSel(active); }
            else if (event.key === "Enter" && active) { event.preventDefault(); openSegmentEditor(active); }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [cards, effectiveFilter, showArchived, active, editIdx, previewVersion]);
    useEffect(() => {
        if (!active) return;
        cardsRef.current?.querySelector<HTMLElement>(`[data-segment="${CSS.escape(active)}"]`)?.scrollIntoView({ block: "nearest" });
    }, [active]);
    // 段弹窗「本段镜头」的内联编辑与镜头级操作：与剧本页同源，走真实 production op。
    const [editingShotId, setEditingShotId] = useState<string | null>(null);
    // 段弹窗打开后把分镜卡带过来的镜头展开并滚到可见处，其余情况不改镜头展开状态。
    useEffect(() => {
        const shotId = focusShotRef.current;
        if (editIdx === null || !shotId) return;
        focusShotRef.current = null;
        setEditingShotId(shotId);
        window.requestAnimationFrame(() => {
            document.querySelector(`[data-studio-seg-shot-cards] [data-studio-shot-id="${CSS.escape(shotId)}"]`)?.scrollIntoView({ block: "center" });
        });
    }, [editIdx]);
    const [savingShot, setSavingShot] = useState(false);

    if (!shots.length) {
        return (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center" data-studio-panel="shots">
                <div className="mb-4 flex size-20 items-center justify-center rounded-full border-4 border-muted"><Clapperboard className="size-8 text-muted-foreground/40" /></div>
                <h3 className="text-sm font-semibold">还没有分镜</h3>
                <p className="mt-2 max-w-sm text-xs leading-relaxed text-muted-foreground">
                    先在「剧本」页改编成功本集剧本，分镜表会随改编过程生成。也可以在精修画布里手动拆分镜头。
                </p>
            </div>
        );
    }

    /** 镜头级操作：insert_shot / delete_shot / patch_director_source 都是剧本页在用的真实 production op。 */
    const submitShotOp = async (ops: ProductionOperation[], ok: string) => {
        if(editorReadOnly)return;
        if (!ep?.id) return;
        setSavingShot(true);
        try {
            await commitProductionOps(ep.id as never, ops);
            message.success(ok);
            onChanged?.();
        } catch (error) {
            message.error(`操作失败：${error instanceof Error ? error.message : String(error)}`);
        } finally { setSavingShot(false); }
    };
    const patchShot = async (shotId: string, patch: Record<string, unknown>) => {
        if (!ep?.id) return;
        setSavingShot(true);
        try {
            await commitProductionOps(ep.id as never, [{ type: "patch_director_source", entity: "shot", id: shotId, patch }]);
            message.success("镜头已保存，本段提示词与视频已标记为过期");
            onChanged?.();
        } catch (error) {
            message.error(`保存失败：${(error as Error).message}`);
        } finally { setSavingShot(false); }
    };
    const insertShot = (shotId: string) => void submitShotOp([{ type: "insert_shot", id: shotId, position: "after" }], "已在后面插入镜头");
    const deleteSingleShotClip = (clipId: string, shotId: string) => confirmDeleteStudioSingleShotClip(modal, t, async () => {
        setSavingShot(true);
        try {
            await deleteStudioSingleShotClip(ep, clipId, shotId);
            message.success(t("studioLayout.deleteSingleShotSuccess"));
            onChanged?.();
        } catch (error) {
            message.error(t("studioLayout.deleteSingleShotError", { error: error instanceof Error ? error.message : String(error) }));
        } finally { setSavingShot(false); }
    });
    const deleteShot = (shotId: string) => void submitShotOp([{ type: "delete_shot", id: shotId }], "镜头已删除，本段提示词与视频已标记为过期");

    const markWriting = (segmentId: string, phase: PromptWritePhase | null) => {
        setPromptWritingById((prev) => {
            const next = { ...prev };
            if (phase) next[segmentId] = phase;
            else delete next[segmentId];
            return next;
        });
        setPromptWriteErrorsById((prev) => {
            const next = { ...prev };
            if (phase) delete next[segmentId];
            return next;
        });
    };
    const markWriteFailed = (segmentId: string, error: unknown) => {
        setPromptWriteErrorsById((prev) => ({ ...prev, [segmentId]: segmentPromptFailureLabel(error) }));
        const retry = segmentPromptWritebackRetry(error, segmentId);
        if (retry?.promptText.trim()) {
            setPromptWritebackRetryById((prev) => ({ ...prev, [segmentId]: retry }));
        }
    };
    /** 写回重试：只重走 saveSegmentPrompt（onSaveSegmentPrompt），不调模型；成功清错清留存。 */
    const handleRetryWriteback = async (segmentId: string) => {
        if(ep.archived||cards.find(c=>c.id===segmentId)?.archived)return;
        const retry = promptWritebackRetryById[segmentId];
        if (!retry || !onSaveSegmentPrompt) return void message.warning("没有可重试写回的提示词正文");
        markWriting(segmentId, "running");
        try {
            await ensureSegmentUnlockedForEdit(segmentId);
            await onSaveSegmentPrompt(segmentId, retry.promptText, retry.write);
            setPromptWritebackRetryById((prev) => { const next = { ...prev }; delete next[segmentId]; return next; });
            message.success("提示词已写回画布");
        } catch (error) {
            markWriteFailed(segmentId, error);
            message.error(segmentPromptFailureLabel(error));
        } finally { markWriting(segmentId, null); }
    };
    const handleWritePrompt = async (segmentId: string) => {
        if(ep.archived||cards.find(c=>c.id===segmentId)?.archived)return;
        if (editingSegmentId === segmentId && promptDirty) return void message.warning("请先保存或放弃未保存的正文。");
        if(onFolderAuthorPrompt){
            if(cards.find(c=>c.id===segmentId)?.inputLocked){message.warning("本段输入已锁定，请先解锁再准备创作任务");return;}
            onFolderAuthorPrompt([segmentId]);
            return;
        }
        if (!onWriteSegmentPrompt) return void message.warning("撰写入口尚未就绪");
        markWriting(segmentId, "running");
        try {
            await ensureSegmentUnlockedForEdit(segmentId);
            const result = await onWriteSegmentPrompt(segmentId);
            // 写稿结果就地反馈即可：段弹窗内已有可改的「完整视频提示词」，不再弹只读副本。
            if (result.warnings.length) message.warning(`提示词已写入，请检查：${result.warnings.join("、")}`);
            else message.success("提示词已撰写并写入画布，可直接生成视频");
        } catch (error) {
            markWriteFailed(segmentId, error);
            message.error(isSegmentPromptWritebackError(error) ? segmentPromptFailureLabel(error) : `撰写失败：${(error as Error).message}`);
        }
        finally { markWriting(segmentId, null); }
    };
    /** 影策批量重写：点完立刻清空勾选（storyboard.tsx:396-398），工具条回到常态，其余段照常可点。 */
    const handleBatchWritePrompt = () => {
        const ids = toWrite.map((c) => c.id);
        if (!ids.length) return;
        if(onFolderAuthorPrompt){onFolderAuthorPrompt(ids);return;}
        if (!onWriteSegmentPrompt) return void message.warning("撰写入口尚未就绪");
        setSelected(new Set());
        setPromptWritingById((prev) => {
            const next = { ...prev };
            for (const id of ids) next[id] = "queued";
            return next;
        });
        // 逐段跑真实 LLM 链；排队/进行中由段卡自己表达，不再用全局 batchWriting 把工具条锁死。
        void (async () => {
            let ok = 0;
            const failedById: Array<{ id: string; error: string }> = [];
            for (const id of ids) {
                markWriting(id, "running");
                try { await onWriteSegmentPrompt(id); ok++; } catch (error) {
                    // 单段失败不阻断其余，但失败段必须落 failed 并带真实原因，不能只靠最终汇总一句话。
                    const text = error instanceof Error ? error.message : String(error || "");
                    failedById.push({ id, error: text || "撰写失败" });
                    markWriteFailed(id, error);
                }
                finally { markWriting(id, null); }
            }
            if (!failedById.length) message.success(`已重写 ${ok}/${ids.length} 段提示词并写入画布`);
            else {
                // 汇总只说成败数；第一条真实错误给出现成原因，逐段原因已落在各自段卡错误位。
                message.error(`已重写 ${ok}/${ids.length} 段；${failedById.length} 段失败：${failedById[0].error}`);
            }
        })();
    };
    const handleSavePrompt = (): Promise<boolean> => {
        if (pendingPrompt.current) return pendingPrompt.current;
        const request = saveCurrentPrompt().finally(() => { pendingPrompt.current = null; });
        pendingPrompt.current = request;
        return request;
    };
    const saveCurrentPrompt = async (): Promise<boolean> => {
        const card = cards[editIdx ?? -1];
        if (!card || promptConflict || !draftReady || (editorReadOnly&&promptDirty)) return false;
        if (!promptDirty) return true;
        // Drafts may precede reference selection or exceed the current model. H3 preflight checks the actual submission.
        if (!onSaveSegmentPrompt) { message.warning("保存入口尚未就绪"); return false; }
        const savingText = editPrompt;
        // 六段完整性闸：本段当前正文（card.prompt）是六段式时，手动保存的新正文必须六段完整；
        // 不合规时报错并保留编辑框原文，不写画布。后端直写 ops 另有同判据拦截兜底。
        try {
            assertManualSaveSixSectionPrompt(card.prompt, savingText);
        } catch (error) { message.error(`保存失败：${(error as Error).message}`); return false; }
        setSavingPrompt(true);
        try {
            await ensureSegmentUnlockedForEdit(card.id);
            await onSaveSegmentPrompt(card.id, savingText, undefined, promptBaseline);
            const key = draftKey(card.id);
            studioPromptDrafts.confirm(key, savingText);
            if (latestEditorOwner.current === key) setPromptBaseline(savingText);
            message.success("提示词已保存");
            return latestEditorOwner.current === key && latestDraft.current === savingText;
        } catch (error) {
            if (error instanceof StudioPromptConflict) setPromptConflict(error);
            else message.error(studioEditFailure(error));
            return false;
        } finally { setSavingPrompt(false); }
    };
    /** Capture unsaved text at the edit entry point rather than on navigation. */
    const changeEditorPrompt = (value: string) => {
        if(editorReadOnly)return;
        setEditPrompt(value);
        if (editingSegmentId) {
            const key = draftKey(editingSegmentId);
            if (value === promptBaseline) studioPromptDrafts.clear(key);
            else studioPromptDrafts.write(key, { text: value, baseline: promptBaseline, tab: "prompt" });
        }
    };
    // 影策 .drama-studio-board.is-landscape：横屏项目卡片最小 400px，竖屏 320px。
    const boardAspect = (() => {
        const ratio = String((production?.draft as Record<string, any> | undefined)?.settings?.videoAspectRatio || "16:9");
        const [w, h] = ratio.split(":").map(Number);
        return !w || !h ? "16 / 9" : `${w} / ${h}`;
    })();
    const [boardW, boardH] = boardAspect.split("/").map(Number);
    const boardLandscape = !boardW || !boardH ? true : boardW >= boardH;

    const toolbar = (
            <div className={cn("min-w-0", selected.size ? "shrink-0 border-b border-border px-2 py-1 md:px-4" : "ml-auto min-w-0 max-w-full flex-none")} data-studio-progress>
                <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    {selected.size && !ep.archived && showArchived ? (
                        <>
                            <span className="text-xs font-medium">已选 {selected.size} 段</span>
                            <button type="button" disabled={Boolean(flagBusy)} onClick={()=>void handleSetSegmentFlags("unarchive")} className="rounded border border-border px-2 py-1 text-xs" data-studio-segment-batch-archive="archived">取消归档</button>
                            <button type="button" onClick={()=>setSelected(new Set(visibleCards.map(c=>c.id)))} className="px-2 text-xs">全选</button>
                            <button type="button" onClick={()=>setSelected(new Set())} className="px-2 text-xs">取消选择</button>
                        </>
                    ) : selected.size && !ep.archived ? (
                        <>
                            {/* 影策 .drama-board-toolbar.is-selecting：选中后工具条整体换成批量动作，不再另放底浮条。 */}
                            <span className="text-xs font-medium" data-studio-segment-batch-bar>已选 {selected.size} 段</span>
                            <Dropdown
                                trigger={["click"]}
                                disabled={ep.archived || !onSetSegmentVideoModels || batchModelBusy || Boolean(changingModel) || batchGenerating}
                                menu={{
                                    selectedKeys: batchVideoModel ? [batchVideoModel] : [],
                                    items: [{ key: "", label: followDefaultModel }, ...videoModelOptions.map((value) => ({ key: value, label: modelLabel(value) }))],
                                    onClick: ({ key }) => void applyBatchVideoModel(key || null),
                                    style: VIDEO_MODEL_MENU_STYLE,
                                }}
                            >
                                <button type="button" className="flex h-7 min-w-0 max-w-[40vw] items-center gap-1 rounded-md border border-border px-2.5 text-[11px] text-muted-foreground transition hover:border-foreground/25 hover:text-foreground" data-studio-segment-batch-model>
                                    <Sparkles className="size-3 shrink-0" /><span className="truncate">{batchVideoModel ? modelLabel(batchVideoModel) : "视频模型：各段已选"}</span>
                                </button>
                            </Dropdown>
                            <Tooltip title={speechProject.kind==="folder"?"立即保存所选段的分辨率":"提交时保存到所选段的分辨率设置，并按模型要求对齐出片尺寸"}>
                                <Dropdown
                                    trigger={["click"]}
                                    menu={{
                                        selectedKeys: [batchVideoResolution],
                                        items: [
                                            { key: "", label: speechProject.kind==="folder"?"清除本段覆盖 · 跟随默认":"沿用各段已保存 / 模型默认" },
                                            ...VIDEO_RESOLUTION_OPTIONS.filter(option => option.value).map(option => ({ key: option.value, label: option.label })),
                                        ],
                                        onClick: ({ key }) => {
                                            if(speechProject.kind==="folder"){void applyFolderBatchSize(key);return;}
                                            if (key !== batchVideoResolution) invalidateBatchApproval();
                                            setBatchVideoResolution(key);
                                        },
                                    }}
                                >
                                    <button type="button" className="flex h-7 min-w-0 max-w-[40vw] items-center gap-1 rounded-md border border-border px-2.5 text-[11px] text-muted-foreground transition hover:border-foreground/25 hover:text-foreground" data-studio-segment-batch-resolution>
                                        <Maximize2 className="size-3 shrink-0" /><span className="truncate">{speechProject.kind==="folder"?`分辨率：${folderBatchSizeLabel}`:batchVideoResolution ? `分辨率：${batchVideoResolution}` : "分辨率：各段已保存"}</span>
                                    </button>
                                </Dropdown>
                            </Tooltip>
                            {batchFallback ? (
                                <span className="w-full text-[10px] leading-relaxed text-amber-600 dark:text-amber-400" data-studio-segment-resolution-fallback>
                                    所选模型可能不支持 {batchVideoResolution}，生成前按各段工作流核对，不自动降档。
                                </span>
                            ) : null}
                            <Tooltip title="为所选段的上一段边界统一设置尾帧参考或视频接续；不改已有成片，生成前需重新体检">
                                <Dropdown trigger={["click"]}
                                    disabled={batchGenerating || batchContinuityBusy || batchModelBusy || Boolean(changingModel) || Boolean(production?.archivedAt)}
                                    menu={{
                                        selectedKeys: [batchContinuity],
                                        items: [
                                            { key: "", label: "沿用各段已保存" },
                                            { key: "tail-frame", label: "尾帧参考" },
                                            { key: "video-continuation", label: "视频接续（Tela 原生 / 工作流续写）" },
                                            { key: "motion-context", label: "潜空间续写" },
                                            { key: "off", label: "关闭段间接续" },
                                        ],
                                        onClick: ({ key }) => { if (key && key !== batchContinuity) void applyBatchContinuity(key); },
                                    }}>
                                    <button type="button" className="flex h-7 items-center gap-1 rounded-md border border-border px-2.5 text-[11px] text-muted-foreground transition hover:border-foreground/25 hover:text-foreground disabled:opacity-50"
                                        data-studio-segment-batch-continuity>
                                        <Link2 className="size-3 shrink-0" /><span className="truncate">{batchContinuityLabel(batchContinuity)}</span>
                                        <ChevronRight aria-hidden className="size-3 rotate-90" />
                                    </button>
                                </Dropdown>
                            </Tooltip>
                            {speechProject.kind !== "folder" && <Dropdown trigger={["click"]} disabled={batchGenerating || batchModelBusy || Boolean(changingModel)}
                                menu={{
                                    selectedKeys: [includeCompleted ? "all" : "missing"],
                                    items: [{ key: "missing", label: "只跳过参数一致的成片" }, { key: "all", label: "重新生成全部所选段" }],
                                    onClick: ({ key }) => {
                                        if ((key === "all") !== includeCompleted) invalidateBatchApproval();
                                        setIncludeCompleted(key === "all");
                                    },
                                }}>
                                <button type="button" className="flex h-7 items-center gap-1 rounded-md border border-border px-2.5 text-[11px] text-muted-foreground hover:text-foreground"
                                    data-studio-segment-batch-completion>
                                    {includeCompleted ? "包含已有成片" : "仅跳过同参数成片"}
                                    <ChevronRight aria-hidden className="size-3 rotate-90" />
                                </button>
                            </Dropdown>}
                            {speechProject.kind === "folder" ? speechProject.folder.snapshot && (
                                <FolderBatchExecutionPanel key={JSON.stringify([speechProject.folder.snapshot.sessionId,ep.id,toGenerate.map(c=>c.id)])}
                                    snapshot={speechProject.folder.snapshot} episodeId={ep.id} selectedOnly
                                    clips={toGenerate.map(c=>({id:c.id,title:`第 ${c.index+1} 段`}))}
                                    enabled={!speechProject.folder.loading && !speechProject.folder.error && !speechProject.folder.conflict && !promptDirty && !savingPrompt}/>
                            ) : (
                            <Tooltip title={batchSkipped ? `${batchSkipped} 段提示词未就绪或正在生成，会跳过` : undefined}>
                                <button type="button" onClick={confirmBatchGeneration} disabled={batchGenerating || batchModelBusy || Boolean(changingModel) || Boolean(approvalForBatch) || !toGenerate.length}
                                    title={paused ? "整剧已暂停：仅提交选中段" : undefined}
                                    className="flex h-7 items-center gap-1 rounded-md bg-foreground px-2.5 text-[11px] font-medium text-background transition hover:opacity-85 disabled:opacity-50"
                                    data-studio-segment-batch-generate>
                                    <Play className="size-3" /> {batchGenerating
                                        ? [batchPhase || "提交中…", batchPhase === "提交中" && batchProgress && batchProgress.total
                                            ? `${Math.min(batchProgress.done + 1, batchProgress.total)}/${batchProgress.total}` : ""]
                                            .filter(Boolean).join(" ")
                                        : includeCompleted ? `重新生成 · ${toGenerate.length} 段` : `提交生成 · ${toGenerate.length} 段待检查`}
                                </button>
                            </Tooltip>
                            )}
                            {batchGenerating ? (
                                <button type="button" onClick={() => batchAbortRef.current?.abort()}
                                    className="flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] text-muted-foreground transition hover:border-foreground/25 hover:text-foreground"
                                    data-studio-segment-batch-abort title="停止继续提交后面的段；已经提交的段照常执行">
                                    中止
                                </button>
                            ) : null}
                            <Tooltip title={onFolderAuthorPrompt?"仅准备所选段落的一份创作任务；不会启动后台模型":"逐段在段卡上显示排队/撰写中；提交后立即取消选择，不占用其他段的操作"}>
                                <button type="button" onClick={handleBatchWritePrompt} disabled={(!onWriteSegmentPrompt&&!onFolderAuthorPrompt) || !toWrite.length}
                                    className="flex h-7 items-center gap-1 rounded-md border border-border px-2.5 text-[11px] text-muted-foreground transition hover:border-foreground/25 hover:text-foreground disabled:opacity-50" data-studio-segment-batch-rewrite>
                                    <Sparkles className="size-3" /> {onFolderAuthorPrompt?"交给当前 Agent 撰写":"重新撰写提示词"} · {toWrite.length} 段
                                </button>
                            </Tooltip>
                            {batchSkipped ? <span className="text-[11px] text-amber-500" data-studio-segment-batch-skipped>跳过 {batchSkipped} 段（未就绪/生成中）</span> : null}
                            <Tooltip title={selectedAllLocked ? "解锁所选段：解锁后后台同步与批量操作可再次改写其输入" : "锁定所选段的创作输入：后台同步、参考/角色传播、批量投影与自动标脏都不会再改动这些段；生成视频不受影响"}>
                                <button type="button"
                                    disabled={Boolean(flagBusy) || batchGenerating}
                                    onClick={() => void handleSetSegmentFlags(selectedAllLocked ? "unlock" : "lock")}
                                    className={cn("flex h-7 items-center gap-1 rounded-md border px-2.5 text-[11px] transition disabled:opacity-50",
                                        selectedAllLocked ? "border-amber-500/50 text-amber-600 hover:bg-amber-500/10 dark:text-amber-400" : "border-border text-muted-foreground hover:border-foreground/25 hover:text-foreground")}
                                    data-studio-segment-batch-lock={selectedAllLocked ? "locked" : "unlocked"}>
                                    {flagBusy === "lock" || flagBusy === "unlock"
                                        ? <Loader2 className="size-3 shrink-0 animate-spin" />
                                        : selectedAllLocked ? <Lock className="size-3 shrink-0" /> : <LockOpen className="size-3 shrink-0" />}
                                    <span className="truncate">{flagBusy === "lock" ? "锁定中…" : flagBusy === "unlock" ? "解锁中…" : selectedAllLocked ? "解锁所选" : "锁定输入"}</span>
                                </button>
                            </Tooltip>
                            <Tooltip title={selectedAllArchived ? "把所选段恢复到主列表" : "归档所选段：从主列表隐藏，可在「已归档」视图查看并恢复；不影响画布与已生成视频"}>
                                <button type="button"
                                    disabled={Boolean(flagBusy) || batchGenerating}
                                    onClick={() => void handleSetSegmentFlags(selectedAllArchived ? "unarchive" : "archive")}
                                    className={cn("flex h-7 items-center gap-1 rounded-md border px-2.5 text-[11px] text-muted-foreground transition hover:border-foreground/25 hover:text-foreground disabled:opacity-50",
                                        selectedAllArchived && "border-sky-500/50 text-sky-600 dark:text-sky-400")}
                                    data-studio-segment-batch-archive={selectedAllArchived ? "archived" : "active"}>
                                    {flagBusy === "archive" || flagBusy === "unarchive"
                                        ? <Loader2 className="size-3 shrink-0 animate-spin" />
                                        : selectedAllArchived ? <ArchiveRestore className="size-3 shrink-0" /> : <Archive className="size-3 shrink-0" />}
                                    <span className="truncate">{flagBusy === "archive" ? "归档中…" : flagBusy === "unarchive" ? "恢复中…" : selectedAllArchived ? "取消归档" : "归档"}</span>
                                </button>
                            </Tooltip>
                            <span className="flex-1" />
                            <button type="button" onClick={() => setSelected(new Set(visibleCards.map(c => c.id)))} className="h-7 rounded-md px-2 text-[11px] text-muted-foreground transition hover:bg-foreground/5 hover:text-foreground" data-studio-segment-select-all>全选</button>
                            <button type="button" onClick={() => setSelected(new Set())} className="h-7 rounded-md px-2 text-[11px] text-muted-foreground transition hover:bg-foreground/5 hover:text-foreground" data-studio-segment-clear-selection>取消选择</button>
                        </>
                    ) : (
                        <>
                            <Popover trigger={["click"]} placement="bottomLeft" content={
                                <div data-studio-progress-details className="max-w-[min(72vw,22rem)] space-y-2 text-xs">
                                    <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
                                        <dt>{t("studioLayout.boardCounts", { segments: segments.length, shots: shots.length })}</dt><dd />
                                        <dt>{t("studioLayout.promptReady")}</dt><dd>{promptReady}/{segments.length}</dd>
                                        <dt>{t("studioLayout.currentVideos")}</dt><dd>{videoReady}/{segments.length}</dd>
                                        <dt>{t("studioLayout.playableVideos")}</dt><dd>{cards.filter(c => c.videoUrl).length}/{segments.length}</dd>
                                    </dl>
                                    {(Object.keys(activity) as (keyof typeof activity)[]).some(key => activity[key] > 0) && <div className="flex flex-wrap gap-x-2 text-muted-foreground">
                                        {(Object.keys(activity) as (keyof typeof activity)[]).filter(key => activity[key] > 0).map(key => <span key={key} data-studio-episode-count={key}>{t(`studioLayout.clipActivity.${key}`, { count: activity[key] })}</span>)}
                                    </div>}
                                    {!!batchOutcomeByTarget.size && <p>{t("studioLayout.lastBatchReceipt", { count: batchOutcomeByTarget.size })}</p>}
                                    <p className="text-muted-foreground">{t("studioLayout.tailOrderHint")}</p>
                                </div>
                            }>
                                <button type="button" data-studio-progress-toggle aria-label={t("studioLayout.showEpisodeProgress")}
                                    className="inline-flex min-h-10 shrink-0 items-center gap-1 rounded px-1 text-xs tabular-nums hover:bg-muted lg:min-h-8">
                                    {t("studioLayout.boardShotCount", { shots: shots.length })}<ChevronDown className="size-3 text-muted-foreground" />
                                </button>
                            </Popover>
                        </>
                    )}
                    <StudioEpisodeIssues key={ep.id} issues={episodeIssues} />
                    {!selected.size && production && <button type="button" data-studio-director-audit
                        onClick={() => { setDirectorAuditOpen(true); }}
                        className="shrink-0 rounded border border-border px-2 py-1 text-xs hover:bg-accent">
                        导演质量检查
                    </button>}
                    {canAdjustBoundaries && !selected.size && <button type="button" data-studio-adjust-boundaries
                        aria-expanded={showBoundaries} onClick={() => setShowBoundaries(value => !value)}
                        className="shrink-0 rounded border border-border px-2 py-1 text-xs hover:bg-accent aria-expanded:bg-accent">
                        {t("director.atomic.adjustBoundary")}
                    </button>}
                </div>
            </div>

    );
    return (
        <div className="flex min-h-0 flex-1 flex-col" data-studio-panel="shots">
            {ep.archived&&<div className="px-3 py-1 text-xs text-muted-foreground">{t("drama.production.archivedNotice")}</div>}
            {selected.size > 0 && toolbar}
            <div className="flex flex-wrap items-center gap-2 px-2 py-1.5 text-xs" data-studio-segment-filter>
                {(["all", "outdated"] as const).map(filter => <button key={filter} type="button" aria-pressed={!showArchived && effectiveFilter === filter}
                    className="rounded-md border border-border px-2.5 py-1.5 aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary"
                    onClick={() => { setShowArchived(false); setSelected(new Set()); invalidateBatchApproval(); onSegmentFilterChange ? onSegmentFilterChange(filter) : setLocalFilter(filter); }}>
                    {filter === "all" ? `全部 ${activeCards.length}` : `输入有变化 ${outdatedCards.length}`}
                </button>)}
                <button type="button" aria-pressed={showArchived}
                    onClick={() => { setShowArchived(value => !value); setSelected(new Set()); invalidateBatchApproval(); }}
                    className={cn("inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 transition",
                        showArchived ? "border-sky-500 bg-sky-500 font-medium text-white shadow-sm hover:bg-sky-500/90" : "text-muted-foreground hover:border-foreground/25 hover:text-foreground")}
                    data-studio-segment-filter-archived={showArchived ? "on" : "off"}>
                    <Archive className="size-3.5" /> 已归档 {archivedCards.length}
                </button>
                {showArchived && archivedCards.length > 0 ? (
                    <button type="button"
                        disabled={ep.archived||Boolean(flagBusy)}
                        onClick={() => void handleSetSegmentFlags("unarchive", archivedCards.map(card => card.id))}
                        className="inline-flex h-[34px] items-center gap-1.5 rounded-md border border-sky-500/60 bg-sky-500/15 px-3 text-xs font-medium text-sky-700 transition hover:bg-sky-500/25 disabled:cursor-not-allowed disabled:opacity-50 dark:text-sky-300"
                        data-studio-segment-unarchive-all>
                        {flagBusy === "unarchive" ? <Loader2 className="size-3.5 animate-spin" /> : <ArchiveRestore className="size-3.5" />}
                        全部恢复（{archivedCards.length}）
                    </button>
                ) : null}
                <button type="button" aria-pressed={wideCardDetails} onClick={() => setWideCardDetails(value => !value)} className="rounded-md border border-border px-2.5 py-1.5">{wideCardDetails ? "紧凑卡片" : "展开参考与镜头"}</button>
                {!selected.size && toolbar}
                {showArchived
                    ? <span className="text-muted-foreground">已归档段已从主列表与批量选择中隐藏；不影响画布与已生成视频，可单段恢复或点「全部恢复」</span>
                    : effectiveFilter === "outdated" && <span className="text-muted-foreground">当前选片仍保留，仅显示输入已变化的段</span>}
            </div>
            <Modal open={directorAuditOpen} title="全集导演提示词检查" width={780} onCancel={() => setDirectorAuditOpen(false)} footer={null}>
                <div className="space-y-3" data-studio-director-audit-report>
                    <p className="text-xs text-muted-foreground">只读检查正式分镜、当前提示词、参考图和归档结构，不调用生成模型。无静态问题不等于导演表现或真实视频通过，语义与画面仍需独立审核。</p>
                    <button type="button" onClick={() => void directorAudit.refetch()} disabled={directorAudit.isFetching} className="rounded border border-border px-2 py-1 text-xs disabled:opacity-50">重新检查</button>
                    {directorAudit.isFetching && <p className="text-xs">正在检查…</p>}
                    {directorAudit.error && <p role="alert" className="text-xs text-red-600">{directorAudit.error.message}</p>}
                    {directorAuditData && <div className="max-h-[60vh] space-y-2 overflow-auto">
                        {directorAuditData.clips.map(clip => <div key={clip.targetId} className="rounded border border-border p-2" data-studio-director-audit-row>
                            <div className="flex flex-wrap items-center gap-2 text-xs font-medium">
                                <span>第 {clip.clipNumber} 段 · {clip.shotIds.length} 镜 · {clip.duration ?? "未知"}秒</span>
                                <span className={clip.technicalStatus === "blocked" ? "text-red-500" : clip.technicalStatus === "needs_review" ? "text-amber-500" : "text-muted-foreground"}>
                                    {clip.technicalStatus === "blocked" ? "需修正" : clip.technicalStatus === "needs_review" ? "需核对" : "无静态发现"}
                                </span>
                                <button type="button" className="ml-auto underline" onClick={() => { setDirectorAuditOpen(false); const index = cards.findIndex(card => card.id === clip.targetId); if (index >= 0) guardPromptDiscard(() => openPromptSegment(index)); }}>查看本段</button>
                            </div>
                            <p className="mt-1 text-xs text-muted-foreground">参考图 {clip.references.length} · {clip.selectedVideo ? "有已选视频" : "暂无已选视频"} · 语义未审核</p>
                            <StudioVisualReview key={clip.reviewBasis||clip.targetId} episodeId={ep.id} dramaId={dramaId} clip={clip} onSaved={()=>void directorAudit.refetch()} onEditSaved={onChanged} onRepairQueued={()=>{setDirectorAuditOpen(false);onChanged?.();}} />
                            {clip.issues.map((issue,i) => <p key={i} className={cn("mt-1 text-xs",issue.severity === "error" ? "text-red-500" : "text-amber-600 dark:text-amber-300")}>{issue.message}</p>)}
                        </div>)}
                    </div>}
                </div>
            </Modal>
            {production && canAdjustBoundaries && !selected.size && showBoundaries &&
                <StudioClipBoundaries key={ep.id} episodeId={ep.id} revision={production.revision} shots={shots} segments={segments}
                    fps={fps} readOnly={Boolean(production.archivedAt)} onRefresh={refreshPanelSnapshot} disabledIds={new Set(cards.filter(c => isVideoBusyCard(c) || c.promptBusy
                        || generatingSegmentIds?.has(c.id) || promptWritebackRetryById[c.id]).map(c => c.id))} />}
            {/* 剧情段卡片列表（对齐影策 .drama-sg 卡片：320/400px 自动填充网格）。
                影策快捷键提示是滚动内容的一部分（storyboard.tsx:460，滚到底才出现），
                所以滚动容器放在外层，网格与提示同属滚动内容，不再是固定底栏。 */}
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-1 pt-2 md:px-4" data-studio-board-list>
                {prerunReport && prerunBannerView ? (
                    <div className="mb-3 rounded-lg border border-border bg-card px-3 py-2" data-studio-prerun-report>
                        <div className="flex items-center gap-2">
                            <span className={cn("rounded px-1.5 py-0.5 text-[10px] font-medium", PRERUN_TONE_CLASS[prerunBannerView.tone])}>{PRERUN_TONE_LABEL[prerunBannerView.tone]}</span>
                            <span className="text-[11px] text-foreground" role="status">{approvalForBatch
                                ? `${prerunReport.failed} 段未通过，${approvalForBatch.targets.length} 段可提交。本次尚未提交`
                                : prerunBannerView.text}</span>
                                <button type="button" onClick={() => { setBatchReview(null); setBatchApproval(null); }}
                                    className="ml-auto text-muted-foreground hover:text-foreground" data-studio-prerun-close>关闭</button>
                        </div>
                        <div className="mt-1.5 max-h-44 space-y-1 overflow-auto">
                            {prerunReport.items.map(item => {
                                const tone = prerunTone(item.status);
                                return (
                                    <div key={batchPrerunTargetKey(item)} className={cn("rounded border px-2 py-1", PRERUN_TONE_CLASS[tone])} data-studio-prerun-item>
                                        <div className="flex items-center gap-2">
                                            <span className="font-medium">{prerunItemLabel(item)}</span>
                                            {typeof item.referenceCount === "number" && item.referenceCount > 0 ? <span className="shrink-0 text-muted-foreground">{tone === "error" ? "检测到" : "预计提交"} {item.referenceCount} 张参考图</span> : null}
                                            <span className="ml-auto shrink-0">{PRERUN_TONE_LABEL[tone]}</span>
                                            {tone === "error" && prerunCardId(item) ? (
                                                <button type="button" className="shrink-0 underline underline-offset-2" data-studio-prerun-locate
                                                    onClick={() => { const cardId = prerunCardId(item); setActive(cardId); setSelected(new Set([cardId])); }}
                                                    title="定位到本段（段卡会滚动到可见处）">定位本段</button>
                                            ) : null}
                                        </div>
                                        {item.videoGeometry ? (
                                            <p className="mt-0.5 text-muted-foreground tabular-nums" data-studio-prerun-video-geometry>
                                                {item.videoGeometry.requested.width && item.videoGeometry.requested.height
                                                    ? `本次提交 ${item.videoGeometry.requested.width}×${item.videoGeometry.requested.height}`
                                                    : `${item.videoGeometry.requested.tier ?? "分辨率"} · 尺寸待核对`} · {item.videoGeometry.requested.seconds} 秒
                                                {item.videoGeometry.requested.firstPassEstimate ? ` · 首轮估算 ${item.videoGeometry.requested.firstPassEstimate.width}×${item.videoGeometry.requested.firstPassEstimate.height}` : ""}
                                                {item.videoGeometry.previous ? ` · 上版实测 ${item.videoGeometry.previous.width}×${item.videoGeometry.previous.height}` : ""}
                                            </p>
                                        ) : null}
                                        {item.engineCheck?.resolvedModel ? (
                                            <details className="mt-1 text-[10px] text-muted-foreground" data-studio-engine-receipt>
                                                <summary className="cursor-pointer">引擎回执 · {item.engineCheck.resolvedModel}</summary>
                                                <div className="break-all">所选模型：{item.engineCheck.model}；工作流版本：{item.engineCheck.workflowRevision || "引擎未提供"}；执行实例及已安装节点未核验</div>
                                            </details>
                                        ) : null}
                                        {item.issues?.length ? (
                                            <ul className="mt-0.5 list-inside list-disc opacity-90">{item.issues.map((issue, i) => <li key={i}>{issue}</li>)}</ul>
                                        ) : null}
                                        {item.dialogueWarnings?.length ? (
                                            <div className="mt-1 grid gap-1 text-amber-600 dark:text-amber-300/90" data-studio-prerun-dialogue>
                                                {item.dialogueWarnings.map((warning, i) => {
                                                    const dialogue = warning.dialogue;
                                                    if (!dialogue) return <p className="break-words" key={i}>{warning.message}</p>;
                                                    const long = [...dialogue.text].length > 72;
                                                    const summary = long ? warning.message.replace(dialogue.text, [...dialogue.text].slice(0, 72).join("") + "…") : warning.message;
                                                    return <details key={`${warning.code}:${dialogue.utteranceId || i}:${i}`} className="min-w-0">
                                                        <summary className={cn("break-words whitespace-pre-wrap", long && "cursor-pointer")}>{summary}</summary>
                                                        {long ? <p className="mt-1 whitespace-pre-wrap break-words">原台词：{dialogue.text}</p> : null}
                                                        <p className="break-all text-[10px] text-muted-foreground/80">定位：{dialogue.shots.map(shot => `镜头 ${shot.shotId}`).join(" / ")}{dialogue.utteranceId ? ` · 对白 ${dialogue.utteranceId}` : ""}</p>
                                                    </details>;
                                                })}
                                            </div>
                                        ) : null}
                                    </div>
                                );
                            })}
                        </div>
                        {prerunReport.notes.length ? <div className="mt-1.5 text-[10px] text-muted-foreground">{prerunReport.notes.join("；")}</div> : null}
                        <div className="mt-1 text-[10px] text-muted-foreground">{prerunReport.next}</div>
                        {approvalForBatch ? (
                            <div className="mt-2 flex flex-wrap items-center gap-2">
                                <button type="button" onClick={() => void handleBatchGenerate(approvalForBatch)}
                                    disabled={batchGenerating || batchModelBusy || Boolean(changingModel)}
                                    className="rounded-md bg-foreground px-2.5 py-1 text-[11px] font-medium text-background disabled:opacity-50"
                                    data-studio-prerun-submit-passed>
                                    仅{approvalForBatch.force ? "重拍" : "提交"}通过的 {approvalForBatch.targets.length} 段
                                </button>
                                {paused ? <span className="text-[11px] text-muted-foreground">
                                    只提交本次通过的段；整剧保持暂停。
                                </span> : null}
                            </div>
                        ) : null}
                    </div>
                ) : null}

            {!visibleCards.length && !showArchived && effectiveFilter === "outdated" && <p className="p-4 text-sm text-muted-foreground">本集没有已选片但输入发生变化的段。</p>}
            {!visibleCards.length && showArchived && <p className="p-4 text-sm text-muted-foreground" data-studio-archive-empty>还没有归档段。勾选段后点批量栏「归档」，或点段卡底部的归档图标，即可把暂时不用的段收进这里；归档不会删除画布内容或成片。</p>}
            {!visibleCards.length && !showArchived && effectiveFilter === "all" && <p className="p-4 text-sm text-muted-foreground">本集还没有剧情段。</p>}
            <div ref={cardsRef} role="listbox" data-studio-segment-board aria-multiselectable aria-label="剧情段" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, ${boardLandscape ? 400 : 320}px), 1fr))` }} className="grid content-start items-stretch gap-2" aria-busy={modelsLoading}>
                {visibleCards.map((c) => {
                    // 本段出片进行中：只认有效状态（子任务终态已覆盖画布残留），stale/blocked 不进 busy。
                    const videoStatusNorm = String(c.videoStatus || "").toLowerCase();
                    const videoBusy = isVideoBusyCard(c);
                    // 暂停排队不是执行中：封面与状态徽标显示静态暂停，绝不冒充运行中转圈。
                    const videoBusyPaused = videoBusy && isPausedVideoQueueJob({ waitKind: c.videoWaitKind });
                    // 提交在途（还没入队）：按钮「提交中…」disabled，与已入队 videoBusy 的停止生成分开，避免止不住的假忙碌。
                    const submittingSegment = Boolean(generatingSegmentIds?.has(c.id)) && !videoBusy;
                    // The latest attempt status and the selected playable archive are independent.
                    const hasCover = Boolean(c.videoUrl);
                    const outcome = batchOutcomeByTarget.get(c.id);
                    const scheduledReceipt = outcome?.status === "scheduled";
                    const videoFailed = ["error", "failed"].includes(videoStatusNorm);
                    const postprocessFailed = videoFailed && c.state.label === "视频后处理失败";
                    const statusDetail = c.state.detail
                        || (videoBusy && c.state.label === "等待上一段" && c.firstFrame ? `等待第 ${c.firstFrame.fromSegment} 段的尾帧` : undefined);
                    // 影策 storyboard.tsx:215 三分支文案：queued+wait=等待中 / firstFramePending=等上一段 / 其余=生成中。
                    // 不拿提示词状态冒充视频状态；封面只留占位不压大字。
                    const videoBusyLabel = String(c.videoStatus || "").toLowerCase() === "queued"
                        ? (c.state.tone === "blocked" ? (c.state.label === "等待上一段" ? "等上一段" : compactStateLabel(c.state.label)) : "等待中")
                        : "生成中";
                    /** 影策 storyboard.tsx:278-291 的卡体点击语义（逐字对齐）：
                     *  普通单击 = **只聚焦**（aria-current 高亮），绝不勾选；⌘/Ctrl 单击 = 切换勾选；Shift 单击 = 连选。
                     *  勾选只能靠卡头 checkbox。 */
                    const selectSurface = (e: React.MouseEvent) => {
                        e.stopPropagation();
                        if (e.metaKey || e.ctrlKey) { toggleSel(c.id); anchorRef.current = c.id; setActive(c.id); return; }
                        if (e.shiftKey) { selectRange(anchorRef.current ?? c.id, c.id); setActive(c.id); return; }
                        setActive(c.id); anchorRef.current = c.id;
                    };
                    return (
                    <section key={c.id} data-segment={c.id} data-studio-segment-dispatch={scheduledReceipt ? "scheduled" : undefined}
                        title={scheduledReceipt ? "本次已排入生成队列" : undefined} tabIndex={0} role="option" aria-selected={selected.has(c.id)} aria-current={active === c.id}
                        onFocus={() => setActive(c.id)}
                        onDoubleClick={(e) => {
                            // 双击卡体才进段弹窗；落在卡内按钮/输入上的双击归控件自己处理。
                            if ((e.target as HTMLElement).closest("button, a, input, .ant-select, .ant-checkbox-wrapper")) return;
                            setActive(c.id);
                            openPromptSegment(c.index);
                        }}
                        onClick={(e) => {
                            // 影策 storyboard.tsx:278-291 的原样语义：普通单击卡体 = **只聚焦**（高亮当前段），
                            // 不勾选；⌘/Ctrl 单击才切换勾选，Shift 单击连选；勾选也可以只点卡头 checkbox。
                            if ((e.target as HTMLElement).closest("button, a, input, label, .ant-select, .ant-checkbox-wrapper")) return;
                            if (e.metaKey || e.ctrlKey) { toggleSel(c.id); anchorRef.current = c.id; setActive(c.id); return; }
                            if (e.shiftKey) { selectRange(anchorRef.current ?? c.id, c.id); setActive(c.id); return; }
                            anchorRef.current = c.id;
                            setActive(c.id);
                        }}
                        className={cn("flex cursor-default select-none flex-col gap-2 rounded-[8px] border border-border bg-card p-2 outline-none transition-colors hover:border-foreground/25",
                            active === c.id && "border-primary/45",
                            c.state.tone === "failed" && !selected.has(c.id) && "border-rose-500/45",
                            selected.has(c.id) && "border-primary/70 bg-primary/[0.06]",
                            scheduledReceipt && "border-l-2 border-l-sky-600 dark:border-l-sky-400")}
                        aria-label={`第 ${c.index + 1} 段 ${c.title}，${c.state.label}${scheduledReceipt ? "，本次已排入生成队列" : ""}`}>
                        <div className="flex items-center gap-2">
                            <label className="-m-1 flex size-[24px] shrink-0 cursor-pointer items-center justify-center" data-studio-seg-checkbox-hit>
                            <input type="checkbox" checked={selected.has(c.id)} onClick={(e) => {
                                // 影策 storyboard.tsx:111-122：Shift 单击只连选，不额外切换本段，也不冒泡到卡体。
                                e.stopPropagation();
                                if (e.shiftKey && anchorRef.current) { e.preventDefault(); selectRange(anchorRef.current, c.id); }
                            }} onChange={() => { toggleSel(c.id); anchorRef.current = c.id; }} aria-label={`选择第 ${c.index + 1} 段`} className="size-4 shrink-0 cursor-pointer rounded-[4px] accent-primary" data-studio-seg-checkbox />
                            </label>
                            <span className="grid h-[22px] min-w-[22px] shrink-0 place-items-center rounded-[8px] bg-primary/10 px-2 text-[11px] font-semibold tabular-nums text-primary" data-studio-seg-num>{c.index + 1}</span>
                            <button type="button" onClick={(e) => { e.stopPropagation(); setActive(c.id); openPromptSegment(c.index); }} style={{ fontSize: 11 }} className="min-w-0 flex-1 cursor-pointer truncate text-left text-[11px] font-semibold leading-[1.6] transition hover:text-primary" title={c.title} data-studio-open-segment-title>{c.title}</button>
                            <Tooltip title={c.inputLocked ? (speechProject.kind==="folder"?"输入已锁定：正式编辑禁止改变本段输入；外部文件修改仍会检测，点击解锁":"输入已锁定：后台同步/批量改写不会改动提示词、参考与参数，也不会自动标脏；点击解锁") : "锁定本段输入，防止后台同步或批量操作改动（不影响视频生成）"}>
                                <button type="button" disabled={ep.archived||c.archived} aria-pressed={c.inputLocked}
                                    aria-label={c.inputLocked ? `解锁第 ${c.index + 1} 段输入` : `锁定第 ${c.index + 1} 段输入`}
                                    onClick={(e) => { e.stopPropagation(); setActive(c.id); void handleSetSegmentFlags(c.inputLocked ? "unlock" : "lock", [c.id]); }}
                                    className={cn("grid size-6 shrink-0 place-items-center rounded transition",
                                        c.inputLocked ? "bg-amber-500/15 text-amber-600 ring-1 ring-inset ring-amber-500/45 hover:bg-amber-500/25 dark:bg-amber-400/15 dark:text-amber-300 dark:ring-amber-400/40 dark:hover:bg-amber-400/25" : "text-muted-foreground/45 hover:bg-foreground/5 hover:text-foreground")}
                                    data-studio-segment-lock={c.inputLocked ? "1" : "0"}>
                                    {flagBusy === "lock" || flagBusy === "unlock"
                                        ? <Loader2 className="size-3.5 animate-spin" />
                                        : c.inputLocked ? <Lock className="size-3.5" /> : <LockOpen className="size-3.5" />}
                                </button>
                            </Tooltip>
                            {c.state.tone === "failed" && c.state.detail ? (
                                <Tooltip title={c.state.detail} mouseEnterDelay={0.3}>
                                    <button type="button" aria-label={`查看第 ${c.index + 1} 段失败原因`} className="grid size-6 shrink-0 place-items-center rounded text-rose-500 hover:bg-rose-500/10"
                                        onClick={(e) => { e.stopPropagation(); setActive(c.id); openPromptSegment(c.index); }}>
                                        <AlertCircle className="size-3.5" aria-hidden />
                                    </button>
                                </Tooltip>
                            ) : !c.prompt ? <AlertCircle className="size-3.5 shrink-0 text-amber-500" aria-label="缺少提示词" /> : null}
                        </div>
                        {/* 横向主体（对齐影策 .drama-sg-body：左封面 + 右信息） */}
                        <div className={cn("grid min-h-0 flex-1 content-start gap-2", boardLandscape ? "grid-cols-[136px_minmax(0,1fr)]" : "grid-cols-[76px_minmax(0,1fr)]")}>
                        {/* 左列封面：影策 drama-sg-cover 也是「打开段弹窗」的按钮（单击就开，不再单独去画布）。 */}
                        <button type="button"
                            onClick={(e) => { e.stopPropagation(); setActive(c.id); openPromptSegment(c.index); }}
                            style={{ aspectRatio: boardAspect }} className="relative w-full cursor-pointer overflow-hidden rounded-[8px] bg-foreground/[0.04] outline outline-1 -outline-offset-1 outline-border"
                            data-studio-segment-cover
                            data-studio-video={hasCover ? "1" : "0"}
                            data-studio-video-status={c.videoStatus || "none"}
                            aria-label={`打开第 ${c.index + 1} 段`}>
                            {/* 出片 loading：影策生成中的封面只留深色占位 + 转圈，不压文字（文字在状态位「生成中」）。
                                绝对定位遮罩不改变封面/卡片尺寸，避免轮询时重排。 */}
                            {videoBusyPaused ? (
                                <span className={cn("absolute inset-0 z-10 grid place-items-center", hasCover ? "bg-black/20" : "bg-muted/70")} data-studio-segment-video-paused role="status" aria-label="制作已暂停">
                                    <Pause className="size-4 text-muted-foreground" aria-hidden />
                                </span>
                            ) : videoBusy ? (
                                <span className={cn("absolute inset-0 z-10 grid place-items-center", hasCover ? "bg-black/20" : "bg-muted/70")} data-studio-segment-video-busy aria-busy="true" role="status" aria-label={videoBusyLabel}>
                                    <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
                                </span>
                            ) : null}
                            {/* 影策 .drama-sg-video-empty.is-busy：撰写进行中的占位封面 shimmer，段卡一眼可见 loading。 */}
                            {!videoBusy && promptWritingById[c.id] === "running" ? (
                                <span className="pointer-events-none absolute inset-0 animate-pulse bg-gradient-to-r from-muted/20 via-muted/50 to-muted/20" data-studio-prompt-cover-shimmer aria-hidden />
                            ) : null}
                            {hasCover ? (
                                <>
                                    <SegmentCoverImage key={c.videoUrl} url={c.videoUrl} index={c.index} dimensions={c.videoDimensions} />
                                    <span className="pointer-events-none absolute right-1 top-1 rounded bg-black/60 px-1 text-[11px] font-semibold leading-[15px] tabular-nums text-white">{formatClipSec(c.videoDuration)}</span>
                                    <span className="pointer-events-none absolute bottom-1 left-1 flex size-7 items-center justify-center rounded-full bg-black/60 text-white ring-1 ring-white/40"><Play className="size-2.5" aria-hidden /></span>
                                </>
                            ) : videoBusy ? null : (
                                // 忙碌遮罩已经用 videoBusyLabel 表达唯一真值；底层占位文案必须让位，
                                // 否则半透明遮罩下会透出「提示词已过期」，和「生成中」叠成「提示生成中过期」。
                                <span className="flex size-full flex-col items-center justify-center gap-2 text-muted-foreground" data-studio-segment-video-empty>
                                    <Film className="size-4" aria-hidden />
                                    <span className="text-[11px]">{c.state.label}</span>
                                    {/* 影策 storyboard.tsx:148 .drama-sg-cover-dur 恒显段时长（含无视频占位），角标在封面右上。 */}
                                    <span className="pointer-events-none absolute right-1 top-1 rounded bg-black/60 px-1 text-[11px] font-semibold leading-[15px] tabular-nums text-white">{formatClipSec(c.sec)}</span>
                                </span>
                            )}
                        </button>
                            <div className="flex min-w-0 flex-col gap-2">
                        <div className="flex items-center gap-2 overflow-hidden text-[11px]">
                            <Tooltip title={statusDetail} mouseEnterDelay={0.25} trigger={["hover", "focus"]}>
                                <span tabIndex={statusDetail ? 0 : undefined} data-studio-segment-state={c.state.tone} className={cn("inline-flex h-5 max-w-[62%] min-w-0 shrink-0 items-center gap-1 rounded-full px-2 font-semibold focus-visible:ring-1 focus-visible:ring-inset", segmentPillToneClass(c.state.tone), statusDetail && "cursor-help")} data-studio-pill-tone={c.state.tone}>
                                    {c.state.tone === "ready" ? <Check className="size-3" />
                                        : c.state.tone === "failed" ? <AlertCircle className="size-3" />
                                        : c.state.tone === "review" ? <Info className="size-3 shrink-0" aria-hidden />
                                        : c.state.tone === "busy" ? (videoBusyPaused ? <Pause className="size-3" aria-hidden /> : <Loader2 className="size-3 animate-spin" />)
                                        : <span className="size-1.5 shrink-0 rounded-full bg-current" aria-hidden />}
                                    <span className="truncate">{videoBusy && c.state.tone === "busy" ? videoBusyLabel : c.videoInputOutdated && c.videoUrl && (!c.inputLocked||speechProject.kind==="folder") ? "输入有变化" : compactStateLabel(c.state.label)}</span>
                                </span>
                            </Tooltip>
                            {speechCounts.has(c.id) && <span className="truncate text-muted-foreground">{t("clipSpeech.title",{n:speechCounts.get(c.id)})}</span>}
                            <span className="shrink-0 whitespace-nowrap text-muted-foreground">{c.shots.length} 镜{(() => {
                                // 影策「N 镜 · 上限 15s」：上限取本段实际出片模型能力（/settings/ai-config 真值），无声明时退回 mode。
                                const cap = modelMaxVideoSeconds(modelVideoCapabilitiesOf(config, segmentVideoModels[c.id] || config.videoModel || DEFAULT_SEGMENT_VIDEO_MODEL));
                                return cap ? ` · 上限 ${cap}s` : c.mode ? ` · ${c.mode}` : "";
                            })()}</span>
                        </div>
                        {outcome && outcome.status !== "scheduled" && (
                            <div className="flex min-w-0 text-[11px] leading-4 text-muted-foreground" data-studio-segment-dispatch={outcome.status}>
                                {outcome.status === "blocked" ? (
                                    <Tooltip title={outcome.reason} trigger={["hover", "focus"]}>
                                        <span tabIndex={0} className="cursor-help truncate text-amber-700 dark:text-amber-300">未入队：{outcome.reason}</span>
                                    </Tooltip>
                                ) : outcome.status === "unconfirmed" ? (
                                    <span className="text-amber-700 dark:text-amber-300">入队未确认，请查队列</span>
                                ) : (
                                    <Tooltip title="已有成片与本次生成输入一致" trigger={["hover", "focus"]}>
                                        <span tabIndex={0} className="cursor-help truncate">已复用成片</span>
                                    </Tooltip>
                                )}
                            </div>
                        )}
                        {/* 画布参考按当前 Picture 顺序显示；分镜图不等于上一段尾帧。 */}
                        {(c.cardThumbnails.length || c.firstFrame) ? (() => {
                            const chips = c.cardThumbnails;
                            return (
                            <div className={cn("flex items-start gap-1", wideCardDetails ? "flex-wrap" : "flex-nowrap overflow-x-auto")} data-studio-segment-refs
                                onClick={(e) => {
                                    // chips 之间的空白也归卡体（单击选中）；chip 自己是 button/div，会各自处理。
                                    if ((e.target as HTMLElement).closest("button, a, input, label")) return;
                                    selectSurface(e);
                                }}>
                                    {/* 影策首帧格：作为普通「首帧」chip 排在最前，与图 N 并排；真值来自画布上一段尾帧。 */}
                                    {c.firstFrame ? <Tooltip title={c.firstFrame.url ? `本段首帧 = 第 ${c.firstFrame.fromSegment} 段视频最后一帧` : `第 ${c.firstFrame.fromSegment} 段尚未截到尾帧`} mouseEnterDelay={0.3}>
                                        <div className="inline-flex max-w-[140px] shrink-0 items-center gap-1 text-[11px]" aria-label="首帧" data-studio-card-first-frame data-studio-segment-ref-first-frame>
                                            <span className="relative block shrink-0 overflow-hidden rounded-[4px] bg-foreground/[0.05] outline outline-1 -outline-offset-1 outline-border" style={{ width: 34, aspectRatio: "4 / 3" }}>
                                                {c.firstFrame.url
                                                    ? <BoardThumb storageKey={c.firstFrame.storageKey} url={c.firstFrame.url} label="首帧" firstFrame />
                                                    : <span className="grid size-full place-items-center text-[11px] text-muted-foreground">等待</span>}
                                                <em className="absolute bottom-0.5 left-0.5 rounded-[4px] bg-black/60 px-1 text-[11px] font-semibold not-italic leading-[12px] text-white">首帧</em>
                                            </span>
                                        </div>
                                    </Tooltip> : null}
                                    {chips.map((t, ti) => {
                                        const chipLabel = t.aliasOrdinals.length
                                            ? `图 ${[t.ordinal, ...t.aliasOrdinals].join("/")}` : t.label;
                                        // 只有后端明确未附图时才标记。悬停一次即可看到原因和素材身份。
                                        const missingLabel = referenceMissingLabel(t);
                                        const tooltip = [missingLabel, referenceHoverText(t), t.aliasOrdinals.length
                                            ? `同图引用：${t.aliasOrdinals.map(n => `图 ${n}`).join("、")}` : ""].filter(Boolean).join("\n");
                                        const cls = "inline-flex max-w-[140px] shrink-0 items-center gap-1 text-[11px] text-muted-foreground";
                                        const body = (
                                            <>
                                                <span className={cn("relative block shrink-0 overflow-hidden rounded-[4px] bg-foreground/[0.05] outline outline-1 -outline-offset-1 outline-border", missingLabel && "outline-rose-500/50")} style={{ width: 40, aspectRatio: "16 / 9" }}>
                                                    {t.sheet ? <SubmissionSheet sheet={t.sheet} /> : t.media !== "image" ? <ReferenceMediaIcon media={t.media} /> : t.url
                                                        ? <BoardThumb storageKey={t.storageKey} url={t.url} label={chipLabel} dim={Boolean(missingLabel)} />
                                                        : <span className="grid size-full place-items-center text-[11px] text-muted-foreground">{chipLabel.replace("图 ", "")}</span>}
                                                    <em className="absolute bottom-0.5 left-0.5 rounded-[4px] bg-black/60 px-1 text-[11px] font-semibold not-italic leading-[12px] text-white">{chipLabel}</em>
                                                    {missingLabel ? <span className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-rose-500" aria-hidden data-studio-segment-ref-missing /> : null}
                                                </span>
                                                {/* 影策 SegmentInputs：原因写在缩略图 tooltip + 角标上，每个参考图仍是紧凑独立项；
                                                    不把长文案塞进 inline-flex chip，避免把后面的「图 2/图 3」挤到一边。 */}
                                                {missingLabel ? <span className="sr-only" data-studio-segment-ref-reason>{missingLabel}</span> : null}
                                            </>
                                        );
                                        // 影策即使未附图也能点开资产卡（segment-parts.tsx:143-150）：只要能定位到资产就可点，
                                        // 占位图尤其要点得开——用户得进资产页才能生成/查看这张缺失的图。
                                        // 影策每个参考图都能点开资产卡：assetId/nodeId 优先，真图 storageKey 也可点（占位投影没带 assetId）。
                                        const linked = Boolean(t.assetId || t.nodeId || t.storageKey);
                                        const openChip = (e: React.MouseEvent) => {
                                            e.stopPropagation();
                                            // 影策 onOpenCast 同语义：带资产身份跳过去，用户在资产卡上生成/重做这张图。
                                            if (t.assetId) onSwitchToAssets?.({
                                                assetId: t.assetId,
                                                name: str(t.name) || chipLabel,
                                                kind: referenceKindOf(`${str(t.role)} ${str(t.name)}`),
                                                role: str(t.role) || undefined,
                                            });
                                            else onSwitchToAssets?.();
                                        };
                                        return (
                                            <Tooltip key={t.bindingId || ti} title={<span className="whitespace-pre-line">{tooltip}</span>} mouseEnterDelay={0.25} trigger={["hover", "focus"]}>
                                                {linked ? (
                                                    <button type="button" data-studio-segment-ref-open={t.assetId || t.nodeId}
                                                        aria-label={chipLabel} onClick={openChip}
                                                        className={cn(cls, "cursor-pointer transition hover:border-foreground/25 hover:text-foreground")}>
                                                        {body}
                                                    </button>
                                                ) : <div className={cn(cls, "cursor-help")} tabIndex={0} aria-label={chipLabel}>{body}</div>}
                                            </Tooltip>
                                        );
                                    })}
                                    {c.submittedThumbnails.length < c.thumbnails.length ? (
                                        <Tooltip title={t("director.studio.submittedReferenceHint")} trigger={["hover", "focus"]}>
                                            <span tabIndex={0} className="cursor-help self-center text-[11px] text-muted-foreground" data-studio-submitted-count>
                                                实际提交 {c.submittedThumbnails.filter(t => t.media === "image").length} 张
                                            </span>
                                        </Tooltip>
                                    ) : null}
                            </div>
                            );
                        })() : (
                            <Tooltip title="打开本段可检查和补充参考图" trigger={["hover", "focus"]}>
                                <button type="button" className="self-start text-left text-[11px] text-muted-foreground hover:text-foreground"
                                    onClick={(e) => { e.stopPropagation(); setActive(c.id); openPromptSegment(c.index); }}>
                                    无参考图
                                </button>
                            </Tooltip>
                        )}
                        {/* 镜头内容预览（对齐影策 storyboard.tsx:163-194 + drama.css:5600-5648）：
                            单镜 = 画面最多 3 行 + 台词最多 2 行；多镜 = **每镜一行**（nowrap + ellipsis）+ 还有N镜。
                            多镜不再换行成两三行，一行一镜才能像影策那样一屏看清每段有几个镜。 */}
                        <div className={cn("shrink-0 overflow-hidden", wideCardDetails ? "min-h-[52px]" : "h-[52px]")}>
                        {c.shots.length === 1 ? (() => {
                            const p = c.shotViews[0];
                            // 影策 storyboard.tsx:163-172：单镜预览整体是一个按钮，单击直接打开本段弹窗并定位该镜。
                            // 字号用内联：全局无层级 `button{font:inherit}` 会压掉 text-[Npx]，导致卡片正文比影策大一号。
                            return <button type="button"
                                onClick={(e) => selectSurface(e)}
                                onDoubleClick={(e) => { e.stopPropagation(); setActive(c.id); openPromptSegment(c.index, c.shots[0].id); }}
                                style={{ fontSize: 11, lineHeight: "17px" }}
                                className="block w-full cursor-pointer rounded px-1 text-left transition hover:bg-foreground/[0.03]" data-studio-shot-single
                                title="单击选中本段，双击打开段弹窗定位该镜">
                                <span className={cn("block text-foreground/80", p.dialogue ? "line-clamp-2" : "line-clamp-3")} data-studio-shot-action>{p.action}</span>
                                {p.dialogue ? (
                                    <span className="line-clamp-1 block text-foreground/75" data-studio-shot-dialogue>
                                        <em className="not-italic font-semibold text-foreground">{p.speaker}：</em>{p.dialogue}
                                    </span>
                                ) : null}
                            </button>;
                        })() : c.shots.length > 1 ? (
                            <ol className="space-y-px" data-studio-segment-shots>
                                {c.shotViews.slice(0, SHOT_PREVIEW).map((p, si) => {
                                    return <li key={si}><button type="button"
                                        onClick={(e) => selectSurface(e)}
                                        onDoubleClick={(e) => { e.stopPropagation(); setActive(c.id); openPromptSegment(c.index, p.shot.id); }}
                                        title={p.dialogue ? `${p.speaker}：${p.dialogue}` : p.action}
                                        style={{ fontSize: 11, lineHeight: "17px" }}
                                        className="flex w-full cursor-pointer items-baseline gap-2 rounded-[4px] px-1 text-left transition hover:bg-foreground/[0.03]">
                                        <b className="min-w-[14px] shrink-0 font-semibold tabular-nums text-muted-foreground/80">{p.no}</b>
                                        <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap text-foreground/75" data-studio-shot-line>
                                            {p.dialogue
                                                ? <><em className="not-italic font-semibold text-foreground">{p.speaker} </em>{p.dialogue}</>
                                                : p.action}
                                        </span>
                                    </button></li>;
                                })}
                                {c.shots.length > SHOT_PREVIEW ? <li className="pl-6 pr-1 text-[11px] leading-[1.55] text-muted-foreground/80">还有 {c.shots.length - SHOT_PREVIEW} 镜</li> : null}
                            </ol>
                        ) : null}
                        </div>
                            </div>
                        </div>
                        {/* 卡片底部操作条（影策 storyboard.tsx:197-218 + drama.css:5653-5673）：
                            模型名 flex:1 单行省略推左，动作按钮 flex:none 靠右、gap 6；
                            「生成」用主题 primary（可生成且还没有视频时），已有视频/不可生成才是次级描边。 */}
                        <div className="mt-auto flex items-center gap-1.5 border-t border-border/70 pt-2"
                            onClick={(e) => {
                                // 底栏空白也算卡体：单击选中本段（⌘多选/Shift 连选），避免大片区域点了没反应。
                                if ((e.target as HTMLElement).closest("button, a, input, label")) return;
                                selectSurface(e);
                            }}
                            onDoubleClick={(e) => e.stopPropagation()}
                            data-studio-segment-foot>
                            <Tooltip title={c.archived ? "取消归档：恢复到主列表" : "归档本段：只读并从主列表隐藏，取消归档后可修改"}>
                                <button type="button"
                                    aria-label={c.archived ? `取消归档第 ${c.index + 1} 段` : `归档第 ${c.index + 1} 段`}
                                    aria-pressed={c.archived}
                                    disabled={ep.archived}
                                    onClick={(e) => { e.stopPropagation(); setActive(c.id); void handleSetSegmentFlags(c.archived ? "unarchive" : "archive", [c.id]); }}
                                    className={cn("grid h-[30px] w-[30px] shrink-0 place-items-center rounded-[8px] border transition",
                                        c.archived ? "border-sky-500/50 text-sky-600 hover:bg-sky-500/10 dark:text-sky-400" : "border-border text-muted-foreground/70 hover:border-foreground/25 hover:text-foreground")}
                                    data-studio-segment-archive={c.archived ? "1" : "0"}>
                                    {flagBusy === "archive" || flagBusy === "unarchive"
                                        ? <Loader2 className="size-3.5 animate-spin" />
                                        : c.archived ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}
                                </button>
                            </Tooltip>
                            <Dropdown
                                trigger={["click"]}
                                disabled={ep.archived || c.archived || !onSetSegmentVideoModels || Boolean(changingModel) || batchModelBusy}
                                menu={{
                                    selectedKeys: [segmentModelOverrides[c.id] || ""],
                                    items: [{ key: "", label: followDefaultModel }, ...videoModelOptions.map((value) => ({ key: value, label: modelLabel(value) }))],
                                    onClick: ({ key }) => void handleChangeVideoModel(c.id, key || null),
                                    style: VIDEO_MODEL_MENU_STYLE,
                                } satisfies MenuProps}
                            >
                                <button type="button" onClick={(e) => { e.stopPropagation(); setActive(c.id); }}
                                    title={t("director.studio.clipModel.hint")}
                                    style={{ fontSize: 11 }} className={cn("flex min-w-0 flex-1 cursor-pointer items-center gap-1 truncate rounded px-1 text-[11px] text-muted-foreground/80 transition hover:bg-foreground/5 hover:text-foreground", changingModel === c.id && "opacity-60")}
                                    data-studio-segment-video-model>
                                    <span className="truncate">{changingModel === c.id ? "切换中…" : modelsLoading ? "读取模型…" : modelLabel(segmentVideoModels[c.id] || config.videoModel || "")}</span>
                                </button>
                            </Dropdown>
                            <button type="button" onClick={async (e) => {
                                e.stopPropagation();
                                // 生成中：按钮直接变成「停止生成」，不再是一个点不动的「生成中」。
                                if (videoBusy) return void await handleCancelSegmentGeneration(c);
                                // 提交在途兜底：disabled 未落定时连点也由 index 的 ref 去重，这里双保险直接返回。
                                if (submittingSegment) return;
                                setSelected(new Set([c.id])); setActive(c.id);
                                if (postprocessFailed) { openPromptSegment(c.index); return; }
                                // 有直接提交入口就原地生成；否则兼容旧行为：打开画布浮层定位到本段再生成。
                                if (speechProject.kind === "folder" && (promptDirty || savingPrompt)) return void message.warning("请先保存当前提示词");
                                if (onGenerateSegment) return void await onGenerateSegment(c.id);

                                onOpenCanvas(c.id);
                            }}
                                disabled={ep.archived || c.archived || submittingSegment || (videoBusy && Boolean(cancellingSegment)) || (!c.prompt && !videoBusy && !postprocessFailed)}
                                title={submittingSegment ? "正在提交生成请求…" : videoBusy ? "核对后停止；属于一批时会先确认是否停止整批" : postprocessFailed ? "打开本段视频后处理，不重新调用视频模型" : paused ? "整剧已暂停：只生成该段" : !c.prompt ? "先撰写或确认本段视频提示词" : videoFailed ? "用当前保存的输入，只重试本段" : c.hasVideo ? "重新调用视频模型生成本段，会产生新的费用" : onGenerateSegment ? "提交本段视频生成" : "在画布中打开本段并按段生成视频（画布已定位到该段）"}
                                style={{ fontSize: 12, color: c.prompt && !c.hasVideo && !videoBusy && !submittingSegment ? "var(--background)" : undefined }} className={cn("flex h-[30px] shrink-0 cursor-pointer items-center gap-[7px] rounded-[8px] px-[7px] text-[12px] font-medium transition disabled:cursor-not-allowed disabled:opacity-50",
                                    videoBusy
                                        ? "border border-rose-500/50 text-rose-500 hover:bg-rose-500/10"
                                        : c.prompt && !c.hasVideo && !submittingSegment
                                            ? "bg-primary hover:bg-primary/90"
                                            : "border border-border text-foreground/85 hover:border-foreground/25 hover:bg-foreground/[0.04]")}
                                data-studio-segment-generate data-studio-segment-generating={videoBusy ? "1" : undefined} data-studio-segment-cancel={videoBusy ? "1" : undefined} data-studio-segment-submitting={submittingSegment ? "1" : undefined}>
                                {submittingSegment
                                    ? <><Loader2 className="size-3 animate-spin" /> 提交中…</>
                                    : videoBusy
                                    ? <><Loader2 className={cn("size-3", cancellingSegment === c.id && "animate-spin")} /> {cancellingSegment === c.id ? "停止中…" : "停止生成"}</>
                                    : <><Play className="size-3" /> {postprocessFailed ? "查看后处理" : videoFailed ? "重试本段" : c.hasVideo ? "重新生成" : "生成"}</>}
                            </button>
                        </div>
                    </section>
                    );
                })}
            </div>
                {/* 影策 .drama-kbd-hint（storyboard.tsx:460）：滚动内容末尾的一行快捷键提示，
                    只有滚到底才看到；键盘行为由 window keydown 监听承载，这里只是视觉提示。 */}
                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border pt-3 text-[11px] text-muted-foreground" data-studio-kbd-hint>
                    {/* 影策 storyboard.tsx:460-486：每个键独立 kbd，键帽与文案逐项对齐。 */}
                    {([
                        { keys: ["⌘", "A"], label: "全选" },
                        { keys: ["⌘"], label: "单击 多选" },
                        { keys: ["⇧"], mid: "单击 /", tail: ["⇧", "←", "→"], label: "连选" },
                        { keys: ["X"], mid: "/", tail: ["空格"], label: "选中当前" },
                        { keys: ["J", "K"], mid: "/方向键", label: "切换" },
                        { keys: ["Enter"], label: "打开" },
                        { keys: ["Esc"], label: "取消选择" },
                    ] as const).map((row, i) => (
                        <span key={i} className="inline-flex items-center gap-1">
                            {row.keys.map((k) => <kbd key={`a${k}`} style={{ fontSize: 10 }} className="inline-flex h-[18px] items-center rounded-[4px] border border-border bg-muted/60 px-1 font-medium leading-none text-foreground/80">{k}</kbd>)}
                            {"mid" in row && row.mid ? <span>{row.mid}</span> : null}
                            {"tail" in row && row.tail ? row.tail.map((k) => <kbd key={`b${k}`} style={{ fontSize: 10 }} className="inline-flex h-[18px] items-center rounded-[4px] border border-border bg-muted/60 px-1 font-medium leading-none text-foreground/80">{k}</kbd>) : null}
                            <span>{row.label}</span>
                        </span>
                    ))}
                </div>
            </div>

            {/* 影策段编辑弹窗：镜头 / 提示词 / 参考图 / 生成入口（真实读写，数据均来自本段制作稿与画布） */}
            {/* 编辑器内 Esc 明确放弃正文草稿；关闭弹窗保留未保存内容。 */}
            <Modal
                open={editIdx !== null && !(speechProject.kind === "folder" && (refinementHost?.visible||refinementReviewTarget===JSON.stringify([ep.id,editingSegmentId])))}
                // destroyOnHidden：关闭即卸载整棵弹窗子树并清 src，杜绝原生 <video> 在隐藏弹窗里继续播放/出声。
                // 副作用是每次重开重挂（提示词编辑器重挂载）——开段已走 openPromptSegment 同步基线，可接受。
                destroyOnHidden={speechProject.kind !== "folder"}
                focusTriggerAfterClose={speechProject.kind !== "folder" || (!refinementHost?.visible && !refinementReviewTarget)}
                onCancel={() => guardPromptDiscard(() => setEditorTarget(null))}
                keyboard={!promptDirty}
                width="calc(100vw - 32px)"
                centered
                maskClosable={false}
                data-studio-segment-editor
                // 影策 .drama-sd-head / .drama-sdx-main / .drama-sdx-side 的内边距：弹窗容器留白归零，改由头部与两列各自持有。
                styles={{
                    container: { padding: 0 },
                    header: { padding: "12px 16px 8px 20px", borderBottom: "1px solid var(--border)", marginBottom: 0 },
                    body: { padding: 0 },
                    footer: { padding: "8px 16px", marginTop: 0, borderTop: "1px solid var(--border)" },
                }}
                title={editIdx !== null && cards[editIdx] ? (
                    <span className="flex flex-wrap items-start gap-2 pr-10">
                        <span className="flex min-w-0 flex-1 flex-col gap-1">
                            <span className="text-[11px] font-semibold leading-[1.62] text-muted-foreground">第 {ep.no} 集 · 第 {editIdx + 1} / {cards.length} 段 · 镜头 {cards[editIdx].shots.length ? `1–${cards[editIdx].shots.length}` : "—"}</span>
                            <span className="flex flex-wrap items-center gap-2 pb-2">
                                <span className="text-[16px] font-semibold leading-[1.3]">{cards[editIdx].title}</span>
                                <span className="text-[11px] text-muted-foreground">总时长 {formatClipSec(cards[editIdx].sec)}</span>
                                <span className={cn("inline-flex h-[22px] items-center rounded-full px-2 text-[11px] font-semibold", segmentPillToneClass(cards[editIdx].state.tone))}>{compactStateLabel(cards[editIdx].state.label)}</span>
                                <span className="text-[11px] text-muted-foreground">{cards[editIdx].shots.length} 镜</span>
                                {editingCard?.archived && <span className="inline-flex items-center gap-2 text-xs text-sky-600" data-studio-seg-archived>已归档 · 只读 {!ep.archived && <button type="button" disabled={Boolean(flagBusy)} onClick={()=>void handleSetSegmentFlags("unarchive",[editingCard.id])} className="rounded border border-border px-2 py-1">取消归档</button>}</span>}
                            </span>
                        </span>
                        {/* 影策 segment-dialog 头部动作：精修镜头下拉 + 上一段/下一段，和关闭按钮同一行。 */}
                        <span className="flex flex-wrap items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                            {speechProject.kind === "folder" && editingSegmentId ? <FolderClipRefinement key={JSON.stringify([ep.id,editingSegmentId])} episodeId={ep.id} clipId={editingSegmentId} onReviewOpenChange={open=>setRefinementReviewTarget(open?JSON.stringify([ep.id,editingSegmentId]):null)} disabled={editorReadOnly||!draftReady||savingPrompt||promptDirty||!!promptConflict||speechProject.folder.loading||!!speechProject.folder.error||!!speechProject.folder.conflict} onAdopted={()=>{setVersionReload(n=>n+1);onChanged?.();}}/> : <button type="button" disabled={editorReadOnly||savingPrompt} onMouseDown={keepPromptFocusForCanvas} onClick={() => void openEditingSegmentInCanvas()}
                                style={{ fontSize: 13 }} className="flex h-[34px] items-center gap-[6px] rounded-[8px] border border-border px-2 text-muted-foreground transition hover:border-foreground/25 hover:text-foreground" data-studio-seg-refine>
                                <Wand2 className="size-4" /> 精修镜头
                            </button>}
                            <button type="button" aria-label="上一段" disabled={savingPrompt || !editorNeighbors.previous}
                                onClick={() => navigateEditor(-1)}
                                className="grid size-[34px] place-items-center rounded-[8px] border border-border text-muted-foreground transition hover:border-foreground/25 hover:text-foreground disabled:opacity-40" data-studio-seg-prev>‹</button>
                            <button type="button" aria-label="下一段" disabled={savingPrompt || !editorNeighbors.next}
                                onClick={() => navigateEditor(1)}
                                className="grid size-[34px] place-items-center rounded-[8px] border border-border text-muted-foreground transition hover:border-foreground/25 hover:text-foreground disabled:opacity-40" data-studio-seg-next>›</button>
                        </span>
                    </span>
                ) : "段编辑"}
                footer={
                    <div className="flex flex-wrap items-center justify-between gap-2" data-studio-editor-footer>
                        <span className={cn("text-xs", promptDirty ? "text-amber-600" : "text-muted-foreground")} role="status">{!draftReady ? "正在恢复草稿…" : savingPrompt ? "保存中…" : promptDirty ? "未保存 · 草稿已保留" : "已保存"}</span>
                        <div className="flex flex-wrap items-center gap-2">
                            <button type="button" onClick={() => void openSubmissionDetail()} className="rounded-md border border-border px-3 py-1.5 text-xs" data-studio-seg-submission-detail>{t("studioLayout.immersiveEditor.actualInput")}</button>
                            <button type="button" onClick={() => guardPromptDiscard(() => setEditorTarget(null))} className="rounded-md border border-border px-3 py-1.5 text-xs">关闭</button>
                            <button type="button" disabled={editorReadOnly || !draftReady || savingPrompt || !promptDirty} onClick={() => void handleSavePrompt()} className="rounded-md border border-border px-3 py-1.5 text-xs font-medium disabled:opacity-50" data-studio-seg-save>{t("studioLayout.immersiveEditor.save")}</button>
                            {editingCard && <button type="button" disabled={editorReadOnly || (isVideoBusyCard(editingCard) ? Boolean(cancellingSegment) : !draftReady || savingPrompt || promptDirty || Boolean(promptConflict) || promptRefInvalid || Boolean(generatingSegmentIds?.has(editingCard.id)) || (!editingCard.prompt && editingCard.state.label !== "视频后处理失败"))}
                                onClick={() => { if (isVideoBusyCard(editingCard)) { void handleCancelSegmentGeneration(editingCard); return; } if (editingCard.state.label === "视频后处理失败") { setHistoryOpen(true); return; } if (speechProject.kind === "folder" && (promptDirty || savingPrompt)) return void message.warning("请先保存当前提示词"); if (onGenerateSegment) void onGenerateSegment(editingCard.id); else void openEditingSegmentInCanvas(); }}
                                title={promptDirty ? "先保存本段正文，再生成" : "仅操作当前段"}
                                className="rounded-md bg-primary px-4 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50" data-studio-seg-regenerate>
                                {generatingSegmentIds?.has(editingCard.id) ? "提交中…" : isVideoBusyCard(editingCard) ? "停止本段生成" : editingCard.state.label === "视频后处理失败" ? "查看后处理" : t("studioLayout.immersiveEditor.generate")}
                            </button>}
                        </div>
                    </div>
                }
            >
                {editIdx !== null && cards[editIdx] ? (() => {
                    const c = cards[editIdx];
                    const assetThumbnails = c.submittedThumbnails;
                    const editorSource = sourceOf(production);
                    // 影策 SegmentReceipt「生成依据回执」：常驻展开，每行只写本次生成实际读到的真值（state.references / 段模型能力 / 剧目设置）。
                    const receiptRows: Array<{ key: string; tone: "ok" | "warn" | "info"; label: string; value: string }> = (() => {
                        const out: Array<{ key: string; tone: "ok" | "warn" | "info"; label: string; value: string }> = [];
                        const images = assetThumbnails.filter(t => t.media === "image");
                        const totalRefs = images.length;
                        const sent = images.filter(t => t.sent === true).length;
                        const hasSentTruth = images.every(t => typeof t.sent === "boolean");
                        if (totalRefs) {
                            // 影策 segment-dialog.tsx:412：有未附图时追加「（未附图的按文字设定生成）」。
                            out.push(hasSentTruth
                                ? { key: "references", tone: sent === totalRefs ? "ok" : "warn", label: "参考图实发", value: `${sent}/${totalRefs} 张${totalRefs > sent ? "（未附图的按文字设定生成）" : ""}` }
                                : { key: "references", tone: "info", label: "参考图", value: `${totalRefs} 张` });
                        }

                        if (editIdx === 0) {
                            out.push({ key: "firstFrame", tone: "info", label: "首帧", value: "无（第 1 段）" });
                            out.push({ key: "mode", tone: "info", label: "生成方式", value: totalRefs ? "图生参考（参考图 + 提示词）" : "文生视频（按提示词生成）" });
                        } else if (c.firstFrame) {
                            // 尾帧是状态参考，模型仍可改变镜头构图。
                            if (c.firstFrame.url) {
                                out.push({ key: "firstFrame", tone: "ok", label: "接续参考", value: `第 ${c.firstFrame.fromSegment} 段尾帧（不锁定首帧）` });
                                out.push({ key: "mode", tone: "info", label: "生成方式", value: "图生参考（包含上一段尾帧）" });
                            } else {
                                out.push({ key: "firstFrame", tone: "warn", label: "接续参考", value: `第 ${c.firstFrame.fromSegment} 段已开启尾帧接续；生成时将从已归档成片获取尾帧` });
                                out.push({ key: "mode", tone: "info", label: "生成方式", value: "接上一段尾帧（待截帧）" });
                            }
                        } else {
                            out.push({ key: "firstFrame", tone: "info", label: "首帧", value: c.tailBoundary?.alternate
                                ? `当前边界使用${c.tailBoundary.alternate}`
                                : c.tailBoundary ? "未开启上一段尾帧" : "没有可接续的同节点上一段" });
                        }
                        out.push({ key: "duration", tone: "info", label: "时长", value: `${formatClipSec(c.sec)}${editingSegMaxSeconds ? `（模型单次最长 ${editingSegMaxSeconds} 秒）` : ""}` });
                        const ratio = studioGenSettings.videoAspectRatio;
                        if (ratio) out.push({ key: "aspect", tone: "info", label: "作品画幅", value: ratio });
                        // 声音行：能力链默认「视频模型都能出声」，只有显式登记 generateAudio:false 才显示无声；模型未知时才不渲染。
                        const audio = modelVideoCapabilitiesOf(config, editingSegModel).generateAudio;
                        if (typeof audio === "boolean") {
                            out.push({ key: "audio", tone: audio ? "ok" : "warn", label: "声音", value: audio ? "模型同步生成对白与音效" : "所选模型不出声，本段视频没有对白与音效" });
                        }
                        out.push({ key: "model", tone: "info", label: "视频模型", value: modelsLoading ? "读取中…" : modelLabel(segmentVideoModels[c.id] || config.videoModel || DEFAULT_SEGMENT_VIDEO_MODEL) });
                        out.push({
                            key: "prompt",
                            tone: c.promptStateText === "已就绪" || c.promptStateText === "已手动改写" ? "ok"
                                : c.promptStateText === "撰写失败" || c.promptStateText === "已过期，需要重新撰写" ? "warn" : "info",
                            label: "提示词",
                            value: c.promptStateText,
                        });
                        return out;
                    })();
                    const receiptBlock = (
                        <div className="rounded-[8px] border border-border bg-card/60 p-3" data-studio-receipt-block>
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                                <span className="text-[11px] font-semibold text-foreground">生成依据回执</span>
                                <span className="text-[11px] text-muted-foreground">本次生成实际读到的真值，只读</span>
                            </div>
                            <div className="space-y-1 text-[11px] leading-relaxed" data-studio-receipt-list>
                                {receiptRows.map((row) => (
                                    <div key={row.key} className="flex items-start gap-1.5" data-studio-receipt-row={row.key} data-studio-receipt-tone={row.tone}
                                        data-studio-seg-receipt-audio={row.key === "audio" ? (row.tone === "ok" ? "true" : "false") : undefined}>
                                        <span aria-hidden className={cn("w-3 shrink-0 text-center font-semibold", row.tone === "ok" ? "text-emerald-500" : row.tone === "warn" ? "text-amber-500" : "text-muted-foreground")}>
                                            {row.tone === "ok" ? "✓" : row.tone === "warn" ? "⚠" : "ⓘ"}
                                        </span>
                                        {/* 影策 segment-dialog.tsx:427-428：label 与 value 分两段，value 加粗。 */}
                                        <span className="shrink-0 text-muted-foreground">{row.label}：</span>
                                        <b className={cn("min-w-0 flex-1 font-medium", row.tone === "warn" ? "text-amber-600 dark:text-amber-400" : "text-foreground/90")}>{row.value}</b>
                                    </div>
                                ))}
                            </div>
                        </div>
                    );
                    // 影策「本段镜头」（左列底部）：逐镜卡片的字段与操作全部来自 shots[] 真值，操作复用剧本页的 production op。
                    const shotSceneNames = new Map<string, string>();
                    for (const sc of rows(editorSource.scene_registry)) if (str(sc.id)) shotSceneNames.set(str(sc.id), str(sc.name || sc.heading || sc.title));
                    const secText = (value: number) => Number.isInteger(value) ? `${value}s` : formatClipSec(value);
                    const seekShot = (shotId: string) => {
                        const player = segmentPlayerRef.current;
                        if (!player || !Number.isFinite(player.duration) || player.duration <= 0) return;
                        if (c.videoInputOutdated) { message.info("当前视频来自旧分镜，无法可靠定位现行镜头"); return; }
                        const timeline = finalPreviewTimeline(editorSource, clipMedia, { segmentIndex: c.index, clipGroups: production?.draft.clipGroups });
                        const shot = timeline.shots.find(row => row.id === shotId);
                        if (!shot || !shot.clipKey || shot.clipKey !== historyTruth?.storageKey || shot.clipDuration <= 0) return;
                        player.currentTime = Math.min(player.duration, Math.max(0, previewShotWindow(shot, player.duration).start));
                    };
                    const shotsBlock = (
                        <div className="rounded-[8px] border border-border bg-card/60 p-3" data-studio-shots-block>
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                                <span className="text-[11px] font-semibold text-foreground">本段镜头</span>
                                <span className="text-[11px] text-muted-foreground">改动镜头后本段提示词与视频需要重新生成</span>
                            </div>
                            <StudioSceneReference ep={ep} dramaId={dramaId} segmentId={str(c.id)} disabled={Boolean(editorReadOnly||savingShot)} onChanged={onChanged} />
                            {/* 影策段弹窗里「本段镜头」不单独限高：整列跟随弹窗滚动（.drama-sdx-main overflow-y-auto），
                                这里再加 max-h + 内滚动会出现“框内滚动条 + 内容被裁”的双滚动。 */}
                            <div className="space-y-2 rounded-[8px] border border-border p-2.5" data-studio-seg-shot-cards>
                                {c.shotViews.map(({ shot: sh, lines, effectiveSceneName }, si) => {
                                    const shotSeconds = authorDurationSeconds(sh, sourceOf(production));
                                    const frames = shotSeconds * fps;
                                    const startSec = c.shots.slice(0, si).reduce((sum: number, prev: any) => sum + authorDurationSeconds(prev, sourceOf(production)), 0);
                                    const cam = sh?.camera && typeof sh.camera === "object" ? sh.camera : {};
                                    const kind = lines.length ? "对白" : str(sh?.action) ? "动作" : str(sh?.visual) || str(sh?.imagePrompt) ? "画面" : "";
                                    const shotId = str(sh?.id);
                                    const scene = effectiveSceneName || str(sh?.scene_name) || shotSceneNames.get(str(sh?.scene_id)) || str(sh?.scene) || str(sh?.scene_id);
                                    const framing = str(cam.framing);
                                    const editing = !editorReadOnly && Boolean(shotId) && editingShotId === shotId;
                                    const shotView: ScreenplayShot = {
                                        no: String(si + 1).padStart(2, "0"), id: shotId, title: str(sh?.title), visual: str(sh?.visual),
                                        framing, movement: str(cam.movement) || str(cam.description), sec: shotSeconds, durationFrames: frames,
                                        action: str(sh?.action), imagePrompt: str(sh?.imagePrompt), transition: str(sh?.transition),
                                        sourceQuote: str(sh?.sourceQuote), lines,
                                    };
                                    const fields = segmentShotCardFields(sh, scene, lines);
                                    return (
                                        <div key={shotId || si} className="rounded-[8px] border border-border/70 bg-muted/15 px-3 py-2.5 text-[11px] leading-[1.7]" data-studio-shot-id={shotId} data-studio-seg-shot-card={si} data-studio-shot-card={si}>
                                            <div className="flex flex-wrap items-start justify-between gap-1.5">
                                                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                                    <button type="button" disabled={!c.videoUrl || c.videoInputOutdated} title={c.videoInputOutdated ? "旧版视频无法可靠定位当前镜头" : "按实际视频时长估算镜头位置"} onClick={() => seekShot(shotId)} className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border bg-background text-xs font-medium disabled:opacity-60" data-studio-shot-seek={shotId}>{si + 1}</button>
                                                    {kind ? <span className="rounded bg-muted px-1 py-0.5 text-[10px] font-medium text-muted-foreground">{kind}镜头</span> : null}
                                                    <span className="font-mono text-[10px] text-muted-foreground" title="起止时间（duration_frames / fps）" data-studio-shot-time>{secText(startSec)}–{secText(startSec + shotSeconds)}</span>
                                                    <span className="font-mono text-[10px] text-muted-foreground" title="本镜时长（duration_frames / fps）" data-studio-shot-duration>{secText(shotSeconds)}</span>
                                                    {str(sh?.title) ? <span className="min-w-0 truncate text-[10px] text-muted-foreground">{str(sh.title)}</span> : null}
                                                </div>
                                                <div className="flex shrink-0 flex-wrap items-center gap-1" data-studio-shot-actions>
                                                    {shotId ? (
                                                        <button type="button" disabled={editorReadOnly||savingShot} onClick={() => insertShot(shotId)}
                                                            title="在当前镜头后插入一个新镜头（写入制作稿）"
                                                            className="flex h-6 items-center gap-1 rounded border border-border px-1.5 text-[10px] text-muted-foreground transition hover:bg-muted/60 disabled:opacity-50" data-studio-shot-insert>
                                                            + 镜
                                                        </button>
                                                    ) : null}
                                                    {shotId ? (
                                                        <button type="button" disabled={editorReadOnly||savingShot} onClick={() => setEditingShotId(editing ? null : shotId)}
                                                            className="flex h-6 items-center gap-1 rounded border border-border px-1.5 text-[10px] text-muted-foreground transition hover:bg-muted/60 disabled:opacity-50" data-studio-shot-edit>
                                                            <Pencil className="size-3" /> {editing ? "收起" : "编辑"}
                                                        </button>
                                                    ) : null}
                                                    <Dropdown trigger={["click"]} menu={{ items: [
                                                        ...(shotId && onOpenShotContinuity ? [{ key: "continuity", label: t("studioLayout.shotContinuity") }] : []),
                                                        ...(onDiscussShot ? [{ key: "discuss", label: "与小影讨论" }] : []),
                                                        ...(shotId && isSubjectPromptAssembly(editorSource) ? [{ key: "duplicate", label: "复制镜头（不复制对白与关键帧）", disabled: editorReadOnly||savingShot }] : []),
                                                        ...(shotId ? [{ key: "delete", label: "删除镜头", danger: true, disabled: editorReadOnly||savingShot }] : []),
                                                    ], onClick: ({key}) => {
                                                        if (key === "continuity") onOpenShotContinuity?.(shotId);
                                                        else if (key === "discuss") onDiscussShot?.({ title: str(sh?.title), visual: str(sh?.visual), camera: sh?.camera, duration_seconds: shotSeconds, dialogues: sh?.dialogues });
                                                        else if (key === "duplicate") void submitShotOp([{ type: "edit_director_shot", action: "duplicate", shotId, newShotId: "SHOT_" + nanoid() }], "已复制镜头");
                                                        else if (key === "delete") {
                                                            if (c.shots.length === 1) deleteSingleShotClip(c.id, shotId);
                                                            else modal.confirm({ title: "删除这个镜头？", content: "删除后本段提示词与视频需要重新生成；此操作写入制作稿。", okText: "删除", cancelText: "取消", okButtonProps: { danger: true }, onOk: () => deleteShot(shotId) });
                                                        }
                                                    } }}>
                                                        <button type="button" aria-label="更多镜头操作" className="rounded border border-border px-2 py-1 text-xs" data-studio-shot-more>···</button>
                                                    </Dropdown>
                                                </div>
                                            </div>
                                            <StudioShotStoryboardFrame ep={ep} dramaId={dramaId} segmentId={str(c.id)} shotId={shotId} shotNo={si + 1}
                                                disabled={Boolean(editorReadOnly||savingShot)} onChanged={onChanged} onPreview={(url, caption) => setRefPreviewImage({ url, caption })} />
                                            <div className="mt-2 grid gap-0.5 text-[11px] leading-[1.7] text-foreground/85" data-studio-shot-card-fields>
                                                {fields.map(([label, value]) => (
                                                    <div key={label} className="grid grid-cols-[40px_minmax(0,1fr)] gap-2">
                                                        <span className="text-muted-foreground">{label}</span>
                                                        <span className="min-w-0 break-words">{label === "场景" && shotId && isSubjectPromptAssembly(editorSource) ? <>{highlightAssetNames(String(value), castNames)}<StudioSceneReference ep={ep} dramaId={dramaId} segmentId={str(c.id)} shotId={shotId} disabled={Boolean(editorReadOnly||savingShot)} onChanged={onChanged} hideCurrent /></> : highlightAssetNames(String(value), castNames)}</span>
                                                    </div>
                                                ))}
                                            </div>
                                            {editing ? (
                                                <div className="mt-2 border-t border-border pt-2" data-studio-shot-editor onClick={(e) => e.stopPropagation()}>
                                                    <ShotEditor
                                                        key={shotId}
                                                        shot={shotView}
                                                        fps={fps}
                                                        busy={Boolean(editorReadOnly||savingShot)}
                                                        isFirst={si === 0}
                                                        onPatch={(patch) => void patchShot(shotId, patch)}
                                                        onDialogueSave={(changes) => void submitShotOp(
                                                            changes.map(change => ({
                                                                type: "update_shot_dialogue" as const,
                                                                shotId,
                                                                ...(change.dialogueIndex !== undefined ? { dialogueIndex: change.dialogueIndex } : {}),
                                                                ...(change.utteranceId ? { utteranceId: change.utteranceId } : {}),
                                                                text: change.text,
                                                                ...(change.speaker ? { speaker: change.speaker } : {}),
                                                            })),
                                                            "台词已保存，本段提示词与视频已标记为过期",
                                                        )}
                                                        onDone={() => setEditingShotId(null)}
                                                    />
                                                    <StudioShotReferences ep={ep} dramaId={dramaId} shotId={shotId} disabled={Boolean(editorReadOnly||savingShot)} />
                                                </div>
                                            ) : null}
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    );
                    // 影策 ReferenceBoard「本段资产」：抽成变量以便放在左主列（与影策左栏 资产 → 提示词 同构），渲染内容与内联时逐字一致。
                    const imageCandidates = assetThumbnails.filter(t => t.media === "image" && !!(t.sheet || t.storageKey || t.url) && t.sent !== false).length;
                    const refsBoard = (
                        <div data-studio-segment-assets className="rounded-[8px] border border-border bg-card/60 p-3">
                            {/* 影策 ReferenceBoard 头部：左侧「本段资产 N 项 · 随请求发送 M 张」，右侧灰色说明取图规则。 */}
                            <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                                <span className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                    <span className="font-semibold text-foreground">本段资产 · 提交预览</span>
                                    <span className="inline-flex h-[22px] items-center rounded-full bg-muted px-2 text-[11px] font-semibold text-muted-foreground" data-studio-segment-assets-count>
                                        {assetThumbnails.length} 项 · {imageCandidates} 张可用参考图
                                    </span>
                                </span>
                                <span className="text-[11px] text-muted-foreground">
                                    按镜头自动取 · {studioGenSettings.referenceLimit ? `本段最多发送 ${studioGenSettings.referenceLimit} 张（含首帧）` : "参考图上限由所选模型决定"}
                                    <span className="ml-1 text-foreground/60">· 换造型/换角色在下方「参考顺序与角色音色」的角色卡里</span>
                                </span>
                            </div>
                            <div className="mb-2 flex flex-wrap items-center gap-2">
                                <button type="button" onClick={() => onSwitchToAssets?.()} data-studio-seg-assets
                                    style={{ fontSize: 12 }} className="inline-flex h-7 items-center gap-1.5 rounded-[8px] border border-border bg-background px-2 font-medium text-foreground transition hover:bg-muted/70">
                                    <Film className="size-3.5 text-muted-foreground" /> 项目资产窗口
                                </button>
                                <button type="button" disabled={editorReadOnly} onClick={() => { setRefManageSelected({}); setReplacement(null); setRefEditIssue(""); setRefManageSource("episode"); setRefManageOpen(true); }} data-studio-seg-manage-refs title="从本集分集图导入"
                                    style={{ fontSize: 12 }} className="inline-flex h-7 items-center gap-1.5 rounded-[8px] border border-border bg-background px-2 font-medium text-foreground transition hover:bg-muted/70">
                                    <FolderOpen className="size-3.5 text-muted-foreground" /> 从素材库导入
                                </button>
                                <button type="button" disabled={editorReadOnly} onClick={() => { setRefManageSelected({}); setReplacement(null); setRefEditIssue(""); setRefManageSource("upload"); setRefManageOpen(true); }} data-studio-seg-upload-refs
                                    style={{ fontSize: 12 }} className="inline-flex h-7 items-center gap-1.5 rounded-[8px] border border-border bg-background px-2 font-medium text-foreground transition hover:bg-muted/70">
                                    <Upload className="size-3.5 text-muted-foreground" /> 上传图片
                                </button>
                                <button type="button" onClick={() => onSwitchToAssets?.()} data-studio-seg-check-refs
                                    style={{ fontSize: 12 }} className="inline-flex h-7 items-center gap-1.5 px-2 text-muted-foreground transition hover:text-foreground">
                                    按集核查
                                </button>
                            </div>
                            {assetThumbnails.length ? (
                                <div className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-2">
                                    {assetThumbnails.map((t, ti) => {
                                        const missingLabel = referenceMissingLabel(t);
                                        // referenceKindOf 只接受字符串标签：用真值编号文本（如「角色1」）+ label 判定类型。
                                        const kind = referenceKindOf(`${refChipLabel(t)} ${String(t.label || "")}`);
                                        const kindStyle = REF_KIND_STYLE[kind];
                                        // 真值里的名字若只是「<图3>」这类占位编号，就不再当名字重复显示一遍。
                                        const rawName = String(t.name || "");
                                        const displayName = rawName && !/^<图\d+>$/.test(rawName) ? rawName : "";
                                        // 拖动排序只认有稳定 bindingId 的单图卡：合成分镜图是多张拼成的，不参与拖动。
                                        const dragBind = !editorReadOnly && t.bindingId && !t.sheet && Boolean(refTruth) && !refBusy ? t.bindingId : "";
                                        const overActive = Boolean(dragBind) && refDragOverId === dragBind && refDragId !== dragBind;
                                        return (
                                        <div key={`${t.storageKey}:${ti}`}
                                            data-studio-segment-asset-drag={dragBind || undefined}
                                            data-studio-segment-asset-dragging={dragBind && refDragId === dragBind ? "true" : undefined}
                                            data-studio-segment-asset-dragover={overActive ? "true" : undefined}
                                            draggable={Boolean(dragBind)}
                                            onDragStart={dragBind ? (e) => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", dragBind); setRefDragId(dragBind); } : undefined}
                                            onDragOver={dragBind ? (e) => { if (!refDragId || refDragId === dragBind) return; e.preventDefault(); e.dataTransfer.dropEffect = "move"; if (refDragOverId !== dragBind) setRefDragOverId(dragBind); } : undefined}
                                            onDragLeave={dragBind ? () => { if (refDragOverId === dragBind) setRefDragOverId(null); } : undefined}
                                            onDrop={dragBind ? (e) => { e.preventDefault(); const from = refDragId || e.dataTransfer.getData("text/plain"); setRefDragId(null); setRefDragOverId(null); if (from && from !== dragBind) void handleReferenceReorder(from, dragBind); } : undefined}
                                            onDragEnd={dragBind ? () => { setRefDragId(null); setRefDragOverId(null); } : undefined}
                                            className={cn("overflow-hidden rounded-[8px] border border-border bg-card p-1", dragBind && "cursor-grab active:cursor-grabbing", refDragId === dragBind && "opacity-50", overActive && "border-primary ring-2 ring-primary/40")}
                                            title={dragBind ? `${referenceHoverText(t)}（拖动调整顺序）` : referenceHoverText(t)}>
                                            {t.sheet ? <div className="aspect-[4/3] w-full"><SubmissionSheet sheet={t.sheet} /></div>
                                                : t.media !== "image" ? <div className="aspect-[4/3] w-full"><ReferenceMediaIcon media={t.media} /></div>
                                                : t.url ? <button type="button" className="block w-full" title={String(t.name || t.label || "参考图")} onClick={() => setRefPreviewImage({ url: t.url!, caption: String(t.name || t.label || "参考图") })}><img src={t.storageKey ? backendThumbUrl(t.storageKey, 320) : t.url} alt={String(t.label || "参考图")} draggable={false} loading="lazy" className="aspect-[4/3] w-full rounded-[8px] object-cover" /></button> : <div className="flex aspect-[4/3] w-full items-center justify-center rounded-[8px] text-[10px] text-muted-foreground">—</div>}
                                            <div className="pb-1 pt-1">
                                                {displayName ? <div className="truncate text-[11px] font-semibold text-foreground" data-studio-segment-ref-name>{displayName}</div> : null}
                                                <div className="mt-1 flex items-center gap-1">
                                                    <span className={`inline-flex h-[18px] items-center rounded-[4px] px-1 text-[11px] font-medium ${kindStyle}`} data-studio-segment-ref-kind>{REF_KIND_LABEL[kind]}</span>
                                                    <span className="truncate text-[11px] text-muted-foreground" data-studio-segment-ref-ordinal>{t.media === "image" && t.ordinal > 0 ? `参考图 ${t.ordinal}` : t.label}</span>
                                                </div>
                                            </div>
                                            {missingLabel ? <div className="truncate px-1 pb-1 text-[9px] text-rose-500" data-studio-segment-ref-missing>{missingLabel}</div> : null}
                                        </div>
                                        );
                                    })}
                                </div>
                            ) : <p className="text-[11px] text-muted-foreground">本段暂无参考图，可在项目资产或画布中补充。</p>}
                            {editIdx === 0 ? (
                                <p className="mt-3 text-[13px] text-muted-foreground" data-studio-segment-opening-note>开场段：无首帧，按提示词与参考图生成</p>
                            ) : null}
                        </div>
                    );
                    // 影策 ReferenceOrder「按角色分组的参考卡」：图片参考按类型分组（角色蓝 / 环境绿 / 道具琥珀），
                    // 音色派生的音频绑定（mediaType=audio）不是图片卡，不进分组，音色只挂在角色卡内。
                    const refCards = (refTruth?.bindings ?? []).filter((b) => !isVoiceReferenceBinding(b));
                    const refGroups = (["character", "scene", "prop", "other"] as const)
                        .map((kind) => ({ kind, items: refCards.filter((b) => refBindingKind(b) === kind) }))
                        .filter((group) => group.items.length > 0);
                    const enabledVoiceCount = segmentVoices.filter((v) => v.enabled).length;
                    const atVoiceLimit = Boolean(voiceTruth && voiceTruth.audioLimit > 0 && enabledVoiceCount >= voiceTruth.audioLimit);
                    const voiceByGroupId = new Map(segmentVoices.map((v) => [v.groupId, v] as const));
                    // 同一媒体可以有不同职责，按当前 Clip 的绑定身份找名称。
                    const refNameOf = (binding: SegmentReferenceView) => {
                        const thumbs = Array.isArray(c.thumbnails) ? c.thumbnails as Array<Record<string, any>> : [];
                        const thumb = thumbs.find((t) => t.bindingId === binding.id);
                        const raw = String(thumb?.name || binding.name || "").trim();
                        return /^<图\d+>$/.test(raw) ? "" : raw;
                    };
                    // 参考卡 ↔ 音色组：优先 groupId（同一角色组派生视图），绑定没有 groupId 时按角色真名对上；
                    // 都对不上就是「未绑定音色」，卡内如实显示 + 音色已关闭，绝不编造音色名。
                    const voiceOfCard = (binding: SegmentReferenceView) => {
                        if (refBindingKind(binding) !== "character") return undefined;
                        const byId = binding.groupId ? voiceByGroupId.get(binding.groupId) : undefined;
                        if (byId) return byId;
                        const cardName = refNameOf(binding);
                        if (!cardName) return undefined;
                        return segmentVoices.find((v) => v.name === cardName);
                    };
                    const voiceSeen = new Set<string>();
                    const generationSettings = (
                                <div className="flex min-h-[62px] flex-wrap items-center gap-2 rounded-[8px] border border-border/60 bg-muted/20 px-3 py-3 text-[11px]" data-studio-seg-gen-bar>
                                    <span className="font-semibold text-muted-foreground">生成设置</span>
                                    {/* 影策 SegmentToolbar 的 DramaModelPicker：本段视频模型（只对本段生效）。 */}
                                    <span className="inline-flex h-8 items-center rounded-[8px] border border-border bg-background px-2 text-[11px] font-semibold text-muted-foreground" title={`本段视频模型（只对本段生效）：${editingSegModel}`}>
                                        <select value={segmentModelOverrides[c.id] || ""} aria-label="视频模型" data-studio-seg-model
                                            disabled={editorReadOnly || !onSetSegmentVideoModels || Boolean(changingModel) || batchModelBusy}
                                            onChange={(e) => void handleChangeVideoModel(c.id, e.target.value || null)}
                                            style={{ fontSize: 11 }} className="max-w-[220px] bg-transparent outline-none disabled:opacity-50">
                                            <option value="">{followDefaultModel}</option>
                                            {segmentModelOverrides[c.id] && !videoModelOptions.includes(segmentModelOverrides[c.id]) ? <option value={segmentModelOverrides[c.id]}>{modelLabel(segmentModelOverrides[c.id])}</option> : null}
                                            {videoModelOptions.map((value) => <option key={value} value={value}>{modelLabel(value)}</option>)}
                                        </select>
                                    </span>
                                    {/* 影策 SegmentToolbar 的「本段换模型」标记：只在段级模型真值与剧目级默认不同时出现。 */}
                                    {segmentModelOverrides[c.id] ? (
                                        <span className="inline-flex h-[22px] items-center rounded border border-primary/30 bg-primary/10 px-2 text-[10px] font-semibold text-primary" title="已为这一段单独换模型，不影响其它段" data-studio-seg-model-override>本段换模型</span>
                                    ) : null}
                                    <span className="inline-flex h-[22px] items-center rounded border border-border bg-background px-2 text-[11px] font-semibold tabular-nums text-muted-foreground" title={editingSegMaxSeconds ? `按本段镜头时长生成；模型单次最长 ${editingSegMaxSeconds} 秒` : "按本段镜头时长生成"}>{formatClipSec(c.sec)}</span>
                                    <fieldset className="inline-flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1 rounded border border-border bg-background px-2 py-1 text-muted-foreground"
                                        aria-label="段间承接方式" data-studio-seg-continuity
                                        title={!c.tailBoundary ? "第一段没有上一段，或相邻段尚未就绪" : "仅设置本段与上一段的承接；保留已选视频，生成前核对模型能力"}
                                        disabled={Boolean(ep.archived || production?.archivedAt || !c.tailBoundary || savingTailBoundary || (speechProject.kind === "folder" && (speechProject.folder.loading || speechProject.folder.error || speechProject.folder.conflict)))}>
                                        {([
                                            ["off", "不承接"],
                                            ["tail-frame", "尾帧参考"],
                                            ["video-continuation", "视频续写"],
                                            ["motion-context", "潜空间续写"],
                                        ] as const).map(([mode, label]) => (
                                            <label key={mode} className="inline-flex items-center gap-1 whitespace-nowrap">
                                                <input type="radio" name={`studio-continuity-${ep.id}-${c.id}`} value={mode} aria-label={label}
                                                    checked={(batchContinuityMode([c]) || "off") === mode}
                                                    onChange={() => { if (c.tailBoundary) void saveTailBoundary(c.tailBoundary, mode); }} />
                                                {label}
                                            </label>
                                        ))}
                                    </fieldset>
                                    {speechProject.kind === "folder" && c.tailBoundary?.alternate && <span className="text-amber-600 dark:text-amber-400 text-[10px]">文件工程已保存续写方式；当前执行器尚不支持该方式，生成前需改用可执行的承接模式。</span>}
                                    {c.tailBoundary?.enabled && modelVideoCapabilitiesOf(config, editingSegModel).tailFrameChain === false && <span className="text-amber-600 dark:text-amber-400 text-[10px]">当前模型不支持尾帧承接，生成前将核对。</span>}
                                    {studioGenSettings.videoAspectRatio ? <span className="inline-flex h-[22px] items-center rounded border border-border bg-background px-2 text-[11px] font-semibold text-muted-foreground" title="画幅随作品设置，开工后不能修改（剧目级 videoAspectRatio）">{studioGenSettings.videoAspectRatio}</span> : null}
                                    <StudioSegmentResolution key={`${ep.id}:${c.id}`} backendUrl={backendUrl} episodeId={ep.id} targetId={c.id}
                                        reloadKey={`${modelReload}:${panelSnapshot.target?.revision}:${production?.revision}:${editingSegModel}`} disabled={editorReadOnly || Boolean(changingModel) || batchModelBusy}
                                        onSaved={() => { invalidateBatchApproval(); onChanged?.(); }} />
                                </div>
                    );
                    const referencePolicy = (
                                    <details open={referenceExpanded} onToggle={event => setReferenceExpanded(event.currentTarget.open)} className="rounded-[8px] border border-border p-2" data-studio-segment-reference-policy aria-busy={refLoading || voicesLoading}>
                                        <summary className="cursor-pointer text-[11px] font-semibold text-muted-foreground">参考顺序与角色音色（展开可排序 / 启停）</summary>
                                        <div className="mt-3">
                                        {/* 影策 ReferenceOrder：块级「刷新 / 恢复自动参考」+ 整段级音色模式（模式是段级语义，从右栏迁到块头）。 */}
                                        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <span className="text-[11px] text-muted-foreground">参考 {refCards.length} 个</span>
                                                <span className="text-[11px] text-muted-foreground" data-studio-ref-mode>（{refTruth?.mode === "manual" ? "手动" : "自动"}）</span>
                                            </div>
                                            <div className="flex items-center gap-1.5">
                                                <button type="button" aria-label="刷新参考图与音色真值" onClick={() => void refreshPanelSnapshot()} className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground" data-studio-refs-refresh data-studio-voices-refresh><RefreshCw className="size-3" /> 刷新</button>
                                                {refTruth?.mode === "manual" ? (
                                                    <button type="button" disabled={Boolean(refBusy)} onClick={() => void handleReferenceRestoreAuto()} className="flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted disabled:opacity-50" data-studio-refs-restore-auto><RotateCcw className="size-3" /> 恢复自动参考</button>
                                                ) : null}
                                            </div>
                                        </div>
                                        {/* 音色模式（对白自动 / 手动指定）与恢复自动音色：影策语义是整段级，随块头常驻。 */}
                                        <div className="mb-1.5 mt-1 flex flex-wrap items-center gap-1.5" data-studio-voice-mode>
                                            <span className="text-[10px] text-muted-foreground">音色模式</span>
                                            <button type="button" aria-pressed={voiceTruth?.audioReferenceMode === "auto"} disabled={voiceModeBusy}
                                                onClick={() => void handleSetVoiceMode("auto")}
                                                className={cn("rounded border px-1.5 py-0.5 text-[10px] transition disabled:opacity-50", voiceTruth?.audioReferenceMode === "auto" ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-500" : "border-border text-muted-foreground hover:bg-muted")}>
                                                按对白自动
                                            </button>
                                            <button type="button" aria-pressed={voiceTruth?.audioReferenceMode === "custom"} disabled={voiceModeBusy}
                                                onClick={() => void handleSetVoiceMode("custom")}
                                                className={cn("rounded border px-1.5 py-0.5 text-[10px] transition disabled:opacity-50", voiceTruth?.audioReferenceMode === "custom" ? "border-sky-500/40 bg-sky-500/10 text-sky-300" : "border-border text-muted-foreground hover:bg-muted")}>
                                                手动指定
                                            </button>
                                            {voiceTruth?.audioReferenceMode === "custom" ? (
                                                <button type="button" disabled={voiceModeBusy} onClick={() => void handleSetVoiceMode("auto")}
                                                    className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted disabled:opacity-50" data-studio-voice-restore-auto>
                                                    恢复自动
                                                </button>
                                            ) : null}
                                            <button type="button" disabled={overrideBusy !== null || !segmentVoices.some(v => v.overrideStorageKey)} onClick={() => void handleRestoreVoiceOverrides()}
                                                title="清除本段所有段级音色覆写（voiceOverrides），改回角色本体音色"
                                                className="flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted disabled:opacity-50" data-studio-voice-restore-overrides>
                                                <RotateCcw className="size-3" /> 恢复自动音色
                                            </button>
                                        </div>
                                        <p className="mb-2 text-[11px] leading-relaxed text-muted-foreground">图片编号与画布一致；实际合并结果见提交预览（预览卡片可直接拖动排序）。上/下移与引用开关写入制作稿，恢复自动则改回源稿派生。</p>
                                        {refEditIssue && !refManageOpen ? <p role="alert" className="text-xs text-rose-500">{refEditIssue}</p> : null}
                                        {refError ? <p className="mb-1 text-[10px] text-rose-500" role="alert">{refError}</p> : null}
                                        {voicesError ? <p className="mb-1 text-[10px] text-rose-500" role="alert">{voicesError}</p> : null}
                                        {refLoading ? (
                                            <p className="py-2 text-[11px] text-muted-foreground">读取参考图策略…</p>
                                        ) : refTruth?.bindings.length ? (
                                            <div className="space-y-3" data-studio-ref-groups>
                                                {refGroups.map((group) => (
                                                    <section key={group.kind} className="rounded-[8px] border border-border/60 bg-muted/10 p-2" data-studio-ref-group={group.kind}>
                                                        {/* 影策组头：类型徽标（角色蓝 / 环境绿 / 道具琥珀）+ N 个参考；角色组紧接着一行音色总口径。 */}
                                                        <div className="mb-2 flex flex-wrap items-center gap-2">
                                                            <span className={`inline-flex h-[18px] items-center rounded-[4px] border px-1 text-[11px] ${REF_KIND_STYLE[group.kind]}`} data-studio-ref-group-kind>{REF_KIND_LABEL[group.kind]}</span>
                                                            <span className="text-[11px] text-muted-foreground" data-studio-ref-group-count>{group.items.length} 个参考</span>
                                                        </div>
                                                        {group.kind === "character" ? (
                                                            <p className="mb-2 text-[11px] text-muted-foreground" data-studio-voice-line>
                                                                音色 {enabledVoiceCount}/{voiceTruth?.audioLimit ?? 0} · {voiceTruth?.audioReferenceMode === "custom" ? "手动指定" : "按对白自动开启"}{voiceTruth && voiceTruth.audioLimit > 0 ? ` · 当前模型音色不可多于 ${voiceTruth.audioLimit} 个` : ""}
                                                            </p>
                                                        ) : null}
                                                        <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-3">
                                                            {group.items.map((b) => {
                                                                const i = refTruth?.order.indexOf(b.id) ?? -1;
                                                                const kind = refBindingKind(b);
                                                                const media = referenceMediaTypeOf(b);
                                                                const badge = b.ordinal > 0 ? `参考图 ${b.ordinal}` : !b.enabled ? "未引用" : media === "image" ? "待补图" : MEDIA_LABEL[media];
                                                                const voice = voiceOfCard(b);
                                                                const localIdx = group.items.findIndex((x) => x.id === b.id);
                                                                const prev = group.items[localIdx - 1];
                                                                const next = group.items[localIdx + 1];
                                                                // 组内排序：只与同类型相邻项交换（影策按类型分组后排序，不跨组乱序）。
                                                                const prevGlobal = prev && !prev.groupId ? (refTruth?.order.indexOf(prev.id) ?? -1) : -1;
                                                                const nextGlobal = next && !next.groupId ? (refTruth?.order.indexOf(next.id) ?? -1) : -1;
                                                                const name = refNameOf(b);
                                                                const showVoiceRow = kind === "character" && (!voice || !voiceSeen.has(voice.groupId));
                                                                if (voice) voiceSeen.add(voice.groupId);
                                                                // 段级换造型：候选来自来源角色节点的 characterImages（与造型页同源），只有多套造型才显示。
                                                                // 不按 role 判角色：制作稿投影会把 character_identity 归一成 identity，role 不能作为分类依据。
                                                                const looks = b.subjectId ? (refTruth?.looksByNode[b.sourceNodeId] ?? []) : [];
                                                                // 换角色/换造型二合一：本段这个角色也能换成别的角色（带它的某套造型）。
                                                                const otherCharacters = (refTruth?.characters ?? []).filter(character => character.subjectId !== b.subjectId);
                                                                const lookValue = looks.some(option => option.storageKey === b.storageKey) ? `same::${b.subjectId}::${b.storageKey}` : "";
                                                                // 只要定位到主体与造型目录就显示入口；只有一套造型且无其他角色可换时给出说明，不让人误以为功能没做。
                                                                const showLookRow = Boolean(b.subjectId) && (looks.length > 0 || otherCharacters.length > 0);
                                                                const onlyOneLook = looks.length < 2 && !otherCharacters.length;
                                                                const lookLocked = lookBusy !== null || refLoading || onlyOneLook;
                                                                return (
                                                                <div key={b.id} className="relative overflow-hidden rounded-[8px] border border-border bg-card p-2" data-studio-ref-policy={b.id} data-studio-ref-card={b.id}>
                                                                    <div className="relative">
                                                                        {media !== "image" ? <div className="aspect-[4/3] w-full"><ReferenceMediaIcon media={media} /></div>
                                                                            : b.url ? <img src={b.url} alt="" className="aspect-[4/3] w-full rounded-[8px] object-cover" /> : <div className="grid aspect-[4/3] w-full place-items-center rounded-[8px] text-[10px] text-muted-foreground">无图</div>}
                                                                        <span className="absolute bottom-2 left-2 rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-medium text-white" data-studio-ref-badge>{badge}</span>
                                                                        {media === "image" && b.url ? (
                                                                            <div className="absolute right-1.5 top-1.5">
                                                                                <button type="button" aria-label={`查看大图 ${badge}`} title="查看大图" data-studio-ref-preview-trigger={b.id}
                                                                                    onClick={() => setRefPreviewImage({ url: b.url, caption: referenceHoverText({ ordinal: b.ordinal, roleKind: kind, name: refNameOf(b) }).replace(/\n/g, " ") })}
                                                                                    className="grid size-6 place-items-center rounded-full bg-black/60 text-white transition hover:bg-black/80"><ScanSearch className="size-3" /></button>
                                                                            </div>
                                                                        ) : null}
                                                                    </div>
                                                                    <div className="pb-1 pt-1.5">
                                                                        {name ? <div className="truncate text-[13px] font-semibold text-foreground" title={name} data-studio-ref-card-name>{name}</div> : null}
                                                                        <div className="mt-1 flex flex-wrap items-center gap-1">
                                                                            <span className={`inline-flex h-[18px] items-center rounded-[4px] border px-1 text-[11px] ${REF_KIND_STYLE[kind]}`} data-studio-ref-card-kind>{REF_KIND_LABEL[kind]}</span>
                                                                            <span className="text-[11px] text-muted-foreground">{b.enabled ? "随请求发送" : "不随请求发送"}</span>
                                                                        </div>
                                                                    </div>
                                                                    {b.groupId ? (
                                                                        <button type="button" data-studio-ref-h3={b.id}
                                                                            disabled={savingPrompt}
                                                                            onMouseDown={keepPromptFocusForCanvas} onClick={() => void openEditingSegmentInCanvas()}
                                                                            className="mt-1 rounded-full border border-border px-2 py-1 text-[11px] hover:bg-muted">
                                                                            到画布 H3 管理角色图
                                                                        </button>
                                                                    ) : (
                                                                        <div className="mt-1 flex items-center justify-between gap-1">
                                                                            <button type="button" aria-pressed={b.enabled} disabled={Boolean(refBusy)} onClick={() => void handleReferenceToggle(b.id, !b.enabled)}
                                                                                title={b.enabled ? "点击后本段不再发送这张参考图" : "点击后重新随本段请求发送"}
                                                                                className={cn("inline-flex h-6 items-center gap-1 rounded-full border px-2 text-[11px] transition disabled:opacity-50", b.enabled ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-500" : "border-border text-muted-foreground hover:bg-muted")}
                                                                                data-studio-ref-toggle={b.id} data-studio-ref-cited={b.enabled ? "true" : "false"}>
                                                                                {b.enabled ? <CheckCircle2 className="size-3" /> : null}{b.enabled ? "已引用" : "未引用"}
                                                                            </button>
                                                                            <div className="flex items-center gap-1">
                                                                                <button type="button" aria-label={`${REF_KIND_LABEL[kind]}组内上移 ${b.label}`} disabled={prevGlobal < 0 || Boolean(refBusy)} onClick={() => void handleReferenceMove(i, prevGlobal - i)} className="grid size-6 place-items-center rounded-full border border-border text-muted-foreground transition hover:bg-muted disabled:opacity-40" data-studio-ref-move-up={i}><ArrowUp className="size-3" /></button>
                                                                                <button type="button" aria-label={`${REF_KIND_LABEL[kind]}组内下移 ${b.label}`} disabled={nextGlobal < 0 || Boolean(refBusy)} onClick={() => void handleReferenceMove(i, nextGlobal - i)} className="grid size-6 place-items-center rounded-full border border-border text-muted-foreground transition hover:bg-muted disabled:opacity-40" data-studio-ref-move-down={i}><ArrowDown className="size-3" /></button>
                                                                            </div>
                                                                        </div>
                                                                    )}
                                                                    {refTruth && canEditStudioReference(refTruth.stored.find(row => row.id === b.id)) && <div className="mt-1 flex gap-2 text-[11px]">
                                                                        <button type="button" disabled={Boolean(refBusy)} data-studio-ref-replace={b.id} onClick={() => {
                                                                            setReplacement({ truth: refTruth, id: b.id }); setRefManageSelected({}); setRefEditIssue("");
                                                                            setRefManageSource("episode"); setRefManageOpen(true);
                                                                        }}>{t("director.crud.replaceImage")}</button>
                                                                        <button type="button" disabled={Boolean(refBusy)} data-studio-ref-remove={b.id}
                                                                            onClick={() => void commitReferenceSlot(refTruth, b.id)}>{t("studioLayout.removeClipReference")}</button>
                                                                    </div>}
                                                                    {showLookRow ? (
                                                                        <div className="mt-1.5 flex items-center gap-1 border-t border-border/60 pt-1.5" data-studio-ref-look-row={b.id}>
                                                                            <span className="shrink-0 text-[10px] text-muted-foreground">造型</span>
                                                                            <select value={lookValue} disabled={lookLocked}
                                                                                aria-label={`为${refNameOf(b) || "该角色"}指定本段造型或换成其他角色`}
                                                                                title={onlyOneLook ? "该角色只有 1 套造型，可在项目资产里添加" : "更换本段造型或角色"}
                                                                                onChange={event => {
                                                                                    const [, subjectId, storageKey] = event.target.value.split("::");
                                                                                    if (!storageKey) return;
                                                                                    void handleSetSegmentLook(b, subjectId || b.subjectId, storageKey);
                                                                                }}
                                                                                className="h-6 min-w-0 flex-1 rounded border border-border bg-background px-1 text-[10px] text-muted-foreground outline-none focus:border-primary disabled:opacity-60"
                                                                                data-studio-ref-look={b.id}>
                                                                                {lookValue ? null : <option value="">当前造型未登记</option>}
                                                                                <optgroup label={`${refNameOf(b) || "本角色"} · 本角色造型`}>
                                                                                    {looks.map(option => <option key={option.storageKey} value={`same::${b.subjectId}::${option.storageKey}`}>{option.name}</option>)}
                                                                                </optgroup>
                                                                                {otherCharacters.length ? (
                                                                                    <optgroup label="换成其他角色（含其造型）">
                                                                                        {otherCharacters.flatMap(character => character.looks.map(option => (
                                                                                            <option key={`${character.subjectId}:${option.storageKey}`} value={`swap::${character.subjectId}::${option.storageKey}`}>{character.name} · {option.name}</option>
                                                                                        )))}
                                                                                    </optgroup>
                                                                                ) : null}
                                                                            </select>
                                                                            {onlyOneLook ? <span className="shrink-0 text-[10px] text-muted-foreground/70">仅 1 套</span> : null}
                                                                        </div>
                                                                    ) : null}
                                                                    {showVoiceRow ? (
                                                                        <div className="mt-1.5 border-t border-border/60 pt-1.5" data-studio-ref-voice-row>
                                                                            {voice ? (
                                                                                <div className="space-y-1" data-studio-voice={voice.groupId}>
                                                                                    <div className="flex items-center justify-between gap-1">
                                                                                        <span className="truncate text-[11px] text-foreground" title={voice.voiceName || voice.name}>{voice.voiceName || "已绑定参考音频"}</span>
                                                                                        <button type="button" aria-pressed={voice.enabled} aria-label={`${voice.enabled ? "关闭" : "开启"}${voice.name}的音色`}
                                                                                            disabled={!voice.hasVoice || voiceBusy === voice.groupId || (atVoiceLimit && !voice.enabled)}
                                                                                            onClick={() => void handleToggleVoice(voice.groupId, !voice.enabled)}
                                                                                            className={cn("flex h-6 shrink-0 items-center gap-1 rounded border px-1.5 text-[10px] transition disabled:opacity-50", voice.enabled ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-500" : "border-border text-muted-foreground hover:bg-muted")}>
                                                                                            {voice.enabled ? <Volume2 className="size-3" /> : <VolumeX className="size-3" />}
                                                                                            {voice.enabled ? "已开启" : "已关闭"}
                                                                                        </button>
                                                                                    </div>
                                                                                    <div className="flex items-center gap-1">
                                                                                        {voice.hasVoice && (voice.storageKey || voice.url) ? (
                                                                                            <button type="button" title="试听已绑定的参考音色" onClick={() => window.open(backendMediaUrl(voice.storageKey || voice.url), "_blank")}
                                                                                                className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted" data-studio-voice-preview>
                                                                                                试听
                                                                                            </button>
                                                                                        ) : null}
                                                                                        {/* 段级指定音色：选项来自素材库真实声音样本；写 voiceOverrides[groupId]，本体自动=清除该组覆写 */}
                                                                                        <select value={voice.overrideStorageKey} disabled={overrideBusy !== null}
                                                                                            aria-label={`为${voice.name}指定声音样本`}
                                                                                            title="段级指定音色：选一个真实声音样本写 voiceOverrides[groupId]；选「本体自动」清除该组覆写"
                                                                                            onChange={e => void handleSetVoiceOverride(voice.groupId, e.target.value)}
                                                                                            className="h-6 max-w-[110px] shrink-0 rounded border border-border bg-background px-1 text-[10px] text-muted-foreground outline-none focus:border-primary disabled:opacity-50"
                                                                                            data-studio-voice-override={voice.groupId}>
                                                                                            <option value="">本体自动</option>
                                                                                            {voiceSamples.map(s => <option key={s.storageKey} value={s.storageKey}>{s.name}</option>)}
                                                                                        </select>
                                                                                    </div>
                                                                                    <div className="truncate text-[10px] text-muted-foreground">
                                                                                        {!voice.hasVoice ? (voice.storageKey ? "已绑定音频但缺可提交的 URL，不会随请求发送" : "未绑定音色，请先在角色设定中添加参考音频") : voice.enabled ? "随本段视频请求发送（H3 参考音色）" : "不随本段视频请求发送"}{voice.overrideStorageKey ? ` · 段级指定：${voice.overrideName || voice.overrideStorageKey}` : ""}
                                                                                    </div>
                                                                                </div>
                                                                            ) : (
                                                                                <button type="button" onClick={() => onSwitchToAssets?.()} title="到项目资产 / 角色设定里为本角色绑定参考音频"
                                                                                    className="flex w-full flex-col items-start gap-0.5 rounded border border-dashed border-border px-1.5 py-1 text-left transition hover:border-foreground/30 hover:bg-muted/40" data-studio-ref-voice-bind>
                                                                                    <span className="flex items-center gap-1 text-[11px] text-muted-foreground"><VolumeX className="size-3" /> + 音色已关闭</span>
                                                                                    <span className="flex items-center gap-1 text-[10px] text-muted-foreground"><VolumeX className="size-3" /> 无音频 · 请在角色设定中绑定音频</span>
                                                                                </button>
                                                                            )}
                                                                        </div>
                                                                    ) : null}
                                                                </div>
                                                                );
                                                            })}
                                                        </div>
                                                    </section>
                                                ))}
                                            </div>
                                        ) : <p className="py-2 text-[11px] text-muted-foreground">本段画布 Clip 暂无参考绑定，暂无可排序项。</p>}
                                        {/* 段级音色 Note：未随请求发送的角色及原因（编译期与 h3-runner 写入 metadata.segments[].voiceReferenceNotes）。 */}
                                        {voiceTruth?.notes?.length ? (
                                            <div className="mt-2 rounded border border-amber-500/30 bg-amber-500/5 p-2" data-studio-voice-notes>
                                                <div className="mb-1 flex items-center gap-1 text-[10px] font-semibold text-amber-500">
                                                    <AlertTriangle className="size-3" /> 未随请求发送的音色（段级 Note · {voiceTruth.notes.length}）
                                                </div>
                                                <ul className="space-y-1">
                                                    {voiceTruth.notes.map((note, index) => (
                                                        <li key={`${note.groupId}:${note.code}:${index}`} className="flex items-start gap-1.5 text-[10px] leading-relaxed" data-studio-voice-note={note.groupId}>
                                                            <span className={cn("shrink-0 rounded border px-1 py-0.5 font-medium", VOICE_NOTE_STYLE[note.code])}>{VOICE_NOTE_LABEL[note.code]}</span>
                                                            <span className="min-w-0 text-muted-foreground"><b className="font-medium text-foreground">{note.characterName || note.groupId}</b>：{note.reason}</span>
                                                        </li>
                                                    ))}
                                                </ul>
                                            </div>
                                        ) : null}
                                        <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
                                            当前段模型「{voiceTruth?.videoModel || config.videoModel || DEFAULT_SEGMENT_VIDEO_MODEL}」参考音色上限 {voiceTruth?.audioLimit ?? 0} 个（取自模型 maxAudios 能力，非 ref2va 模式为 0）。「按对白自动」按本段台词开口顺序选中角色（最多 {voiceTruth?.audioLimit ?? 0} 个），每次编译从台词重算派生列表并写入各角色组开关；「手动指定」保留用户逐组开关，重新编译不会覆盖。超限的手工开关会被拦截，运行时若仍有超出（旧数据/派生变化）按影策写 Note 跳过而不发送。开关写入画布 H3 段，h3-runner 按模式过滤后随本段视频请求发送。
                                        </p>
                                        </div>
                                    </details>
                    );
                    const promptBlock = (
                                <div className="space-y-2 rounded-[8px] border border-border bg-card/60 p-3">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="flex min-w-0 items-center gap-2">
                                        <span className="text-[11px] font-semibold">完整视频提示词</span>
                                        {promptDirty ? <span className="rounded border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-400" data-studio-prompt-dirty>未保存</span> : null}
                                        {/* 影策 segment-dialog.tsx:624 的头行说明：按名称引用、双击看原图、名称对应参考图编号。 */}
                                        <span className="min-w-0 truncate text-[10px] text-muted-foreground" data-studio-prompt-mention-hint title="输入 @ 引用资产，双击引用查看原图">输入 @ 引用资产</span>
                                    </span>
                                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                                        {/* 影策 segment-dialog.tsx:351/696：writing 时按钮转 loading，排队/进行中都不重复提交。 */}
                                        <button type="button" disabled={editorReadOnly || Boolean(promptWritingById[c.id]) || promptDirty} onClick={() => void handleWritePrompt(c.id)} style={{ fontSize: 12 }} className="inline-flex h-7 items-center gap-1 rounded-[8px] border border-border px-2 text-muted-foreground transition hover:bg-foreground/5 hover:text-foreground disabled:opacity-50" data-studio-seg-rewrite>
                                            {promptWritingById[c.id] ? <><LoaderCircle className="size-3 animate-spin" /> {promptWritingById[c.id] === "queued" ? "排队撰写中…" : "正在撰写本段视频提示词…"}</> : onFolderAuthorPrompt?"交给当前 Agent 撰写":c.prompt ? "重新撰写提示词" : "撰写提示词"}
                                        </button>
                                        {promptWritebackRetryById[c.id] ? (
                                            <button type="button" disabled={editorReadOnly || Boolean(promptWritingById[c.id])} onClick={() => void handleRetryWriteback(c.id)} style={{ fontSize: 12 }} className="inline-flex h-7 items-center gap-1 rounded-[8px] border border-amber-500/60 px-2 text-amber-700 transition hover:bg-amber-500/10 disabled:opacity-50" data-studio-seg-retry-writeback title="模型已撰写成功、仅写回画布失败；重试写回不重新调用模型">重试写回</button>
                                        ) : null}
                                        <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => void copySegmentPrompt(false)} style={{ fontSize: 12 }} className="inline-flex h-7 items-center rounded-[8px] border border-border px-2 text-muted-foreground transition hover:bg-foreground/5 hover:text-foreground" data-studio-seg-copy-prompt>复制提示词</button>
                                        <button type="button" disabled={!editPrompt.trim()} title="按当前编辑内容预览提交正文和参考图编号" onMouseDown={e => e.preventDefault()} onClick={() => void copySegmentPrompt(true)} style={{ fontSize: 12 }} className="inline-flex h-7 items-center rounded-[8px] border border-border px-2 text-muted-foreground transition hover:bg-foreground/5 hover:text-foreground disabled:opacity-50" data-studio-seg-copy-submission>复制提交全文</button>
                                        {onRestoreSegmentPrompt && <button type="button" disabled={editorReadOnly || savingPrompt || promptDirty} onClick={() => { void onRestoreSegmentPrompt(c.id).then(() => onChanged?.()).catch(error => message.error(studioEditFailure(error))); }} className="inline-flex h-7 items-center rounded-lg border border-border px-2 text-xs disabled:opacity-50" data-studio-seg-restore>恢复模型版本</button>}
                                        <button type="button" onClick={() => setPromptFocusMode(value => !value)} className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-xs" aria-pressed={promptFocusMode}><Maximize2 className="size-3" />{promptFocusMode ? "恢复双栏" : "专注写作"}</button>
                                    </div>
                                </div>
                                {promptConflict && <div role="alert" className="rounded border border-amber-500/50 p-2 text-xs" data-studio-prompt-conflict>
                                    <p>{t("studioLayout.promptConflict")}</p>
                                    <details><summary>{t("studioLayout.showSavedPrompt")}</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap">{promptConflict.current}</pre></details>
                                    <button type="button" className="mt-1 underline" onClick={() => { setPromptBaseline(promptConflict.current); if (editingSegmentId) studioPromptDrafts.write(draftKey(editingSegmentId), {text: editPrompt, baseline: promptConflict.current, tab: "prompt"}); setPromptConflict(null); }}>{t("studioLayout.keepPromptDraft")}</button>
                                </div>}
                                {!c.prompt ? <p className="text-[11px] text-muted-foreground" data-studio-seg-prompt-hint>提示词就绪后才能生成视频</p> : null}
                                {/* 旧的一排「@引用 <图N>」chip 已删（与富编辑器引用条重复）；插入引用统一走引用条与正文 pill。 */}
                                {/* 影策 segment-dialog.tsx:747「失焦或 ⌘↵ 保存，Esc 放弃」：失焦自动写回，⌘/Ctrl+↵ 立刻保存。 */}
                                {!editorReadOnly && speechEpisode && draftReady && <ClipSpeechEditor key={c.id} episode={speechEpisode} clipId={c.id} value={editPrompt} onChange={changeEditorPrompt}/>}
                                <div data-studio-prompt-editor-wrap>
                                <RichPromptEditor
                                    key={c.id}
                                    value={editPrompt}
                                    enabled={draftReady&&!editorReadOnly}
                                    onChange={changeEditorPrompt}
                                    onEscape={() => {
                                        if (promptDirty) modal.confirm({ title: "放弃未保存的提示词修改？", okText: "放弃修改", cancelText: "保留草稿", onOk: () => {
                                            const baseline = promptConflict?.current ?? promptBaseline;
                                            setEditPrompt(baseline); setPromptBaseline(baseline); setPromptConflict(null);
                                            if (editingSegmentId) studioPromptDrafts.clear(draftKey(editingSegmentId));
                                        } });
                                    }}
                                    tokens={c.thumbnails.filter(t => t.media !== "image" || t.ordinal > 0).map((t: any) => ({ n: Number(t.ordinal) || 0, media: str(t.media) || "image", kind: str(t.roleKind) || referenceKindOf(`${refChipLabel(t)} ${String(t.label || "")}`), url: t.url, name: String(t.name || "").replace(/^<图\d+>$/, "") }))}
                                    originalText={c.shots.map((sh) => (sh as any).sourceQuote || "").filter(Boolean).join("\n")}
                                    placeholder="在这里手写本段完整视频提示词；点引用条插入参考图；Ctrl+S 或 Ctrl+Enter 保存。"
                                />
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                <p className={cn("text-[11px]", promptDirty ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground")} data-studio-prompt-foot>
                                    {savingPrompt ? "保存中…" : promptDirty ? "未保存 · Ctrl+S 保存，Esc 放弃正文草稿" : c.promptCustom ? "已保存（手写改写）" : "已保存"}
                                </p>
                                 </div>
                                {/* 字数真值：统计实际提交正文（含 <Picture N>），按码点计，口径与影策 Array.from / 后端 RuneCount 一致。
                                    有模型上限时提醒生成前精简；无真值时只显示本地建议。 */}
                                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[11px]" data-studio-prompt-chars>
                                    {/* 影策 segment-dialog.tsx:748-751：提示词 {n} / {max} 字（无千分位，title 说明校验口径）。 */}
                                    <span title="与视频模型校验口径一致：开头的参考图说明 + 正文" className={overModelLimit ? "text-rose-500" : overSoftLimit ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"}>
                                        提示词 {sentChars} 字
                                    </span>
                                    <span className="text-muted-foreground">
                                        {promptMaxChars !== null ? `上限 ${promptMaxChars} 字` : `软上限 ${LOCAL_PROMPT_SOFT_LIMIT_CHARS.toLocaleString()} 字`}
                                    </span>
                                </div>
                                {promptMaxChars !== null ? (
                                    overModelLimit ? (
                                        <p className="text-[11px] leading-relaxed text-rose-500" role="alert" data-studio-prompt-over-model-limit>
                                            {t("studioLayout.promptDraftOverModelLimit", { chars: sentChars.toLocaleString(), limit: promptMaxChars.toLocaleString() })}
                                        </p>
                                    ) : null
                                ) : overSoftLimit ? (
                                    <Tooltip title="当前模型未声明字数上限。这是本地建议，仍可保存；提示词过长可能影响生成。" trigger={["hover", "focus"]}>
                                        <p tabIndex={0} className="cursor-help text-[11px] text-amber-600 dark:text-amber-400" role="status" data-studio-prompt-soft-limit>超过建议字数，仍可保存</p>
                                    </Tooltip>
                                ) : null}
                                {promptRefInvalid ? (
                                    <p className="text-[11px] leading-relaxed text-rose-500" role="alert" data-studio-prompt-invalid-ref>
                                        正文里的 {promptRefUsage.unknown.map(n => `<Picture ${n}>`).join("、")} 不是本段的参考图（本段共 {c.thumbnails.length} 张{c.thumbnails.length ? `，可用编号：${c.thumbnails.map(t => t.ordinal).join("、")}` : ""}），生成视频前请改成正确的编号，或点上方 @引用 重新插入。
                                    </p>
                                ) : promptUnmentioned.length ? (
                                    <p className="text-[11px] leading-relaxed text-muted-foreground" data-studio-prompt-unmentioned>
                                        正文还没有引用 {promptUnmentioned.map((t: any) => `${String(t.label || `图${t.ordinal}`)}（${String(t.name || t.label || "参考图")}）`).join("、")}；参考图仍会随请求发送，在正文里写明谁是谁，视频模型才不会认错。
                                    </p>
                                ) : null}
                                </div>
                    );
                    const videoBlock = (
                            <>

                                {/* 影策 SegmentVideo：右侧内嵌播放器，真值取本段 video: 产物；无产物走占位。原版本列表保留在下方。 */}
                                <div className="min-w-0" data-studio-seg-video-preview>
                                    <div className="mb-1 flex items-center justify-between">
                                        <span className="text-[11px] font-bold">第 {editIdx !== null ? editIdx + 1 : 0} 段视频</span>
                                        <span className={cn("inline-flex h-5 items-center rounded-full px-2 text-[11px]", segmentPillToneClass(c.state.tone))}>{c.state.label}</span>
                                    </div>
                                    {c.videoUrl ? (
                                        <video ref={segmentPlayerRef} key={c.id + ":" + c.videoUrl} src={c.videoUrl} controls playsInline preload="metadata" onEnded={() => void confirmPlayedOutput(c)} className="aspect-video max-h-[45dvh] w-full rounded-md border border-border bg-black object-contain" data-studio-seg-player />
                                    ) : (
                                        <div className="flex aspect-video w-full flex-col items-center justify-center gap-1 rounded-md border border-border bg-muted/30 text-muted-foreground">
                                            <Film className="size-6" aria-hidden />
                                            <span className="text-[11px]">{c.state.label}</span>
                                            <small className="text-[10px]">{formatClipSec(c.sec)} · 对白与音效由视频模型生成</small>
                                        </div>
                                    )}
                                </div>
                                {/* 影策 segment-dialog.tsx:240-261：右栏失败/等待原因块。local state.detail 已派生真值，
                                    后处理失败由下方 reprocessPreview 专门呈现，这里不重复。 */}
                                {c.state.tone === "review" && c.state.detail ? (
                                    <div className="flex gap-2 rounded-md border border-violet-500/25 bg-violet-500/[0.08] p-2 text-[11px] leading-relaxed text-violet-800 dark:text-violet-200" data-studio-seg-review>
                                        <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                                        <p className="min-w-0 flex-1">{c.state.detail}</p>
                                        <button type="button" disabled={editorReadOnly} onClick={() => void confirmPlayedOutput(c)} className="h-6 shrink-0 self-start rounded border border-violet-500/40 px-2 text-[10px] font-medium text-violet-800 transition hover:bg-violet-500/15 dark:text-violet-200" data-studio-seg-confirm-output>确认使用此视频</button>
                                    </div>
                                ) : null}
                                {c.state.tone === "failed" && c.state.detail && !reprocessPreview?.reprocessable ? (
                                    <div className="mt-3 rounded border border-rose-500/40 bg-rose-500/5 px-2 py-1.5 text-[11px] text-rose-600 dark:text-rose-300" role="alert" data-studio-seg-error>
                                        <strong className="block font-semibold">{c.state.label}</strong>
                                        <span className="block leading-relaxed">{c.state.detail}</span>
                                    </div>
                                ) : null}
                                {c.state.tone === "blocked" && c.state.detail ? (
                                    <div className="mt-3 rounded border border-amber-500/40 bg-amber-500/5 px-2 py-1.5 text-[11px] text-amber-600 dark:text-amber-300" role="status" data-studio-seg-wait>
                                        <strong className="block font-semibold">视频尚未提交</strong>
                                        <span className="block leading-relaxed">{c.state.detail}</span>
                                    </div>
                                ) : null}
                            </>
                    );
                    const historyBlock = (
                                    <div className="rounded-[8px] border border-border p-2" data-studio-segment-versions aria-busy={versionsLoading}>
                                        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1">
                                            <span className="text-xs font-semibold">{currentTake ? `当前版本 ${currentTake.version ? "V" + currentTake.version : "画布留存"}` : c.videoUrl ? "当前视频 · 版本未核实" : "暂无当前视频"} · {versionsLoading ? "读取中" : `共 ${segmentVersions.length} 版`}</span>
                                            {historyOpen ? <button type="button" aria-label="刷新版本列表" onClick={() => setVersionReload((n) => n + 1)} className="flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground" data-studio-versions-refresh>
                                                <RefreshCw className="size-3" /> 刷新
                                            </button> : null}
                                        </div>
                                        <div className="mb-2 flex flex-wrap gap-2">
                                            <button type="button" aria-expanded={historyOpen} data-studio-history-toggle onClick={() => { setHistoryOpen(v => !v); setPreviewVersion(null); setCompareTake(false); setPromptFocusMode(false); if (historyOpen) setEditorRatio(65); }} className="rounded-md border border-border px-2.5 py-1.5 text-xs">{t(historyOpen ? "studioLayout.immersiveEditor.returnCurrent" : "studioLayout.immersiveEditor.history")}</button>
                                            {!historyOpen && currentTake && segmentVersions.some(v => v.id !== currentTake.id) && <button type="button" data-studio-history-compare onClick={() => { const other = segmentVersions.find(v => v.id !== currentTake.id); if (!other) return; setHistoryOpen(true); setPreviewLegacy(false); setPreviewTakeOwner(takeOwner); setPreviewVersion(other); setCompareTake(true); setEditorRatio(35); }} className="rounded-md border border-border px-2.5 py-1.5 text-xs">{t("studioLayout.immersiveEditor.compare")}</button>}
                                        </div>
                                        {reprocessPreview?.reprocessable ? (
                                            <div className="mb-1.5 flex items-center gap-2 rounded border border-amber-500/40 bg-amber-500/5 px-2 py-1.5" data-studio-segment-reprocess>
                                                <Wrench className="size-3 shrink-0 text-amber-500" />
                                                <span className="min-w-0 flex-1 text-[10px] leading-relaxed text-amber-600 dark:text-amber-300">已生成视频但后处理未回写（{reprocessPreview.code || reprocessPreview.status || "可重跑"}）。重跑只用冻结参数核验并回写同一文件，不调模型、不扣费。</span>
                                                <button type="button" disabled={reprocessBusy === editingSegmentId} onClick={() => void handleReprocess()}
                                                    className="shrink-0 rounded bg-amber-500 px-2 py-0.5 text-[10px] font-medium text-white transition hover:opacity-90 disabled:opacity-50" data-studio-segment-reprocess-run>
                                                    {reprocessBusy === editingSegmentId ? "处理中…" : "重新处理视频"}
                                                </button>
                                            </div>
                                        ) : null}
                                        {reprocessResult ? (
                                            <div className="mb-1.5 flex items-center gap-2 rounded border border-border bg-muted/30 px-2 py-1 text-[10px]" data-studio-segment-reprocess-result>
                                                <CheckCircle2 className="size-3 shrink-0 text-emerald-500" />
                                                <span className="font-mono font-medium">{reprocessResult.code}</span>
                                                <span className="min-w-0 truncate text-muted-foreground" title={reprocessResult.message}>{reprocessResult.message}</span>
                                            </div>
                                        ) : null}
                                        {versionsError ? <p className="mb-1 text-[10px] text-rose-500" role="alert">{versionsError}</p> : null}
                                        {historyOpen && (versionsLoading ? (
                                            <p className="py-2 text-[11px] text-muted-foreground">读取生成历史…</p>
                                        ) : segmentVersions.length ? (
                                            <div className={cn("space-y-1 overflow-y-auto", versionsExpanded ? "max-h-[420px]" : "max-h-72")} data-studio-version-list>
                                                {(versionsExpanded ? segmentVersions : segmentVersions.slice(0, SEGMENT_VERSION_LIMIT)).map((v) => {
                                                    // 影策 take-list.tsx:83-84、114：预览态徽标只标真正被预览的那条。
                                                    // 本地真值=previewVersion（独立预览弹窗正展示的版本），不切换当前版本，徽标如实表示「此版本正在预览」，不伪造行内切换。
                                                    const previewing = activePreviewVersion?.id === v.id;
                                                    // 只在画布 Clip results[] 里留存的版本没有生成日志，如实标「画布留存」。
                                                    const metaNote = [v.canvasKept ? "画布留存" : "", v.current ? "当前" : "", v.previewOnlyReason].filter(Boolean).join(" · ");
                                                    return (
                                                        <div
                                                            key={v.id}
                                                            className={cn("flex flex-wrap items-center gap-2 rounded-[8px] border border-border/60 bg-muted/30 px-2 py-1", previewing && "border-sky-500/60 bg-sky-500/5", v.current && !previewing && "border-foreground/25 bg-foreground/[0.04]")}
                                                            data-studio-version={v.id}
                                                            data-studio-version-previewing={previewing ? "true" : undefined}
                                                        >
                                                        <span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold", v.current ? "bg-foreground/10 text-foreground" : "bg-muted text-muted-foreground")}>
                                                            {v.version ? `V${v.version}` : v.canvasKept ? "留存" : "—"}
                                                        </span>
                                                        {/* 影策 take-list 来源标签：pipeline/upload/canvas/restore，className 带 is-${source} */}
                                                        <span
                                                            className={cn("drama-take-source shrink-0 rounded-full px-1.5 py-0.5 text-[10px]", `is-${v.source}`,
                                                                v.source === "canvas" ? "bg-sky-500/15 text-sky-600 dark:text-sky-400"
                                                                    : v.source === "upload" ? "bg-violet-500/15 text-violet-600 dark:text-violet-400"
                                                                        : v.source === "restore" ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                                                                            : "bg-foreground/5 text-muted-foreground")}
                                                            data-studio-version-source={v.source}
                                                            title={`生成入口：${SOURCE_LABEL[v.source] ?? v.source}`}
                                                        >
                                                            {SOURCE_LABEL[v.source] ?? SOURCE_LABEL.pipeline}
                                                        </span>
                                                            <div className="min-w-0 flex-1">
                                                                {/* 影策 take-list takeMeta：模型名去渠道前缀（纯字符串）；完整原始 id 留在 title。
                                                                    视频时长是真值：成片 media_files.duration_ms 优先，缺失时回退 shots duration_frames/fps；
                                                                    generation_logs 顶层 durationMs 是生成耗时，绝不拿来当视频时长。 */}
                                                                <div className="truncate text-[11px]" title={`${v.startedAt ? new Date(v.startedAt).toLocaleString("zh-CN", { hour12: false }) : "未知时间"}${v.model ? ` · ${v.model}` : ""}${v.taskMode ? ` · ${v.taskMode}` : ""}`}>
                                                                    <time dateTime={v.startedAt}>{formatRelativeTime(v.startedAt)}</time> · {prettyModelName(v.model) || "未知模型"}{v.durationSec !== null ? ` · ${formatClipSec(v.durationSec).replace(/s$/, " 秒")}` : ""}
                                                                </div>
                                                                <div className="truncate text-[10px] text-muted-foreground" title={v.durationSource ? `时长取${v.durationSource === "media-file" ? "成片视频文件" : "分场镜头帧数折算"}` : undefined}>{metaNote}</div>
                                                            </div>
                                                        {/* 影策 take-list.tsx:114 预览态徽标：仅当该版本正在预览弹窗中展示时出现（真值 previewVersion）。 */}
                                                        {previewing ? (
                                                            <span className="shrink-0 rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-medium text-sky-600 dark:text-sky-400" data-studio-version-preview-badge>预览中</span>
                                                        ) : null}
                                                        {v.url ? (
                                                            <button type="button" aria-pressed={previewing} aria-label={`预览 V${v.version ?? ""}，不切换当前版本`} onMouseDown={e => e.preventDefault()} onClick={() => { takePreviewFocusGuard.current = true; setPreviewLegacy(false); setCompareTake(false); setPreviewTakeOwner(takeOwner); setPreviewVersion(v); requestAnimationFrame(() => document.querySelector("[data-studio-inline-history-preview]")?.scrollIntoView({block:"start"})); }} className="flex shrink-0 items-center gap-0.5 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted" data-studio-version-preview>
                                                                <Eye className="size-3" /> 预览
                                                            </button>
                                                        ) : null}
                                                        {!v.previewOnlyReason && v.storageKey && ((v.canvasKept || v.folderSha256) ? !v.current : v.version !== null) ? (
                                                            <Popconfirm
                                                                title={`把 V${v.version ?? "?"} 设为本段当前视频？`}
                                                                description={v.folderSha256 ? "切换正式选片，保留当前提示词和分镜；不会重新生成。" : v.canvasKept ? "此版本只留存了视频，提示词和分镜保持不变。" : "恢复此版本保存的提示词和分镜。旧记录可能不完整，不会重新生成或删除其他版本。"}
                                                                okText="设为当前"
                                                                cancelText="取消"
                                                                onConfirm={() => void handleSetCurrentVersion(v)}
                                                            >
                                                                <button type="button" disabled={editorReadOnly || Boolean(settingVersionId) || savingPrompt || promptDirty} title={promptDirty ? "请先保存提示词" : v.folderSha256 ? "仅切换正式选片，保留当前创作稿" : "切换视频并恢复该版本保存的提示词和分镜"} className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] text-foreground/80 transition hover:border-foreground/25 hover:bg-foreground/5 disabled:opacity-50" data-studio-version-set-current>
                                                                    {settingVersionId === v.id ? "设置中…" : v.current ? "恢复该版编辑" : "设为当前"}
                                                                </button>
                                                            </Popconfirm>
                                                        ) : null}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        ) : (
                                            <p className="py-2 text-[11px] text-muted-foreground">本段暂无可预览的视频版本</p>
                                        ))}
                                        {/* 影策 take-list.tsx:132：超出上限的版本用计数文案提示，不再全塞进滚动区。 */}
                                        {historyOpen && segmentVersions.length > SEGMENT_VERSION_LIMIT ? (
                                            <button type="button" onClick={() => setVersionsExpanded(v => !v)} className="mt-1 text-left text-[10px] text-muted-foreground underline-offset-2 transition hover:text-foreground hover:underline" data-studio-versions-more>{versionsExpanded ? "收起更早版本" : `另有 ${segmentVersions.length - SEGMENT_VERSION_LIMIT} 个更早版本`}</button>
                                        ) : null}
                                    </div>
                    );
                    const referenceBoardIntro = <p className="mb-2 text-xs text-muted-foreground">右侧显示当前实际参考图，可直接拖动调整；这里管理参考顺序、角色造型与音色。</p>;
                    const historyPreview = activePreviewVersion && !previewLegacy ? (
                        <div data-studio-inline-history-preview className="space-y-2">
                            {canCompareTake && <button type="button" aria-pressed={Boolean(comparingTake)} onClick={() => { if (!compareTake) setEditorRatio(35); setCompareTake(v => !v); }} className="rounded-md border border-border px-2 py-1.5 text-xs" data-studio-take-compare-toggle>{comparingTake ? "单独预览历史版" : "与当前选片对照"}</button>}
                            {comparingTake && currentTake ? <StudioTakeComparison key={JSON.stringify([versionOwner,currentTake.id,comparingTake.id])} selected={currentTake} historical={comparingTake} inputOutdated={c.videoInputOutdated} /> : activePreviewVersion.url ? <video key={activePreviewVersion.url} src={activePreviewVersion.url} controls playsInline preload="metadata" className="w-full rounded-lg bg-black" /> : null}
                            <button type="button" onClick={() => { setPreviewVersion(null); setCompareTake(false); }} className="rounded-md border border-border px-2 py-1.5 text-xs">返回版本列表</button>
                        </div>
                    ) : null;
                    return <SegmentEditorSplit ratio={promptFocusMode ? 85 : editorRatio} onRatioChange={ratio => { setPromptFocusMode(false); setEditorRatio(ratio); }}
                        onKeyDown={event => {
                            if (event.nativeEvent.isComposing || event.defaultPrevented) return;
                            if ((event.ctrlKey || event.metaKey) && (event.key.toLowerCase() === "s" || event.key === "Enter")) { event.preventDefault(); void handleSavePrompt(); }
                            else if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight") && !(event.target as HTMLElement).closest("input,textarea,select,[contenteditable=true]")) { event.preventDefault(); navigateEditor(event.key === "ArrowLeft" ? -1 : 1); }
                        }}
                        tabs={<div className="flex flex-wrap items-center gap-1" role="tablist" aria-label="段落编辑内容">{(["shots", "prompt", "references"] as const).map(tab => <button key={tab} type="button" role="tab" aria-selected={editorTab === tab} onClick={() => switchEditorTab(tab)} className="rounded-md px-3 py-2 text-sm font-medium text-muted-foreground aria-selected:bg-primary/10 aria-selected:text-primary" data-studio-editor-tab={tab}>{t("studioLayout.immersiveEditor." + tab)}</button>)}</div>}
                        main={<>
                            <div hidden={editorTab !== "shots"} data-studio-editor-shots>{shotsBlock}</div>
                            <div hidden={editorTab !== "prompt"} data-studio-editor-prompt>{promptBlock}</div>
                            <div hidden={editorTab !== "references"} data-studio-editor-references>{editorReadOnly ? refsBoard : <>{referenceBoardIntro}{referencePolicy}</>}</div>
                        </>}
                        side={<>
                            {!historyOpen || !historyPreview ? <div className="space-y-3">{videoBlock}</div> : null}
                            {historyOpen ? historyPreview : null}
                            {historyBlock}
                            {!historyOpen && <>{(!editorReadOnly || editorTab !== "references") && refsBoard}{generationSettings}<details className="rounded-md border border-border p-2"><summary className="cursor-pointer text-xs font-medium">高级参数与生成依据</summary>{receiptBlock}</details></>}
                        </>}
                    />;

                })() : null}
            </Modal>
            <StudioSubmissionDetail open={submissionDetailOpen} onClose={()=>{submissionDetailAbort.current?.abort();setSubmissionDetailOpen(false);submissionDetailFocusGuard.current=false;}} {...submissionDetail} onCopy={()=>void copySegmentPrompt(true)} />
            {/* 参考图管理统一入口：本项目资产 / 本集分集图 / 上传，三者都写入画布 H3 段真实 referenceBindings */}
            <Modal
                open={refManageOpen&&!editorReadOnly}
                onCancel={() => setRefManageOpen(false)}
                width={860}
                centered
                title={<span className="text-sm font-semibold">参考图管理 · 第 {(editIdx ?? 0) + 1} 段</span>}
                footer={
                    <div className="flex items-center justify-between">
                        <span className="text-[11px] text-muted-foreground">{replacement ? t("studioLayout.selectArchivedPicture") : `已添加 ${Object.keys(refManageSelected).length} 项 · 已在段内的不会重复加入`}</span>
                        <div className="flex gap-2">
                            <button type="button" onClick={() => setRefManageOpen(false)} className="h-8 rounded border border-border px-3 text-[11px] text-muted-foreground">取消</button>
                            <button type="button" disabled={refManageBusy || !Object.keys(refManageSelected).length} onClick={() => void handleReferenceManageApply()} className="h-8 rounded bg-primary px-3 text-[11px] font-medium text-primary-foreground disabled:opacity-50" data-studio-ref-manage-apply>{refManageBusy ? "写入中…" : replacement ? t("director.crud.replaceImage") : "加入本段参考"}</button>
                        </div>
                    </div>
                }
                data-studio-ref-manage-modal
            >
                <div className="space-y-3">
                    {replacement && refEditIssue && <div role="alert" className="space-y-1 text-xs text-rose-500"><p>{refEditIssue}</p>
                        {replacementCurrent && refTruth && <button type="button" className="flex items-center gap-2 underline" onClick={() => {
                            setReplacement({ id: replacement.id, truth: refTruth }); setRefEditIssue("");
                        }}>{replacementCurrent.url && <img className="size-8 object-contain" src={replacementCurrent.url} alt="" />}
                        {t("studioLayout.reviewLatestSlot", { name: replacementCurrent.name || replacementCurrent.label })}</button>}
                    </div>}
                    <div className="flex gap-1.5" data-studio-ref-manage-sources>
                        {([["project", "本项目资产"], ["episode", "本集分集图"], ["upload", "上传"]] as const).map(([key, label]) => (
                            <button key={key} type="button" aria-pressed={refManageSource === key} onClick={() => setRefManageSource(key)} className={cn("rounded border px-2.5 py-1 text-[11px] transition", refManageSource === key ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-muted")} data-studio-ref-manage-source={key}>{label}</button>
                        ))}
                    </div>
                    {/* 影策 AssetMenu（segment-references.tsx:470-491）：搜索框 + 分类分段 + 结果区。 */}
                    {refManageSource !== "upload" ? (
                        <>
                            <div className="relative">
                                <Search aria-hidden className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                                <input
                                    value={refManageQuery}
                                    onChange={(e) => setRefManageQuery(e.target.value)}
                                    placeholder={refManageSource === "project" ? "搜索人物、场景、道具或图片" : "搜索本集分集图"}
                                    aria-label="搜索参考资产"
                                    data-studio-ref-manage-search
                                    className="h-8 w-full rounded-md border border-border bg-background pl-7 pr-2 text-[11px] outline-none focus:border-primary"
                                />
                            </div>
                            <div className="flex flex-wrap gap-1" data-studio-ref-manage-kinds>
                                {((refManageSource === "project"
                                    ? ([["all", "全部"], ["character", "人物"], ["scene", "场景"], ["prop", "道具"], ["image", "图片"]] as const)
                                    : ([["all", "全部"], ["image", "分集图"]] as const)
                                ) as ReadonlyArray<readonly [keyof typeof refManageKindCounts, string]>).map(([kind, label]) => (
                                    <button key={kind} type="button" aria-pressed={refManageKind === kind} onClick={() => setRefManageKind(kind as typeof refManageKind)}
                                        className={cn("rounded border px-2 py-0.5 text-[11px] transition", refManageKind === kind ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-muted")}
                                        data-studio-ref-manage-kind={kind}>
                                        {label}
                                        <span className="ml-1 tabular-nums text-muted-foreground/70">{refManageKindCounts[kind]}</span>
                                    </button>
                                ))}
                            </div>
                        </>
                    ) : null}
                    {refManageSource === "upload" ? (
                        <div className="rounded-lg border border-dashed border-border p-6 text-center">
                            <input ref={refUploadRef} type="file" accept="image/*" hidden onChange={(e) => void handleManageUpload(e.target.files?.[0])} />
                            <FileUp className="mx-auto mb-2 size-6 text-muted-foreground" />
                            <button type="button" disabled={refManageBusy} onClick={() => refUploadRef.current?.click()} className="h-8 rounded bg-primary px-3 text-[11px] text-primary-foreground disabled:opacity-50">选择图片上传</button>
                            <p className="mt-2 text-[10px] text-muted-foreground">上传后自动加入本项目资产，可在「本项目资产」里查看与选择。</p>
                        </div>
                    ) : (
                        <div className="max-h-[380px] overflow-y-auto rounded-lg border border-border p-2" data-studio-ref-manage-grid>
                            {refManageLoading ? <p className="p-3 text-[11px] text-muted-foreground">读取本集画布图片…</p> : null}
                            {!refManageLoading && refManageVisibleItems.length === 0
                                ? <p className="p-3 text-[11px] text-muted-foreground">{refManageQuery.trim() || refManageKind !== "all" ? "没有匹配的资产，请更换关键词或分类。" : refManageSource === "project" ? "本项目资产里还没有可用图片，可切到「上传」添加。" : (ep?.canvasId ? "本集画布里没有可用图片。" : "本集尚未就绪画布，暂无分集图。")}</p>
                                : null}
                            <div className="grid grid-cols-4 gap-2">
                                {refManageVisibleItems.map(item => {
                                    const selected = Boolean(refManageSelected[item.key]);
                                    const kindLabel = REF_MANAGE_KIND_LABEL[item.kind || "image"] || "";
                                    return (
                                        <button key={item.key} type="button" aria-pressed={selected} title={`${item.label}${kindLabel ? `（${kindLabel}）` : ""}`} onClick={() => setRefManageSelected(prev => { const next = replacement ? {} as Record<string, ManageImageItem> : { ...prev }; if (prev[item.key]) delete next[item.key]; else next[item.key] = item; return next; })} className={cn("overflow-hidden rounded border text-left transition", selected ? "border-primary ring-2 ring-primary/30" : "border-border hover:border-foreground/40")} data-studio-ref-manage-item={item.key} data-studio-ref-manage-item-kind={item.kind || "image"}>
                                            <div className="relative aspect-[4/3] w-full bg-muted">
                                                {item.url ? <img src={item.url} alt="" className="h-full w-full object-cover" /> : null}
                                                {kindLabel ? <span className="absolute left-1 top-1 rounded bg-background/85 px-1 text-[9px] text-muted-foreground">{kindLabel}</span> : null}
                                            </div>
                                            <div className="truncate px-1.5 py-1 text-[10px]">{item.label}</div>
                                        </button>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                    {Object.keys(refManageSelected).length ? (
                        <div className="flex flex-wrap gap-1.5" data-studio-ref-manage-selected>
                            {Object.values(refManageSelected).map(item => (
                                <button key={item.key} type="button" onClick={() => setRefManageSelected(prev => { const next = { ...prev }; delete next[item.key]; return next; })} className="flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary" title="点击取消选择">{item.label} ×</button>
                            ))}
                        </div>
                    ) : null}
                </div>
            </Modal>
            {/* 段视频版本独立预览弹窗（真实 backendMediaUrl 视频流，不造假缩略图） */}
            <Modal
                open={Boolean(activePreviewVersion && previewLegacy)}
                afterOpenChange={open => { if (!open) takePreviewFocusGuard.current = false; }}
                destroyOnHidden
                onCancel={() => setPreviewVersion(null)}
                footer={<button type="button" onClick={() => setPreviewVersion(null)} className="h-8 rounded-md bg-primary px-3 text-xs text-primary-foreground">关闭</button>}
                title={previewLegacy ? `改编前 Clip · ${activePreviewVersion?.version ? `V${activePreviewVersion.version}` : "历史版本"} 预览` : activePreviewVersion?.version ? `第 ${editIdx !== null ? editIdx + 1 : ""} 段 · V${activePreviewVersion.version} 预览` : "视频版本预览"}
                width={comparingTake && currentTake && comparingTake.id !== currentTake.id ? 1040 : 800}
                centered
                data-studio-version-preview-modal
            >
                {previewLegacy && <>
                {canCompareTake && <button type="button" aria-pressed={Boolean(comparingTake)} onClick={() => setCompareTake(v => !v)} className="mb-3 rounded-md border border-border px-3 py-1.5 text-xs font-medium hover:bg-muted" data-studio-take-compare-toggle>{comparingTake ? "单独预览历史版" : "与当前选片对照"}</button>}
                {comparingTake && currentTake && comparingTake.id !== currentTake.id ? (
                    <StudioTakeComparison key={JSON.stringify([versionOwner,currentTake.id,comparingTake.id])} selected={currentTake} historical={comparingTake} inputOutdated={Boolean(editingCard?.videoInputOutdated)} />
                ) : activePreviewVersion?.url ? (
                    <video key={activePreviewVersion.url} src={activePreviewVersion.url} controls playsInline preload="metadata" className="w-full rounded-lg bg-black" />
                ) : null}
                {activePreviewVersion && !comparingTake ? (
                    <p className="mt-2 text-[11px] text-muted-foreground" title={activePreviewVersion.taskMode ? `生成模式：${activePreviewVersion.taskMode}` : undefined}>{prettyModelName(activePreviewVersion.model) || "未知模型"} · {activePreviewVersion.startedAt ? new Date(activePreviewVersion.startedAt).toLocaleString("zh-CN", { hour12: false }) : ""}</p>
                ) : null}
                </>}
            </Modal>
            {/* 参考卡「查看大图」：点右上角放大镜打开，原图按视口缩放，不跳转、不改数据。 */}
            <Modal open={Boolean(refPreviewImage)} destroyOnHidden onCancel={() => setRefPreviewImage(null)} centered width="min(90vw, 1100px)" footer={null}
                title={refPreviewImage?.caption || "参考图"} data-studio-ref-card-preview-modal>
                {refPreviewImage?.url ? (
                    <div className="grid min-h-[240px] place-items-center">
                        <img src={refPreviewImage.url} alt={refPreviewImage.caption || "参考图"} className="max-h-[75vh] w-full object-contain" />
                    </div>
                ) : null}
            </Modal>
        </div>
    );
}

/** 段时长：对齐影策小数秒格式（11.8s），非 m:ss。 */
function fmtDur(sec: number): string {
    const s = Math.max(0, Number(sec) || 0);
    return `${s.toFixed(1)}s`;
}

/** 更新时间码时复用整张表；切镜与打字也只需刷新高亮或批注实际变化的行。 */
const FinalShotRow = memo(function FinalShotRow({
    shot, i, active, playable, note, noteDisabled, previewRowRefs, seekPreviewShot, updateNote, onNoteKeyDown,
}: {
    shot: FinalPreviewShot; i: number; active: boolean; playable: boolean; note: string; noteDisabled?: boolean;
    previewRowRefs: React.RefObject<Array<HTMLDivElement | null>>;
    seekPreviewShot: (shot: FinalPreviewShot) => void;
    updateNote: (shotKey: string, text: string) => void;
    onNoteKeyDown: (e: ReactKeyboardEvent<HTMLInputElement>, i: number) => void;
}) {
    const { t } = useTranslation();
    return (
        <div role={playable ? "button" : undefined} tabIndex={playable ? 0 : undefined}
            ref={(el) => { previewRowRefs.current[i] = el; }}
            onClick={playable ? (e) => { seekPreviewShot(shot); e.currentTarget.querySelector<HTMLInputElement>("input[data-studio-shot-note]")?.focus({ preventScroll: true }); } : undefined}
            onKeyDown={(e) => { if (playable && e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); seekPreviewShot(shot); } }}
            title={playable ? t("studioLayout.finalSeekShot", { shot: shot.no }) : t("studioLayout.finalMissingVideo")}
            data-studio-preview-row
            data-playable={playable}
            data-active={active ? "true" : "false"}
            className={cn("grid w-full grid-cols-[38px_50px_52px_64px_70px_minmax(0,1fr)_minmax(0,1.2fr)_180px] items-center gap-2 border-l-2 px-2 py-1.5 text-left text-[11px] transition-colors",
                playable && "cursor-pointer hover:bg-muted/50",
                active ? "border-l-primary bg-primary/15 text-foreground" : "border-l-transparent text-muted-foreground")}>
            <span className="font-medium tabular-nums">{shot.no}</span>
            <span className="tabular-nums">{fmtDur(shot.sec)}</span>
            <span className="truncate" title={shot.framing}>{shot.framing ? framingLabel(shot.framing) : "—"}</span>
            <span className="truncate" title={shot.movement}>{shot.movement || "—"}</span>
            <span className="h-10 w-[70px] overflow-hidden rounded bg-black/60" data-studio-thumb-index={i}>
                {shot.clipKey ? (
                    <FinalShotPoster key={`${shot.clipKey}:${shot.clipStart}`} clipKey={shot.clipKey}
                        localStart={shot.clipStart} seconds={shot.clipEnd-shot.clipStart} />
                ) : (
                    <span className="flex size-full items-center justify-center px-0.5 text-center text-[9px] text-white/70">{playable ? "无画面" : t("studioLayout.finalMissingVideo")}</span>
                )}
            </span>
            <span className="min-w-0" data-studio-preview-action>
                <span className="line-clamp-2" title={shot.action}>{shot.action || "—"}</span>
                {shot.dialogue ? <span className="mt-0.5 block truncate text-[10px] text-primary" title={shot.dialogue}>{shot.speaker ? `${shot.speaker}：` : ""}{shot.dialogue}</span> : null}
            </span>
            <span className="min-w-0 line-clamp-2" title={shot.imagePrompt} data-studio-preview-opening>{shot.imagePrompt || "—"}</span>
            <span className="min-w-0" onClick={(e) => e.stopPropagation()}>
                <input
                    value={note}
                    onChange={(e) => updateNote(shot.key, e.target.value)}
                    onKeyDown={(e) => onNoteKeyDown(e, i)}
                    placeholder="填写修改意见…"
                    disabled={noteDisabled}
                    title={noteDisabled ? "旧版整集仅供回看；切到当前分段后再填写修改意见" : "空格播放/暂停，↑↓切换镜头，←→快退/快进3秒；失焦自动保存，点「提交给导演」汇总交回导演"}
                    className="w-full rounded border border-border bg-background/70 px-1.5 py-0.5 text-[11px] text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-primary disabled:cursor-not-allowed disabled:opacity-50"
                    data-studio-shot-note={shot.no}
                />
            </span>
        </div>
    );
});

function FinalPanel({ ep, production, clipMedia, onCompose, onExportJianying, onLocateSegment, composing, dramaId, onChanged }: {
    ep: StudioEpisode; production: EpisodeProduction | undefined; clipMedia: StudioClipMedia[];
    onCompose: (clips: StudioClipMedia[]) => void; onExportJianying: () => void; onLocateSegment?: (segmentId: string) => void; composing?: boolean;
    dramaId?: string | null; onChanged?: () => void;
    // 本集失败横幅已移到 index 集标题行中间空位行内渲染，FinalPanel 不再接收/渲染 failure，避免同页双条。
}) {
    const { t } = useTranslation();
    const queryClient=useQueryClient();
    const source = useMemo(() => sourceOf(production), [production]);
    const segments = useMemo(() => rows(source.segments), [source]);
    const finalResource = (((production?.draft as Record<string, any> | undefined)?.director as Record<string, any> | undefined)?.workflow as Record<string, any> | undefined)?.finalResource as { storageKey?: string; at?: string; stale?: boolean } | undefined;
    const hasArchivedFinal = Boolean(finalResource?.storageKey);
    const aspectLabel = String((production?.draft as Record<string, any> | undefined)?.settings?.videoAspectRatio || "16:9");
    const aspect = finalAspectOf(aspectLabel);
    const clipGroups = production?.draft?.clipGroups;
    const slots = useMemo(() => finalClipSlots(source, clipMedia, clipGroups), [source, clipMedia, clipGroups]);
    const clips = useMemo(() => slots.filter((clip): clip is StudioClipMedia => Boolean(clip)), [slots]);
    const [selectedSegmentId, setSelectedSegmentId] = useState("");
    const [previewCurrentSegments, setPreviewCurrentSegments] = useState(true);
    const [qualityMedia,setQualityMedia]=useState<QualityCue|null>(null);
    const [cutpointSelection, setCutpointSelection] = useState<CutpointSelection | null>(null);
    const segmentId = useCallback((i: number) => str(segments[i]?.id || slots[i]?.id), [segments, slots]);
    const pickedClip = slots.findIndex((clip, i) => playablePreviewClip(clip) && segmentId(i) === selectedSegmentId);
    const activeClip = pickedClip >= 0 ? pickedClip : slots.findIndex(playablePreviewClip);
    const clipPreview = slots[activeClip];
    // 成片清单对账与输入新鲜度独立，不自动触发任何生成或合成。
    const finalStale = useMemo(() => deriveFinalStale(production, clips), [production, clips]);
    const finalInputSummary = useMemo(() => episodeFinalInputSummary(finalResource, slots.map((clip, index) => ({
        targetId: str(segments[index]?.id), nodeId: clip?.nodeId, segmentId: clip?.id,
        storageKey: clip?.selectedStorageKey === clip?.storageKey ? clip?.storageKey : undefined,
        generationLogId: clip?.generationLogId, provenance:clip?.provenance, takeVersion: clip?.takeVersion, takeSha256: clip?.takeSha256, inputOutdated: clip?.inputOutdated, duration: clip?.duration, actualDuration: clip?.videoDurationSec,
    }))), [finalResource, slots, segments]);
    const finalUsesOldInput = !finalStale && finalInputSummary.assembly === "selection_matched" && finalInputSummary.outdated > 0;
    // Keep the saved full cut playable after its inputs go stale. Segment review is a separate,
    // explicit mode because comments must stay attached to the currently selected segment video.
    const previewFinal = hasArchivedFinal && !previewCurrentSegments;
    const previewFinalIsStale = previewFinal && finalStale;
    const videoRef = useRef<HTMLVideoElement>(null);
    // 视频播放器的进度按片源隔离；跨段 seek 只在目标片源 metadata 到齐之后执行。
    const [previewPosition, setPreviewPosition] = useState({ key: "", time: 0, duration: 0 });
    const pendingSeekRef = useRef<{ key: string; seconds: number; duration: number; resume: boolean; playback?: PreviewPlayback } | null>(null);
    const [resumeNeededKey,setResumeNeededKey] = useState("");
    const [followActiveShot, setFollowActiveShot] = useState(true);
    const previewListRef = useRef<HTMLDivElement>(null);
    const previewRowRefs = useRef<Array<HTMLDivElement | null>>([]);
    // 逐镜修改意见：真值在 workflow.finalReviewNotes，不写 source.shots（sourceHash 变化会把成片误标过期）。
    const cutpointReviews = production?.draft?.director?.workflow.finalCutpointReviews;
    const saveCutpointReview = async (review: CutpointReview) => {
        await commitProductionOps(ep.id, [{ type: "set_final_cutpoint_review", ...review }]);
        void queryClient.invalidateQueries({queryKey:["studio-quality-visual",ep.id]});
        // The action has committed even if the follow-up read is temporarily unavailable.
        try { await onChanged?.(); } catch { /* regular production polling also refreshes the record */ }
    };
    const savedNoteEntries = useMemo(() => parseReviewNotes(
        (((production?.draft as Record<string, any> | undefined)?.director as Record<string, any> | undefined)?.workflow as Record<string, any> | undefined)?.[FINAL_REVIEW_NOTES_KEY],
    ), [production]);
    // 批注的全镜身份独立于当前片源和播放器实测时长。
    const plannedTimeline = useMemo(() => finalPreviewTimeline(source, clipMedia, { clipGroups }), [source, clipMedia, clipGroups]);
    const totalSec = plannedTimeline.segments.reduce((sum,span)=>sum+span.plannedDuration,0);
    const noteShots = plannedTimeline.shots;
    const cutpointShots = useMemo(() => {
        const result: Array<{ first: number; last: number } | undefined> = [];
        for (const shot of noteShots) {
            const edge = result[shot.segmentIndex];
            if (edge) edge.last = shot.no;
            else result[shot.segmentIndex] = { first: shot.no, last: shot.no };
        }
        return result;
    }, [noteShots]);
    const openCutpoint = useCallback((index: number) => {
        const left = str(segments[index]?.id), right = str(segments[index + 1]?.id);
        if (!left || !right) return;
        videoRef.current?.pause();
        if (pendingSeekRef.current) pendingSeekRef.current.resume = false;
        setCutpointSelection([left, right]);
    }, [segments]);
    // 段视频重新生成后，针对旧视频写的意见自动失效：不回填、不提交，并从 workflow 里清掉。
    const { active: activeSavedNotes, staleIds: staleNoteIds } = useMemo(
        () => activeReviewNotes(savedNoteEntries, noteShots),
        [savedNoteEntries, noteShots],
    );
    const noteVideoKeyByShot = useMemo(() => new Map(noteShots.map((shot) => [shot.key, shot.videoKey])), [noteShots]);
    const [noteDraft, setNoteDraft] = useState<Record<string, string>>({});
    const noteDraftRef = useRef<Record<string, string>>({});
    // 每条输入中的意见是对着哪一版段视频写的（镜 key → videoKey）；视频换版后据此清空。
    const noteVideoKeyRef = useRef<Record<string, string>>({});
    // 提交给导演的意见 key：导演落稿消费（workflow 里消失）后据此清空输入框，防止旧草稿被再次写回。
    const sentNoteKeysRef = useRef<Set<string>>(new Set());
    const [noteFeedback, setNoteFeedback] = useState("");
    const [submittingNotes, setSubmittingNotes] = useState(false);
    // 只在制作稿首次到达时回填一次；后续 refetch 不再覆盖用户正在输入的意见，避免清空/编辑被旧值冲掉。
    const notesHydratedRef = useRef(false);
    useEffect(() => {
        if (notesHydratedRef.current || !production) return;
        notesHydratedRef.current = true;
        const texts: Record<string, string> = {};
        const videoKeys: Record<string, string> = {};
        for (const [shotId, entry] of Object.entries(activeSavedNotes)) {
            texts[shotId] = entry.text;
            videoKeys[shotId] = entry.videoKey;
        }
        noteDraftRef.current = texts;
        noteVideoKeyRef.current = videoKeys;
        setNoteDraft(texts);
    }, [production, activeSavedNotes]);
    // 导演成功改镜后消费掉的意见：本地若仍是当初提交的那段文字就清掉输入框；用户改写过则不动。
    useEffect(() => {
        if (!production || !sentNoteKeysRef.current.size) return;
        const drop: string[] = [];
        for (const shotId of sentNoteKeysRef.current) {
            if (!(shotId in activeSavedNotes) && String(noteDraftRef.current[shotId] || "").trim()) drop.push(shotId);
        }
        if (!drop.length) return;
        for (const shotId of drop) { delete noteDraftRef.current[shotId]; delete noteVideoKeyRef.current[shotId]; }
        sentNoteKeysRef.current = new Set();
        setNoteDraft({ ...noteDraftRef.current });
    }, [production, activeSavedNotes]);
    // 清空旧意见只做一次：同一次 revision + 同一批过期意见不重复提交。
    const notePurgeRef = useRef("");
    // 跟随滚动用 rAF 连续逼近目标位置，不在 timeupdate 里一跳一跳地改 scrollTop。
    const previewScrollTargetRef = useRef<number | null>(null);
    const previewDrivenScrollTopRef = useRef<number | null>(null);
    const previewScrollRafRef = useRef<number | null>(null);
    const readiness = useMemo(() => {
        const blockers: Array<{ index: number; id: string; reason: "unverified" | "outdated" | "archive_missing" | "missing" }> = [];
        const counts = { ready: 0, unverified: 0, outdated: 0, missing: 0 };
        segments.forEach((segment, index) => {
            const clip = slots[index];
            if (clip?.outputState === "current") {
                counts.ready++;
                return;
            }
            const reason = clip?.outputState === "outdated" ? "outdated"
                : clip && (!clip.outputState || clip.outputState === "unverified") ? "unverified"
                : clip?.outputState === "archive_missing" ? "archive_missing" : "missing";
            counts[reason === "archive_missing" ? "missing" : reason]++;
            blockers.push({ index, id: str(segment.id), reason });
        });
        return { ...counts, blockers };
    }, [segments, slots]);
    // 合成门槛（用户裁定 2026-12-24）：每段都有选定的成片视频即允许合成；
    // 未核实/已过期只是输入漂移提示，列在下方供参考，不再禁掉按钮。
    // 「有视频」= 该段有选定 clip 且归档不缺失。
    const hasVideoEverywhere = segments.length > 0 && segments.every((_, i) => {
        const clip = slots[i];
        return Boolean(clip) && clip?.outputState !== "archive_missing" && clip?.outputState !== "none";
    });
    const allCurrent = readiness.ready === segments.length;
    const provenanceIssues = slots.flatMap((clip,index) => clip?.provenance && !clip.provenance.eligible
        ? [{index,reason:clip.provenance.reason,state:clip.provenance.state}] : []);
    const inheritedCount = slots.filter(clip => clip?.provenance?.state === "inherited_verified").length;
    const composeReady = hasVideoEverywhere && !provenanceIssues.length;
    // 片源 key 包含归属段，避免两段复用同一媒体时发生交叉 seek。
    const clipPlayerKey = useCallback((index: number, clip: StudioClipMedia, sha?:string) => `clip:${segmentId(index)}:${clip.id}:${clip.storageKey}:${clip.generationLogId||""}:${clip.reviewOutputSha256||clip.takeSha256||""}:${sha?"review:"+sha:"preview"}`, [segmentId]);
    const qualityMediaSha=qualityMedia&&clipPreview&&qualityMedia.targetId===segmentId(activeClip)&&qualityMedia.storageKey===clipPreview.storageKey
        &&(qualityMedia.generationLogId||"")===(clipPreview.generationLogId||"")
        &&(!clipPreview.reviewOutputSha256||clipPreview.reviewOutputSha256===qualityMedia.sha256)&&(!clipPreview.takeSha256||clipPreview.takeSha256===qualityMedia.sha256)?qualityMedia.sha256:undefined;
    const playerKey = previewFinal ? `final:${finalResource!.storageKey}` : clipPreview ? clipPlayerKey(activeClip, clipPreview,qualityMediaSha) : "";
    const previewDigest=qualityMediaSha;
    // 文件工程的选片由文件夹媒体路由提供，数据库归档地址仅在有 storageKey 时用。
    const clipPreviewSrc = clipPreview
        ? clipPreview.folderVideoUrl || (backendMediaUrl(clipPreview.storageKey) + (previewDigest ? `&reviewSha256=${previewDigest}` : ""))
        : "";
    const nextPlayableClip = !previewFinal && clipPreview
        ? nextPlayablePreviewIndex(slots, activeClip, playablePreviewClip) : -1;
    const nextClip = nextPlayableClip >= 0 ? slots[nextPlayableClip] : undefined;
    const nextClipPreviewSrc = nextClip?.folderVideoUrl || (nextClip?.storageKey ? backendMediaUrl(nextClip.storageKey) : "");
    const clipPreviewPoster = clipPreview && !clipPreview.folderVideoUrl
        ? backendVideoPosterUrl(clipPreview.storageKey) + (previewDigest ? `&reviewSha256=${previewDigest}` : "")
        : undefined;
    const { time: previewTime, duration: previewDuration } = previewPosition.key === playerKey ? previewPosition : { time: 0, duration: 0 };
    const [playerState, setPlayerState] = useState<{ key: string; buffering: boolean; error: string }>({ key: "", buffering: false, error: "" });
    const desiredPreviewSrc = previewFinal ? backendMediaUrl(finalResource!.storageKey!) : clipPreviewSrc;
    const { deck: previewDeck, activate: activatePreviewSource, prewarm: prewarmNextPreview } = usePreviewVideoDeck(desiredPreviewSrc);
    const inactivePreviewDeck = previewDeck.active === "a" ? "b" : "a";
    const warmupSrc = !previewFinal && nextClipPreviewSrc && previewDeck[inactivePreviewDeck] === nextClipPreviewSrc ? nextClipPreviewSrc : "";
    const playerView = playerState.key === playerKey ? playerState : { key: playerKey, buffering: false, error: "" };
    const setBuffering = (buffering: boolean) => setPlayerState({ key: playerKey, buffering, error: "" });
    const playerEvents = {
        onLoadStart: (event: SyntheticEvent<HTMLVideoElement>) => { if(videoRef.current===event.currentTarget)setBuffering(true); },
        onWaiting: (event: SyntheticEvent<HTMLVideoElement>) => { if(videoRef.current===event.currentTarget)setBuffering(true); },
        onPlaying: (event: SyntheticEvent<HTMLVideoElement>) => { if(videoRef.current!==event.currentTarget)return;setBuffering(false);setResumeNeededKey("");prewarmNextPreview(!previewFinal&&nextClipPreviewSrc&&nextClipPreviewSrc!==clipPreviewSrc?nextClipPreviewSrc:""); },
        onCanPlay: (event: SyntheticEvent<HTMLVideoElement>) => { if(videoRef.current===event.currentTarget)setBuffering(false); },
        onError: (event: SyntheticEvent<HTMLVideoElement>) => { if(videoRef.current===event.currentTarget)setPlayerState({ key: playerKey, buffering: false, error: "视频加载失败，请检查网络或稍后重试" }); },
    };
    const syncPreviewTime = useCallback((video: HTMLVideoElement, key: string) => {
        if (videoRef.current !== video) return;
        const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
        const seek = pendingSeekRef.current;
        if (seek?.key === key) {
            if (!previewSourceReady(video)) return;
            pendingSeekRef.current = null;
            const start = duration && seek.duration ? seek.seconds * duration / seek.duration : seek.seconds;
            try { video.currentTime = Math.min(duration || Infinity, Math.max(0, start + 0.001)); } catch { /* 媒体不支持跳转 */ }
            if (seek.playback) restorePreviewPlayback(video,seek.playback);
            if (seek.resume) void resumePreviewPlayback(video,() => {if(videoRef.current===video&&video.paused)setResumeNeededKey(key);});
        }
        const time = Number.isFinite(video.currentTime) ? video.currentTime : 0;
        setPreviewPosition(previous => previous.key === key && previous.time === time && previous.duration === duration ? previous : { key, time, duration });
    }, []);
    useLayoutEffect(() => {
        const video=videoRef.current;
        if(video && previewDeck[previewDeck.active]===desiredPreviewSrc && previewSourceReady(video))syncPreviewTime(video,playerKey);
    },[playerKey,syncPreviewTime,previewDeck.active,previewDeck[previewDeck.active],desiredPreviewSrc]);
    const onPreviewTime = (e: SyntheticEvent<HTMLVideoElement>) => { if(previewDeck[previewDeck.active]===desiredPreviewSrc && previewSourceReady(e.currentTarget))syncPreviewTime(e.currentTarget, playerKey); };
    const previewVideoEvents = {
        onLoadedMetadata: onPreviewTime,
        onLoadedData: onPreviewTime,
        onDurationChange: onPreviewTime,
        onTimeUpdate: onPreviewTime,
        onSeeked: onPreviewTime,
    };
    // 未合成也保留全部行；仅成片按成片实测时长做全局缩放，局部播放器使用段内坐标。
    const finalDuration = previewFinal && !previewFinalIsStale ? previewDuration : 0;
    const previewTimeline = useMemo(() => finalDuration > 0
        ? finalPreviewTimeline(source, clipMedia, { clipGroups, videoDuration: finalDuration })
        : plannedTimeline, [source, clipMedia, clipGroups, finalDuration, plannedTimeline]);
    const activeShotIndex = playerKey && !previewFinalIsStale ? activePreviewShotIndex(previewTimeline.shots, previewTime,
        previewFinal ? undefined : { segmentIndex: activeClip, duration: previewDuration }) : -1;
    const activeShot = previewTimeline.shots[activeShotIndex];
    const activeWindow = activeShot && previewShotWindow(activeShot, previewFinal ? undefined : previewDuration);
    const activeShotProgress = activeWindow && activeWindow.end > activeWindow.start
        ? Math.min(1, Math.max(0, (previewTime - activeWindow.start) / (activeWindow.end - activeWindow.start))) : 0;
    const currentClip = previewFinal ? (activeShot ? slots[activeShot.segmentIndex] : undefined) : clipPreview;
    const dialogueIndex = previewFinal ? (activeShot?.segmentIndex ?? -1) : activeClip;
    const dialogueTarget = str(segments[dialogueIndex]?.id);
    const auditClips = useMemo(() => segments.flatMap((seg, index) => {
        const targetId = str(seg.id);
        const clip = clips.find(item => (item.targetId || item.id) === targetId);
        if (!clip || clip.selectedStorageKey !== clip.storageKey || !clip.storageKey) return [];
        return [{ targetId, storageKey: clip.storageKey, generationLogId: clip.generationLogId, label: `第 ${index + 1} 段` }];
    }), [segments, clips]);
    // 已删除镜头的残留批注不能让按钮亮起来。
    const hasReviewNotes = useMemo(
        () => !previewFinalIsStale && previewTimeline.shots.some((shot) => Boolean((noteDraft[shot.key] || "").trim())),
        [previewFinalIsStale, previewTimeline.shots, noteDraft],
    );
    const adjacentShotIndex = useCallback((from: number, delta: -1 | 1) => {
        if (previewFinalIsStale) return -1;
        for (let i = from + delta; i >= 0 && i < previewTimeline.shots.length; i += delta) {
            if (previewFinal || previewTimeline.shots[i].clipKey) return i;
        }
        return -1;
    }, [previewFinal, previewFinalIsStale, previewTimeline.shots]);
    const previousShotIndex = adjacentShotIndex(activeShotIndex, -1);
    const nextShotIndex = adjacentShotIndex(activeShotIndex, 1);
    const updateNote = useCallback((shotKey: string, text: string) => {
        const next = { ...noteDraftRef.current, [shotKey]: text };
        noteDraftRef.current = next;
        // 记住这条意见是对着哪一版段视频写的：段视频重新生成后，它就该被清掉。
        noteVideoKeyRef.current = { ...noteVideoKeyRef.current, [shotKey]: noteVideoKeyByShot.get(shotKey) || "" };
        setNoteDraft(next);
        setNoteFeedback("");
    }, [noteVideoKeyByShot]);
    const commitNotes = async () => {
        // 按全集镜头汇总：单段预览时也只写回改动过的那部分，不能把别的段意见从 workflow 里抹掉。
        const notes = collectReviewNotes(noteShots, noteDraftRef.current, new Date().toISOString(), noteVideoKeyRef.current);
        await commitProductionOps(ep.id, [{
            type: "set_director_workflow",
            patch: { [FINAL_REVIEW_NOTES_KEY]: notes },
        } as never]);
        // 保存成功后才与后端对齐：清空意见也能落库，不被随后的 production refetch 冲回旧值。
        const nextSaved: Record<string, string> = {};
        const nextKeys: Record<string, string> = {};
        for (const note of notes) { nextSaved[note.shotId] = note.text; nextKeys[note.shotId] = note.videoKey || ""; }
        noteDraftRef.current = nextSaved;
        noteVideoKeyRef.current = nextKeys;
        setNoteDraft(nextSaved);
        await onChanged?.();
        return notes;
    };
    // 段视频重新生成后：对应镜的旧意见立即失效（本地清空 + 写回 workflow），不再当成本次要改的内容。
    useEffect(() => {
        if (!production || !staleNoteIds.length) return;
        const revision = Number((production as { revision?: number }).revision) || 0;
        const signature = `${revision}|${staleNoteIds.join(",")}`;
        if (notePurgeRef.current === signature) return;
        notePurgeRef.current = signature;
        const stale = new Set(staleNoteIds);
        const nextDraft = { ...noteDraftRef.current };
        const nextKeys = { ...noteVideoKeyRef.current };
        for (const shotId of stale) { delete nextDraft[shotId]; delete nextKeys[shotId]; }
        noteDraftRef.current = nextDraft;
        noteVideoKeyRef.current = nextKeys;
        setNoteDraft(nextDraft);
        const segmentNos = [...new Set(noteShots.filter((shot) => stale.has(shot.key)).map((shot) => shot.segmentIndex + 1))]
            .sort((a, b) => a - b);
        setNoteFeedback(`第 ${segmentNos.join("、")} 段视频已重新生成，已清空 ${staleNoteIds.length} 条旧意见`);
        // 落库：只留仍然对得上当前视频的意见；未改动的条目保留原写入时间。
        const keep = collectReviewNotes(noteShots, nextDraft, new Date().toISOString(), nextKeys).map((note) => {
            const saved = activeSavedNotes[note.shotId];
            return saved && saved.text === note.text && saved.at ? { ...note, at: saved.at } : note;
        });
        void commitProductionOps(ep.id, [{
            type: "set_director_workflow",
            patch: { [FINAL_REVIEW_NOTES_KEY]: keep },
        } as never])
            .then(() => onChanged?.())
            .catch((error) => setNoteFeedback(`旧意见已清空，但写回失败：${error instanceof Error ? error.message : String(error)}`));
    }, [production, staleNoteIds, noteShots, activeSavedNotes, ep.id, onChanged]);
    const saveNoteOnBlur = () => {
        void commitNotes()
            .then(() => setNoteFeedback("修改意见已保存"))
            .catch((error) => setNoteFeedback(`保存失败：${error instanceof Error ? error.message : String(error)}`));
    };
    const submitNotesToDirector = async () => {
        if (submittingNotes) return;
        const notes = collectReviewNotes(noteShots, noteDraftRef.current, new Date().toISOString(), noteVideoKeyRef.current);
        if (!notes.length) { setNoteFeedback("还没有填写修改意见"); return; }
        const targetDramaId = String(dramaId || "").trim();
        if (!targetDramaId) { setNoteFeedback("未识别当前剧目，无法提交给导演"); return; }
        setSubmittingNotes(true);
        setNoteFeedback("");
        try {
            await commitNotes();
            sentNoteKeysRef.current = new Set(notes.map(note => note.shotId));
            const result = launchPlanningDirector(planningPrompt("script", {
                dramaId: targetDramaId,
                name: String(ep.title || ep.no || targetDramaId),
                focus: formatReviewFocus(notes),
            }));
            setNoteFeedback(result === "ok"
                ? `已提交 ${notes.length} 条意见给导演`
                : result === "busy" ? "导演正在忙，请稍后再提交" : "导演未连接，请先在右侧面板连接 Agent");
        } catch (error) {
            setNoteFeedback(`保存意见失败：${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setSubmittingNotes(false);
        }
    };
    // Preview only archived media; the next playable segment may be beyond a missing one.
    const nextPlayableShot = nextPlayableClip >= 0
        ? previewTimeline.shots.find(shot => shot.segmentIndex === nextPlayableClip && Boolean(shot.clipKey)) : undefined;
    const seekPreviewShot = useCallback((shot: FinalPreviewShot, playNext = false) => {
        const targetClip = slots[shot.segmentIndex];
        // Clicking a current shot explicitly leaves the historical full cut. Never seek
        // or review a new shot against a stale assembled file.
        const seekInFinal = previewFinal && !previewFinalIsStale;
        if (!seekInFinal && (!shot.clipKey || !targetClip)) return;
        const key = seekInFinal ? playerKey : clipPlayerKey(shot.segmentIndex, targetClip!,shot.segmentIndex===activeClip?qualityMediaSha:undefined);
        if (!key) return;
        const samePlayer = key === playerKey;
        const resume = !samePlayer && (playNext || (videoRef.current && !videoRef.current.paused) || pendingSeekRef.current?.resume === true);
        if(!samePlayer){setResumeNeededKey("");setQualityMedia(null);}
        pendingSeekRef.current = {
            key, resume: Boolean(resume), seconds: seekInFinal ? shot.start : shot.clipStart,
            duration: seekInFinal ? previewTimeline.totalSec : shot.clipDuration,
            playback: !samePlayer && videoRef.current ? readPreviewPlayback(videoRef.current) : undefined,
        };
        if(!samePlayer){
            videoRef.current?.pause();
            const targetSha=shot.segmentIndex===activeClip?qualityMediaSha:undefined;
            activatePreviewSource(seekInFinal?backendMediaUrl(finalResource!.storageKey!):targetClip!.folderVideoUrl||(backendMediaUrl(targetClip!.storageKey)+(targetSha?`&reviewSha256=${targetSha}`:"")));
        }
        setFollowActiveShot(true);
        if (previewFinalIsStale) setPreviewCurrentSegments(true);
        if (samePlayer && videoRef.current) syncPreviewTime(videoRef.current, key);
        else setSelectedSegmentId(segmentId(shot.segmentIndex));
    }, [previewFinal, previewFinalIsStale, playerKey, slots, previewTimeline.totalSec, clipPlayerKey, segmentId, syncPreviewTime,activeClip,qualityMediaSha,activatePreviewSource,finalResource]);
    const continuePreview = (event: SyntheticEvent<HTMLVideoElement>) => {
        if (videoRef.current !== event.currentTarget || previewFinal || !nextPlayableShot) return;
        seekPreviewShot(nextPlayableShot, true);
    };
    const qualitySlots=useMemo<QualitySlot[]>(()=>segments.map((seg,index)=>{
        const clip=slots[index];
        const selected=clip&&clip.selectedStorageKey===clip.storageKey?clip:undefined;
        return {targetId:str(seg.id),storageKey:selected?.storageKey,generationLogId:selected?.generationLogId,
            sha256:selected?.reviewOutputSha256||selected?.takeSha256,playable:playablePreviewClip(selected),outdated:selected?.inputOutdated};
    }),[segments,slots]);
    const locateQualityEvidence=useCallback((cue:QualityCue)=>{
        const indexes=segments.map((seg,index)=>str(seg.id)===cue.targetId?index:-1).filter(i=>i>=0);
        if(indexes.length!==1)return false;
        const index=indexes[0],target=slots[index];
        if(!target||!playablePreviewClip(target)||target.selectedStorageKey!==cue.storageKey||target.storageKey!==cue.storageKey
            ||(target.generationLogId||"")!==(cue.generationLogId||"")||(target.reviewOutputSha256&&target.reviewOutputSha256!==cue.sha256)
            ||(target.takeSha256&&target.takeSha256!==cue.sha256)||!/^[a-f0-9]{64}$/.test(cue.sha256)||!Number.isFinite(cue.seconds)||cue.seconds<0)return false;
        const key=clipPlayerKey(index,target,cue.sha256);
        videoRef.current?.pause();
        pendingSeekRef.current={key,seconds:cue.seconds,duration:0,resume:false};
        activatePreviewSource(target.folderVideoUrl||backendMediaUrl(target.storageKey)+`&reviewSha256=${cue.sha256}`);
        setQualityMedia(cue);
        setSelectedSegmentId(segmentId(index));
        setPreviewCurrentSegments(true);
        setFollowActiveShot(true);
        if(key===playerKey&&videoRef.current)syncPreviewTime(videoRef.current,key);
        return true;
    },[segments,slots,clipPlayerKey,playerKey,segmentId,syncPreviewTime,activatePreviewSource]);
    const timelineActive = previewFinal ? activeShot?.segmentIndex ?? -1 : activeClip;
    const activeSpan = previewTimeline.segments.find(span => span.segmentIndex === timelineActive);
    const timelineProgress = previewFinal
        ? activeSpan && activeSpan.end > activeSpan.start ? (previewTime-activeSpan.start)/(activeSpan.end-activeSpan.start) : 0
        : previewDuration > 0 ? previewTime/previewDuration : 0;
    const seekTimelineSegment = useCallback((index: number) => {
        const shot=previewTimeline.shots.find(row=>row.segmentIndex===index && ((previewFinal && !previewFinalIsStale) || Boolean(row.clipKey)));
        if(shot) seekPreviewShot(shot);
    }, [previewTimeline.shots,seekPreviewShot,previewFinal,previewFinalIsStale]);
    const locateTimelineSegment = useCallback((index: number) => {
        const id=segmentId(index); if(id) onLocateSegment?.(id);
    }, [segmentId,onLocateSegment]);
    const skipPreviewShot = (index: number) => {
        const target = previewTimeline.shots[index];
        if (target) seekPreviewShot(target);
    };
    const onNoteKeyDown = useCallback((e: ReactKeyboardEvent<HTMLInputElement>, i: number) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") { e.currentTarget.blur(); return; }
        if (e.key === "ArrowUp" || e.key === "ArrowDown") {
            const index = adjacentShotIndex(i, e.key === "ArrowUp" ? -1 : 1);
            const shot = previewTimeline.shots[index];
            if (!shot) return;
            e.preventDefault();
            seekPreviewShot(shot);
            previewRowRefs.current[index]?.querySelector<HTMLInputElement>("input[data-studio-shot-note]")?.focus({ preventScroll: true });
            return;
        }
        if (e.key !== " " && e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const video = videoRef.current;
        if (!video) return;
        if (e.key === " ") {
            if (video.paused) void resumePreviewPlayback(video,()=>{if(videoRef.current===video&&video.paused)setResumeNeededKey(playerKey);});
            else video.pause();
        } else {
            const cap = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
            video.currentTime = Math.max(0, Math.min(cap, video.currentTime + (e.key === "ArrowLeft" ? -3 : 3)));
            syncPreviewTime(video, playerKey);
        }
    }, [previewTimeline.shots, adjacentShotIndex, seekPreviewShot, syncPreviewTime, playerKey]);
    const previewRows = useMemo(() => previewTimeline.shots.map((shot, i) => (
        <Fragment key={shot.key}>
            <FinalShotRow shot={shot} i={i} active={i === activeShotIndex} playable={(previewFinal && !previewFinalIsStale) || Boolean(shot.clipKey)} note={noteDraft[shot.key] ?? ""} noteDisabled={previewFinalIsStale}
                previewRowRefs={previewRowRefs} seekPreviewShot={seekPreviewShot} updateNote={updateNote}
                onNoteKeyDown={onNoteKeyDown} />
            {shot.segmentIndex < segments.length - 1 && cutpointShots[shot.segmentIndex]?.last === shot.no && <div className="flex items-center gap-2 px-2 py-0.5">
                <span className="h-px flex-1 bg-border" aria-hidden />
                <button type="button" className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
                    data-studio-cutpoint-boundary={shot.segmentIndex} onClick={() => openCutpoint(shot.segmentIndex)}>
                    <Scissors className="size-3" aria-hidden /> {t("cutpoint.timelineEntry", { left: shot.segmentIndex + 1, right: shot.segmentIndex + 2 })}
                </button>
                <span className="h-px flex-1 bg-border" aria-hidden />
            </div>}
        </Fragment>
    )), [previewTimeline.shots, activeShotIndex, previewFinal, previewFinalIsStale, noteDraft, seekPreviewShot, updateNote, onNoteKeyDown, cutpointShots, segments.length, openCutpoint, t]);
    // 跟随播放：高亮镜始终锁定在 sticky 表头正下方，切镜时平滑滚一行；镜内进度由进度条表达。
    // 早期按镜内进度插值滚动会让高亮行一路飘到表头上方被遮住，与画面错开，这里改为按镜锁定。
    const pausePreviewFollow = () => {
        previewScrollTargetRef.current = null;
        setFollowActiveShot(false);
    };
    useEffect(() => {
        if (!followActiveShot || activeShotIndex < 0) { previewScrollTargetRef.current = null; return; }
        const list = previewListRef.current;
        const row = previewRowRefs.current[activeShotIndex];
        if (!list || !row) return;
        const listRect = list.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        const headerH = list.firstElementChild?.getBoundingClientRect().height || 26;
        // 重新开启或视频跳转都可能离当前镜头很远，距离不是用户滚动的信号。
        previewDrivenScrollTopRef.current = list.scrollTop;
        // 行顶对齐表头下沿：无论行高差异、镜头长短，高亮镜都完整贴在表头下。
        const target = rowRect.top - listRect.top + list.scrollTop - headerH;
        previewScrollTargetRef.current = Math.max(0, Math.min(target, list.scrollHeight - list.clientHeight));
    }, [followActiveShot, activeShotIndex, previewTimeline.shots, playerKey]);
    // 每帧逼近目标，记录程序写入的实际位置；只有来自列表的其他滚动才关闭跟随。
    useEffect(() => {
        if (!followActiveShot) return;
        const tick = () => {
            const list = previewListRef.current;
            const target = previewScrollTargetRef.current;
            if (list && target !== null) {
                const diff = target - list.scrollTop;
                if (Math.abs(diff) > 0.5) {
                    list.scrollTop = Math.abs(diff) > 2 ? list.scrollTop + diff * 0.28 : target;
                    previewDrivenScrollTopRef.current = list.scrollTop;
                }
            }
            previewScrollRafRef.current = requestAnimationFrame(tick);
        };
        previewScrollRafRef.current = requestAnimationFrame(tick);
        return () => {
            if (previewScrollRafRef.current !== null) cancelAnimationFrame(previewScrollRafRef.current);
            previewScrollRafRef.current = null;
        };
    }, [followActiveShot]);
    // 只有本集正在合成才显示「合成中…」（影策 composeFinal.isPending），其它操作不占用这个按钮。
    const rendering = Boolean(composing);
    return (
        <div className="flex min-h-0 flex-1 flex-col gap-4 p-4" data-studio-panel="final">
            <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(260px,380px)] grid-rows-[minmax(0,1fr)_minmax(0,1fr)] gap-x-5 gap-y-3">
                <div className="col-start-1 row-start-1 flex h-full min-h-0 min-w-0 items-center justify-center overflow-hidden">
                    <div className="flex h-full max-h-full min-h-0 w-full min-w-0 items-center justify-center">
                        {/* 影策 final-view.tsx:35,53：有合成成片就放合成片（不是单片段）；画幅按设置页 videoAspectRatio 派生。 */}
                        <div className={cn("relative flex h-full max-w-[min(600px,100%)] items-center justify-center overflow-hidden rounded-xl bg-black shadow-sm", aspect.className)} style={aspect.style} data-studio-player data-studio-aspect={aspectLabel} aria-busy={playerView.buffering}>
                            {/* 逐帧拉片式 HUD：分镜号与时长按播放进度实时切换，时间码取 video.currentTime。 */}
                            {previewTimeline.shots.length ? (
                                <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-between gap-2 bg-gradient-to-b from-black/85 via-black/55 to-transparent px-3 pb-4 pt-2 text-[11px] text-white/90" data-studio-preview-hud>
                                    <span className="truncate" data-studio-preview-label>{previewFinal
                                        ? t(previewFinalIsStale ? "studioLayout.finalPreviousPreview" : "studioLayout.finalEpisodePreview", { episode: ep.no })
                                        : clipPreview ? t("studioLayout.finalClipPreview", { segment: activeClip + 1 })
                                        : t("studioLayout.finalNoPreview")}</span>
                                    {previewFinalIsStale
                                        ? <span className="shrink-0" data-studio-preview-shot>旧版画面 · 不同步当前分镜</span>
                                        : <span className="shrink-0" data-studio-preview-shot>分镜 {activeShot?.no ?? "—"} · {fmtDur(activeWindow ? activeWindow.end-activeWindow.start : 0)}</span>}
                                    <span className="shrink-0 tabular-nums" data-studio-preview-timecode>时间码: {formatPreviewTimecode(previewTime)}</span>
                                </div>
                            ) : null}
                            {desiredPreviewSrc ? (
                                (["a","b"] as const).map(deckId=>{
                                    const src=previewDeck[deckId];if(!src)return null;
                                    const active=previewDeck.active===deckId;
                                    return <video
                                        key={deckId}
                                        ref={active?videoRef:undefined}
                                        src={src}
                                        poster={active?(previewFinal?backendVideoPosterUrl(finalResource!.storageKey!):clipPreviewPoster):undefined}
                                        controls={active}
                                        muted={!active}
                                        playsInline
                                        preload={active?"metadata":"auto"}
                                        aria-hidden={!active}
                                        tabIndex={active?0:-1}
                                        className={active?"size-full object-contain":"pointer-events-none absolute size-px opacity-0"}
                                        {...playerEvents}
                                        {...previewVideoEvents}
                                        onEnded={continuePreview}
                                        data-studio-video={active?(previewFinal?"final":"clip"):undefined}
                                        data-studio-preview-preload={!active&&warmupSrc===src?"":undefined}
                                    />;
                                })
                            ) : (
                                <div className="text-center text-white/40">
                                    <Film className="mx-auto size-10" />
                                    <p className="mt-2 text-xs">{STAGE_LABEL[ep.stage] || STAGE_LABEL.draft} · {rendering ? "正在合成成片…" : "当前分段暂无可播放的选片；已有历史成片可切换回看"}</p>
                                </div>
                            )}
                            {resumeNeededKey===playerKey&&playerKey&&!playerView.error&&<button type="button" className="absolute left-1/2 top-1/2 z-10 -translate-x-1/2 -translate-y-1/2 rounded-md bg-black/80 px-3 py-2 text-sm font-medium text-white" data-studio-resume-preview
                                onClick={()=>{const video=videoRef.current;if(video)void resumePreviewPlayback(video,()=>{if(videoRef.current===video&&video.paused)setResumeNeededKey(playerKey);});}}>
                                {t("studioLayout.finalContinuePlayback")}
                            </button>}
                            {playerView.error ? (
                                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/70 px-4 text-center text-xs text-rose-300" role="alert" data-studio-player-error>
                                    <AlertCircle className="size-6" aria-hidden />
                                    <span>{playerView.error}</span>
                                </div>
                            ) : playerView.buffering ? (
                                <div className="pointer-events-none absolute right-2 top-10 flex items-center gap-1.5 rounded bg-black/65 px-2 py-1 text-[10px] text-white/90" role="status" data-studio-player-buffering>
                                    <LoaderCircle className="size-4 animate-spin" aria-hidden /> 缓冲中…
                                </div>
                            ) : null}
                        </div>
                    </div>
                </div>
                {/* 分镜表另起一行铺满整个制作台：右侧信息卡下方的空白不再浪费。 */}
                <div className="col-span-2 row-start-2 flex min-h-0 min-w-0 flex-col gap-3">
                    {/* 本集失败横幅已移到集标题行中间空位行内渲染（index 集头），分镜表恢复为本容器首元素，不再占纵向行。 */}
                    {/* 成片预览分镜表：镜号/时长/景别/运镜/画面/动作/起幅画面/修改意见，当前镜随播放高亮，点击任意镜跳转。 */}
                    {previewTimeline.shots.length ? (
                        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card/40" data-studio-preview-board>
                            <div className="relative flex h-6 shrink-0 items-center gap-2 border-b border-border px-2.5 text-[11px]"> <span className="min-w-0 flex-1 truncate font-medium">分镜描述 · 随播放同步 <span className="ml-1 font-normal text-muted-foreground">共 {previewTimeline.shots.length} 镜 · 空格播放/暂停 · ↑↓切镜 · ←→±3秒</span></span>
                                                                {noteFeedback ? <span className="max-w-[220px] shrink-0 truncate text-[10px] text-muted-foreground" title={noteFeedback} data-studio-notes-feedback>{noteFeedback}</span> : null}
                                                                <div className="ml-auto flex shrink-0 items-center gap-1" data-studio-shot-nav>
                                    <button type="button" onClick={() => skipPreviewShot(previousShotIndex)} disabled={previousShotIndex < 0}
                                        className="flex shrink-0 items-center gap-0.5 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground transition hover:bg-muted/50 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                                        title="跳到上一镜" data-studio-prev-shot>
                                        <ChevronLeft className="size-3" aria-hidden /> 上一镜
                                    </button>
                                    <button type="button" onClick={() => skipPreviewShot(nextShotIndex)} disabled={nextShotIndex < 0}
                                        className="flex shrink-0 items-center gap-0.5 rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground transition hover:bg-muted/50 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                                        title="跳到下一镜" data-studio-next-shot>
                                        下一镜 <ChevronRight className="size-3" aria-hidden />
                                    </button>
                                </div>
                                <button type="button" onClick={() => void submitNotesToDirector()} disabled={submittingNotes || !hasReviewNotes}
                                    className={cn("shrink-0 rounded border px-1.5 py-0.5 text-[10px] transition disabled:cursor-not-allowed disabled:opacity-50",
                                        hasReviewNotes
                                            ? "border-primary bg-primary text-primary-foreground shadow-sm hover:bg-primary/90"
                                            : "border-border bg-muted/30 text-muted-foreground")}
                                    title={hasReviewNotes ? "保存全部修改意见，并交给导演逐条改稿" : "先填写至少一条修改意见"}
                                    style={hasReviewNotes ? { color: "var(--primary-foreground)" } : undefined}
                                    data-studio-notes-submit data-notes-ready={hasReviewNotes ? "true" : "false"}>
                                    {submittingNotes ? <Loader2 className="mr-1 inline size-3 animate-spin" aria-hidden /> : <MessageCircle className="mr-1 inline size-3" aria-hidden />}
                                    提交给导演
                                </button>
                                <button type="button" aria-pressed={followActiveShot} onClick={() => setFollowActiveShot((v) => !v)}
                                    className={cn("rounded border px-1.5 py-0.5 text-[10px] transition", followActiveShot ? "border-primary/40 bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-muted/50")}
                                    title="高亮镜锁定在表头下方，切镜时平滑滚动；下方细条显示镜内进度。手动滚动会自动关闭跟随，点这里重新开启" data-studio-preview-follow>
                                    跟随播放 {followActiveShot ? "开" : "关"}
                                </button>
                                <span className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-muted/40" aria-hidden>
                                    <span className="block h-full bg-primary" style={{ width: `${(activeShotProgress * 100).toFixed(1)}%` }} data-studio-shot-progress />
                                </span>
                            </div>
                            <StudioFinalSegmentTimeline spans={previewTimeline.segments} activeIndex={timelineActive} localProgress={timelineProgress} archivedOnly={previewFinalIsStale} finalPlayer={previewFinal && !previewFinalIsStale} onSeek={seekTimelineSegment} onLocate={onLocateSegment ? locateTimelineSegment : undefined} />
                            {/* 在表上接收批注失焦：上层每次刷新都会传入新的 onChanged，不能让保存回调带着每行重绘。 */}
                            <div ref={previewListRef} className="min-h-0 flex-1 overflow-y-auto"
                                onBlur={(e) => { if (e.target.matches("input[data-studio-shot-note]")) saveNoteOnBlur(); }}
                                onWheel={pausePreviewFollow}
                                onTouchStart={pausePreviewFollow}
                                onScroll={({ currentTarget: list }) => {
                                    const written = previewDrivenScrollTopRef.current;
                                    if (!followActiveShot || written === null || Math.abs(list.scrollTop - written) <= 1) return;
                                    // 缩放窗口可以把旧位置夹到新的底边，不代表手动接管。
                                    const max = list.scrollHeight - list.clientHeight;
                                    if (written <= max || Math.abs(list.scrollTop - max) > 1) pausePreviewFollow();
                                }}
                                data-studio-preview-list>
                                <div className="sticky top-0 z-[1] grid grid-cols-[38px_50px_52px_64px_70px_minmax(0,1fr)_minmax(0,1.2fr)_180px] gap-2 border-b border-border bg-card px-2 py-1 text-[10px] text-muted-foreground">
                                    <span>镜号</span><span>时长</span><span>景别</span><span>运镜</span><span>画面</span><span>动作</span><span>起幅画面</span><span>修改意见</span>
                                </div>
                                {previewRows}
                            </div>
                        </div>
                    ) : null}
                </div>
                <div className="col-start-2 row-start-1 flex min-h-0 min-w-0 flex-col gap-2 overflow-y-auto">
                    <div className="rounded-lg border border-border bg-card/50 p-3 text-xs">
                        <div className="text-sm font-semibold">第 {ep.no} 集 · {ep.title}</div>
                        <div className="mt-2 rounded-md bg-muted/50 px-2.5 py-1.5 text-[11px] leading-relaxed text-muted-foreground" data-studio-final-status>
                            {previewFinal && finalResource?.storageKey
                                ? [t(finalStale ? "studioLayout.finalPreviousAvailable" : "studioLayout.finalComposed"), finalResource.at && new Date(finalResource.at).toLocaleString("zh-CN", { hour12: false })].filter(Boolean).join(" · ")
                                : composeReady && allCurrent
                                    ? t("studioLayout.finalReadyToCompose")
                                    : composeReady
                                        ? t("studioLayout.finalMixedToCompose", { count: readiness.blockers.length })
                                        : t("studioLayout.finalWaitingToCompose")}
                        </div>
                        {hasArchivedFinal && finalInputSummary.outdated > 0 && (
                            <p role="status" data-studio-final-input-freshness className="mt-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-600 dark:text-amber-300">
                                {t(finalUsesOldInput ? "studioLayout.finalMatchedOldInputs" : "studioLayout.finalInputChangedUnverified", { count: finalInputSummary.outdated, total: finalInputSummary.total })}
                            </p>
                        )}
                        {hasArchivedFinal && !finalStale && <p data-studio-final-acceptance className="mt-1 text-muted-foreground">{t("studioLayout.finalAcceptanceNote")}</p>}
                        {finalStale ? (
                            <p className="mt-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-relaxed text-amber-600 dark:text-amber-300" role="status" data-studio-final-stale>
                                {rendering ? "正在重新合成成片…" : t(previewFinal ? "studioLayout.finalReviewByClip" : "studioLayout.finalHistoryOptional")}
                            </p>
                        ) : null}
                        {hasArchivedFinal ? (
                            <button type="button" data-studio-preview-source-toggle
                                onClick={() => {videoRef.current?.pause();pendingSeekRef.current=null;setResumeNeededKey("");setQualityMedia(null);setPreviewCurrentSegments((current) => !current);}}
                                className="mt-2 inline-flex items-center rounded border border-border px-2 py-1 text-[11px] text-foreground hover:bg-muted">
                                {previewFinal ? t("studioLayout.finalPreviewCurrentSegments") : t("studioLayout.finalPreviewArchivedFinal")}
                            </button>
                        ) : null}
                        {!previewFinal && <p className="mt-2 text-muted-foreground" data-studio-continuous-preview>
                            {t("studioLayout.finalContinuousPreview", { available: slots.filter(playablePreviewClip).length, total: segments.length })}
                        </p>}
                        <div className="mt-2 text-muted-foreground" data-studio-final-duration>{t("studioLayout.finalTimelinePlannedTotal",{seconds:Math.round(totalSec*100)/100,count:segments.length})}{previewDuration>0 ? " · "+t(previewFinal?"studioLayout.finalTimelineActualTotal":"studioLayout.finalTimelineActualClip",{seconds:previewDuration.toFixed(2)}) : ""}</div>
                        {segments.length > 0 && <div className="mt-1 text-muted-foreground" data-studio-final-readiness>{[
                            t("studioLayout.finalReadyCount", { ready: readiness.ready, total: segments.length }),
                            readiness.unverified > 0 && t("studioLayout.finalUnverifiedCount", { count: readiness.unverified }),
                            readiness.outdated > 0 && t("studioLayout.finalOutdatedCount", { count: readiness.outdated }),
                            readiness.missing > 0 && t("studioLayout.finalMissingCount", { count: readiness.missing }),
                        ].filter(Boolean).join(" · ")}</div>}

                        {(inheritedCount > 0 || provenanceIssues.length > 0) && <div className="mt-1 text-muted-foreground" data-studio-final-provenance>
                            {inheritedCount > 0 && <div>{t("studioLayout.finalInheritedCount",{count:inheritedCount})}</div>}
                            {provenanceIssues.length > 0 && <div role="status" className="text-amber-600 dark:text-amber-300">
                                {t("studioLayout.finalProvenanceBlocked",{count:provenanceIssues.length,clips:provenanceIssues.map(row=>row.index+1).join(", ")})}
                                {provenanceIssues.some(row=>row.state==="recoverable") && <div>{t("studioLayout.finalInheritanceRequired")}</div>}
                            </div>}
                        </div>}
                        {previewTimeline.shots.length ? <div className="mt-1 text-muted-foreground" data-studio-preview-count>{t(previewFinal ? "studioLayout.finalComposedShots" : "studioLayout.finalPlannedShots", { count: previewTimeline.shots.length })}</div> : null}
                        {nextPlayableShot && (
                            <button type="button" onClick={() => seekPreviewShot(nextPlayableShot)} data-studio-next-preview-clip
                                className="mt-2 inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px] text-foreground hover:bg-muted">
                                {t("studioLayout.finalPreviewSegment", { segment: nextPlayableClip + 1 })} <ChevronRight className="size-3" aria-hidden />
                            </button>
                        )}
                    </div>
                    <StudioQualityReview key={ep.id} scope={{episodeId:ep.id,sourceHash:production?.draft?.director?.sourceHash,revision:production?.revision}}
                        dramaId={dramaId} slots={qualitySlots} finalKey={!finalStale?finalResource?.storageKey:undefined} onChanged={onChanged}
                        onLocate={locateQualityEvidence} onLocateSegment={onLocateSegment} onCompare={openCutpoint}/>
                    <StudioCutpointReview projectId={ep.canvasId} episodeId={ep.id} source={source} slots={slots} shots={cutpointShots} revision={production?.revision}
                        boundaries={(production?.draft?.director as Record<string, unknown> | undefined)?.boundaries}
                        selected={cutpointSelection} currentSegment={dialogueIndex} onSelect={openCutpoint} onClose={() => setCutpointSelection(null)}
                        reviews={cutpointReviews} onSaveReview={saveCutpointReview} />
                    {/* 操作按钮 2×2 紧凑排布：给下方全宽分镜表让出可视高度。 */}
                    <div className="grid grid-cols-2 gap-2">
                        {/* 影策 final-view.tsx:97-106：disabled=仅缺视频的段（未核实/已过期不再禁用）、loading=合成中、title 说明原因。 */}
                        <button type="button" onClick={() => onCompose(clips)} disabled={!composeReady || rendering}
                            title={composeReady ? (rendering ? "正在合成成片" : allCurrent ? "按各段视频实测时长重新拼接成片" : `按各段当前选定视频拼接；${readiness.blockers.length} 段与当前输入不完全一致（见下方）`) : provenanceIssues.length ? t("studioLayout.finalProvenanceBlocked",{count:provenanceIssues.length,clips:provenanceIssues.map(row=>row.index+1).join(", ")}) : "每个剧情段都有成片后就能合成"}
                            data-studio-compose
                            className="flex h-8 w-full items-center justify-center gap-1 rounded-md border border-border text-[11px] transition hover:bg-muted disabled:opacity-50">
                            {rendering ? <LoaderCircle className="size-3.5 animate-spin" /> : <Film className="size-3.5" />} {rendering ? "合成中…" : "按需合成 MP4"}
                        </button>
                        <button type="button" disabled={!hasArchivedFinal} title={hasArchivedFinal ? (finalStale || finalUsesOldInput ? t("studioLayout.finalDownloadPrevious") : "下载成片") : "尚未导出 MP4；不影响连续审片"}
                            onClick={() => { if (finalResource?.storageKey) { const a = document.createElement("a"); a.href = backendMediaUrl(finalResource.storageKey); a.download = `${ep.title || "成片"}-第${ep.no}集.mp4`; document.body.appendChild(a); a.click(); a.remove(); } }}
                            className="flex h-8 w-full items-center justify-center gap-1 rounded-md border border-border text-[11px] text-foreground transition hover:bg-muted disabled:opacity-40" data-studio-download-final>
                            <Download className="size-3.5" /> {finalStale || finalUsesOldInput ? t("studioLayout.finalDownloadPrevious") : "下载成片"}
                        </button>
                        <button type="button" disabled={!currentClip} onClick={() => { if (currentClip) window.open(currentClip.folderVideoUrl || backendMediaUrl(currentClip.storageKey), "_blank"); }} className="flex h-8 w-full items-center justify-center gap-1 rounded-md border border-border text-[11px] text-muted-foreground transition hover:bg-muted disabled:opacity-40">
                            <Download className="size-3.5" /> 下载当前片段
                        </button>
                        {<StudioDialogueAudit episodeId={ep.id} sourceHash={production?.draft?.director?.sourceHash} revision={production?.revision}
                            pausePreview={() => videoRef.current?.pause()} finalKey={!finalStale ? finalResource?.storageKey : undefined} clips={auditClips}
                            formalTargetIds={segments.map(seg => str(seg.id)).filter(Boolean)} onLocateSegment={onLocateSegment} dramaId={dramaId} onRepairQueued={onChanged} clip={currentClip && currentClip.selectedStorageKey === currentClip.storageKey && dialogueTarget ? { targetId: dialogueTarget, storageKey: currentClip.storageKey, generationLogId: currentClip.generationLogId, label: `第 ${dialogueIndex + 1} 段` } : undefined} />}
                        {/* 影策 final-view.tsx:110-111：无剧情段时禁用导出，title 说明检查内容。 */}
                        <button type="button" disabled={!segments.length} title="检查可用剧情段、缺段与旧版本后，导出剪映草稿" onClick={onExportJianying} className="flex h-8 w-full items-center justify-center gap-1 rounded-md border border-border text-[11px] text-muted-foreground transition hover:bg-muted disabled:opacity-40">
                            <Scissors className="size-3.5" /> 导出剪映草稿
                        </button>
                    </div>
                    {readiness.blockers.length > 0 && (
                        <details data-studio-final-blockers className="rounded-lg border border-border bg-card/50 text-xs">
                            <summary className="cursor-pointer px-3 py-2 font-medium">{t("studioLayout.finalBlockerCount", { count: readiness.blockers.length })}</summary>
                            <ul className="divide-y divide-border border-t border-border px-3">
                                {readiness.blockers.map(({ id, index, reason }) => (
                                    <li key={index} data-studio-final-blocker={index + 1} className="flex flex-wrap items-center justify-between gap-1.5 py-2">
                                        <span>{t("studioLayout.finalSegmentNumber", { segment: index + 1 })}<span className="ml-2 text-muted-foreground">{t(`studioLayout.finalBlockerReason.${reason}`)}</span></span>
                                        {id && onLocateSegment && (
                                            <button type="button" onClick={() => onLocateSegment(id)} className="rounded px-1 py-0.5 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
                                                {t("studioLayout.queueClip")}
                                            </button>
                                        )}
                                    </li>
                                ))}
                            </ul>
                        </details>
                    )}
                </div>
            </div>
        </div>
    );
}

function FolderFinalPanel({episodeId}: {episodeId: string}) {
    const {t} = useTranslation();
    const folder = useStudioProjectSource().folder;
    const snapshot = folder.snapshot;
    const [playing, setPlaying] = useState(false);
    const ep = snapshot?.episodes[episodeId];
    if (!snapshot || !ep) return null;
    const slots = folderReviewSlots(snapshot, episodeId);
    return <section className="min-h-0 flex-1 overflow-auto p-4 space-y-3" data-testid="folder-final-panel">
        <h3 className="font-semibold">{ep.title}</h3>
        <p className="text-xs text-muted-foreground">{t("folderProject.reviewHint")}</p>
        <div>{t("studioLayout.finalContinuousPreview",{available:slots.filter(s=>!!s.src).length,total:slots.length})}</div>
        <div className="flex gap-2 flex-wrap">
            <Button type="primary" onClick={()=>setPlaying(true)} disabled={!slots.some(s=>s.src)}>{t("studioLayout.finalPreviewCurrentSegments")}</Button>
            <FolderDeliveryPanel key={JSON.stringify([snapshot.directory,snapshot.project.id,episodeId])} snapshot={snapshot} episodeId={episodeId} enabled={!folder.loading&&!folder.error&&!folder.conflict} />
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-6 gap-2">
            {slots.map((slot,i)=><div key={slot.id} className="rounded border border-border p-2 text-xs">
                {t("studioLayout.finalSegmentNumber",{segment:i+1})} · {slot.src ? t("folderProject.canvasHasVideo") : t("folderProject.canvasNoVideo")}
            </div>)}
        </div>
        <FolderQualityReviewPanel snapshot={snapshot} episodeId={episodeId} />
        {playing && <FolderReviewPanel slots={slots} title={ep.title} onClose={()=>setPlaying(false)} />}
    </section>;
}

export type DetailTab = "story" | "shots" | "clips";

export type ScriptProcessJob = { id: string; label: string };

export function StudioDetailPanel({ tab, episode, production, reviewReadiness, inboxSegmentFocus, onInboxSegmentFocusHandled, clipMedia, clipFailureByTarget, legacyClipHistory, dramaId, assetNames, issues = [], onRescript, onCompose, onExportJianying, onOpenCanvas, onGenerateSegment, generatingSegmentIds, onSwitchToScript, onWriteSegmentPrompt, onFolderAuthorPrompt, onSaveSegmentPrompt, onRestoreSegmentPrompt, onListSegmentVersions, onSetSegmentCurrentVideo, onListSegmentVideoModels, onSetSegmentVideoModels, onSwitchToAssets, onChanged, rescripting, composing, paused, scriptReview, onScriptReviewChanged, scriptProcessJob, onOpenScriptProcess, onDiscussShot, onOpenShotContinuity, onLocateSegment, segmentFilter, onSegmentFilterChange }: {
    tab: DetailTab;
    segmentFilter?: "all" | "outdated";
    onSegmentFilterChange?: (filter: "all" | "outdated") => void;
    inboxSegmentFocus?: InboxSegmentFocus | null;
    onInboxSegmentFocusHandled?: () => void;
    episode: StudioEpisode;
    production: EpisodeProduction | undefined;
    reviewReadiness?: EpisodeReviewReadiness;
    clipMedia: StudioClipMedia[];
    clipFailureByTarget?: Readonly<Record<string, string>>;
    legacyClipHistory?: StudioLegacyClipHistory[];
    dramaId?: string | null;
    issues?: EpisodeIssue[];
    /** 资产真名表（assetId / 节点 id → 名称），来自项目资产真值；参考图绑定里没带 name 时用它兜底。 */
    assetNames?: Readonly<Record<string, string>>;
    onRescript: () => void;
    onCompose: (clips: StudioClipMedia[]) => void;
    onExportJianying: () => void;
    onOpenCanvas: (target?: string | StudioCanvasTarget) => void;
    onGenerateSegment?: (segmentId: string) => void | Promise<void>;
    /** 正在提交 segments/generate 的段（在途防连点）：透传给段卡按钮「提交中…」。 */
    generatingSegmentIds?: ReadonlySet<string>;
    onSwitchToScript: () => void;
    onWriteSegmentPrompt?: (segmentId: string) => Promise<{ text: string; warnings: string[] }>;
    onFolderAuthorPrompt?: (clipIds:string[])=>void;
    onSaveSegmentPrompt?: (segmentId: string, text: string, write?: StudioPromptWrite, baseline?: string) => Promise<void>;
    onRestoreSegmentPrompt?: (segmentId: string) => Promise<void>;
    onListSegmentVersions?: (segmentId: string) => Promise<StudioSegmentVersion[]>;
    onSetSegmentCurrentVideo?: (segmentId: string, version: StudioSegmentVersion) => Promise<string | void>;
    onListSegmentVideoModels?: () => Promise<StudioClipVideoModels>;
    onSetSegmentVideoModels?: (segmentIds: string[], model: string | null) => Promise<StudioClipVideoModelReceipt>;
    onSwitchToAssets?: (asset?: { assetId: string; name: string; kind: string; role?: string }) => void;
    onChanged?: () => void;
    /** 本集正在重新改编：按集独立，改编按钮各自显示 loading，不占用其它集。 */
    rescripting?: boolean;
    scriptReview?: ScriptReviewTarget;
    onScriptReviewChanged?: () => void | Promise<void>;
    /** 本集正在合成成片：按集独立，只有本集的合成按钮显示「合成中…」。 */
    composing?: boolean;
    /** 整剧暂停不阻止明确选中的局部手动任务。 */
    paused?: boolean;
    /** 影策 detail.scriptJob：本集 script 作业（存在才显示「改编过程」）。 */
    scriptProcessJob?: { id: string; label: string } | null;
    /** 打开该 script 作业的详情（复用队列详情弹窗）。 */
    onOpenScriptProcess?: (jobId: string) => void;
    onLocateSegment?: (segmentId: string) => void;
    onOpenShotContinuity?: (shotId: string) => void;
    onDiscussShot?: (shot: { title?: string; visual?: string; camera?: unknown; duration_seconds?: number; dialogues?: unknown }) => void;
}) {
    const source = useStudioProjectSource();
    if (tab === "clips" && source.kind === "folder") return <FolderFinalPanel key={episode.id} episodeId={episode.id} />;
    if (tab === "story") return <ScriptPanel ep={episode} production={production} dramaId={dramaId} episodeError={issues[0]?.reason || episode.error || ""} onRescript={onRescript} onChanged={onChanged} rescripting={rescripting} scriptReview={scriptReview} onScriptReviewChanged={onScriptReviewChanged} scriptProcessJob={scriptProcessJob} onOpenScriptProcess={onOpenScriptProcess} onDiscussShot={onDiscussShot} />;
    if (tab === "shots") return <ShotsPanel key={JSON.stringify([episode.id, episode.canvasId, dramaId])} segmentFilter={segmentFilter} onSegmentFilterChange={onSegmentFilterChange} issues={issues} ep={episode} production={production} reviewReadiness={reviewReadiness} inboxSegmentFocus={inboxSegmentFocus} onInboxSegmentFocusHandled={onInboxSegmentFocusHandled} clipMedia={clipMedia} clipFailureByTarget={clipFailureByTarget} legacyClipHistory={legacyClipHistory} dramaId={dramaId} assetNames={assetNames} onRescript={onRescript} onOpenCanvas={onOpenCanvas} onGenerateSegment={onGenerateSegment} generatingSegmentIds={generatingSegmentIds} onSwitchToScript={onSwitchToScript} onWriteSegmentPrompt={onWriteSegmentPrompt} onFolderAuthorPrompt={onFolderAuthorPrompt} onSaveSegmentPrompt={onSaveSegmentPrompt} onRestoreSegmentPrompt={onRestoreSegmentPrompt} onListSegmentVersions={onListSegmentVersions} onSetSegmentCurrentVideo={onSetSegmentCurrentVideo} onListSegmentVideoModels={onListSegmentVideoModels} onSetSegmentVideoModels={onSetSegmentVideoModels} onChanged={onChanged} onSwitchToAssets={onSwitchToAssets} paused={paused} onDiscussShot={onDiscussShot} onOpenShotContinuity={onOpenShotContinuity} />;
    return <FinalPanel key={episode.id} ep={episode} production={production} clipMedia={clipMedia} onCompose={onCompose} onExportJianying={onExportJianying} onLocateSegment={onLocateSegment} composing={composing} dramaId={dramaId} onChanged={onChanged} />;
}

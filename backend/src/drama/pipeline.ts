import {resolveDirectingRules} from "@basketikun/canvas-agent/drama/directing-rules";
import { lookupReferenceBudget, ordinaryReferenceBudget, type ReferenceBudgetEvidence } from "./model-reference-budget.js";
import { defaultDirectorBoundary } from "./continuity-defaults.js";
import { effectiveH3Runtime, h3Defaults, h3MotionContextEdge, hasH3WorkflowOutputOverride } from "../canvas/h3-run-input.js";
import { scenePaletteBlocksForReferences } from "../canvas/scene-generation-context.js";
/**
 * 全自动流水线编排器（对齐影策 django drama_orchestrator.go 的七段机 + release worker）。
 *
 * 设计约束（全部读现有源码确认过真实调用形状，不猜）：
 * - 持久化完全走 PipelineStore（独立 SQLite 连接 runtime.sqlite 的 drama_pipelines /
 *   drama_pipeline_jobs / drama_pipeline_events 三表，DDL 在 database-schema.ts）。
 * - 所有业务能力通过 HTTP 自调用后端现成路由（Bearer token），不新增 provider：
 *     GET  /drama/projects/:dramaId/episodes            (server.ts:1104)
 *     GET  /drama/:dramaId/stage                        (drama-planning-routes.ts:248)
 *     POST /drama/episodes/:eid/script-proposal         (drama-planning-routes.ts:79)
 *     PATCH /drama/episodes/:eid  {synopsis}            (server.ts:1277)
 *     GET/POST /drama/episodes/:eid/production[/ops]    (drama-production-routes.ts:240/359)
 *     POST .../production/{publish,prepare-targets,sync-clips}
 *     GET  .../production/readiness                     (drama-production-routes.ts:280)
 *     POST /canvas/generation  (canvasGenerationCommandSchema, generation-contract.ts:67)
 *     GET  /tasks/:id          (server.ts:2074, CANVAS_TASK_ROUTE)
 *     GET/POST /canvas/projects/:id[/ops]               (server.ts:618/895)
 *     POST /agent/video-concat/tasks                    (agent-runtime-routes.ts:16)
 *     GET  /agent/runtime/tasks/:id                     (agent-runtime-routes.ts:29)
 * - prompt 构造 / 解析复用 canvas-agent 的纯函数（chapter-demand / chapter-storyboard /
 *   asset-extract / segment-writer），它们已被 package.json exports 到 dist，后端可直接 import。
 * - 画布段 id ≠ 制作段 id：靠 H3 节点 metadata.segments[].productionClipProjection.targetId
 *   反查 nodeId + canvas segment id（见 cross-app-ui-parity.md「P1 段提示词」）。
 *
 * 这里不写任何 route、不改 index.ts、不改 store。
 */
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
    buildChapterDemandPrompt,
    parseChapterDemand, restoreMissingChapterDemandText, normalizeChapterDemandTrailingCommas,
    type ChapterDemandEnvironment,
} from "@basketikun/canvas-agent/drama/chapter-demand";
import {
    planChapterStoryboard,
    toSceneStoryboardOps,
    type ChapterScenePlan,
} from "@basketikun/canvas-agent/drama/chapter-storyboard";
import { inheritEpisodeRewriteReferences } from "./scene-storyboard.js";
import { alignTimedStoryboard, readTimedStoryboard } from "./timed-storyboard.js";
import {
    buildStoryboardBatches, buildDecisionPrompt, buildExpansionPrompt, buildExpansionBatches, enrichDecisionScenes,
    mergeDecisionReplies, flattenShots, parseExpansionReply, applyExpansion, lastAnchorOf,
    type DecisionReply, type ExpansionItem, type ExpansionTarget, type LayeredInput, type ShotAnchor,
} from "./storyboard-layers.js";
import { episodeOwnsSource, sourceMentionDiagnostics, type SourceCoverageDiagnostic } from "./storyboard-source-coverage.js";
import { auditStoryboardBatch, summarizeSemanticAudits, type SemanticAuditReceipt, type SemanticAuditSummary } from "./storyboard-semantic-audit.js";
import {
    buildSharedAssetExtractPrompt,
    parseSharedAssetExtract,
    type SharedAssetExtractCandidate,
    type SharedExtractedAsset,
} from "@basketikun/canvas-agent/drama/asset-extract";
import {
    ASSET_SCHEMES,
    defaultSchemeFor,
    renderAssetPromptWithTemplate,
    schemeAppliesTo,
    type AssetPromptTemplates,
    type AssetSchemeId,
} from "@basketikun/canvas-agent/drama/asset-spec";
import {
    buildSegmentWriterPrompt,
    writerPictureLegend, restoreQuotedDialogueLines, writerSpeechIssue, writerQualityWarnings,
    formalClipScheduleIssue, renderWriterClipSchedule,
    projectWriterDialogue,
    writerDialogueWarnings,
    buildSegmentCondensePrompt,
    buildH3SixSectionCondensePrompt,
    validH3Condensation,
    cleanWrittenPrompt,
    validateH3SixSectionPrompt,
    type SegmentWriterInput,
    type SegmentWriterShot,
} from "@basketikun/canvas-agent/drama/segment-writer";
import { canonicalH3TaskMode } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { styleTemplateText } from "@basketikun/canvas-agent/plugins/minimax-h3/style-templates";
import { inferReferenceMediaType, mapH3PromptOutsideDialogue } from "@basketikun/canvas-agent/reference-contract";
import { deriveSegmentReferenceBindings, alignPromptPictures } from "./segment-reference-bindings.js";
import { applySegmentReferenceOverrides, reconcileFormalCharacterGroupSelections } from "./clip-inputs.js";
import { entityStorageMap } from "./reference-storage.js";
import { characterRefsOf, propRefsOf } from "./shot-refs.js";
import { assetCoverage } from "./asset-coverage.js";
import { sharedAssetScanBatches } from "./shared-asset-scan.js";
import { checkPromptLength, type PromptLengthCheck } from "../canvas/model-video-capability.js";
import { productionSceneEntries, readEpisodeStoryBeats } from "@basketikun/canvas-agent/drama/production-contract";
import { dramaVideoResolutionToH3, dramaVideoPixels, type DramaVideoAspectRatio, type DramaVideoResolutionTier } from "@basketikun/canvas-agent/drama/video-resolution";
import { canonicalH3AspectRatio, h3MotionGroup } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { learnedRulesCompact } from "./learned-rules.js";
import { missingDialogue, quotedSourceLines, restoreQuotedSpeech } from "./shot-dialogue-backfill.js";
import { readAuthoredStoryboard } from "./authored-storyboard.js";
import { verifyWrittenSpeech } from "./clip-dialogue-window.js";
import { sharedAssetNodeMatchesSource } from "./shared-assets.js";

import { AsyncLocalStorage } from "node:async_hooks";
import { manualScriptPending, PipelineStore, PIPELINE_LEASE_TTL_MS as LEASE_TTL_MS, retryVersion, type JobRow, type PipelineRow, type PoolOccupant } from "./pipeline-store.js";
import { RENDER_INPUT_VERSION, type renderCommit } from "./pipeline/render-commit.js";
import { automaticDialogueAuditEnabled, automaticDialogueAuditIntent, canStartAutomaticDialogueAudit } from "./pipeline/auto-dialogue-audit.js";
import { findPipelineAssetEntityNode, generatedMediaStorageKey } from "./pipeline-asset-image.js";

import { executeClaim, backoffMs, PAUSED_BY_USER, RENDER_SUBMISSION_UNKNOWN, StaleClaimError, ScriptProposalReviewRequired, RejectedVideoSubmission, TaskObservationPending, jobObservationWait, isLegacyTaskObservationError, jobRetryBlockReason, isWorkflowVerificationFailure, retryTarget, StaleRetryError } from "./pipeline/execution.js";
import {
    BudgetReservations, type BudgetHold, type BudgetState,
    budgetReached, budgetTotals, DEFAULT_STEP_COST_MICROCREDITS, sumExternalHeld, sumExternalSpend, taskCostMicrocredits,
} from "./pipeline/budget.js";
import { recoverTasks, retireOrphans, type RecoveryPorts } from "./pipeline/recovery.js";
import { sampleApprovedFor, QueueIndex, episodeOf, type GateState, needsReview, SAMPLE_APPROVED_TARGET } from "./pipeline/gates.js";
import { MISSING_RUNNER_NODE, MissingRunnerNode } from "../engine-contract/runner-correction.js";
import { StaleSegmentStop, activeSegmentTextReceipt, matchesStopReceipt, segmentStopVersion, stopVideoReceipt } from "./pipeline/segment-stop.js";
import { archivedParentFailure, archivedVideoFailure, compareSegmentJobs, runnerCorrection, matchesVideoTask, readVideoSubmission, readWorkflowRevisionPins, standaloneVideoOutput, videoGroupReceipts, videoJobsByTarget, type VideoSubmission } from "./pipeline/video-submission.js";
import { sameWorkflowPin, workflowPinFor, WORKFLOW_REVISION_CHANGED, type WorkflowRevisionPins } from "../canvas/workflow-revision-pin.js";
import type { VideoReuseCandidate } from "./pipeline/video-reuse.js";
import type { ScheduledVideoDecisions } from "./pipeline/workflow-reuse.js";
import { ReviewConflict, reviewProjection, type ReviewReceipt, type ReviewProjection } from "./pipeline/episode-readiness.js";
import type { ExecutionBlocker } from "./execution-only.js";
import { segmentVideoPreflight, type PromptInputs } from "./pipeline/prompt-input.js";
import type { SegmentVideoDependencies } from "./pipeline/video-dependencies.js";
import { projectQueueStatus, jobAttempts, jobDurationMs } from "./pipeline/status.js";
import { activeEpisodeIds, activeVideoOwner, dispatchScope, hasSubmission, runOperation } from "./pipeline/dispatch-scope.js";
import { emptyStoryboardNeedsRequeue, EMPTY_STORYBOARD_REQUEUE_CAP } from "./pipeline/empty-storyboard.js";
import {
    type JobKind, type PoolName, STAGE_JOBS, DRAMA_LEVEL_JOBS, STAGE_LABEL, STAGE_REQUIRES,
    POOL_OF_KIND, costKindOf, MAX_ATTEMPTS_HARD,
} from "./pipeline/stages.js";

export { budgetReached, DEFAULT_STEP_COST_MICROCREDITS, sumExternalHeld, sumExternalSpend, taskCostMicrocredits } from "./pipeline/budget.js";
export { stallWatchdogDecision } from "./pipeline/execution.js";
export { PIPELINE_STAGES, PIPELINE_STAGE_SPECS, type PipelineStage } from "./pipeline/stages.js";
export { sampleBlocked, mediaHeld, needsReview } from "./pipeline/gates.js";
// ── 常量 ─────────────────────────────────────────────────────────────────
const DEFAULT_BASE_URL = "http://127.0.0.1:17370";
const TICK_MS = 3000;
// 同步 script-proposal 是一次完整 LLM 分场生成，实测 flash 档也要 3-10 分钟；
// 3 分钟会把正常在跑的请求 abort（This operation was aborted），作业重跑只是重复烧一次生成。
// 只对 Backend 自调用生效；失败仍走既有错误归一化与作业重试，不静默吞结果。
const HTTP_TIMEOUT_MS = 600_000;
const BIBLE_STEP_LABELS = { worldContext: "时空背景", characters: "角色", threeActs: "三幕和节奏", ending: "结局与卡点" } as const;
// 单段 H3 生成常需 20-40 分钟（十步采样），15 分钟会把正常在跑的段误判 TASK_TIMEOUT，
// 外层随后重提撞占用、重复出片。对齐引擎 canvas/engine-client.ts 的 DEFAULT_TIMEOUT_MS（60 分钟）。
export const TASK_TIMEOUT_MS = 60 * 60 * 1000;
/** 进程重启后 running 作业的执行上下文丢失；超过此时长未更新的作业需重新入队。
 *  必须大于 TASK_TIMEOUT_MS，否则 20-40 分钟的正常 H3 段会在等待期被当成僵尸回收。 */
// running 作业的「超时重排」阈值：必须大于最慢阶段的真实耗时（video 可达 40+ 分钟），
// 又不能像旧值 90 分钟那样让卡死作业占着阶段闸门一小时半。阶段卡死由 STAGE_STALL_MS 兜住，
// 这里只负责「进程挂了、没人收尾」的遗留行，取 45 分钟。
const STALE_JOB_TTL_MS = 45 * 60 * 1000;
/** 进程重启后的无任务号僵尸作业：内存执行 Promise 已随旧进程消失，无需等 45 分钟。 */
const STARTUP_ZOMBIE_TTL_MS = 60 * 1000;
const TASK_POLL_MS = 1200;
const DEFAULT_POOL_LIMIT = 4;

/**
 * 进程内全局图片出图闸：poolRunning 只按 assets「作业」计数，而每个 assets 作业内部还会
 * fan-out 一个并发出图 worker 池（poolLimitOf image，默认 4）；多集 assets 同时跑时会把同一批
 * 角色/场景/道具重复提交到单浏览器/云网页图片渠道（muse2api CDP），慢上游叠加超时重试会形成
 * 拥塞风暴。此闸在「真正提交并等待一张图」的粒度跨所有分集/作业限流，单浏览器渠道保持 1-2；
 * 若引擎层接了多个独立浏览器/账号，可用 IC_GLOBAL_IMAGE_CONCURRENCY 上调。
 */
const GLOBAL_IMAGE_GENERATION_CONCURRENCY = (() => {
    const n = Number(process.env.IC_GLOBAL_IMAGE_CONCURRENCY ?? "2");
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 2;
})();

class GlobalImageSemaphore {
    private permits: number;
    private readonly waiters: Array<() => void> = [];
    constructor(capacity: number) { this.permits = Math.max(1, Math.floor(capacity)); }
    acquire(): Promise<() => void> {
        if (this.permits > 0) {
            this.permits -= 1;
            return Promise.resolve(this.makeRelease());
        }
        return new Promise<() => void>((resolve) => {
            this.waiters.push(() => resolve(this.makeRelease()));
        });
    }
    private makeRelease(): () => void {
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const next = this.waiters.shift();
            // 有等待者时把槽位直接移交，不增加 permits（acquire 时已扣减），避免丢槽/重复释放。
            if (next) next();
            else this.permits += 1;
        };
    }
}

const globalImageGate = new GlobalImageSemaphore(GLOBAL_IMAGE_GENERATION_CONCURRENCY);
const DEFAULT_GLOBAL_LIMIT = 16;
/** 影策 dramaEpisodeWindow：同时最多 N 集在制；满窗时其它集的 queued 作业不派发（仍可见）。 */
const DEFAULT_EPISODE_WINDOW = 12;
const MAX_JOBS_PER_TICK = 32;
/** C5：段提示词精简 system prompt（对齐影策 SegmentCondenseSystemPrompt）。 */
const CONDENSE_SYSTEM_PROMPT = "你是 AI 短剧的视频提示词编辑。你只做精简：在不改变镜头结构、台词与表演的前提下删去重复和冗余描述，让提示词符合视频模型的字数上限。只输出精简后的提示词正文，不要任何解释、标题前缀或代码块。";
/** 六段式成稿的精简 system（英文六段名与 <d> 对白协议不能被中文精简模板压掉）。 */
const H3_CONDENSE_SYSTEM_PROMPT =
    "You are a MiniMax H3 six-section prompt editor. Condense only decoration and repetition; keep the six English section names, shot blocks/timecodes, <Picture N> tokens and every <d>[Chinese]... </d> line verbatim. Output ONLY the condensed plain-text six-section prompt, no explanation or markdown.";
/** 源剧本无对白时的运行期补写 system（实测有效版本，逐字使用）。 */
const DIALOGUE_SYSTEM_PROMPT =
    "你是短剧对白编剧。根据镜头素材稿，为每个有角色互动的镜头补写对白。" +
    "要求：1.仅使用素材稿中出现的角色；2.对白简短生活化有潜台词；" +
    "3.每镜头0-2句每句不超20字，无互动写（无台词）；4.严格输出JSON。";
/** C5：段提示词自动精简最多尝试次数（对齐影策 dramaPromptCondenseAttempts）。 */
const PROMPT_CONDENSE_ATTEMPTS = 3;

/** 持久化 reviewApproval → 审批闸门的对账间隔；后端 HTTP 尚未就绪时下一 tick 自动重试。 */
const REVIEW_RECONCILE_COOLDOWN_MS = 60_000;

/**
 * 影策 PromptRules 档位 → 提示词硬文本（与 web/use-studio-data.ts:975-987 手动路径同源）。
 * performance(1-10)/cameraDynamics(1-10) 各映射成 5 档文字，注入 SegmentWriterInput.style/cameraMotion。
 * 越界值收敛到 1-10；缺省按 5（自然档）。导出便于单测锁定档位边界。
 */
export function performanceStyleText(value: number | undefined): string {
    const perf = Math.max(1, Math.min(10, Number(value ?? 5)));
    return perf <= 2 ? "表演克制内敛，情绪只在眼神与细微表情变化"
        : perf <= 4 ? "表演自然收敛，情绪变化有分寸不夸张"
        : perf <= 6 ? "表演自然到位，情绪变化落在线条与呼吸上，像在演戏"
        : perf <= 8 ? "表演投入饱满，情绪外放但有层次，面部表情与肢体同步"
        : "表演强烈张力，情绪大幅起伏，表情与身体语言充分夸张";
}

/** 运镜动感(1-10) → 5 档运镜风格文字（与手动路径 use-studio-data.ts:983-987 同源）。 */
export function cameraMotionStyleText(value: number | undefined): string {
    const cam = Math.max(1, Math.min(10, Number(value ?? 5)));
    return cam <= 2 ? "运镜以稳定静态机位为主，几乎不运动"
        : cam <= 4 ? "运镜克制，仅缓慢推拉，稳而有分寸"
        : cam <= 6 ? "运镜有明确动机，稳中带动感，跟随人物动作"
        : cam <= 8 ? "运镜灵活，推拉摇移配合节奏，增强画面动势"
        : "运镜强烈动感，跟拍环绕甩镜并用，节奏凌厉";
}

/** 从 SKILL.md 抽出可作为 instruction 的方法要点（对齐前端 studio-skill-picker.tsx:35 skillInstruction，1900 字上限）。 */
function skillInstructionFromMarkdown(content: string, title: string): string {
    const text = String(content || "").replace(/\r\n/g, "\n");
    const fmMatch = text.match(/^---\n([\s\S]*?)\n---/);
    const desc = fmMatch ? (fmMatch[1].match(/^description:\s*(.+)$/m)?.[1] || "").trim() : "";
    let body = fmMatch ? text.slice(fmMatch[0].length) : text;
    body = body.replace(/^#+\s*/gm, "").replace(/```[\s\S]*?```/g, "").replace(/\n{2,}/g, "\n").trim();
    return [`写作方法参考「${title}」`, desc ? `方法意图：${desc}` : "", body].filter(Boolean).join("\n").slice(0, 1900);
}

/** 环境性失败：恢复环境后应自动重排，不该把整条段级链永久卡死。 */
const sharedImageClaims = new Map<string, Promise<string>>();
const sharedRegistrationTails = new Map<string, Promise<void>>();
async function serializeSharedRegistration<T>(dramaId: string, operation: () => Promise<T>): Promise<T> {
    const before = sharedRegistrationTails.get(dramaId) || Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = before.catch(() => {}).then(() => gate);
    sharedRegistrationTails.set(dramaId, tail);
    await before.catch(() => {});
    try { return await operation(); }
    finally { release(); if (sharedRegistrationTails.get(dramaId) === tail) sharedRegistrationTails.delete(dramaId); }
}
export async function shareAssetImageInFlight(key: string, operation: () => Promise<string>): Promise<string> {
    const pending = sharedImageClaims.get(key);
    if (pending) return pending;
    const task = Promise.resolve().then(operation);
    sharedImageClaims.set(key, task);
    try { return await task; } finally { if (sharedImageClaims.get(key) === task) sharedImageClaims.delete(key); }
}
const RECOVERABLE_FAILURE_PATTERN = /RESOURCE_BUSY_CIRCUIT|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|提交 ComfyUI 工作流失败|HTTP 5\d\d|engine offline/i;
/** 同一作业每进程最多自愈次数：引擎长期离线时不无限重排。 */
const MAX_BLOCKER_RECOVERIES = 5;

const errText = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * 画布实体节点上已存在的参考图（角色主图 / 场景图 / 道具图 / 通用 image）。
 * runAssets 的幂等判据之一：制作稿 draft.assets 会被 compile/apply 重建清空，
 * 但实体节点上的图不会，所以这里读真实产物，避免把现成图当「没生成」反复重出。
 */
function assetEntityReferenceKey(node: Record<string, unknown> | null | undefined): string {
    if (!node || typeof node !== "object") return "";
    const meta = (node.metadata && typeof node.metadata === "object" ? node.metadata : {}) as Record<string, unknown>;
    const keyOf = (value: unknown): string => {
        if (!value || typeof value !== "object") return "";
        const row = value as Record<string, unknown>;
        return String(row.storageKey || row.content || "").trim();
    };
    if (String(node.type || "") === "character") {
        const images = Array.isArray(meta.characterImages) ? meta.characterImages : [];
        const primary = Number(meta.characterPrimaryIndex || 0);
        return keyOf(images[primary]) || keyOf(images[0]) || keyOf(meta);
    }
    if (String(node.type || "") === "scene") return keyOf(meta.sceneImage) || keyOf(meta);
    if (String(node.type || "") === "prop") return keyOf(meta.propImage) || keyOf(meta);
    return keyOf(meta);
}

/**
 * runAssets 的幂等判据（可单测纯函数）：制作稿 draft 已有 storageKey，或画布实体节点上已有参考图，
 * 都算「已就绪」→ 跳过重出并计入 skipped（抵扣为正常成功）；只有两处都空才真正需要生成。
 */
export function assetHasReference(input: { draftStorageKey?: string; node?: Record<string, unknown> | null }): boolean {
    if (String(input.draftStorageKey || "").trim()) return true;
    return Boolean(assetEntityReferenceKey(input.node));
}

export type PromptShotRef = {
    /** 扁平化全局序号，LLM JSON 里的 index 用这个（不是 shotId、不是画布 clip.id）。 */
    index: number;
    /** 制作稿 shots[].id，派生 utterance.start.shotId 用这个。 */
    shotId: string;
    visual: string;
    title: string;
    camera: string;
    characters: string[];
};

const rowsOf = (value: unknown): Array<Record<string, any>> =>
    Array.isArray(value) ? value.filter(item => item && typeof item === "object") as Array<Record<string, any>> : [];
const textOf = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const listOf = (value: unknown): string[] => Array.isArray(value)
    ? value.map(textOf).filter(Boolean)
    : textOf(value).split(/[,，、;；|]/).map(item => item.trim()).filter(Boolean);

/** 去掉「巨蟒（妻）」这类括号后缀，避免别名污染说话人名。 */
const cleanName = (value: unknown): string => textOf(value).replace(/[（(][^）)]*[）)]/g, "").replace(/^[、,，\s]+|[、,，\s]+$/g, "");

/**
 * 归一比较键（抄影策 internal/production/timing.go NormalizeName）：
 * 小写 + 去首尾空白 + 去所有空格/标点/符号，使「妻，」「 妻 」「Narrator」归到同一稳定 key。
 */
export function normalizeName(value: unknown): string {
    return String(value ?? "").toLowerCase().trim().replace(/[\s\p{P}\p{S}]/gu, "");
}

/**
 * 全剧已建档角色索引：asset_plan(character) 的 id 是稳定资产身份，character_registry
 * 的 id 是实体身份。两者都保留，供缺角色登记的分集复用，避免「本集注册表空 → 镜头无角色 → 图绑不上」。
 * 只读真实登记，不按名字凭空造身份。
 */
export type KnownCharacter = { name: string; aliases: string[]; id: string; entityId: string };
export function knownCharactersFromSources(sources: Array<Record<string, any> | undefined>): KnownCharacter[] {
    const result: KnownCharacter[] = [];
    const seen = new Set<string>();
    const add = (name: unknown, aliases: unknown, id: unknown, entityId: unknown) => {
        const canonical = textOf(name);
        if (!canonical) return;
        const key = normalizeName(canonical);
        if (!key || seen.has(key)) return;
        seen.add(key);
        let list: string[] = [];
        if (Array.isArray(aliases)) list = aliases.map(textOf).filter(Boolean);
        else if (typeof aliases === "string") list = aliases.split(/[,，、]/).map(item => item.trim()).filter(Boolean);
        result.push({ name: canonical, aliases: list, id: textOf(id), entityId: textOf(entityId) });
    };
    for (const source of sources) {
        for (const row of rowsOf(source?.asset_plan)) {
            if (textOf(row.kind ?? row.asset_kind) !== "character") continue;
            add(row.asset_name ?? row.name, row.aliases ?? row.alias, row.id ?? row.asset_id, row.entity_id);
        }
        for (const row of rowsOf(source?.character_registry)) {
            let aliases: unknown = row.aliases ?? row.alias;
            if (!aliases && row.identity) {
                try {
                    const identity = typeof row.identity === "string" ? JSON.parse(row.identity) : row.identity;
                    aliases = identity?.aliasNames ?? identity?.aliases;
                } catch { /* identity 非 JSON 时忽略 */ }
            }
            add(row.name ?? row.characterName, aliases, row.id, row.id);
        }
    }
    return result;
}

/** 把跨集复用的角色登记转成拆镜可用的 registry/asset_plan 种子；id 全部来自真实登记或按名字稳定派生。
 *  `sharedSources` 命中时（名字/别名对上共享画布角色）把计划行标成共享来源：本集实体节点建成
 *  write-through 引用而不是又建一份独立档案，这是「同一个人全剧只有一份档案」的源头保证。 */
export function buildReusedCharacterSeeds(known: KnownCharacter[], hash: (value: string) => string,
    sharedSources?: Map<string, { dramaId: string; assetId: string; sourceProjectId: string; sourceNodeId: string }>): Array<{ registry: Record<string, any>; plan: Record<string, any> }> {
    return known.map(item => {
        const entityId = item.entityId || `entity-character-${hash(item.name)}`;
        const assetId = item.id || `asset-character-${hash(`character:${item.name}`)}`;
        const appearance = `「${item.name}」的参考图，复用本剧已建档设定。`;
        const shared = sharedSources
            ? [item.name, ...item.aliases].map(alias => sharedSources.get(normalizeName(alias))).find(candidate => candidate?.assetId === item.id)
            : undefined;
        return {
            registry: { id: entityId, name: item.name, aliases: item.aliases },
            plan: { id: assetId, kind: "character", entity_id: entityId, asset_name: item.name, version: "v1", status: "planned",
                description: appearance, purpose: appearance, depends_on: [], ...(shared ? { sharedSource: shared } : {}) },
        };
    });
}

/**
 * 把分镜阶段设计出的场景正式登记为 scene_registry + asset_plan(kind=scene)。
 * 场景设计权归分镜（L1 的 sceneName / environmentId + L2 首镜 imagePrompt 的环境陈设与光线），
 * 剧本场次只负责正文归属，绝不反过来拿章节标题编造「空置场景」。
 * 只填空、不覆盖已有登记，保护用户已建场景卡与参考图。
 */
export function buildSceneSeedsFromStoryboard(
    scenes: Array<{ sceneName?: string; environmentId?: string; beats?: Array<{ imagePrompt?: string; visual?: string }> }> | undefined,
    source: Record<string, any> | undefined,
    hash: (value: string) => string,
): Array<{ registry: Record<string, any>; plan: Record<string, any> }> {
    const regRows = rowsOf(source?.scene_registry);
    const planRows = rowsOf(source?.asset_plan).filter(row => String(row?.kind || row?.asset_kind || "").toLowerCase() === "scene");
    const knownIds = new Set([...regRows.map(row => textOf(row?.id)), ...planRows.map(row => textOf(row?.entity_id))].filter(Boolean));
    const knownNames = new Set([...regRows, ...planRows]
        .map(row => normalizeName(textOf(row?.name || row?.asset_name || row?.location)))
        .filter(Boolean));
    // sceneName 缺失时不得把内部稳定 ID 当自然语言名称写进 scene_registry/画面指令。
    const internalIdName = /^(?:entity(?:-scene)?|env|scene|asset|share(?:d)?)-[a-z0-9-]+$/i;
    const scriptNames = new Map(rowsOf(source?.script_scenes)
        .filter(row => textOf(row?.scene_id) && textOf(row?.scene_name || row?.title))
        .map(row => [textOf(row.scene_id), textOf(row.scene_name || row.title)]));
    const seen = new Set<string>();
    const seenNames = new Set<string>();
    return (Array.isArray(scenes) ? scenes : []).flatMap(scene => {
        const entityId = textOf(scene?.environmentId).trim();
        const supplied = textOf(scene?.sceneName).trim();
        const name = !supplied || supplied === entityId || internalIdName.test(supplied)
            ? (scriptNames.get(entityId) || "") : supplied;
        if (name === entityId || internalIdName.test(name)) return [];
        const key = normalizeName(name);
        if (!entityId || !name || !key || knownIds.has(entityId) || knownNames.has(key) || seen.has(entityId) || seenNames.has(key)) return [];
        seen.add(entityId);
        seenNames.add(key);
        // 场景设定直接取本场景首镜的分镜画面设计，不写「空置场景」占位文案。
        const designed = (scene?.beats || []).map(beat => textOf(beat?.imagePrompt || beat?.visual).trim()).find(Boolean) || "";
        const description = designed.slice(0, 600);
        const assetId = `asset-scene-${hash(`scene:${name}`)}`;
        return [{
            registry: { id: entityId, name, location: name,
                ...(description ? { description, prompt_description: description } : {}) },
            plan: { id: assetId, kind: "scene", entity_id: entityId, asset_name: name, version: "v1",
                status: "planned",
                description: description || `「${name}」的场景参考图。`,
                purpose: description || `「${name}」的场景参考图。`,
                depends_on: [] },
        }];
    });
}

const NARRATOR_KEYS = new Set(["旁白", "narrator", "画外音"]);

/** 旁白判定（抄影策 timing.go IsNarrator）：归一后命中 旁白/narrator/画外音。 */
export function isNarrator(speaker: unknown): boolean {
    return NARRATOR_KEYS.has(normalizeName(speaker));
}

/**
 * 角色别名索引（抄影策 timing.go CastIndex）：归一 key → 标准名，一个标准名可注册多个别名。
 *
 * 注册来源：names 里的标准名（原写法 + cleanName 去括号写法）优先占位；
 * 再叠加 character_registry[].aliases/alias、asset_cards、subject_registry 里的别名，
 * 全部指向同一标准名（若该标准名命中 names 则以 names 里的写法为准，保证 speaker 仍是已知角色）。
 * source 无 aliases 数据时，仅凭 names 也能把去括号写法与去空格标点写法归一到同一角色。
 */
export function buildCastIndex(source: Record<string, any> | undefined, names: string[]): Map<string, string> {
    const index = new Map<string, string>();
    const register = (key: unknown, canonical: string) => {
        const normalized = normalizeName(key);
        if (normalized && canonical && !index.has(normalized)) index.set(normalized, canonical);
    };
    // 标准名优先：names 先注册，别名不得覆盖。
    for (const name of names) {
        const canonical = cleanName(name) || textOf(name);
        if (!canonical) continue;
        register(name, canonical);        // 原写法（归一后）
        register(canonical, canonical);   // cleanName 去括号写法（归一后）
    }
    const canonicalInNames = (value: unknown): string => {
        const cleaned = cleanName(value);
        return names.find(name => cleanName(name) === cleaned) || cleaned;
    };
    for (const row of rowsOf(source?.character_registry)) {
        const canonical = canonicalInNames(row.name ?? row.characterName);
        if (!canonical) continue;
        register(canonical, canonical);
        for (const alias of listOf(row.aliases ?? row.alias)) register(alias, canonical);
    }
    for (const row of rowsOf(source?.asset_cards)) {
        const kind = textOf(row.asset_kind ?? row.kind);
        if (kind && kind !== "character") continue;
        const canonical = canonicalInNames(row.asset_name ?? row.name ?? row.character_name);
        if (!canonical) continue;
        register(canonical, canonical);
        for (const alias of listOf(row.aliases ?? row.alias)) register(alias, canonical);
    }
    for (const row of rowsOf(source?.subject_registry)) {
        const kind = textOf(row.kind);
        if (kind && kind !== "character") continue;
        const canonical = canonicalInNames(row.name);
        if (!canonical) continue;
        register(canonical, canonical);
        for (const alias of listOf(row.aliases ?? row.alias)) register(alias, canonical);
    }
    return index;
}

/**
 * 已知角色名真值优先级：character_registry → asset_cards(仅 character 类) → subject_registry(仅 character)，
 * 蟒妻这类注册表全空时，从 script_scenes 表头「场N｜场景｜时段｜崇良、妻｜动作」第4列兜底；
 * 最后用 shot.visual/title 只做「已知名字是否出现在该镜头」的匹配，不发明新名字。
 */
export function knownCharacterNames(source: Record<string, any>, shots: Array<Record<string, any>>): string[] {
    const names: string[] = [];
    const seen = new Set<string>();
    const add = (value: unknown) => {
        const name = cleanName(value);
        if (name && Array.from(name).length <= 12 && !seen.has(name)) { seen.add(name); names.push(name); }
    };
    for (const row of rowsOf(source?.character_registry)) {
        add(row.name); add(row.characterName);
        for (const alias of listOf(row.aliases ?? row.alias)) add(alias);
    }
    for (const row of rowsOf(source?.asset_cards)) {
        const kind = textOf(row.asset_kind ?? row.kind);
        if (kind && kind !== "character") continue;
        add(row.asset_name ?? row.name ?? row.character_name);
    }
    for (const row of rowsOf(source?.subject_registry)) {
        const kind = textOf(row.kind);
        if (kind && kind !== "character") continue;
        add(row.name);
    }
    for (const scene of rowsOf(source?.script_scenes)) {
        for (const line of textOf(scene.text).split(/\r?\n/)) {
            const cols = line.split("｜");
            if (cols.length < 4 || !/^场\s*\d+/.test(cols[0].trim())) continue;
            for (const part of cols[3].split(/[、,，/]/)) add(part);
        }
    }
    const allText = shots.map(shot => `${textOf(shot?.title)} ${textOf(shot?.visual)}`).join(" ");
    return names.filter(name => allText.includes(name));
}

/** 按 segments.shot_ids 顺序扁平化 shots，index 全局递增；缺失的 shotId 直接跳过（对白注入仍按 shotId）。 */
export function flattenPromptShots(
    segments: Array<Record<string, any>>,
    shotById: Map<string, Record<string, any>>,
    names: string[],
): PromptShotRef[] {
    const out: PromptShotRef[] = [];
    let index = 0;
    for (const segment of segments) {
        for (const rawId of Array.isArray(segment?.shot_ids) ? segment.shot_ids : []) {
            const shotId = String(rawId || "");
            const shot = shotById.get(shotId);
            if (!shot) continue;
            // 影策分镜没有「画面描述」字段：新稿的画面正文只写在 action，visual 可能是空的。
            // 这里必须回落到 action，否则整集镜头会被 `continue` 丢掉，段提示词拿不到任何镜头。
            const visual = textOf(shot.visual) || textOf(shot.action);
            if (!visual) continue;
            const title = textOf(shot.title);
            const camera = textOf(shot?.camera?.description);
            out.push({
                index: index++, shotId, visual, title, camera,
                characters: names.filter(name => visual.includes(name) || title.includes(name)),
            });
        }
    }
    return out;
}

/** 补写 user prompt：素材稿只喂 shots[].visual/title/camera + 已知角色名，输出严格 JSON。 */
export function buildDialogueUserPrompt(shots: PromptShotRef[], names: string[]): string {
    return [
        "镜头素材稿（index 是唯一编号；无角色互动或纯环境镜头不要输出该 index）：",
        ...shots.map(shot => `#${shot.index}｜${shot.title || "镜头"}｜出场：${shot.characters.join("、") || "无已知角色"}｜画面：${shot.visual}${shot.camera ? `｜运镜：${shot.camera}` : ""}`),
        `可用角色（speaker 只能用这里的名字）：${names.join("、")}`,
        "严格输出 JSON，不要任何解释或代码块：{\"shots\":[{\"index\":0,\"speaker\":\"崇良\",\"text\":\"...\"}]}",
        "每个 index 最多一条；text 为空或无台词的镜头不要出现在 shots 数组里。",
    ].join("\n");
}

/**
 * 解析补写回包 → 内存 utterances（形如 { start: { shotId }, speaker, text }，与现有 find 兼容）。
 * 容错：```json 围栏 / 前后闲聊 / 字段缺失 / index 越界 / speaker 未登记 / 单句超20字 / 多于2句，均逐条过滤。
 * 结构性失败（无 JSON、无 shots、解析异常）抛错，由调用方 warn 降级。
 */
export function parseDerivedUtterances(
    raw: string,
    shots: PromptShotRef[],
    names: string[],
    castSource?: Record<string, any>,
): Array<Record<string, any>> {
    const source = String(raw || "");
    const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fenced ? fenced[1] : source;
    const begin = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (begin < 0 || end <= begin) throw new Error("DIALOGUE_JSON_MISSING");
    const parsed = JSON.parse(body.slice(begin, end + 1)) as Record<string, any>;
    const rows: Array<Record<string, any>> = Array.isArray(parsed?.shots) ? parsed.shots : [];
    if (!rows.length) throw new Error("DIALOGUE_JSON_EMPTY");
    const byIndex = new Map(shots.map(shot => [shot.index, shot]));
    const castIndex = buildCastIndex(castSource, names);
    const canonical = (value: string): string => {
        // 旁白 speaker 保留，不当作未登记角色丢弃（影策 IsNarrator）。
        if (isNarrator(value)) return "旁白";
        // 影策 CastIndex：归一 key 精确查表，命中即返回标准名。
        const byKey = castIndex.get(normalizeName(value));
        if (byKey) return byKey;
        // 降级：原精确 + 包含匹配，保留对旧行为的兼容。
        const exact = names.find(name => name === value);
        if (exact) return exact;
        return names.find(name => name.length >= 1 && (value.includes(name) || name.includes(value))) || "";
    };
    const out: Array<Record<string, any>> = [];
    const seen = new Set<string>();
    for (const row of rows) {
        const ref = byIndex.get(Number(row?.index));
        if (!ref || seen.has(ref.shotId)) continue;
        const speaker = canonical(textOf(row?.speaker));
        if (!speaker) continue;
        const sentences = textOf(row?.text)
            .split(/[。！？!?；;]/).map(item => item.trim()).filter(Boolean).slice(0, 2)
            .filter(item => Array.from(item).length <= 20);
        if (!sentences.length) continue;
        seen.add(ref.shotId);
        out.push({ start: { shotId: ref.shotId }, speaker, text: sentences.join("。") + "。" });
    }
    return out;
}

/** 段无真参考图绑定时清除模型编造的「参考图N / 参考图1-5 / 参考图编号」。 */
export function sanitizeNoReferencePrompt(text: string): string {
    return mapH3PromptOutsideDialogue(String(text || ""), part => part
        .replace(/（[^）]{0,16}参考图[^）]{0,16}）/g, "")
        .replace(/@?参考图\s*\d+(?:\s*[-~—至到、,，]\s*\d+)*/g, "已设定的角色形象")
        .replace(/参考图编号/g, "已设定的角色形象")
        .replace(/以参考图为准/g, "以已设定的角色形象为准")
        .replace(/参考图/g, "已设定的角色形象"));
}

export { segmentVideoPreflight } from "./pipeline/prompt-input.js";

// ── 编排器 ───────────────────────────────────────────────────────────────

/** 一次暂停的可观测结果（GET /pipeline/status 的 pause.lastResult 原样返回）。 */
export type DramaPipelinePauseReport = {
    reason: string;
    at: string;
    /** 被退回 queued 的在跑流水线作业数。 */
    pausedJobs: number;
    /** 本次成功请求取消的画布任务数（含队列里的）。 */
    canceledTasks: number;
    /** 其中原本处于 queued 的画布任务数。 */
    canceledQueuedTasks: number;
    /** 已在取消前到达终态、无需再取消的任务数。 */
    alreadyTerminal: number;
    /** 取消失败数；失败明细见 failures。 */
    failedTasks: number;
    failures: Array<{ taskId: string; error: string }>;
    /** 取消预算耗尽提前结束时为 true（剩余任务仍在跑，只能等它跑完）。 */
    truncated: boolean;
};

/** Optional in-process reader for the Backend's own read-only queue projection. */
export type StudioSegmentQueueReader = {
    listEpisodes(dramaId: string): Array<{ id: string; episodeNumber: number; canvasId: string | null }>;
    reusableScheduledVideos?(projectId: string, candidates: VideoReuseCandidate[], params: Record<string, unknown>): Promise<ScheduledVideoDecisions> | ScheduledVideoDecisions;
    readVideoDependencies?(episodeId: string): SegmentVideoDependencies;
    readPromptInputs?(episodeId: string, includeHistoricalTarget?: string, executionOnly?: boolean): PromptInputs;
    readSampleFingerprint?(episodeId: string): string | undefined;
    verifyVisualRepair?(dramaId: string, episodeId: string, targetId: string, intent: {basis: string; editOperationId?: string}): void;
    /** Real backend provides this reader; small legacy/test adapters may not. */
    versionedReview?: boolean;
    readEpisode(episodeId: string): { segments: Array<Record<string, unknown>>; canvasSegmentIds: ReadonlyMap<string, string>; canvasNodeIds?: ReadonlyMap<string, string>;
        readVideoDependencies?: () => SegmentVideoDependencies; readPromptInputs?: () => PromptInputs };
};

export type EpisodeVideoRequest = {
    operationId: string; model?: string; resolution?: DramaVideoResolutionTier; aspectRatio?: DramaVideoAspectRatio; forceRegenerate: boolean; executionOnly?: boolean;
};

type ExecutionOnlyPlan = EpisodeVideoRequest & { canvasId: string; sourceHash?: string; fingerprints?: Record<string,string>; params?: Record<string,unknown>; };

export type DramaPipelineOptions = {
    events?: import("../events.js").BackendEventBus;
    concat?: Pick<import("../engine-contract/video-concat.js").VideoConcatBackend, "run">;
    store: PipelineStore;
    token: string;
    baseUrl?: string;
    segmentQueueReader?: StudioSegmentQueueReader;
    commitRender?: ReturnType<typeof renderCommit>;
    /** Ordinary production may finish with selected clips; explicit frozen deliveries keep their render contract. */
    autoFinalCompose?: boolean;
    /** Runs the versioned approval guard immediately before creating the actual H3 task. */
    startReviewedSegmentVideo?: (command: Record<string, unknown>, expectedWorkflowRevisions: WorkflowRevisionPins | undefined,
        targets: Readonly<Record<string, string>>, verify: () => void) => Promise<{taskId: string}>;
    /** Backend-only generation entry for the scheduler's verified workflow intent. */
    startPinnedSegmentVideo?: (command: Record<string, unknown>, pins: WorkflowRevisionPins, targets: Readonly<Record<string, string>>) => Promise<{ taskId: string }>;
    /** 文本模型解析（导演引擎优先，generateText 每次调用时取最新值）；可传剧目步骤模型作回退。 */
    resolveTextModel?: (override?: string) => string;
    /** 资产参考图默认模型解析（ai.config.imageModel）；制作设置 imageModelsByKind 可逐类型覆盖。 */
    resolveImageModel?: () => string;
    /** C5：按视频模型读取提示词字数上限真值（ai.config 登记的 promptMaxChars）；无登记返回 undefined=不限制。 */
    resolveVideoPromptMaxChars?: (modelValue: string) => number | undefined;
    /** 全局并发上限（默认 16）。 */
    poolLimit?: number;
    /** 全局并发上限（默认 16）。 */
    globalLimit?: number;
    /** 运行期设置持久化（runtime_settings）：重载后能恢复上次下发的制作设置。 */
    settings?: { get: (key: string) => unknown; set: (key: string, value: unknown) => void };
    /**
     * 账号级在途任务计数（含画布等其他任务，对齐影策 ActiveTaskLimit）。
     * 注入真实任务中心计数；没有注入时回退到进程内 active，保持单测与旧部署行为。
     */
    countActiveTasks?: () => number | Promise<number>;
    /** Production runs against one SQLite ledger; guard occupancy on the atomic job claim. */
    enforceDatabaseAccountLimit?: boolean;
    readRecoveryTask?: (taskId: string) => ReturnType<RecoveryPorts["readTask"]>;
    /**
     * 手动归档分集解析：返回该剧目已归档的 episodeId 集合。
     * 归档集按「已完成」对待——重试、待办统计、段队列一律跳过，避免点「全部重试」把冻结的集重新拉起来跑。
     */
    resolveArchivedEpisodes?: (dramaId: string) => Set<string> | Promise<Set<string>>;
};

/** 写作技能引用（对齐前端 SkillRef；content/instruction 允许前端预解析后直传，免后端再查技能库）。 */
export type DramaPipelineTextSkill = {
    name: string;
    title?: string;
    path?: string;
    content?: string;
    instruction?: string;
};

/** 制作设置按剧目下发的运行期选项（与影策制作台设置页一一对应；不落 pipeline SQLite，重启后需重新下发）。 */
export type DramaPipelineRuntimeOptions = {
    /** 仅供本集手动重拆，逐字稿按本集绑定章节校验。 */
    authoredStoryboard?: unknown;
    /** 排空开关（影策 IsDraining）：false=不再派发新作业，在途按终态收敛。默认 true。 */
    acceptingWork?: boolean;
    /** 文字步骤模型（拆镜/提取/提示词），覆盖后端全局文本模型。 */
    storyboardModel?: string;
    assetExtractModel?: string;
    videoPromptModel?: string;
    /** 每步思考等级，写进 /canvas/generation 的 params.reasoningEffort。 */
    textThinking?: { plan?: string; storyboard?: string; extract?: string; prompt?: string };
    /** 影策 PromptRules：表演强度 1-10（前端设置项原名 performanceIntensity 兼容别名）。runPrompts 映射成 5 档文字注入 style。 */
    performance?: number;
    performanceIntensity?: number;
    /** 影策 PromptRules：运镜动感 1-10。runPrompts 映射成 5 档文字注入 cameraMotion。 */
    cameraDynamics?: number;
    /** 开篇钩子/结尾悬念：透传给 script-proposal 作为创作方向（手动改编同源）。 */
    hook?: string;
    cliffhanger?: string;
    /** 写作技能引用：拆镜(storyboard)/提示词(prompt) 步骤真实注入方法要点。 */
    textSkills?: { extract?: DramaPipelineTextSkill | null; storyboard?: DramaPipelineTextSkill | null; prompt?: DramaPipelineTextSkill | null };
    /** 分集规划/剧本提案模型（影策 planModel）：透传给 script-proposal 的 model。 */
    planModel?: string;
    bibleModel?: string;
    scriptModel?: string;
    /** 参考图分辨率档位（影策 imageResolution）：1k/2k/4k，dispatcher 换算成像素 size。 */
    imageResolution?: "1k" | "2k" | "4k";
    /** 剧目级段视频分辨率档位（影策 videoResolution）：480p/720p/900p/1080p，短边像素；空串=跟随模型默认。真实写进 H3 段 aspectRatio+megapixels。 */
    videoResolution?: DramaVideoResolutionTier | "";
    /** 剧目级画幅（影策 final-view aspectRatioValue）：16:9 横屏 / 9:16 竖屏，与 videoResolution 联动。 */
    videoAspectRatio?: DramaVideoAspectRatio;
    /** 样片模式：第 1 集自动出片，成片获批后才放行其余集。 */
    sampleMode?: boolean;
    /** 预算上限（影策 budgetMicrocredits，微积分）：0/不设=不限；累计生成花费达限自动暂停流水线。 */
    budgetMicrocredits?: number;
    /** 段视频自选模型（写进 H3 节点 params.selectedVideoModel）。 */
    videoModel?: string;
    /** 参考图模型按资产类型写入各集 production.settings.imageModelsByKind。 */
    imageModelsByKind?: { character?: string; scene?: string; prop?: string };
    /** 每段最多参考图上限（H3 契约硬上限内收窄，0=不限制）。 */
    referenceLimit?: number;
    /** 并行出片：各段独立、不带尾帧首帧。 */
    independent?: boolean;
    /** 分镜规则（软约束并入拆镜/提示词 prompt）。 */
    storyboardRules?: {
        episodeSeconds?: number;
        segmentMode?: "auto" | "fixed" | "range";
        segmentRange?: { min: number; max: number };
        dialogueDensity?: string;
        transitionMode?: string;
        transitionMs?: number;
        pacing?: string;
    };
    /** 影策单值并发：text/image/video/render 四池各自按它独立计数（1-16）。 */
    concurrency?: number;
    /** 影策在制集并行窗口：同时最多 N 集在制（>=1，默认 12）。 */
    episodeWindow?: number;
    /** 参考图提示词模板（角色/场景/道具/默认）；空表示沿用内置方案模板。 */
    assetPromptTemplates?: AssetPromptTemplates;
};

export type DramaPipelineStartOpts = {
    reviewMode: "auto" | "sample" | "every";
    mediaMode: "auto" | "manual";
    /** 制作设置：可选的逐剧目运行期覆盖。 */
    options?: DramaPipelineRuntimeOptions;
    /**
     * 显式指定的分集：本次 start 是「用户亲手点了这些集开始」，plan 对它们放宽
     * 「已有分镜的老集不再自动编排」闸门（老集未成片时能继续补齐下游阶段）。
     * 不传时继续本流水线已开工的集，但不自动补排没有拆镜作业历史的旧集。
     */
    episodes?: string[];
};

/** runPrompts 可选项：forceRewrite=true 时忽略画布已有 prompt，强制重写每一段。
 *  onlyIndexes 限定只写指定段（0 起，对齐影策 RequestDramaSegmentPrompts 的选段能力）——
 *  整集重写是同步长任务，44 段会因 HTTP 空闲连接超时只写前几段；选段可分批断点续跑。 */
export interface RunPromptsOptions {
    forceRewrite?: boolean;
    onlyIndexes?: number[];
    /** Persisted jobs must identify the Clip by stable production target, never by array position. */
    onlySegmentId?: string;
    /** Republish the saved result of the exact target without invoking a text model. */
    recoveredText?: string;
}

/**
 * 判断一段 prompt 是否已是完整 H3 六段式。旧制作台遗留模板以「第N段视频《…》」开头、
 * 含「【视觉与首帧】」和 9:16；残稿（模型提前收尾、尾随 [detailed_description_placeholder]、
 * 后三段缺失）也含 subject_definitions/summary/detailed_description 字面，旧三标记判据会误放行。
 * 改走 segment-writer 的 validateH3SixSectionPrompt 单点：六段齐全非空且无 *_placeholder。
 * 非 forceRewrite 时只有完整六段才跳过，避免旧格式/残稿段被永久跳过、混在交付里。
 */
function isH3Prompt(text: string): boolean {
    return validateH3SixSectionPrompt(text).ok;
}

type SceneOccurrence = { id: string; environmentId: string; title: string };
type GenerationEnvironment = { id: string; name: string };
type SceneBearingShot = { id: string; scene_id: string; sceneEnvironmentId?: string };

/**
 * 把模型按「具体场景实体」生成的镜头，归一到剧本场次 occurrence 的环境 id。
 * 剧本场次 occurrence 与场景实体是两套身份：replace_director_scene_storyboard 只认前者，
 * 且要求 shot.scene_id 等于该 occurrence 的 environmentId；实体 id 应留在 sceneEnvironmentId，
 * 由 toSceneStoryboardOps 写进 shotInputs.sceneAssetId 供图片绑定。
 * 找不到可靠映射时保持原值，让后端校验明确拒绝，不猜一个场次。
 */
export function alignPlannedShotScenes<T extends SceneBearingShot>(
    shots: T[],
    scenes: SceneOccurrence[],
    environments: GenerationEnvironment[],
): T[] {
    const byEnvironment = new Map(scenes.map(scene => [String(scene.environmentId), scene]));
    return shots.map(shot => {
        const envId = String(shot.scene_id || "");
        if (byEnvironment.has(envId)) return shot;
        const entityName = environments.find(env => env.id === envId)?.name || "";
        const matched = scenes.find(scene => scene.environmentId === envId || (entityName && scene.title === entityName))
            ?? (scenes.length === 1 ? scenes[0] : undefined);
        if (!matched) return shot;
        return { ...shot, sceneEnvironmentId: envId, scene_id: String(matched.environmentId) };
    });
}

/**
 * 对齐影策：拆镜时把本集角色/场景/道具登记为 subject，并在每个 shot 上写 subject_usages。
 * 按集核查据此从结构化引用解析资产（而不是靠画面文字猜），状态才能反映真实附图请求。
 * 只在已有草稿上随清稿批次一起写；首次建稿走既有初始化流程，不在这里覆盖整份源稿。
 */
/** 只把能证明「成功任务 + 归档结果」的图片绑到 subject；上传图/无 provenance 的图跳过，否则编译会硬拒绝。 */
export async function provenLookAssets(canvasId: string, assets: Record<string, unknown>, request: (method: string, path: string) => Promise<any>): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const [assetId, raw] of Object.entries(assets || {})) {
        const asset = raw as Record<string, any>;
        const nodeId = String(asset.nodeId || ""), storageKey = String(asset.storageKey || ""), taskId = String(asset.selectedResult?.taskId || "");
        if (!nodeId || !storageKey || !taskId) continue;
        try {
            const res = await request("GET", `/tasks/${encodeURIComponent(taskId)}`);
            const task = (res?.task || res) as Record<string, any> | undefined;
            const outputs = [...(Array.isArray(task?.outputs) ? task!.outputs : []), ...(Array.isArray(task?.result?.media) ? task!.result.media : [])] as Array<Record<string, unknown>>;
            if (task?.status === "succeeded" && task.projectId === canvasId && task.nodeId === nodeId
                && outputs.some((o) => String(o.storageKey || "") === storageKey)) out[assetId] = asset;
        } catch { /* 查不到 provenance 的图不绑 */ }
    }
    return out;
}

/** Shared inputs resolve through the production endpoint even before an
 * episode projection exists. A stale director cache must never stand in for
 * missing or unverified source media. Both storyboard writers use this path. */
export async function storyboardLookAssets(source: Record<string, any>, episodeId: string, canvasId: string,
    existing: Record<string, unknown>, request: (method: string, path: string) => Promise<any>) {
    const plans = rowsOf(source.asset_plan);
    const local = Object.fromEntries(Object.entries(existing).map(([id, value]) => [id, { nodeId: (value as any)?.nodeId }])) as Record<string, unknown>;
    const shared = plans.filter(plan => plan.sharedSource);
    const needLocal = plans.some(plan => !plan.sharedSource && !String((local[String(plan.id || plan.asset_id || "")] as any)?.nodeId || "").trim());
    const entityNodes = canvasId && (shared.length || needLocal)
        ? rowsOf((await request("GET", `/canvas/projects/${encodeURIComponent(canvasId)}`))?.project?.nodes) : [];
    for (const plan of shared) delete local[String(plan.id || plan.asset_id || "")];
    if (shared.length) {
        const reply = await request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}/production/shared-reference-media`);
        const proof = rowsOf(reply?.media);
        for (const plan of shared) {
            const assetId = String(plan.id || plan.asset_id || ""), identity = plan.sharedSource;
            const rows = proof.filter(row => row.assetId === assetId && row.status === "resolved" && row.storageKey);
            if (rows.length !== 1 || !identity?.sourceProjectId || !identity?.sourceNodeId) continue;
            // Preserve an exact local projection when present; otherwise bind the
            // formal shared source (including a verified historical address).
            const projections = entityNodes.filter(node => node.type === plan.kind && !node.metadata?.sharedAssetMissing && sharedAssetNodeMatchesSource(node, identity));
            local[assetId] = projections.length === 1 ? { nodeId: projections[0].id }
                : { projectId: identity.sourceProjectId, nodeId: identity.sourceNodeId };
        }
    }
    if (canvasId && needLocal) {
        for (const plan of plans) {
            const assetId = String(plan.id || plan.asset_id || "");
            if (plan.sharedSource || !assetId || String((local[assetId] as any)?.nodeId || "").trim()) continue;
            const node = findPipelineAssetEntityNode(entityNodes, {
                kind: String(plan.kind || plan.asset_kind || ""),
                name: String(plan.asset_name ?? plan.name ?? ""),
                entityId: String(plan.entity_id || ""),
            });
            if (node) local[assetId] = { nodeId: node.id };
        }
    }
    return local;
}

export function registerStoryboardSubjects(
    source: Record<string, any>,
    ops: Array<Record<string, unknown>>,
    episodeId: string,
    canvasId: string,
    directorAssets: Record<string, unknown>,
): Record<string, any>[] {
    const subjects = new Map<string, Record<string, any>>();
    const entityToAsset = new Map<string, string>();
    for (const plan of rowsOf(source.asset_plan)) {
        const assetId = String(plan.id || plan.asset_id || "");
        const entityId = String(plan.entity_id || "");
        if (assetId && entityId) entityToAsset.set(entityId, assetId);
    }
    const put = (id: string, kind: "character" | "scene" | "prop", refId: string, purpose: "identity" | "environment" | "prop", assetId: string) => {
        if (!id || subjects.has(id)) return;
        const look = directorAssets[assetId] as Record<string, unknown> | undefined;
        const nodeId = String(look?.nodeId || ""), projectId = String(look?.projectId || canvasId);
        // 绑定指向正式实体或核实的共享源，selection=node_selection 读取当前图片；
        // 按集核查因此显示本段请求真的带的那张造型图，而不是资产主图。
        const bindings = nodeId && projectId ? [{
            id: `pb-${id}`, assetId, sourceNode: { projectId, nodeId },
            selection: { mode: "node_selection" }, provides: [purpose], retain: [], exclude: [],
            applicableState: {}, defaultFor: [purpose],
        }] : [];
        subjects.set(id, {
            id, kind,
            entityRef: { ownerKind: "episode", ownerId: episodeId, kind: kind === "prop" ? "asset" : kind, id: refId || id },
            pictureBindings: bindings,
        });
    };
    for (const row of rowsOf(source.character_registry)) {
        const id = String(row.id || "");
        put(id, "character", id, "identity", entityToAsset.get(id) || "");
    }
    for (const row of rowsOf(source.scene_registry)) {
        const id = String(row.id || "");
        put(id, "scene", id, "environment", entityToAsset.get(id) || "");
    }
    for (const row of rowsOf(source.asset_plan)) {
        if (String(row.kind || row.asset_kind || "").toLowerCase() !== "prop") continue;
        const id = String(row.id || row.asset_id || "");
        put(id, "prop", String(row.entity_id || id), "prop", id);
    }
    const usageOf = (subjectId: string, presentation: "visible" | "state_context", purpose: "identity" | "environment" | "prop") => {
        const bindingId = subjects.get(subjectId)?.pictureBindings?.[0]?.id as string | undefined;
        // 没有可证明的造型绑定时只登记主体出现，不写 referencePurpose/pictureBindingIds：
        // 否则编译器会生成「需要媒体绑定」的 reference 需求，而本集没有归档图可满足，编译直接 blocked。
        if (!bindingId) return { subjectId, presentation };
        return { subjectId, presentation, referencePurpose: [purpose], pictureBindingIds: [bindingId] };
    };
    const sceneSubjectFor = (key: string) => {
        if (subjects.get(key)?.kind === "scene") return key;
        const matched = rowsOf(source.asset_plan).filter(plan =>
            String(plan.kind || plan.asset_kind || "").toLowerCase() === "scene"
            && String(plan.id || plan.asset_id || "") === key);
        const entityId = matched.length === 1 ? String(matched[0].entity_id || "") : "";
        if (subjects.get(entityId)?.kind === "scene") return entityId;
        const base = key.replace(/#\d+$/, "");
        return base !== key && subjects.get(base)?.kind === "scene" ? base : "";
    };
    for (const op of ops) {
        if (op.type !== "replace_director_scene_storyboard") continue;
        const shotInputs = (op.shotInputs || {}) as Record<string, any>;
        for (const shot of rowsOf(op.shots)) {
            const usages: Array<Record<string, unknown>> = [];
            for (const raw of Array.isArray(shot.characters) ? shot.characters.map(String) : []) {
                if (subjects.has(raw)) usages.push(usageOf(raw, "visible", "identity"));
            }
            for (const raw of Array.isArray(shot.offscreen_character_ids) ? shot.offscreen_character_ids.map(String) : []) {
                if (subjects.get(raw)?.kind === "character" && !usages.some(u => u.subjectId === raw)) usages.push({ subjectId: raw, presentation: "offscreen_voice" });
            }
            // scene_id identifies the script occurrence, not necessarily
            // the actual on-screen environment. The planner writes a concrete
            // scene entity or asset ID in shotInputs.sceneAssetId.
            const sceneInput = String(shotInputs[String(shot.id || "")]?.sceneAssetId || "").trim();
            // A known explicit scene must never acquire the occurrence's
            // environment Picture instead. Leave unresolvable overrides to
            // the existing coverage diagnostics and legacy resolver.
            const sceneId = sceneInput ? sceneSubjectFor(sceneInput) : sceneSubjectFor(String(shot.scene_id || ""));
            if (sceneId) usages.push(usageOf(sceneId, "state_context", "environment"));
            const assetIds = shotInputs[String(shot.id || "")]?.assetIds;
            for (const raw of Array.isArray(assetIds) ? assetIds.map(String) : []) {
                if (subjects.has(raw)) usages.push(usageOf(raw, "visible", "prop"));
            }
            if (usages.length) shot.subject_usages = usages;
        }
    }
    return [...subjects.values()];
}

/**
 * 视频模型写回 Clip 的 patch（纯函数，便于锁定「同一数据源」语义）。
 * 模型/开关/参考图上限都属于 Clip 保存值，h3-run 只从 Clip 读，不再接受请求覆盖。
 */
/**
 * 自动派发时是否保留段上的手选视频模型：已有且与剧目默认值不同就保留。
 * 用户在某段选的模型（例如「爱屋导演台·转标准H3流」）不能被剧目默认值静默覆盖；
 * 只有「制作设置里显式改模型」那种动作才允许整集覆盖。
 */
export function keepsPinnedVideoModel(existing: string, wanted: string): boolean {
    const current = String(existing || "").trim();
    const target = String(wanted || "").trim();
    return Boolean(current) && current !== target;
}

/** A cached value under "跟随默认" is not an explicit selection. Preserve
 * legacy manually configured Clips, but honor the same defaults/override
 * policy as resolveH3Runtime before deciding whether to apply drama defaults. */
export function pinnedClipVideoModel(clip: Record<string, any> | undefined, metadata: Record<string, any> = {}): string {
    if (!clip) return "";
    const inherits = (clip.h3ParameterPolicy ?? metadata.h3ParameterPolicy) === "defaults";
    if (inherits && !(Array.isArray(clip.h3ParameterOverrides) && clip.h3ParameterOverrides.includes("selectedVideoModel"))) return "";
    return String(clip.selectedVideoModel || "").trim();
}

export function h3VideoModelPatch(model: string, referenceLimit: number | undefined, existingOverrides: unknown): Record<string, unknown> | null {
    const wanted = String(model || "").trim();
    if (!wanted) return null;
    const manual = new Set<string>(Array.isArray(existingOverrides) ? existingOverrides.map(String) : []);
    manual.add("selectedVideoModel");
    manual.add("selectedVideoModelEnabled");
    return {
        selectedVideoModelEnabled: true,
        selectedVideoModel: wanted,
        ...(typeof referenceLimit === "number" && Number.isFinite(referenceLimit) && referenceLimit >= 0 ? { referenceLimit } : {}),
        h3ParameterOverrides: [...manual],
    };
}

const EPISODE_VIDEO_BUSY_STATUSES = new Set(["queued", "running", "loading", "pending", "generating", "compiling", "applying", "awaiting_confirmation"]);
const EPISODE_VIDEO_DONE_STATUSES = new Set(["ready", "success", "succeeded", "completed"]);
/** 与段级队列同一映射：段级作业状态 / 制作稿视频状态 → 队列展示状态（过期即 stale）。 */
function episodeVideoStatus(raw: string): string {
    const value = raw.trim().toLowerCase();
    if (!value) return "";
    if (["canceled", "cancelled"].includes(value)) return "canceled";
    if (["failed", "error"].includes(value)) return "failed";
    // 与段级队列同口径：只有归档证据、从未提交过的段不占状态。
    if (["unverified", "history_only", "archive_missing"].includes(value)) return "";
    if (EPISODE_VIDEO_BUSY_STATUSES.has(value)) return value === "queued" ? "queued" : "running";
    if (EPISODE_VIDEO_DONE_STATUSES.has(value)) return "succeeded";
    return "stale";
}


export class DramaPipeline {
    private readonly store: PipelineStore;
    private readonly token: string;
    private readonly baseUrl: string;
    private readonly poolLimit: number;
    private readonly globalLimit: number;
    private readonly countActiveTasks?: () => number | Promise<number>;
    private readonly enforceDatabaseAccountLimit: boolean;
    private readonly readRecoveryTask?: DramaPipelineOptions["readRecoveryTask"];
    private readonly parkedReceiptScans = new Set<string>();
    private readonly resolveArchivedEpisodes?: (dramaId: string) => Set<string> | Promise<Set<string>>;
    private readonly resolveTextModel?: (override?: string) => string;
    private readonly resolveImageModel?: () => string;
    private readonly resolveVideoPromptMaxChars?: (modelValue: string) => number | undefined;
    /** 运行期设置持久化（runtime_settings）；没有则只在内存里保留。 */
    private readonly settingsStore?: { get: (key: string) => unknown; set: (key: string, value: unknown) => void };

    private timer: ReturnType<typeof setInterval> | null = null;
    /** stop() 后不再派发或唤醒，避免测试/关闭后的迟到 tick 访问已关闭的 DB。 */
    private stopped = false;
    /** Background tasks borrow the store until their final CAS/log/lease cleanup completes. */
    private readonly background = new Set<Promise<void>>();
    private shutdownDrain?: Promise<void>;
    private readonly shutdownFailures: unknown[] = [];
    private wakeTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly leases = new Map<string, number>();
    /** 跨实例租约持有者身份：进程 PID + 随机串，释放时按 token CAS 防误删别人的租约。 */
    private readonly leaseOwner = `${process.pid}:${randomUUID()}`;
    /**
     * 进程启动回收：单进程刚启动时，DB 里的 running 作业必然是旧进程遗留（旧执行令牌已随进程消失，
     * 新进程不会收到它的 settle）。每个 drama 在首次拿到 lease 时用极短 TTL 立即回收，不等 90 分钟。
     * 没有这个短路，重启前已派发的作业会一直卡在 running，直到 STALE_JOB_TTL_MS 才重排。
     */
    private readonly startupRecovered = new Set<string>();
    /** 进程启动时刻：只有启动后很短窗口内的首次 lease 才用 TTL=0 回收，避免后续新激活的 drama 误伤本进程作业。 */
    private readonly startedAt = Date.now();
    /** 每 tick 的即时唤醒去重。 */
    private ticking = false;
    private wakePending = false;

    private readonly poolRunning: Record<PoolName, number> = { text: 0, image: 0, video: 0, render: 0, "": 0 };
    /** 每池的占用者明细（跨剧目）：池等待文案带归属用；与 poolRunning 同源同 tick 重建。 */
    private readonly poolOwners: Record<PoolName, PoolOccupant[]> = { text: [], image: [], video: [], render: [], "": [] };
    private active = 0;
    /** 账号级在途任务数（每 tick 从注入的真实任务中心刷新），未注入时为 0。 */
    private accountActive = 0;

    /** dev 重载空闲门禁用：剧目流水线还有在跑的作业时推迟重载，避免取消进行中的 LLM 生成。 */
    get activeJobs(): number { return this.active; }

    /** `${dramaId}::${episodeId}` / `all` 的人工放行集合。 */
    private readonly approvals = new Map<string, Set<string>>();
    /** dramaId → 已放行的 media target 集合（assets / all / episodeId）。 */
    private readonly releasedMedia = new Map<string, Set<string>>();
    /** dramaId → 制作设置下发的运行期选项（模型/思考等级/视频模型/并发等）。 */
    private readonly runOptions = new Map<string, DramaPipelineRuntimeOptions>();
    /** 显式 start 指定的分集：plan 对这些集放宽「老集不自动编排」闸门（见 DramaPipelineStartOpts.episodes）。 */
    private readonly forcedPlanEpisodes = new Map<string, Set<string>>();
    /** 失败退避：jobId → 最早可再次领取的时间戳。 */
    private readonly retryAt = new Map<string, number>();
    /** dramaId → 本剧目累计生成花费（微积分）/预算是否已耗尽（内存计数，重启或重新 start 归零）。 */
    private readonly budgetState = new Map<string, BudgetState>();
    private readonly promptClaim = new AsyncLocalStorage<JobRow>();
    private readonly reservations = new BudgetReservations();
    /** dramaId → 暂停原因：调度与在跑作业的即时哨兵（DB status 仍是权威，这里让暂停在下一个循环点生效）。 */
    private readonly paused = new Map<string, string>();
    /** dramaId → 最近一次暂停结果摘要（供 status 可观测；重启后由 pipeline.pause_reason 顶替）。 */
    private readonly pauseReports = new Map<string, DramaPipelinePauseReport>();
    /** jobId → 当前这次执行的令牌：暂停后退回队列又被 resume 重新领取时，旧执行的迟到结果不得结算新作业。 */
    private readonly runTokens = new Map<string, string>();
    // Exists only while applying an already completed receipt. A saved recoveryTaskId alone is not progress.
    private readonly restoringResults = new Map<string, JobRow>();
    private readonly segmentQueueReader?: StudioSegmentQueueReader;
    private readonly commitRender?: DramaPipelineOptions["commitRender"];
    private readonly autoFinalCompose: boolean;
    private readonly concat?: DramaPipelineOptions["concat"];
    private readonly events?: DramaPipelineOptions["events"];
    private readonly startPinnedSegmentVideo?: DramaPipelineOptions["startPinnedSegmentVideo"];
    private readonly startReviewedSegmentVideo?: DramaPipelineOptions["startReviewedSegmentVideo"];

    constructor(options: DramaPipelineOptions) {
        this.store = options.store;
        this.segmentQueueReader = options.segmentQueueReader;
        this.commitRender = options.commitRender;
        this.autoFinalCompose = options.autoFinalCompose !== false;
        this.concat = options.concat;
        this.events = options.events;
        this.startPinnedSegmentVideo = options.startPinnedSegmentVideo;
        this.startReviewedSegmentVideo = options.startReviewedSegmentVideo;
        this.token = options.token;
        this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
        this.poolLimit = Math.max(1, options.poolLimit ?? DEFAULT_POOL_LIMIT);
        this.globalLimit = Math.max(this.poolLimit, options.globalLimit ?? DEFAULT_GLOBAL_LIMIT);
        this.countActiveTasks = options.countActiveTasks;
        this.enforceDatabaseAccountLimit = options.enforceDatabaseAccountLimit === true;
        this.readRecoveryTask = options.readRecoveryTask;
        this.resolveArchivedEpisodes = options.resolveArchivedEpisodes;
        this.resolveTextModel = options.resolveTextModel;
        this.resolveImageModel = options.resolveImageModel;
        this.resolveVideoPromptMaxChars = options.resolveVideoPromptMaxChars;
        this.settingsStore = options.settings;
        // 进程启动时把 DB 里已持久化的闸门放行记录恢复到内存镜像（单一进程，重启即重建）。
        this.hydrateGatesFromStore();
    }

    /** 从持久化表恢复 approve/release 内存镜像；持久化表始终是闸门真值。 */
    private hydrateGatesFromStore(): void {
        for (const pipeline of this.store.all()) {
            const approved = this.store.approvalTargets(pipeline.drama_id, "approve");
            if (approved.length) this.approvals.set(pipeline.drama_id, new Set(approved));
            const released = this.store.approvalTargets(pipeline.drama_id, "release");
            if (released.length) this.releasedMedia.set(pipeline.drama_id, new Set(released));
        }
    }

    // ── 生命周期 ────────────────────────────────────────────────────────

    /**
     * 确保剧目 topic（theme/logline）已填——create_manual_director_asset 建档要求，
     * topic 空会让 assets 段全部卡 queued。基于剧目真实 outline/name 补一个兜底主题，
     * 不造假数据：theme 取剧名，logline 取大纲首句。
     */
    private async ensureTopic(dramaId: string): Promise<void> {
        try {
            const info = await this.request("GET", `/drama/${encodeURIComponent(dramaId)}/planning`);
            const topic = (info?.topic || {}) as Record<string, any>;
            const name = String(info?.name || dramaId || "短剧");
            const outline = String(info?.outline || "").trim();
            const firstLine = outline.split(/[\n。！？；]/).map(s => s.trim()).find(Boolean) || name;
            const patch: Record<string, unknown> = {};
            if (!String(topic.theme || "").trim()) patch.theme = name;
            if (!Array.isArray(topic.themes) || !topic.themes.length) patch.themes = [name];
            if (!String(topic.logline || "").trim()) patch.logline = firstLine.slice(0, 200);
            if (Object.keys(patch).length) {
                await this.request("PATCH", `/drama/${encodeURIComponent(dramaId)}/planning`, { topic: patch });
                this.store.log(dramaId, "自动补齐剧目 topic（theme/logline），资产建档前置条件已就绪");
            }
        } catch (error) {
            this.store.log(dramaId, `补齐 topic 失败（不阻断）：${errText(error)}`, "warn");
        }
    }

    /** 读取某剧目制作设置；不存在时返回空对象（各消费点自行回退默认）。 */
    optionsOf(dramaId: string): DramaPipelineRuntimeOptions {
        const memory = this.runOptions.get(dramaId);
        if (memory) return memory;
        // 重启后从 runtime_settings 恢复上次下发的制作设置（没有就返回空对象，各消费点自带默认）。
        try {
            const raw = this.settingsStore?.get(`drama.pipeline.options.${dramaId}`);
            if (raw && typeof raw === "object") {
                const restored = raw as DramaPipelineRuntimeOptions;
                // 旧三值对象 {text,image,video,render} 按池保留原值：poolLimitOf 会按池取对应键，
                // 取 max 覆盖会让 text 拿到 render 的并发（实测期望 2 却得 3），改变既有并发语义。
                this.runOptions.set(dramaId, restored);
                return restored;
            }
        } catch { /* 读取失败按无设置处理，不阻断调度 */ }
        return {};
    }

    /**
     * 制作设置页保存时热更新剧目运行选项，不必等下一次「开始制作」。
     * 视频模型同时写进各分集 H3 Clip：段卡「重新生成」直接走画布，不经过流水线，
     * 只改运行选项会让那里仍旧使用旧模型（实测保存后仍索引到旧模型的原因）。
     */
    async updateOptions(dramaId: string, options: DramaPipelineRuntimeOptions): Promise<{ appliedSegments: number }> {
        const previous = this.optionsOf(dramaId);
        // A new resolution is for future jobs; it does not change the
        // delivery aspect or the size of already archived media.
        if (options.videoAspectRatio !== undefined && options.videoAspectRatio !== previous.videoAspectRatio) {
            const produced = this.store.listJobs(dramaId)
                .find(job => ["video", "segment_video", "render"].includes(job.stage) && job.status === "succeeded");
            if (produced) {
                const production = !previous.videoAspectRatio && produced.episode_id
                    ? (await this.getProduction(produced.episode_id).catch(() => undefined))?.production : undefined;
                const existingAspect = previous.videoAspectRatio || canonicalH3AspectRatio(production?.draft?.settings?.videoAspectRatio) || "16:9";
                if (options.videoAspectRatio !== existingAspect) {
                    throw new Error("ASPECT_LOCKED: 本剧目已有视频/成片产物，画幅不能热改；分辨率仍可用于下次生成");
                }
            }
        }
        const merged = { ...previous, ...options };
        this.runOptions.set(dramaId, merged);
        try { this.settingsStore?.set(`drama.pipeline.options.${dramaId}`, merged); } catch { /* 持久化失败不影响本次运行 */ }
        // 预算调额（影策 drama_actions.go:71-86）：提高上限后若已花费低于新上限，自动清暂停原因。
        if (options.budgetMicrocredits !== undefined && this.budgetLimitOf(dramaId) > 0 && !this.budgetHeld(dramaId)) {
            const row = this.store.get(dramaId);
            if (row?.status === "paused" && String(row.pause_reason || "").startsWith("budget_exceeded:")) {
                const budget = this.budgetState.get(dramaId);
                if (budget) budget.exceeded = false;
                this.paused.delete(dramaId);
                this.store.upsert({ dramaId, status: "running", reviewMode: row.review_mode, mediaMode: row.media_mode, pauseReason: null });
                this.store.log(dramaId, "预算调额后已低于新上限，自动清除预算暂停原因并恢复", "info");
                this.wake(dramaId);
            }
        }
        let appliedSegments = 0;
        const model = String(options.videoModel || "").trim();
        if (!model) return { appliedSegments };
        const ids = this.store.liveEpisodeIdsOrNull(dramaId);
        for (const episodeId of ids ? [...ids] : []) {
            try {
                const res = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
                const canvas = (res?.canvas || null) as Record<string, any> | null;
                if (!canvas?.id) continue;
                const nodes = (canvas.nodes || []) as Array<Record<string, any>>;
                const targets = nodes.filter((node) => String(node?.type || "").includes("h3") && Array.isArray(node?.metadata?.segments))
                    .map((node) => ({ nodeId: String(node.id), segmentIds: (node.metadata.segments as Array<Record<string, unknown>>)
                        .map((segment) => String(segment.id || "")).filter(Boolean) }))
                    .filter((target) => target.segmentIds.length > 0);
                if (!targets.length) continue;
                appliedSegments += Number(await this.applyVideoModelToSegments(String(canvas.id), targets, model, merged.referenceLimit) || 0);
            } catch (error) {
                this.store.log(dramaId, `制作设置热更新：分集 ${episodeId} 视频模型写入失败：${errText(error)}`, "warn", episodeId);
            }
        }
        this.store.log(dramaId, `制作设置已热更新：视频模型「${model}」写入 ${appliedSegments} 段 Clip（运行选项已同步）`);
        return { appliedSegments };
    }

    /** 本剧目预算上限（0/不设/非法=不限）。 */
    private budgetLimitOf(dramaId: string, options = this.optionsOf(dramaId)): number {
        const raw = Number(options.budgetMicrocredits ?? 0);
        return Number.isFinite(raw) && raw > 0 ? raw : 0;
    }

    /** 预算是否已耗尽（含冻结预留）：与 needsReview 闸门同一层，供调度器与 resume 读取。 */
    private budgetHeld(dramaId: string): boolean {
        const { spent, held } = budgetTotals(this.budgetState.get(dramaId));
        return budgetReached(spent + held, this.budgetLimitOf(dramaId));
    }

    private reserveBudget(dramaId: string, kind: string): BudgetHold | false | undefined {
        const costKind = costKindOf(kind);
        const limit = this.budgetLimitOf(dramaId);
        if (!costKind || limit <= 0) return undefined;
        const state = this.budgetState.get(dramaId) || { spent: 0, held: 0, exceeded: false };
        this.budgetState.set(dramaId, state);
        return this.reservations.reserve(dramaId, state, costKind, limit);
    }

    /** 本剧目预算快照（供 status 可观测；不落库，随进程重启/重新 start 归零）。 */
    budgetOf(dramaId: string, options = this.optionsOf(dramaId)): { limitMicrocredits: number; spentMicrocredits: number; heldMicrocredits: number; exceeded: boolean } {
        const { spent, held } = budgetTotals(this.budgetState.get(dramaId));
        const limit = this.budgetLimitOf(dramaId, options);
        return {
            limitMicrocredits: limit,
            spentMicrocredits: spent,
            heldMicrocredits: held,
            exceeded: budgetReached(spent + held, limit),
        };
    }

    /**
     * 关键生成步骤完成后计费：优先用任务回包的真实 usage，否则按步骤估算累加。
     * 达限即暂停整条流水线（复用 sampleMode 的暂停语义）+ 记日志；后续 job 由 jobAllowed 拦住。
     */
    private recordGenerationCost(taskId: string, cost: number): void {
        if (!taskId || !(cost > 0)) return;
        void (async () => {
            try {
                const listed = await this.request("GET", `/generation-logs?runtimeTaskId=${encodeURIComponent(taskId)}&limit=5`);
                const log = rowsOf(listed?.logs)[0];
                if (!log?.id) return;
                await this.request("PATCH", `/generation-logs/${encodeURIComponent(String(log.id))}`, {
                    params: { ...((log.params as Record<string, unknown>) || {}), costMicrocredits: cost, costSource: "pipeline" },
                });
            } catch { /* 成本台账写失败不阻断生成；预算仍按内存累计 */ }
        })();
    }

    chargeGeneration(dramaId: string, kind: "text" | "image" | "video", task?: Record<string, any>): { spentMicrocredits: number; limitMicrocredits: number; exceeded: boolean } {
        if (!dramaId) return this.budgetOf(dramaId);
        const limit = this.budgetLimitOf(dramaId);
        const state = this.budgetState.get(dramaId) || { spent: 0, held: 0, exceeded: false };
        const cost = taskCostMicrocredits(task, DEFAULT_STEP_COST_MICROCREDITS[kind]);
        // 释放派发时预留的估算额（真实 usage 可能与估算不同，差额体现在 spent）。
        this.reservations.settle(dramaId, kind);
        state.spent = Math.round((state.spent + cost) * 1000) / 1000; // 抑制浮点漂移
        this.budgetState.set(dramaId, state);
        // 成本台账（params_json，无 schema 变更）：供下次 start 汇总画布/外部花费时识别本流水线已计部分。
        this.recordGenerationCost(String(task?.id || task?.runtimeTaskId || ""), cost);
        const { spent } = budgetTotals(state);
        if (!state.exceeded && budgetReached(spent, limit)) {
            state.exceeded = true;
            this.store.log(dramaId, `预算耗尽：${kind} 步骤 +${cost} 微积分后累计 ${spent}/${limit}，流水线自动暂停（budgetMicrocredits）`, "warn");
            // 预算暂停同样要停掉在跑的产出（不再只是停派发）；失败只记日志，不阻断本次计费返回。
            void this.pause(dramaId, `budget_exceeded:${spent}/${limit}`)
                .catch((error) => this.store.log(dramaId, `预算暂停控制失败：${errText(error)}`, "error"));
        }
        return this.budgetOf(dramaId);
    }

    /**
     * textSkills 槽位 → SegmentWriterInput 的 skillName/skillPath/skillContent。
     * 优先用前端预解析的 content/instruction；只有 name 时经 /api/skill-market/detail 读 SKILL.md。
     * 技能加载失败只记日志不阻断流水线（技能是增强，不是生成前置条件）。
     */
    /**
     * 槽位技能解析：槽位为空时回退技能市场真实 slug（plan→drama-01-outline、
     * extract→drama-02-character、storyboard→drama-05-board、prompt→drama-06-h3-prompt）。
     * 旧的 acheng/* 名字带斜杠，服务端 NAME_PATTERN 只收小写字母/数字/短横线，
     * 每次都 400 加载失败；catalog 中也没有对应 slug，必须改用真实存在的技能。
     * structured 用 silent 会话时 Hermes 不会自动加载技能，必须在这里把技能正文拼进提示词。
     */
    /**
     * 分镜槽默认注入仓库内置 director-assistant 的分镜方法文件，而不是技能市场的 drama-05-board。
     * 旧 .agents/runtime/acheng-director 深层方法包已移除；director-assistant 的 references
     * 承载等价的摄影语法、节奏运镜、机位控制、连续性台账与场次 playbook。
     * 只注入实际存在且非空的文件；技能是增强而不是生成前置条件，任何缺失都安静回退到市场技能。
     * 只有显式在设置里选了别的技能（ref.name）才尊重用户选择。
     */
    private directorAssistantShotsSkill(): { skillName: string; skillContent: string } | undefined {
        const methodFiles = [
            "film-grammar.md",       // 每镜必答的摄影问题、事件切分与镜头语法
            "rhythm-camera.md",      // 多切镜偏好、景别密度与节奏运镜
            "camera-controls.md",    // 镜数/角度档位与机位控制
            "continuity-ledger.md",  // 跨镜连续性与切点交接
            "scene-playbooks.md",    // 影视分镜场次调度实例
        ];
        // src/drama 与 dist/drama 到仓库根的相对深度相同（均上溯三级）。
        const skillRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.agents/skills/director-assistant");
        const parts: string[] = [];
        for (const file of methodFiles) {
            try {
                const content = fs.readFileSync(path.join(skillRoot, "references", file), "utf8").trim();
                if (content) parts.push(`<skill name="director-assistant/references/${file}">\n${content}\n</skill>`);
            } catch { /* 单个引用缺失时跳过，其余方法文件仍可注入。 */ }
        }
        if (!parts.length) return undefined;
        return { skillName: "导演助理 · 分镜方法（director-assistant）", skillContent: parts.join("\n\n") };
    }

    private async resolveSlotSkill(ref: DramaPipelineTextSkill | null | undefined, slot: "plan" | "extract" | "storyboard" | "prompt", dramaId: string): Promise<{ skillName?: string; skillPath?: string; skillContent?: string }> {
        if (slot === "storyboard" && !ref?.name) {
            const directorAssistant = this.directorAssistantShotsSkill();
            if (directorAssistant) return directorAssistant;
        }
        const fallback: Record<typeof slot, string> = { plan: "drama-01-outline", extract: "drama-02-character", storyboard: "drama-05-board", prompt: "drama-06-h3-prompt" };
        const picked = ref?.name ? ref : { name: fallback[slot] };
        return this.resolveTextSkill(picked, dramaId, slot);
    }

    private async resolveTextSkill(ref: DramaPipelineTextSkill | null | undefined, dramaId: string, slot?: "plan" | "extract" | "storyboard" | "prompt"): Promise<{ skillName?: string; skillPath?: string; skillContent?: string }> {
        if (!ref) return {};
        const skillName = String(ref.title || ref.name || "").trim() || undefined;
        const skillPath = String(ref.path || "").trim() || undefined;
        let raw = String(ref.content || ref.instruction || "").trim();
        if (!raw && ref.name) {
            try {
                const detail = await this.request("GET", `/api/skill-market/detail?name=${encodeURIComponent(ref.name)}`);
                raw = String(detail?.data?.content || "").trim();
            } catch (error) {
                this.store.log(dramaId, `写作技能「${ref.name}」加载失败，本次按内置格式撰写（不阻断）：${errText(error)}`, "warn");
            }
        }
        return {
            ...(skillName ? { skillName } : {}),
            ...(skillPath ? { skillPath } : {}),
            // prompt 槽把技能全文交给 segment-writer 的 16000 字上限处理：上游 1900 字摘要会把长卡的
            // 六段格式、时间码、对白与 HARD RULES 整段切掉，技能形同虚设。其余槽位继续用摘要。
            ...(raw ? { skillContent: slot === "prompt" ? raw : skillInstructionFromMarkdown(raw, skillName || ref.name) } : {}),
        };
    }

    /**
     * 某剧目某池的并发上限：影策 DramaSettings.Concurrency 是单值，四池各自独立计数。
     * 兼容已持久化的旧三值设置（按池取旧值），新设置直接按单值取；越界回退构造期默认。
     */
    private poolLimitOf(dramaId: string, pool: PoolName, options = this.optionsOf(dramaId)): number {
        const raw = options.concurrency as unknown;
        const configured = raw && typeof raw === "object"
            ? Number((raw as Record<string, unknown>)[pool] || 0)
            : Number(raw || 0);
        if (configured >= 1 && configured <= 16) return configured;
        return this.poolLimit;
    }

    /** 在制集并行窗口：设置项 drama.episodeWindow（可选）覆盖默认 12；>=1 生效。 */
    private episodeWindowOf(dramaId: string, options = this.optionsOf(dramaId)): number {
        const raw = options.episodeWindow as unknown;
        const n = Number(raw || 0);
        return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_EPISODE_WINDOW;
    }

    /**
     * C4 开工模型门禁（对齐影策 createTaskWith 的 choice.Empty() →「没有可用的X模型」）：
     * 开工/恢复前先检文本与图片模型真值，缺哪个就拒绝开工并点名，而不是入队后跑到一半才失败。
     * 真值源：resolveTextModel（ai.config 文本模型）/ resolveImageModel（ai.config.imageModel）
     * 以及逐剧目下发的 imageModelsByKind。video 模型走 H3 节点自选、由出片作业自己校验，不在此强卡。
     */
    private assertModelsReady(dramaId: string, stages?: readonly string[]): void {
        const missing: string[] = [];
        const needsText = !stages || stages.some((stage) => ["bible", "plan", "script", "assets", "prompts"].includes(stage));
        const needsImage = !stages || stages.includes("assets");
        if (needsText) {
            const text = String(this.resolveTextModel?.() || "").trim();
            if (!text) missing.push("文本（script/prompts 拆镜与提示词作业需要）");
        }
        const opts = this.optionsOf(dramaId);
        const imageByKind = opts.imageModelsByKind || {};
        const imageOverrides = [imageByKind.character, imageByKind.scene, imageByKind.prop]
            .map(v => String(v || "").trim()).filter(Boolean);
        const imageDefault = String(this.resolveImageModel?.() || "").trim();
        if (needsImage && !imageDefault && imageOverrides.length === 0) missing.push("图片（assets 参考图作业需要）");
        if (missing.length) {
            throw new Error(`PIPELINE_MODEL_MISSING: 缺少可用模型，已拒绝开工：${missing.join("；")}。请在设置里配置后重试`);
        }
    }

    /** 外部预算对账（影策 Charged+Held）：日志成本真值 + 画布在途冻结，排除本流水线 task；tick 内限速调用。 */
    private readonly budgetReconcileAt = new Map<string, number>();
    private async reconcileExternalBudget(dramaId: string, force = false): Promise<void> {
        if (this.stopped) return;
        const now = Date.now();
        if (!force && now - (this.budgetReconcileAt.get(dramaId) || 0) < REVIEW_RECONCILE_COOLDOWN_MS) return;
        if (!force) this.budgetReconcileAt.set(dramaId, now);
        const state = this.budgetState.get(dramaId) || { spent: 0, held: 0, exceeded: false };
        this.budgetState.set(dramaId, state);
        try {
            const listed = await this.request("GET", `/generation-logs?dramaId=${encodeURIComponent(dramaId)}&limit=500`);
            const ownTasks = new Set(this.store.listJobs(dramaId).map(job => String(job.task_id || "")).filter(Boolean));
            const external = sumExternalSpend(rowsOf(listed?.logs), ownTasks);
            if (this.budgetState.get(dramaId) === state && external !== (state.externalSpent ?? 0)) {
                state.externalSpent = external;
                this.store.log(dramaId, `预算对账：画布/非流水线花费 ${external} 微积分（generation_logs 真值，排除本流水线任务）`);
            }
        } catch (error) {
            this.store.log(dramaId, `外部花费汇总失败（预算仅按本流水线计）：${errText(error)}`, "warn");
        }
        if (this.stopped) return;
        try {
            const listed = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}/episodes`);
            if (this.stopped) return;
            const canvasIds = rowsOf(listed?.episodes).map(ep => String(ep?.canvasId || "")).filter(Boolean);
            const ownTasks = new Set(this.store.listJobs(dramaId).map(job => String(job.task_id || "")).filter(Boolean));
            let held = 0;
            for (const canvasId of new Set(canvasIds)) {
                if (this.stopped) return;
                const res = await this.request("GET", `/tasks?projectId=${encodeURIComponent(canvasId)}&status=running&summary=true&limit=500`);
                held += sumExternalHeld(rowsOf(res?.tasks), ownTasks);
            }
            if (this.budgetState.get(dramaId) === state && held !== (state.externalHeld ?? 0)) {
                state.externalHeld = held;
                this.store.log(dramaId, `预算对账：冻结画布侧在途任务 ${held} 微积分（committed=spent+held）`);
            }
        } catch (error) {
            this.store.log(dramaId, `外部冻结额汇总失败（预算仅按本流水线计）：${errText(error)}`, "warn");
        }
        // In-flight reservations limit dispatch, but do not cancel work or stop
        // polling: their release may make more budget available.
        if (!this.stopped && this.budgetState.get(dramaId) === state
            && budgetReached(budgetTotals(state).spent, this.budgetLimitOf(dramaId)) && !state.exceeded) {
            state.exceeded = true;
            this.store.log(dramaId, "预算对账：实际花费已达上限，暂停派发", "warn");
            void this.pause(dramaId, "budget_exceeded:reconciled").catch(() => undefined);
        }
    }

    async start(dramaId: string, opts: DramaPipelineStartOpts): Promise<Record<string, unknown>> {
        const initialRevision = this.store.get(dramaId)?.revision;
        if (this.store.scopedRenders(dramaId).some(job=>(this.store.jobPayload(job).episodeRun as EpisodeVideoRequest|undefined)?.executionOnly===true)) throw new Error("EXECUTION_ONLY_ACTIVE: 请先完成或取消已登记的执行范围");
        await this.ensureTopic(dramaId);
        // 新一轮 start 是显式开工：清掉暂停哨兵与上次暂停摘要，否则内存里的 paused 会让调度一直停摆。
        if (opts?.options) {
            this.runOptions.set(dramaId, opts.options);
            // 落 runtime_settings：开发重载/重启后 optionsOf 能把制作设置恢复回来。
            try { this.settingsStore?.set(`drama.pipeline.options.${dramaId}`, opts.options); } catch { /* 持久化失败不影响本次运行 */ }
        }
        // 预算是本次运行期的累计计数：重新 start 即新一轮，归零后按下发的 budgetMicrocredits 重新计。
        this.budgetState.set(dramaId, { spent: 0, held: 0, exceeded: false });
        await this.reconcileExternalBudget(dramaId, true);
        if (this.budgetLimitOf(dramaId) > 0) this.store.log(dramaId, `预算上限已下发：${this.budgetLimitOf(dramaId)} 微积分（0/不设=不限）`);
        this.assertModelsReady(dramaId); // C4：缺模型能力拒绝开工（入队前；此时 runOptions 已下发）
        const latest = this.store.get(dramaId);
        if (latest?.status === "paused" && latest.revision !== initialRevision) throw new Error("制作已在启动期间暂停，请重新确认继续制作");
        this.paused.delete(dramaId);
        this.pauseReports.delete(dramaId);
        const forced = [...new Set((opts?.episodes || []).map(id => String(id).trim()).filter(Boolean))];
        // A restart or a second scheduler must use the same explicit admissions.
        // Save an empty list on an unscoped start so old admissions cannot leak.
        this.settingsStore?.set(`drama.pipeline.episodeScope.${dramaId}`, forced);
        this.forcedPlanEpisodes.set(dramaId, new Set(forced));
        for (const episodeId of forced) if (this.store.agentEpisodeHeld(episodeId) && this.store.episodeOwner(dramaId,episodeId)) this.store.releaseAgentEpisode(episodeId);
        const row = this.store.upsert({
            dramaId,
            status: "running",
            reviewMode: opts?.reviewMode || "auto",
            mediaMode: opts?.mediaMode || "auto",
        });
        this.store.log(dramaId, `流水线启动 review=${opts?.reviewMode || "auto"} media=${opts?.mediaMode || "auto"}${opts?.options ? ` · 制作设置已下发(${Object.keys(opts.options).length}项)` : ""}`);
        // 参考图模型按资产类型批量写入各集制作稿（真实落点：canvas-inputs.ts 按 imageModelsByKind 取模型）。
        // 不阻塞 start 返回：后台逐集 CAS 写入，失败只记日志。
        if (opts?.options?.imageModelsByKind && Object.keys(opts.options.imageModelsByKind).length) {
            this.backgroundWork("image model propagation", this.applyImageModels(dramaId, opts.options.imageModelsByKind));
        }
        try {
            await this.plan(dramaId);
        } catch (error) {
            this.store.log(dramaId, `首次编排失败：${errText(error)}`, "warn");
        }
        this.wake(dramaId);
        return { dramaId, status: row.status, reviewMode: row.review_mode, mediaMode: row.media_mode, queued: this.store.listJobs(dramaId, ["queued"]).length };
    }

    private backgroundWork(label: string | undefined, work: Promise<unknown>): void {
        // Timer/event callers have no awaiter. Preserve unexpected failures in
        // diagnostics; stop() also rejects if a background cleanup fails.
        // An unlabeled execution body is already handled by its owner claim.
        const pending = work.then(() => undefined, error => {
            if (!label) return;
            console.error(`[drama-pipeline] ${label} failed:`, error);
            if (this.stopped) this.shutdownFailures.push(error);
        });
        this.background.add(pending);
        void pending.then(() => { this.background.delete(pending); });
    }

    startLoop(): void {
        if (this.timer || this.stopped) return;
        this.timer = setInterval(() => { this.backgroundWork("tick", this.tick()); }, TICK_MS);
        // 巡检自愈：引擎掉线/重启造成的环境性失败会把整条段级链卡在「排队中」，
        // 每 5 分钟扫一次，环境恢复后自动接着跑，不用等人工点重试。
        this.recoverTimer = setInterval(() => {
            try { this.recoverStaleBlockers(); } catch (error) { this.store.log("", `阻塞自愈巡检失败：${errText(error)}`, "warn"); }
        }, 5 * 60_000);
        this.recoverTimer.unref?.();
        this.wake();
    }

    /**
     * Stop new dispatch synchronously. Await the returned drain before closing
     * stores or their dependent services. A live generation is not canceled:
     * its exact receipt still gets its normal final writeback.
     */
    stop(): Promise<void> {
        if (this.shutdownDrain) return this.shutdownDrain;
        this.stopped = true;
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        if (this.wakeTimer) { clearTimeout(this.wakeTimer); this.wakeTimer = null; }
        if (this.recoverTimer) { clearInterval(this.recoverTimer); this.recoverTimer = null; }
        this.leases.clear(); // Active passes release their own token in finally.
        this.wakePending = false;
        this.shutdownDrain = this.drainBackground();
        return this.shutdownDrain;
    }

    private async drainBackground(): Promise<void> {
        // A settling scheduler/job may register its own receipt cleanup.
        while (this.background.size) await Promise.all(this.background);
        if (this.shutdownFailures.length) throw new AggregateError(this.shutdownFailures, "drama pipeline cleanup failed");
    }

    /** Wake clears only the polling throttle, never a database lease. */
    wake(dramaId?: string): void {
        if (this.stopped) return;
        if (dramaId) this.leases.delete(dramaId);
        else this.leases.clear();
        if (this.ticking) { this.wakePending = true; return; }
        if (this.wakeTimer) clearTimeout(this.wakeTimer);
        this.wakeTimer = setTimeout(() => { this.wakeTimer = null; this.backgroundWork("wake", this.tick()); }, 0);
    }

    /**
     * 任务终态即时唤醒（影策 wakeDramaAfterTask）：事件只带 taskId，
     * 反查流水线作业得到 dramaId 后立刻唤醒，不等 3s tick。
     * 只有仍在本流水线队列里的 task 才唤醒；无关任务不产生多余 tick。
     */
    wakeForTask(taskId: string): boolean {
        if (this.stopped) return false;
        const job = this.store.jobByTaskId(String(taskId || ""));
        if (!job?.drama_id) return false;
        this.wake(job.drama_id);
        return true;
    }

    // ── 调度循环 ────────────────────────────────────────────────────────

    private async tick(): Promise<void> {
        if (this.stopped || this.ticking) return;
        this.ticking = true;
        try {
            // 每 tick 从 DB 重建并发/退避真值；重启与多实例不再各自从 0 计数。
            await this.rebuildRuntimeState();
            const now = Date.now();
            for (const pipeline of this.store.running()) {
                if (this.stopped) break;
                if (pipeline.status === "paused") {
                    // Persisted, exact manual admissions may run without resuming the drama.
                    const token = this.store.tryAcquireLease(pipeline.drama_id, this.leaseOwner, LEASE_TTL_MS);
                    if (!token) continue;
                    try { this.dispatch(pipeline); this.store.touch(pipeline.drama_id); } finally { this.store.releaseLease(pipeline.drama_id, this.leaseOwner, token); }
                    continue;
                }
                // Review validity is derived from exact durable receipts, not a second mutable approval source.
                this.backgroundWork("budget reconciliation", this.reconcileExternalBudget(pipeline.drama_id));
                const last = this.leases.get(pipeline.drama_id) || 0;
                // The lease TTL limits expensive planning and receipt scans, not
                // dispatch of an already admitted durable queue. Free capacity
                // must be used on the next normal tick, even if a wake was lost.
                const planDue = now - last >= LEASE_TTL_MS;
                if (!planDue && !this.store.listJobs(pipeline.drama_id, ["queued"]).length) continue;
                // 跨实例互斥：拿不到行级租约说明另一进程正在推进同一剧目，本轮跳过。
                const leaseToken = this.store.tryAcquireLease(pipeline.drama_id, this.leaseOwner, LEASE_TTL_MS);
                if (!leaseToken) continue;
                if (planDue) this.leases.set(pipeline.drama_id, now);
                let lostLease = false;
                const renew = () => {
                    if (this.stopped || lostLease) return false;
                    lostLease = !this.store.renewLease(pipeline.drama_id, this.leaseOwner, leaseToken, LEASE_TTL_MS);
                    return !lostLease;
                };
                const heartbeat = setInterval(() => {
                    try { renew(); } catch { lostLease = true; }
                }, LEASE_TTL_MS / 3);
                heartbeat.unref?.();
                try {
                    // 旧实现首次接管用 TTL=0 把「所有」running 作业无条件退回 queued，
                    // 紧接着才做 reconcileRunningJobs。dev 热重载/进程重启时本进程刚派发的
                    // 正常作业也会被回收，attempt 每次 +1、无任何失败记录，攀到硬上限后
                    // 再被重试捞起 → 实测 script 阶段空转两天（attempt 1→7）。
                    // 正确做法：running 作业一律先由 reconcileRunningJobs 按持久化 task_id
                    // 的真实终态收敛（已完成→重跑、仍 running→保留等待）；只有连 task_id
                    // 都没有、且确实超过 TTL 的僵尸才由 recoverStaleRunning 回收。
                    if (planDue) {
                        try { await this.reconcileRunningJobs(pipeline.drama_id); }
                        catch (error) { this.store.log(pipeline.drama_id, `原任务核对失败，保留原凭证：${errText(error)}`, "warn"); }
                        if (!renew()) continue;
                        try { await this.reconcileHistoricalWorkflowFailures(pipeline.drama_id); }
                        catch (error) { this.store.log(pipeline.drama_id, `旧成片对账延后：${errText(error)}`, "warn"); }
                        if (!renew()) continue;
                        this.startPendingAutomaticDialogueAudits(pipeline.drama_id);
                        try { await this.reconcileExistingFinals(pipeline.drama_id); }
                        catch (error) { this.store.log(pipeline.drama_id, `已有合成结果对账延后：${errText(error)}`, "warn"); }
                        if (!renew()) continue;
                        const locallyRunning = new Set(this.runTokens.keys());
                        const startupRecovered = this.store.recoverStaleRunning(pipeline.drama_id, STARTUP_ZOMBIE_TTL_MS, locallyRunning);
                        if (startupRecovered) this.store.log(pipeline.drama_id, `启动对账回收 ${startupRecovered} 个无任务凭证的僵尸作业重新排队`, "warn");
                        if (!renew()) continue;
                        const recovered = this.store.recoverStaleRunning(pipeline.drama_id, STALE_JOB_TTL_MS, locallyRunning);
                        if (recovered) this.store.log(pipeline.drama_id, `回收 ${recovered} 个超时僵尸作业重新排队`, "warn");
                        this.startupRecovered.add(pipeline.drama_id);
                    }
                    this.reconcileEpisodeRuns(pipeline.drama_id);
                    const scoped = this.store.scopedRenders(pipeline.drama_id);
                    if (scoped.length) {
                        this.store.finishEpisodeScope(pipeline.drama_id);
                        if (this.store.get(pipeline.drama_id)?.status !== "running") continue;
                    } else if (planDue) {
                        try { await this.plan(pipeline.drama_id, pipeline); }
                        catch (error) { this.store.log(pipeline.drama_id, `新作业编排失败，继续核对已入队任务：${errText(error)}`, "warn"); }
                    }
                    if (!renew()) continue;
                    // Reconciliation may have released occupied lanes in this very pass.
                    if (planDue) await this.rebuildRuntimeState();
                    if (!renew()) continue;
                    this.dispatch(pipeline);
                    this.store.touch(pipeline.drama_id);
                } catch (error) {
                    this.store.log(pipeline.drama_id, `tick 失败：${errText(error)}`, "error");
                } finally {
                    clearInterval(heartbeat);
                    this.store.releaseLease(pipeline.drama_id, this.leaseOwner, leaseToken);
                }
            }
        } finally {
            this.ticking = false;
            if (this.wakePending) {
                this.wakePending = false;
                if (!this.stopped) {
                    if (this.wakeTimer) clearTimeout(this.wakeTimer);
                    this.wakeTimer = setTimeout(() => { this.wakeTimer = null; this.backgroundWork("wake", this.tick()); }, 0);
                }
            }
        }
    }

    /**
     * 幂等编排（影策 planEpisode 的 stage 分支）：只为已经到达的阶段入队作业。
     * 影策 render 作业在 stage=render 时才 enqueue，video 作业在 stage=video 时才提交；
     * 不能一开始就把全部阶段塞进队列，否则成片作业会一直挂着「等待上游」。
     */
    /**
     * 按剧目补齐缺失的阶段作业。默认全剧；传 episodeId 时只补这一集——
     * 单集「重新改编」必须走按集过滤，否则 plan() 会把同剧目其它空集也补入 script 作业。
     */
    async plan(dramaId: string, pipeline?: PipelineRow, episodeId?: string): Promise<void> {
        const row = pipeline || this.store.get(dramaId);
        if (!row || row.status !== "running" || this.store.manualRescriptScope(dramaId) || this.store.scopedRenders(dramaId).some(job=>(this.store.jobPayload(job).episodeRun as EpisodeVideoRequest|undefined)?.executionOnly===true)) return;

        // 阶段信号：HTTP 派生 stage API 仅用于日志/可观测，入队真值以 PipelineStore job 成功记录为准
        // （store.enqueue 用 dedupe_key 去重，天然幂等，重跑不会堆重复作业）。
        try {
            const stage = await this.request("GET", `/drama/${encodeURIComponent(dramaId)}/stage`);
            const states = stage?.states;
            if (states) this.store.log(dramaId, `阶段信号：${JSON.stringify(states).slice(0, 400)}`);
        } catch {
            // stage API 失败不阻断编排。
        }

        const listing = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}/episodes`);
        const episodes: Array<Record<string, any>> = Array.isArray(listing?.episodes) ? listing.episodes : [];
        // 分集制作稿摘要（后端随分集列表一起返回）。迁移过来的老剧目没有流水线作业历史，
        // 只按 jobs 判断会把「已有制作稿、出过片」的老集当成缺改编拆镜而整集重跑，覆盖旧成片。
        const existingProductions = (listing?.productions || {}) as Record<string, { shots?: number; publishedVersion?: number; archived?: boolean }>;
        const jobs = this.store.listJobs(dramaId);
        const queuedKeys = new Set(jobs.map((job) => job.dedupe_key));
        const manualEpisodes = new Set(jobs.filter(job => manualScriptPending(job, this.store.jobPayload(job))).map(job => job.episode_id));
        const readinessQueue = this.versionedReview() ? this.queueIndex(jobs) : undefined;
        const succeededByEpisode = new Map<string, Set<string>>();
        for (const job of jobs) {
            if (job.status !== "succeeded") continue;
            const key = String(job.episode_id || "");
            const set = succeededByEpisode.get(key) || new Set<string>();
            set.add(job.stage);
            succeededByEpisode.set(key, set);
        }
        // 剧目级阶段（影策 bible → plan）：0 集也要跑；plan 成功前不排任何逐集作业。
        // 剧目级作业的 episode_id 为空，复用 succeededByEpisode 的空串桶即可，不动逐集 CAS。
        const dramaStages = succeededByEpisode.get("") || new Set<string>();
        for (const { stage: stageName, kind, requires } of DRAMA_LEVEL_JOBS) {
            const key = `${dramaId}::${stageName}`;
            if (queuedKeys.has(key)) continue;
            if (!requires.every(required => dramaStages.has(required))) continue;
            this.store.enqueuePlanned({
                id: key, dramaId, kind, stage: stageName,
                priority: 100 + (DRAMA_LEVEL_JOBS.length - DRAMA_LEVEL_JOBS.findIndex(item => item.stage === stageName)),
                dedupeKey: key, label: STAGE_LABEL[stageName] || stageName, payload: {},
            });
        }
        if (!dramaStages.has("plan")) return;
        const savedScope = this.settingsStore?.get(`drama.pipeline.episodeScope.${dramaId}`);
        const forcedEpisodes = Array.isArray(savedScope)
            ? new Set(savedScope.filter(id => typeof id === "string"))
            : this.forcedPlanEpisodes.get(dramaId);
        for (const ep of episodes) {
            const currentEpisodeId = String(ep?.id || "");
            if (!currentEpisodeId || this.store.agentEpisodeHeld(currentEpisodeId)) continue;
            if (episodeId && currentEpisodeId !== episodeId) continue;
            if (manualEpisodes.has(currentEpisodeId)) continue;
            const succeeded = succeededByEpisode.get(currentEpisodeId) || new Set<string>();
            // A successful script job is durable evidence that this scheduler
            // already admitted the episode. Its newly written shots do not make
            // it an imported production. Imported and archived episodes stay protected.
            if (!episodeId) {
                const own = existingProductions[currentEpisodeId];
                const admitted = forcedEpisodes?.has(currentEpisodeId) || succeeded.has("script");
                if (own && (own.archived || (!admitted && (Number(own.shots || 0) > 0 || Number(own.publishedVersion || 0) > 0)))) continue;
            }
            if (this.versionedReview() && succeeded.has("prompts") && !succeeded.has("render")
                && jobs.some(job => job.episode_id === currentEpisodeId && job.stage === "prompts" && job.status === "succeeded")) {
                const readiness = readinessQueue!.episodeReadiness(currentEpisodeId);
                const known = this.segmentPromptJobs(dramaId, currentEpisodeId);
                for (const segment of readiness.segments) {
                    if (segment.promptState !== "missing" || !segment.clipId || !segment.contentFingerprint || known.has(segment.segmentId)) continue;
                    const key = this.segmentPromptJobKey(dramaId, currentEpisodeId, segment.segmentId);
                    this.store.enqueue({ id: key, dramaId, episodeId: currentEpisodeId, kind: "segment_prompt", stage: "segment_prompt",
                        priority: 0, dedupeKey: key, label: `第${Number(ep.episodeNumber || 0) || "?"}集 · 段 ${segment.number} · 视频提示词`,
                        payload: { episodeId: currentEpisodeId, episodeNumber: Number(ep.episodeNumber || 0), segmentIndex: segment.number - 1,
                            segmentId: segment.segmentId, canvasSegmentId: segment.clipId, reconcileMissingPrompt: true } });
                }
            }
            for (const { stage: stageName, kind } of STAGE_JOBS) {
                const dedupeKey = `${dramaId}:${currentEpisodeId}:${stageName}`;
                if (queuedKeys.has(dedupeKey)) continue;
                // 只有上游阶段已成功才入队本阶段（影策 stage 推进），没到就不制造排队作业。
                if (!(STAGE_REQUIRES[stageName] || []).every((required) => succeeded.has(required))) continue;
                this.store.enqueuePlanned({
                    id: dedupeKey,
                    dramaId,
                    episodeId: currentEpisodeId,
                    kind,
                    stage: stageName,
                    // priority 越大越先领取（listJobs/claim 均按 priority DESC）：script 最优先、render 最后。
                    priority: STAGE_JOBS.length - 1 - STAGE_JOBS.findIndex(item => item.stage === stageName),
                    dedupeKey,
                    // 中文标签且与段级区分粒度（整集提示词/整集视频），不让队列出现两种「段提示词」。
                    label: `第${Number(ep.episodeNumber || 0) || "?"}集 · ${STAGE_LABEL[stageName] || stageName}`,
                    payload: { episodeId: currentEpisodeId, episodeNumber: Number(ep.episodeNumber || 0) },
                });
            }
        }
        // 遗留"假成功空分镜"自动补排：仅全剧周期 plan 跑；手动按集 rescript 已自行 reset+wake，不重复。
        if (!episodeId) {
            try { await this.reconcileEmptyStoryboardScripts(dramaId, episodes, existingProductions, jobs); }
            catch (error) { this.store.log(dramaId, `空分镜自动补排编排失败：${errText(error)}`, "warn"); }
        }
    }

    private emptyStoryboardRequeues = new Map<string, number>();

    /**
     * 遗留"script 假成功 / 空结构投影"的产物真值自动恢复（不直写画布/制作稿、不嵌套 runScript、不维护派生缓存）。
     * script 作业已 succeeded，但 draft+published 均 0 镜 0 段、有剧本/资产/原文源、且无在跑/排队 script 时，
     * 用正规 resetJobsForEpisodeStages 把 script(+下游 assets) 重置排队并 wake；activeScript 去重 + 进程内
     * cap 防死循环。纯判定见 emptyStoryboardNeedsRequeue；recoveryTaskId 随 payload 保留以幂等回捞已成功拆镜任务。
     */
    private async reconcileEmptyStoryboardScripts(
        dramaId: string,
        episodes: readonly any[],
        productions: any,
        jobs: JobRow[],
    ): Promise<void> {
        const cap = EMPTY_STORYBOARD_REQUEUE_CAP;
        for (const ep of episodes) {
            const episodeId = String(ep?.id || "");
            if (!episodeId || this.store.agentEpisodeHeld(episodeId)) continue;
            try {
                if (productions?.[episodeId]?.archived) continue;
                const epJobs = jobs.filter(job => String(job.episode_id || "") === episodeId);
                const scriptJobs = epJobs.filter(job => job.stage === "script");
                const activeScript = scriptJobs.some(job => job.status === "queued" || job.status === "running"
                    || job.status === "awaiting_review" || manualScriptPending(job, this.store.jobPayload(job)));
                const scriptSucceeded = scriptJobs.some(job => job.status === "succeeded");
                // 只恢复"假成功"终态：已有在跑/排队 script（含 ep1 v1 那种等分镜的正常中间态、或已手动 rescript）一律不打断。
                if (activeScript || !scriptSucceeded) continue;
                // assets 正在执行时不 reset（会把 running 行退回 queued）；queued/failed 重置安全。
                if (epJobs.some(job => job.stage === "assets" && job.status === "running")) continue;
                // 列表摘要已有镜头则无需 GET 详情，直接跳过。
                if (Number(productions?.[episodeId]?.shots || 0) > 0) continue;
                const countKey = `${dramaId}:${episodeId}`;
                const autoRequeues = this.emptyStoryboardRequeues.get(countKey) || 0;
                if (autoRequeues >= cap) continue;

                let detail: any;
                try { detail = (await this.getProduction(episodeId)).production; }
                catch { continue; }
                const source = detail?.draft?.director?.source || detail?.draft?.source || detail?.source || {};
                const draftShots = Array.isArray(source.shots) ? source.shots.length : 0;
                const draftSegments = Array.isArray(source.segments) ? source.segments.length : 0;
                const published = detail?.published;
                const pubSource = published?.director?.source || published?.source || {};
                const publishedShots = Array.isArray(published?.shots) ? published.shots.length
                    : (Array.isArray(pubSource.shots) ? pubSource.shots.length : 0);
                const publishedSegments = Array.isArray(published?.segments) ? published.segments.length
                    : (Array.isArray(pubSource.segments) ? pubSource.segments.length : 0);
                const hasSourceMaterial =
                    (Array.isArray(source.script_scenes) && source.script_scenes.length > 0) ||
                    (Array.isArray(source.asset_plan) && source.asset_plan.length > 0) ||
                    (Array.isArray(source.character_registry) && source.character_registry.length > 0) ||
                    Boolean(String(ep?.full_plot || ep?.synopsis || "").trim()) ||
                    (Array.isArray(ep?.chapter_ids) && ep.chapter_ids.length > 0);
                const assetsFailedEmptySync = epJobs.some(job => job.stage === "assets" && job.status === "failed"
                    && /只能同步当前已发布镜头表|ASSETS_SYNC_FAILED/.test(String(job.error || "")));

                if (!emptyStoryboardNeedsRequeue({
                    scriptStatus: "succeeded",
                    activeScript,
                    draftShots,
                    draftSegments,
                    publishedShots,
                    publishedSegments,
                    hasSourceMaterial,
                    autoRequeues,
                    cap,
                    archived: Boolean(productions?.[episodeId]?.archived),
                    assetsFailedEmptySync,
                })) continue;

                const resetCount = this.store.resetJobsForEpisodeStages(dramaId, episodeId, ["script", "assets"]);
                this.emptyStoryboardRequeues.set(countKey, autoRequeues + 1);
                this.store.log(dramaId,
                    `检测到 script 已成功但镜头表为空（假成功/空投影），自动重排分镜与资产阶段 ${resetCount} 个作业（第 ${autoRequeues + 1}/${cap} 次）`,
                    "warn", episodeId);
                this.wake(dramaId);
            } catch (error) {
                this.store.log(dramaId, `空分镜自动补排判定失败，跳过本集：${errText(error)}`, "warn", episodeId);
            }
        }
    }

    /**
     * 手动逐段生成服务端入口（影策 RequestDramaSegmentVideos，drama_actions.go:865-941）：
     * 前端直连画布会绕过 sample/every 审阅闸门与模型门禁，这里在入队前统一校验，只放行明确请求的段。
     */
    private async cancelledStandaloneVideo(job: JobRow): Promise<string | undefined> {
        const submission = readVideoSubmission(this.store.jobPayload(job));
        // Groups may have partial results that still need the normal recovery path.
        if (!submission || submission.groupMembers) return;
        const taskId = submission.command.idempotencyKey;
        if (job.task_id && job.task_id !== taskId) return;
        try {
            const response = await this.request("GET", `/tasks/${encodeURIComponent(taskId)}`);
            const task = response?.task;
            if (matchesVideoTask(submission, task) && ["cancelled", "canceled"].includes(task.status)
                && !standaloneVideoOutput(submission, { ...task, clipEvents: response?.events }).storageKey) return taskId;
        } catch {
            // An unknown receipt is not proof that a paid submission can be retried.
        }
    }

    async generateSegments(dramaId: string, episodeId: string, segmentIds: readonly string[], delivery?: EpisodeVideoRequest, validateStandalone?: () => void, standaloneReceipt?: { operationId: string; basis: string; editOperationId?: string }, manualSavedInput = false): Promise<Record<string, unknown>> {
        const hash = createHash("sha256").update(JSON.stringify([dramaId, episodeId, delivery?.model, delivery?.resolution, delivery?.aspectRatio, delivery?.forceRegenerate, ...(delivery?.executionOnly === true ? [true] : [])])).digest("hex");
        if (standaloneReceipt && (delivery || !validateStandalone || segmentIds.length !== 1)) throw new Error("返修回执必须绑定单段及审核依据");
        const standaloneHash = standaloneReceipt && createHash("sha256").update(JSON.stringify([dramaId, episodeId, segmentIds, standaloneReceipt.basis])).digest("hex");
        const replay = delivery ? this.store.episodeReceipt(delivery.operationId, hash) :
            standaloneReceipt && this.store.episodeReceipt(standaloneReceipt.operationId, standaloneHash!, "pipeline.segment-repair");
        if (replay) return replay;
        const held = this.store.agentEpisodeHeld(episodeId);
        const strict = delivery?.executionOnly === true || (!delivery && manualSavedInput && held);
        const blocked = (blockers: ExecutionBlocker[]) => ({ ready: false, executionOnly: true, episodeId, blocked: blockers, submitted: [], textCalls: 0 });
        if (this.store.agentEpisodeHeld(episodeId) && !strict) return blocked([{targetId:episodeId,code:"EXECUTION_ONLY_MODE_REQUIRED",message:"本集由 Agent 持有创作权，请明确使用执行模式或重新开始自动制作",action:"deliver_execution_only"}]);
        if (strict) {
            if (this.store.manualRescriptScope(dramaId)) return blocked([{targetId:episodeId,code:"EXECUTION_ONLY_OLD_JOB_PENDING",message:"本剧目仍有活动改编作业",action:"reconcile_original_task"}]);
            const blockers = this.store.creativeJobBlockers(episodeId);
            if (blockers.length) return blocked(blockers);
            if (!this.segmentQueueReader?.readPromptInputs) return blocked([{targetId:episodeId,code:"EXECUTION_ONLY_INPUT_UNVERIFIED",message:"当前后端不能核验作者的正式输入",action:"upgrade_backend"}]);
        }
        const owner = (delivery || strict) ? this.store.episodeOwner(dramaId, episodeId) : undefined;
        if ((delivery || strict) && !owner?.canvas_id) throw new Error("该集不属于本剧目或没有绑定画布");
        const initialPipeline = this.store.get(dramaId);
        const wasPaused = initialPipeline?.status === "paused" || this.isPaused(dramaId);
        // Capture duplicate intent before the first await, including asynchronous production reads.
        const knownJobs = videoJobsByTarget(this.store.listEpisodeSegmentJobs(dramaId, episodeId), job => this.store.jobPayload(job));
        const production = (await this.getProduction(episodeId)).production as any;
        const source = (production?.draft?.director?.source || production?.source || {}) as Record<string, any>;
        const segments = Array.isArray(source.segments) ? source.segments : [];
        const episodeNumber = Number(owner?.episode_number || (production?.draft?.director?.source as any)?.episodeNumber
            || this.store.listJobs(dramaId).find(job => job.episode_id === episodeId)
            && Number(this.store.jobPayload(this.store.listJobs(dramaId).find(job => job.episode_id === episodeId)!).episodeNumber || 0) || 0);
        if (!segments.length) {
            if (strict) return blocked([{targetId:episodeId,code:"STORYBOARD_MISSING",message:"本集尚无正式拆镜段",action:"author_storyboard"}]);
            throw new Error("GENERATE_SEGMENTS_NO_SEGMENTS: 本集还没有拆镜段");
        }
        if (strict && !delivery && production.archivedAt) throw new Error("已归档分集不能生成");
        if (delivery) {
            if (production.archivedAt) throw new Error("已归档分集不能生成");
            segmentIds = segments.map((s: { id: string }) => s.id);
            if (segmentIds.some(id => !id) || new Set(segmentIds).size !== segments.length) throw new Error("制作段身份缺失或重复");
        }

        // 影策 sample 闸门：样片未批准时非第1集不得生成；every 模式逐集需 approve。
        const approvals = new Set(this.store.approvalTargets(dramaId, "approve"));
        const sampleMode = Boolean(this.optionsOf(dramaId).sampleMode);
        const mode = String(this.store.get(dramaId)?.review_mode || "auto");
        const admissionQueue = this.queueIndex(this.store.listJobs(dramaId));
        const gates = this.reviewGates(dramaId, admissionQueue, approvals, new Set(), sampleMode);
        // A selected-segment Generate click is the explicit intent for that
        // segment only. Whole-episode delivery still requires matching review.
        const standaloneReview = this.versionedReview() && !delivery && !sampleMode && mode === "every";
        if (!standaloneReview && needsReview(mode, episodeNumber, gates.approvals, episodeId, sampleMode, gates.sampleApproved)) {
            throw new Error("GENERATE_SEGMENTS_NEEDS_REVIEW: 本集尚未审阅放行，不能生成视频");
        }
        // 模型能力门禁与预算闸门与自动链路同源。
        if (!strict) this.assertModelsReady(dramaId, ["video"]);
        if (this.budgetHeld(dramaId)) throw new Error("GENERATE_SEGMENTS_BUDGET_EXCEEDED: 预算已耗尽");

        // 前端只持有段稳定 ID（可能是画布段 id），服务端用 targetId 桥接解析成制作段序号，避免前端猜 index。
        const wanted = new Set<number>();
        for (const raw of segmentIds) {
            const id = String(raw || "");
            if (!id) continue;
            const index = segments.findIndex((segment: Record<string, any>) =>
                String(segment?.id || "") === id || String((segment as any).targetId || "") === id);
            if (index >= 0) wanted.add(index);
        }
        if (!wanted.size || (strict && wanted.size !== segmentIds.length)) throw new Error("GENERATE_SEGMENTS_NO_INDEX: 没有找到唯一匹配的段");
        const prepared: Array<{ index: number; segmentId: string; canvasSegmentId: string; cancelled?: { row: JobRow; taskId: string }; standaloneReviewFingerprint?: string }> = [];
        let project: Record<string, any> | undefined;
        let inputs: PromptInputs | undefined;
        const blockers: ExecutionBlocker[] = [];
        const fingerprints: Record<string,string> = {};
        const preflightTargets: {nodeId:string;segmentId:string}[] = [];
        for (const index of [...wanted].sort((a, b) => a - b)) {
            const segmentId = String(segments[index]?.id || "");
            if (!segmentId) throw new Error(`GENERATE_SEGMENTS_NO_ID: 第 ${index + 1} 段缺少制作段 ID`);
            const existing = knownJobs.get(segmentId);
            const active = existing && (existing.status === "running" || existing.status === "queued") ? existing : undefined;
            if (strict && active && (active.status === "running" || active.task_id || this.store.jobPayload(active).videoSubmission)) {
                blockers.push({targetId:segmentId,code:"EXECUTION_ONLY_OLD_JOB_PENDING",message:"本段原任务仍待执行或核对",action:"reconcile_original_task"}); continue;
            }
            const cancelledTaskId = active && await this.cancelledStandaloneVideo(active);
            if (active && !cancelledTaskId && (active.status === "running"
                || active.task_id || this.store.jobPayload(active).videoSubmission)) {
                if (standaloneReceipt) throw new Error("本段已有原生成任务待核对或执行，请等待其收敛后再返修");
                prepared.push({ index, segmentId, canvasSegmentId: String(this.store.jobPayload(active).canvasSegmentId || "") });
                continue;
            }
            if (this.segmentQueueReader?.readPromptInputs) {
                inputs ??= this.segmentQueueReader.readPromptInputs(episodeId,undefined,strict);
                const input = inputs.get(segmentId);
                if(input?.issue?.code==="CLIP_ARCHIVED"){if(delivery)continue;throw Error("段已归档，请先取消归档："+segmentId);}
                if (strict) {
                    if (!input?.clipId || !input.nodeId || !input.contentFingerprint || !input.executionFingerprint || input.projectId !== owner?.canvas_id) {
                        blockers.push({targetId:segmentId,code:"EXECUTION_ONLY_INPUT_UNVERIFIED",message:"缺少唯一正式 Clip 或内容指纹",action:"sync_storyboard"}); continue;
                    }
                    if (input.issue || input.activeWriter || input.promptStatus === "stale") {
                        blockers.push({targetId:segmentId,code:input.issue?.code || "EXECUTION_ONLY_OLD_JOB_PENDING",message:input.issue?.message || (input.activeWriter?"旧提示词作业尚未结束":"本段提示词已过期，请作者确认并保存"),action:input.issue?.code?.includes("REFERENCE")?"bind_references":"author_prompt"}); continue;
                    }
                    fingerprints[segmentId] = input.executionFingerprint;
                    preflightTargets.push({nodeId:input.nodeId,segmentId:input.clipId});
                }
                if (!input?.clipId) throw new Error(`GENERATE_SEGMENTS_CANVAS_SEGMENT_NOT_FOUND: 第 ${index + 1} 段缺少唯一的正式画布 Clip，请同步本集分镜`);
                if (input.issue) {
                    const reason = input.issue.code === "SEGMENT_PROMPT_EMPTY" && input.activeWriter
                        ? "本段提示词正在撰写，完成后再生成" : input.issue.message;
                    throw new Error(`GENERATE_SEGMENTS_${input.issue.code}: 第 ${index + 1} 段 ${reason}`);
                }
                const reviewTarget = standaloneReview || standaloneReceipt && this.versionedReview() ? admissionQueue.episodeReadiness(episodeId).segments.find(segment => segment.segmentId === segmentId) : undefined;
                if ((standaloneReview || standaloneReceipt && this.versionedReview()) && (!reviewTarget?.contentFingerprint || reviewTarget.promptState !== "ready"))
                    throw new ReviewConflict("REVIEW_CONTENT_NOT_READY", `第 ${index + 1} 段提示词尚未就绪，请核对或保存当前正文`);
                prepared.push({ index, segmentId, canvasSegmentId: input.clipId,
                    ...(reviewTarget?.contentFingerprint ? { standaloneReviewFingerprint: reviewTarget.contentFingerprint } : {}),
                    ...(active && cancelledTaskId ? { cancelled: { row: active, taskId: cancelledTaskId } } : {}) });
                continue;
            }
            if (!project) {
                const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
                const canvasId = String(episodeRes?.canvas?.id || "");
                if (!canvasId) throw new Error(`GENERATE_SEGMENTS_NO_CANVAS: 第 ${index + 1} 段本集未绑画布，找不到画布段（制作段 ${segmentId}）`);
                project = await this.getCanvasProject(canvasId) as Record<string, any>;
            }
            const matches = rowsOf(project?.nodes).flatMap(node => rowsOf(node.metadata?.segments))
                .filter(seg => seg.productionClipProjection?.targetId === segmentId);
            if (matches.length !== 1 || !matches[0]?.id) {
                throw new Error(`GENERATE_SEGMENTS_CANVAS_SEGMENT_NOT_FOUND: 第 ${index + 1} 段找不到唯一画布段（制作段 ${segmentId}）`);
            }
            if(matches[0].archived===true&&delivery)continue;
            const issue = segmentVideoPreflight(matches[0]);
            if (issue) throw new Error(`GENERATE_SEGMENTS_${issue.code}: 第 ${index + 1} 段 ${issue.message}`);
            prepared.push({ index, segmentId, canvasSegmentId: String(matches[0].id),
                ...(active && cancelledTaskId ? { cancelled: { row: active, taskId: cancelledTaskId } } : {}) });
        }
        if (strict && blockers.length) return blocked(blockers);
        if(!prepared.length)throw Error("没有未归档且可生成的段");
        const executionParams: Record<string,unknown> = {};
        if (strict) {
            if (delivery?.model) Object.assign(executionParams,{selectedVideoModel:delivery.model,selectedVideoModelEnabled:true});
            if (delivery?.resolution) Object.assign(executionParams,await this.prepareVideoResolution(episodeId,dramaId,{videoResolution:delivery.resolution,videoAspectRatio:delivery.aspectRatio}));
            const report = await this.request("POST", `/drama/episodes/${encodeURIComponent(episodeId)}/prerun`, {
                targets:preflightTargets, execution:{skipCompleted:delivery ? !delivery.forceRegenerate : false,forceRegenerate:delivery?.forceRegenerate ?? true,params:executionParams,executionOnly:true}
            });
            if (report?.ok !== true) return blocked((Array.isArray(report?.items) ? report.items.filter((item:any)=>item.status==="error") : []).map((item:any)=>({
                targetId:item.targetId || item.segmentId || episodeId,code:item.engineCheck?.blockerCode || "EXECUTION_ONLY_PRERUN_FAILED",
                message:(item.issues || ["当前输入未通过执行预检"]).join("；"),action:item.engineCheck?.blockerCode?"choose_fixed_workflow":"fix_prerun_inputs"
            })).concat(!Array.isArray(report?.items) || !report.items.some((item:any)=>item.status==="error")?[{targetId:episodeId,code:"EXECUTION_ONLY_PRERUN_FAILED",message:"无法核验正式执行预检",action:"inspect_prerun"}]:[]));
        }
        // Complete the potentially failing preflight before reopening dispatch
        // or changing any jobs. Generate explicitly resumes an existing pause
        // or completed run; a newer pause requested during preflight wins.
        const current = this.store.get(dramaId);
        if (!current && !delivery) throw new Error("NO_PIPELINE_TO_RESUME: 还没有开始制作，请先点「开始制作」");
        if ((current?.status === "paused" || this.isPaused(dramaId)) && (!wasPaused || current?.revision !== initialPipeline?.revision)) {
            throw new Error("GENERATE_SEGMENTS_PIPELINE_PAUSED: 预检期间流水线已暂停，请重新发起生成");
        }
        if (this.optionsOf(dramaId).acceptingWork === false) {
            throw new Error("GENERATE_SEGMENTS_PIPELINE_DRAINING: 当前正在排空，恢复派发后才能生成");
        }
        if (this.budgetHeld(dramaId)) throw new Error("GENERATE_SEGMENTS_BUDGET_EXCEEDED: 预算已耗尽");
        if (delivery && owner) {
            const targets = prepared.map(t => t.segmentId);
            const result = this.store.admitEpisode(delivery.operationId, hash, () => {
                if (this.store.episodeOwner(dramaId, episodeId)?.canvas_id !== owner.canvas_id)
                    throw new Error("分集画布已变更");
                if (this.versionedReview()) {
                    const queue = this.queueIndex(this.store.listJobs(dramaId));
                    const live = this.reviewGates(dramaId, queue, approvals, new Set(), sampleMode);
                    if (needsReview(mode, episodeNumber, live.approvals, episodeId, sampleMode, live.sampleApproved))
                        throw new ReviewConflict("REVIEW_CONTENT_CHANGED", "整集内容已变化，请重新核对");
                }
                const jobs = this.store.listJobs(dramaId).filter(row => row.episode_id === episodeId);
                const videos = videoJobsByTarget(jobs.filter(j => j.kind === "segment_video"), j => this.store.jobPayload(j));
                const renderId = `${dramaId}:${episodeId}:render`;
                const render = this.store.job(renderId);
                const renderPayload = render ? this.store.jobPayload(render) : {};
                const previousRun = renderPayload.episodeRun as EpisodeVideoRequest | undefined;
                const previousTargets = Array.isArray(renderPayload.renderTargets) ? renderPayload.renderTargets as string[] : [];
                // 上一轮整集是不是已经注定跑不完：它计划里的段有终态失败/取消（或者根本没有作业）。
                // 合成闸门要求每段都以同一 operationId 成功，这种局再等也过不去，允许新登记接管原队列。
                const previousDoomed = Boolean(previousRun) && previousTargets.some(target => {
                    const job = videos.get(target);
                    return !job || job.status === "failed" || job.status === "canceled"
                        || runOperation(this.store.jobPayload(job)) !== previousRun?.operationId;
                });
                const previousRunning = previousRun
                    ? [...videos.values()].filter(job => (this.store.jobPayload(job).episodeRun as EpisodeVideoRequest | undefined)?.operationId === previousRun.operationId && job.status === "running")
                    : [];
                const supersede = Boolean(render && render.status === "queued" && !renderPayload.renderSubmissionPending && previousRun && previousDoomed);
                if (render && (render.status === "running" || renderPayload.renderSubmissionPending
                    || (render.status === "queued" && (renderPayload.episodeRun || renderPayload.renderInput)))) {
                    if (supersede && previousRunning.length) throw new Error(`上一轮整集还有 ${previousRunning.length} 段在生成中（${previousRunning.map(job => `第 ${Number(this.store.jobPayload(job).segmentIndex || 0) + 1} 段`).join("、")}），等它结束或先取消后再重新登记`);
                    if (!supersede) throw new Error("本集已有生成或合成任务，请在原队列中继续");
                }
                if (previousDoomed && previousRun) this.store.log(dramaId, `上一轮整集登记 ${previousRun.operationId} 已有段终态失败，被新的登记 ${delivery.operationId} 接管：失败段复活、合成作业重置`, "warn", episodeId);
                if (strict) {
                    const latestInputs = this.segmentQueueReader!.readPromptInputs!(episodeId,undefined,true);
                    const changed = prepared.some(target => latestInputs.get(target.segmentId)?.executionFingerprint !== fingerprints[target.segmentId] || latestInputs.get(target.segmentId)?.issue);
                    if (changed) throw new Error("EXECUTION_ONLY_INPUT_CHANGED: 核验期间正式输入已变化");
                    const pending = this.store.creativeJobBlockers(episodeId);
                    if (pending.length) throw new Error(pending.map(item=>item.code+": "+item.message).join("；"));
                    this.store.holdAgentEpisode(episodeId);
                }
                const plan = { ...delivery, canvasId: owner.canvas_id, sourceHash: production.draft?.director?.sourceHash,
                    ...(strict ? {fingerprints,params:executionParams} : {}) };
                for (const target of prepared) {
                    const prior = videos.get(target.segmentId);
                    if (prior && (prior.status === "running" || (prior.status !== "succeeded" && (this.store.jobPayload(prior).videoSubmission || prior.task_id && prior.status === "queued"))))
                        throw new Error(`第 ${target.index + 1} 段已有在途任务或待核对回执，请在原队列中继续`);
                    this.enqueueSegmentVideo(dramaId, episodeId, episodeNumber, target, videos, delivery.forceRegenerate);
                    const id = prior?.id ?? `${dramaId}:${episodeId}:segment_video:target:${encodeURIComponent(target.segmentId)}`;
                    if (this.store.job(id)?.status !== "queued") throw new Error("存在尚未恢复的段任务");
                    this.store.setJobRecovery(id, { episodeRun: plan, manualForceRegenerate: delivery.forceRegenerate,
                        canvasSegmentId: target.canvasSegmentId, segmentIndex: target.index, episodeNumber,
                        expectedWorkflowRevisions: undefined, recoveryTaskId: undefined, retryAfter: undefined, standaloneRequestedAt: undefined, manualPauseRevision: undefined, standaloneReviewFingerprint: undefined, standaloneRepairFingerprint: undefined, standaloneRepairIntent: undefined, standaloneRepairBatchId: undefined });
                }
                const live = this.store.get(dramaId);
                if (live?.revision !== current?.revision) throw new Error("制作状态已变化，请重新提交");
                const scope = this.store.scopedRenders(dramaId)[0];
                const previous = scope && this.store.jobPayload(scope);
                const episodeOnly = strict || !!previous || live?.status !== "running";
                const payload = { episodeId, episodeNumber, episodeRun: plan, renderTargets: targets,
                    episodeOnly, episodeScopeStartedAt: previous?.episodeScopeStartedAt ?? scope?.created_at ?? new Date().toISOString(),
                    previousStatus: previous?.previousStatus ?? live?.status, previousPause: previous?.previousPause ?? live?.pause_reason };
                if (render) {
                    this.store.resetJobsForEpisodeStages(dramaId, episodeId, ["render"]);
                    this.store.setJobRecovery(renderId, payload);
                } else if (!this.store.enqueue({ id: renderId, dramaId, episodeId, kind: "render", stage: "render",
                    dedupeKey: renderId, label: `第${episodeNumber}集 · 合成成片`, payload })) throw new Error("合成作业登记失败");
                if (!live) this.store.upsert({ dramaId, status: "running" });
                else if (live.status !== "running") this.store.setStatus(dramaId, "running", null);
                return { operationId: delivery.operationId, episodeId, requested: targets.length, renderJobId: renderId, ...(strict ? {ready:true,executionOnly:true,textCalls:0} : {}) };
            });
            if (!result.replayed) this.paused.delete(dramaId);
            this.wake(dramaId);
            return result;
        }
        // A manual segment is an admission for this target only; do not resume the drama.
        const admitStandalone = () => {
            if (standaloneReceipt && this.store.get(dramaId)?.revision !== current?.revision)
                throw new Error("制作状态已变化，请重新提交");
            validateStandalone?.();
            let created = 0, reused = 0, manualSkippedRunning = 0;
            const standaloneRepairBatchId = prepared.length > 1 ? randomUUID() : undefined;
            const currentJobs = videoJobsByTarget(this.store.listEpisodeSegmentJobs(dramaId, episodeId), job => this.store.jobPayload(job));
            const manualPauseRevision = current?.status === "paused" ? current.revision : undefined;
            // Preflight all requested targets before changing any job. Re-read rows
            // after I/O; active jobs are reused only for the same stable identity.
            const freshInputs = strict || standaloneReview || standaloneReceipt ? this.segmentQueueReader?.readPromptInputs?.(episodeId, undefined, strict) : undefined;
            if (this.store.agentEpisodeHeld(episodeId) !== held) throw new Error("EXECUTION_ONLY_INPUT_CHANGED: 核验期间创作权已变化");
            if (strict) {
                const pending = this.store.creativeJobBlockers(episodeId);
                if (pending.length) throw new Error(pending.map(item => item.code + ": " + item.message).join("；"));
                if (prepared.some(target => freshInputs?.get(target.segmentId)?.executionFingerprint !== fingerprints[target.segmentId] || freshInputs?.get(target.segmentId)?.issue))
                    throw new Error("EXECUTION_ONLY_INPUT_CHANGED: 核验期间正式输入已变化");
            }
            for (const target of prepared) {
                if (target.standaloneReviewFingerprint && freshInputs?.get(target.segmentId)?.contentFingerprint !== target.standaloneReviewFingerprint)
                    throw new ReviewConflict("REVIEW_CONTENT_CHANGED", "本段内容已变化，请重新核对");
            }
            if (standaloneReceipt) {
                for (const target of prepared) {
                    const job = currentJobs.get(target.segmentId);
                    if (job && (job.status === "running" || job.status === "queued" && (job.task_id || this.store.jobPayload(job).videoSubmission))
                        && !(target.cancelled && job.id === target.cancelled.row.id && job.updated_at === target.cancelled.row.updated_at))
                        throw new Error("本段已有原生成任务待核对或执行，请等待其收敛后再返修");
                }
            }
            this.requestDramaWork(dramaId);
            for (const target of prepared) {
                const cancelled = target.cancelled;
                if (cancelled && currentJobs.get(target.segmentId)?.id === cancelled.row.id
                    && this.store.isCurrentJob(cancelled.row) && this.store.commitCurrentJob(cancelled.row, () => {
                        this.store.appendAttemptRecord(cancelled.row.id, {
                            at: new Date().toISOString(), attempt: cancelled.row.attempt, taskId: cancelled.taskId,
                            status: "canceled", reason: "明确取消后手动重新生成",
                        });
                        this.store.setJobRecovery(cancelled.row.id, {
                            segmentIndex: target.index, episodeNumber, canvasSegmentId: target.canvasSegmentId,
                            manualForceRegenerate: true, standaloneRequestedAt: new Date().toISOString(), manualPauseRevision, standaloneReviewFingerprint: target.standaloneReviewFingerprint, standaloneRepairFingerprint: standaloneReceipt ? target.standaloneReviewFingerprint : undefined, standaloneRepairIntent: standaloneReceipt, standaloneRepairBatchId, videoSubmission: undefined, expectedWorkflowRevisions: undefined,
                            episodeRun: undefined, recoveryTaskId: undefined, recoveryStage: undefined, recoveryFingerprint: undefined,
                            awaitingObservationForTaskId: undefined, receiptMissingForTaskId: undefined, submissionReviewForTaskId: undefined, runnerCorrection: undefined, retryAfter: undefined,
                        });
                        return this.store.requeueForRetry(cancelled.row.id);
                    })) {
                    this.runTokens.delete(cancelled.row.id);
                    this.retryAt.delete(cancelled.row.id);
                    created++;
                    continue;
                }
                const before = knownJobs.get(target.segmentId), now = currentJobs.get(target.segmentId);
                // A repeated click may finish preflight just after the original submission
                // completed. It was a duplicate of that run, not an order for another take.
                if (now && !(cancelled && cancelled.row.id === now.id && /^TASK_CANCEL(?:L)?ED:/.test(now.error || "")
                     && this.store.jobPayload(now).recoveryTaskId === cancelled.taskId) && now.status !== "queued" && now.status !== "running"
                    && (!before || before.status === "queued" || before.status === "running"
                        || before.id !== now.id || before.updated_at !== now.updated_at)) { reused++; continue; }
                const outcome = this.enqueueSegmentVideo(dramaId, episodeId, episodeNumber, target, currentJobs, true, false, undefined, new Date().toISOString(), manualPauseRevision, standaloneReceipt ? target.standaloneReviewFingerprint : undefined, standaloneReceipt, standaloneRepairBatchId);
                if (strict && outcome !== "running") {
                    const id = now?.id ?? `${dramaId}:${episodeId}:segment_video:target:${encodeURIComponent(target.segmentId)}`;
                    if (this.store.job(id)?.status !== "queued") throw new Error("存在尚未恢复的段任务");
                    // A selected manual run is not a whole-episode delivery: no render scope,
                    // no new operationId, no implicit generation of other segments.
                    this.store.setJobRecovery(id, { episodeRun: { executionOnly: true, forceRegenerate: true,
                        canvasId: freshInputs!.get(target.segmentId)!.projectId, sourceHash: production.draft?.director?.sourceHash, fingerprints, params: executionParams } });
                }
                if (now && outcome !== "running") {
                    const accepted = this.store.job(now.id);
                    if (accepted?.status === "queued" && !this.store.jobPayload(accepted).retryAfter) this.retryAt.delete(now.id);
                }
                if (outcome === "running") manualSkippedRunning++;
                if (outcome === "created" || outcome === "revived") created++;
                else if (outcome === "running" || outcome === "reused") reused++;
            }
            this.store.log(dramaId, `手动逐段生成：请求 ${wanted.size} 段，新建/复活 ${created}、复用 ${reused}${manualSkippedRunning ? `（其中 running 跳过 ${manualSkippedRunning}）` : ""}`, "info", episodeId);
            this.wake(dramaId);
            return { requested: wanted.size, created, reused, ...(strict ? { ready: true, executionOnly: true, textCalls: 0 } : {}), ...(manualSkippedRunning ? { skippedRunning: manualSkippedRunning } : {}) };
        };
        // A repair receipt and its scheduler mutations share the same transaction.
        // Replaying after an HTTP disconnect or restart cannot create another take.
        return standaloneReceipt
            ? this.store.admitEpisode(standaloneReceipt.operationId, standaloneHash!, admitStandalone, "pipeline.segment-repair")
            : strict || prepared.length > 1 ? this.store.reviewTransaction(admitStandalone) : admitStandalone();
    }

    private enqueueSegmentVideo(dramaId: string, episodeId: string, episodeNumber: number,
        target: { index: number; segmentId: string; canvasSegmentId: string; standaloneReviewFingerprint?: string }, jobs: ReadonlyMap<string, JobRow>, manual: boolean, completedMatches = false, pins?: WorkflowRevisionPins, standaloneRequestedAt?: string, manualPauseRevision?: number, standaloneRepairFingerprint?: string, standaloneRepairIntent?: {basis:string;editOperationId?:string}, standaloneRepairBatchId?: string) {
        const { index, segmentId, canvasSegmentId } = target;
        const existing = jobs.get(segmentId);
        if (existing) {
            const prior = this.store.jobPayload(existing);
            const patch = { segmentIndex: index, episodeNumber };
            if (existing.status === "running") return "running";
            if (existing.status === "queued") {
                // Frozen work must recover with the original input and force flag.
                if (!existing.task_id && !prior.videoSubmission) this.store.commitCurrentJob(existing, () => {
                    this.store.setJobRecovery(existing.id, { ...patch, ...(canvasSegmentId ? { canvasSegmentId } : {}),
                        ...(manual ? { manualForceRegenerate: true, expectedWorkflowRevisions: undefined,
                            episodeRun: undefined, retryAfter: undefined, lastDependencyWait: undefined, standaloneRequestedAt, manualPauseRevision, standaloneReviewFingerprint: target.standaloneReviewFingerprint, standaloneRepairFingerprint, standaloneRepairIntent, standaloneRepairBatchId }
                            : pins && !prior.manualForceRegenerate && !prior.expectedWorkflowRevisions ? { expectedWorkflowRevisions: pins } : {}) });
                    return true;
                });
                return "reused";
            }
            if (existing.status === "failed" && !manual && isWorkflowVerificationFailure(existing)) return "verification";
            if (existing.status === "failed" && !manual && archivedVideoFailure(existing.error)) return "archived";
            if (existing.status === "failed" && !manual && prior.runnerCorrection === MISSING_RUNNER_NODE) return "blockedCorrection";
            if (existing.status === "succeeded" && !manual && completedMatches) return "reused";
            if (!this.store.commitCurrentJob(existing, () => {
                this.store.setJobRecovery(existing.id, {
                    ...patch, manualForceRegenerate: manual, standaloneRequestedAt, manualPauseRevision, standaloneReviewFingerprint: target.standaloneReviewFingerprint, standaloneRepairFingerprint, standaloneRepairIntent, standaloneRepairBatchId, runnerCorrection: undefined,
                    // A manual segment request is a fresh standalone take, not the old
                    // episode-run plan: keeping its frozen sourceHash/model makes the
                    // snapshot guard reject every retry after the production was edited.
                    ...(manual ? { episodeRun: undefined, retryAfter: undefined } : {}),
                    ...(!prior.videoSubmission || existing.status === "succeeded" ? { expectedWorkflowRevisions: pins } : {}),
                    ...(!prior.videoSubmission || existing.status === "succeeded" ? { canvasSegmentId, videoSubmission: undefined } : {}),
                });
                return this.store.requeueForRetry(existing.id);
            })) return "reused";
            return "revived";
        }
        const id = `${dramaId}:${episodeId}:segment_video:target:${encodeURIComponent(segmentId)}`;
        const created = this.store.enqueue({ id, dramaId, episodeId, kind: "segment_video", stage: "segment_video", priority: 0, dedupeKey: id,
            label: `第${episodeNumber || "?"}集 · 段 ${index + 1} · 视频`,
            payload: { episodeId, episodeNumber, segmentIndex: index, segmentId, canvasSegmentId, manualForceRegenerate: manual, standaloneRequestedAt, manualPauseRevision, standaloneReviewFingerprint: target.standaloneReviewFingerprint, standaloneRepairFingerprint, standaloneRepairIntent, standaloneRepairBatchId, ...(pins ? { expectedWorkflowRevisions: pins } : {}) } });
        return created ? "created" : "reused";
    }

    private versionedReview() { return this.segmentQueueReader?.versionedReview === true; }

    private reviewGates(dramaId: string, queue: QueueIndex, approvals: Set<string>, released: Set<string>, sampleMode: boolean): GateState {
        if (!this.versionedReview()) return queue.gates(approvals, released, sampleMode);
        const receipts = this.store.reviewReceipts(dramaId);
        const reviews = new Map(receipts.filter(row => row.kind === "content").map(row => [row.episodeId, row]));
        const sampleApproved = receipts.some(row => row.kind === "sample"
            && this.selectedSampleFingerprint(dramaId, row.episodeId) === row.fingerprint);
        // Only typed, exact receipts authorize production. Legacy rows remain in the database for audit.
        const current = new Set<string>();
        if (sampleApproved) current.add(SAMPLE_APPROVED_TARGET);
        for (const [episodeId, receipt] of reviews) {
            const readiness = queue.episodeReadiness(episodeId);
            if (readiness.ready && readiness.contentFingerprint === receipt.fingerprint) current.add(episodeId);
        }
        return { approvals: current, released, sampleMode, sampleApproved, reviews };
    }

    private selectedSampleFingerprint(dramaId: string, episodeId: string) {
        if (this.versionedReview()) {
            try {
                if (this.store.episodeOwner(dramaId, episodeId)?.episode_number !== 1) return;
                return this.segmentQueueReader?.readSampleFingerprint?.(episodeId);
            } catch { return; }
        }
        if (this.hasSampleRender(dramaId, episodeId)) return "legacy-test-sample";
    }

    private queueIndex(jobs: JobRow[]) {
        const reader = this.segmentQueueReader;
        return new QueueIndex(jobs, job => this.store.jobPayload(job),
            reader?.readVideoDependencies ? episodeId => reader.readVideoDependencies!(episodeId) : undefined,
            reader?.readPromptInputs ? episodeId => reader.readPromptInputs!(episodeId) : undefined,
            this.commitRender?.selectedRenderReady);
    }

    /** Recover pre-submission workflow lookup failures from exact selected takes.
     * This path never enqueues generation or changes any canvas/model/media. */
    private async reconcileHistoricalWorkflowFailures(dramaId: string): Promise<number> {
        const reader = this.segmentQueueReader;
        const pipeline = this.store.get(dramaId);
        if (!reader?.reusableScheduledVideos || !pipeline || pipeline.status !== "running" || this.stopped || this.isPaused(dramaId)) return 0;
        const options = this.optionsOf(dramaId);
        const optionsSnapshot = JSON.stringify(options);
        if (options.acceptingWork === false || this.store.manualRescriptScope(dramaId)) return 0;
        const archived = this.archivedIdsOf(dramaId);
        const jobs = this.store.listJobs(dramaId);
        const scope = dispatchScope(jobs.filter(job => job.kind === "render"), job => this.store.jobPayload(job));
        const candidatesByEpisode = new Map<string, JobRow[]>();
        for (const job of jobs) {
            const data = this.store.jobPayload(job);
            if (!isWorkflowVerificationFailure(job) || !job.episode_id || archived.has(job.episode_id) || !scope.allows(job)
                || data.manualForceRegenerate || data.expectedWorkflowRevisions || hasSubmission(job,data) || data.episodeRun || data.recoveryTaskId) continue;
            candidatesByEpisode.set(job.episode_id, [...(candidatesByEpisode.get(job.episode_id) ?? []),job]);
        }
        let settled = 0;
        for (const [episodeId, failedRows] of candidatesByEpisode) {
            const before = settled;
            const owner = this.store.episodeOwner(dramaId,episodeId);
            if (!owner?.canvas_id) continue;
            const read = reader.readEpisode(episodeId);
            if (!read.canvasNodeIds) continue;
            const members = videoJobsByTarget(jobs.filter(row => row.episode_id===episodeId), row=>this.store.jobPayload(row));
            const project = await this.getCanvasProject(owner.canvas_id);
            const nodes = rowsOf((project as Record<string,any>)?.nodes);
            const model = String(options.videoModel || "").trim();
            // Use the complete dependency graph, including already successful predecessors.
            // If fanout would first edit model/overrides on a Clip, do not claim it reusable.
            const targets = read.segments.flatMap(row => {
                const targetId = String(row.id||"");
                const clipId = read.canvasSegmentIds.get(targetId), nodeId = read.canvasNodeIds!.get(targetId);
                const metadata = nodes.find(n=>n.id===nodeId)?.metadata as Record<string,any> | undefined;
                const clip = rowsOf(metadata?.segments).find(c=>c.id===clipId);
                const prior = members.get(targetId), payload = prior && this.store.jobPayload(prior);
                if (!targetId || !clipId || !nodeId || !clip?.resultStorageKey || prior?.status==="running" || prior?.status==="queued"
                    || payload?.episodeRun || payload?.manualForceRegenerate || payload?.videoSubmission || payload?.expectedWorkflowRevisions) return [];
                const patch = !keepsPinnedVideoModel(pinnedClipVideoModel(clip,metadata),model) && h3VideoModelPatch(model,options.referenceLimit,clip.h3ParameterOverrides);
                if (patch && Object.entries(patch).some(([k,v])=>JSON.stringify(clip[k])!==JSON.stringify(v))) return [];
                return [{ targetId, clipId, nodeId }];
            });
            if (!targets.length) continue;
            const params = { ...(!model && options.referenceLimit!==undefined ? {referenceLimit:options.referenceLimit} : {}),
                ...await this.prepareVideoResolution(episodeId,dramaId,options) };
            // All probes are read-only. CAS below rechecks options/scope and exact
            // selected proof under the same write lock before settling.
            const result = await reader.reusableScheduledVideos(owner.canvas_id,targets,params);
            for (const failed of failedRows) {
                const payload=this.store.jobPayload(failed), id=String(payload.segmentId || "");
                const take=result.verifiedReceipts?.get(id);
                if (!take || !id || members.get(id)?.id!==failed.id || take.targetId!==id
                    || take.projectId!==owner.canvas_id || payload.canvasSegmentId!==take.clipId
                    || !(result.reusable.has(id) || result.legacy.has(id)) || result.held.has(id) || result.rerunPins.has(id)) continue;
                const accepted=this.store.commitCurrentJob(failed,()=>{
                    const live=this.store.get(dramaId);
                    if (!live || live.status!=="running" || live.revision!==pipeline.revision || this.stopped || this.isPaused(dramaId)
                        || JSON.stringify(this.optionsOf(dramaId))!==optionsSnapshot
                        || this.archivedIdsOf(dramaId).has(episodeId) || this.store.manualRescriptScope(dramaId)
                        || this.store.episodeOwner(dramaId,episodeId)?.canvas_id!==owner.canvas_id) return false;
                    const peers=this.store.listJobs(dramaId);
                    const latest=videoJobsByTarget(peers.filter(row=>row.episode_id===episodeId),row=>this.store.jobPayload(row));
                    if (latest.get(id)?.id!==failed.id || activeVideoOwner(failed,peers,row=>this.store.jobPayload(row))
                        || !dispatchScope(peers.filter(row=>row.kind==="render"),row=>this.store.jobPayload(row)).allows(failed)) return false;
                    const current=reader.readEpisode(episodeId);
                    if (current.canvasSegmentIds.get(id)!==take.clipId || current.canvasNodeIds?.get(id)!==take.nodeId || !take.stillSelected()) return false;
                    const at=new Date().toISOString();
                    this.store.setSegmentJobState(failed.id,"succeeded",null,take.taskId,at);
                    this.store.setJobRecovery(failed.id,{ lastDependencyWait:undefined,retryAfter:undefined });
                    this.store.appendAttemptRecord(failed.id,{at,attempt:failed.attempt,result:{reconciledSelectedTake:true,reused:true,taskId:take.taskId,storageKey:take.storageKey,workflowVerification:take.version}});
                    return true;
                });
                if (accepted) { settled++; this.retryAt.delete(failed.id); this.notifyEpisodeJob(failed); }
            }
            if (settled>before) this.store.log(dramaId,`自动核对旧成片，已核销 ${settled-before} 段匹配作业（不重新生成）`,"info",episodeId);
        }
        return settled;
    }

    /** Read-only reconciliation of an already complete ordinary final. This
     * is not dispatch: never claim, reserve budget or launch new concat. */
    private async reconcileExistingFinals(dramaId: string): Promise<number> {
        const port = this.commitRender;
        const pipeline = this.store.get(dramaId);
        if (this.store.scopedRenders(dramaId).some(row=>(this.store.jobPayload(row).episodeRun as EpisodeVideoRequest|undefined)?.executionOnly===true)) return 0;
        if (!port?.reconcileSelectedFinal || !pipeline || pipeline.status !== "running" || this.stopped
            || this.isPaused(dramaId) || this.optionsOf(dramaId).acceptingWork === false) return 0;
        let settled = 0;
        for (const job of this.store.listJobs(dramaId, ["queued"])) {
            if (job.episode_id && this.store.agentEpisodeHeld(job.episode_id)) continue;
            if (job.kind !== "render" || !job.episode_id || hasSubmission(job, this.store.jobPayload(job))
                || this.store.jobPayload(job).episodeRun || this.archivedIdsOf(dramaId).has(job.episode_id)) continue;
            const allowed = () => {
                const live = this.store.get(dramaId);
                if (!live || live.status !== "running" || live.revision !== pipeline.revision || this.stopped
                    || this.isPaused(dramaId) || this.optionsOf(dramaId).acceptingWork === false
                    || this.archivedIdsOf(dramaId).has(job.episode_id!)) return false;
                const jobs = this.store.listJobs(dramaId);
                const queue = this.queueIndex(jobs);
                // A pending newer run or explicit workflow verification must
                // not be bypassed by settling an older selected result.
                return ![...queue.progress(job.episode_id!)?.videoJobsById.values() || []].some(row =>
                    row.status === "queued" || row.status === "running" || isWorkflowVerificationFailure(row));
            };
            if (!allowed()) continue;
            try {
                const done = await port.reconcileSelectedFinal(job, allowed);
                if (done) settled++;
            } catch { /* uncertain proof; keep original job untouched */ }
        }
        if (settled) this.store.log(dramaId, `对账已有合成结果 ${settled} 集（未重新合成或生成）`);
        return settled;
    }

    /** A changed target can never satisfy the frozen render gate. Retire only
     * the impossible run, never its successful outputs or in-flight receipts. */
    private reconcileEpisodeRuns(dramaId: string): void {
        const jobs = this.store.listJobs(dramaId);
        for (const render of jobs.filter(row => row.kind === "render" && (row.status === "queued"
            || row.status === "failed" && row.error?.startsWith("EPISODE_RUN_INVALIDATED:")))) {
            const data = this.store.jobPayload(render), operation = runOperation(data);
            if (!operation || !Array.isArray(data.renderTargets) || hasSubmission(render, data)) continue;
            const videos = videoJobsByTarget(jobs.filter(row => row.episode_id === render.episode_id), row => this.store.jobPayload(row));
            const changed = data.renderTargets.find(id => {
                const video = videos.get(id);
                return !video || runOperation(this.store.jobPayload(video)) !== operation || video.status === "canceled"
                    || video.status === "failed" && /^SEGMENT_VIDEO_(?:SNAPSHOT|TARGET)_MISMATCH:/.test(video.error || "");
            });
            if (changed === undefined && render.status !== "failed") {
                // Known terminal failures cannot satisfy this frozen render. Do
                // not retire it until ALL members finish; retain uncertain receipts
                // and any independently runnable queued members.
                const failureMessage = (rows: JobRow[]) => {
                    const current = videoJobsByTarget(rows, row => this.store.jobPayload(row));
                    const found = (data.renderTargets as string[]).map(id => current.get(id));
                    if (!found.length || found.some(row => !row || runOperation(this.store.jobPayload(row)) !== operation)) return;
                    const members = found as JobRow[];
                    // 已有确定失败或已归档的尝试时，本轮合成无法完成。旧选片的只读核验
                    // 不代表有生成在途，不能连带占住其它集。仍保留未知受理回执保护。
                    const terminalFailure = members.some(row => row.status === "failed"
                        && (archivedVideoFailure(row.error) || !jobRetryBlockReason(row)));
                    const historicalOnly = (row: JobRow) => terminalFailure && isWorkflowVerificationFailure(row)
                        && !hasSubmission(row, this.store.jobPayload(row));
                    if (members.some(row => !["succeeded", "failed", "queued"].includes(row.status)
                        || row.status === "queued" && hasSubmission(row, this.store.jobPayload(row))
                        // Archived is a terminal local attempt, not evidence that
                        // the engine generated nothing. Never re-submit it, but
                        // it cannot keep the temporary episode scope alive.
                        || (jobRetryBlockReason(row) && !archivedVideoFailure(row.error) && !historicalOnly(row)))) return;
                    const failures = members.filter(row => row.status === "failed");
                    if (!failures.length) return;
                    const pending = members.filter(row => row.status === "queued");
                    if (pending.length) {
                        const queue = this.queueIndex(rows);
                        const failedIds = new Set(failures.map(row => row.id));
                        if (pending.some(row => !queue.blockedByTerminalVideo(row, current, failedIds))) return;
                    }
                    const archived = failures.filter(row => archivedVideoFailure(row.error)).length;
                    return `EPISODE_RUN_BLOCKED: 本轮有 ${failures.length} 段未生成成功${archived ? `（${archived} 段原引擎回执未核实，已结束本地尝试，不自动重提）` : ""}${pending.length ? `、${pending.length} 段等待其成片` : ""}；原成片及任务凭证已保留，请按当前集核对或手动继续`;
                };
                if (failureMessage(jobs.filter(row => row.episode_id === render.episode_id))) {
                    const committed = this.store.commitCurrentJob(render, () => {
                        const message = failureMessage(this.store.listEpisodeSegmentJobs(dramaId, String(render.episode_id)));
                        if (!message || this.store.get(dramaId)?.status !== "running" || this.isPaused(dramaId)) return false;
                        this.store.fail(render.id, message);
                        this.store.log(dramaId, message, "warn", render.episode_id, render.id);
                        return true;
                    });
                    if (committed) this.notifyEpisodeJob(render);
                }
                continue;
            }
            const message = "EPISODE_RUN_INVALIDATED: 原整集的制作段已变更或被取消，不能混用新版成片；请按当前制作稿重新登记整集";
            const committed = this.store.commitCurrentJob(render, () => {
                // Admission and recovery may have changed another row since this scan.
                const current = videoJobsByTarget(this.store.listEpisodeSegmentJobs(dramaId, String(render.episode_id)), row => this.store.jobPayload(row));
                const video = current.get(changed);
                if (render.status !== "failed" && video && runOperation(this.store.jobPayload(video)) === operation
                    && video.status !== "canceled"
                    && !(video.status === "failed" && /^SEGMENT_VIDEO_(?:SNAPSHOT|TARGET)_MISMATCH:/.test(video.error || ""))) return false;
                if (render.status !== "failed") {
                    this.store.fail(render.id, message);
                    this.store.log(dramaId, message, "warn", render.episode_id, render.id);
                }
                // Stop only undispatched members of this invalidated plan.
                // Keep members of a frozen in-flight group until their exact receipts settle.
                const all = this.store.listEpisodeSegmentJobs(dramaId, String(render.episode_id));
                const inFlight = new Set(all.filter(row => row.status === "queued" || row.status === "running")
                    .flatMap(row => readVideoSubmission(this.store.jobPayload(row))?.groupMembers?.map(member => member.targetId) || []));
                let touched = render.status !== "failed";
                for (const row of all) {
                    const payload = this.store.jobPayload(row);
                    if (row.kind !== "segment_video" || row.status !== "queued" || runOperation(payload) !== operation
                        || hasSubmission(row, payload) || inFlight.has(String(payload.segmentId))) continue;
                    this.store.fail(row.id, message);
                    touched = true;
                }
                return touched;
            });
            if (committed && render.status !== "failed") this.notifyEpisodeJob(render);
        }
    }

    /** A scheduling pass reads jobs once; only a successful SQLite claim authorizes execution. */
    private dispatch(pipeline: PipelineRow, episodeScope?: Set<string>): void {
        const dramaId = pipeline.drama_id;
        const live = this.store.get(dramaId);
        if (this.optionsOf(dramaId).acceptingWork === false || !live || live.revision !== pipeline.revision
            || (live.status !== "running" && live.status !== "paused")) return;
        const paused = live.status === "paused";
        if (!paused && this.isPaused(dramaId)) return;
        const approvals = new Set(this.store.approvalTargets(dramaId, "approve"));
        const released = new Set(this.store.approvalTargets(dramaId, "release"));
        const queue = this.queueIndex(this.store.listJobs(dramaId));
        const gates = this.reviewGates(dramaId, queue, approvals, released, Boolean(this.optionsOf(dramaId).sampleMode));
        const scope = dispatchScope(queue.jobs.filter(job => job.kind === "render"), job => queue.payload(job));
        const manualScope = this.store.manualRescriptScope(dramaId);
        const activeEpisodes = activeEpisodeIds(queue.jobs, job => queue.payload(job), episodeOf);
        const episodeWindow = this.episodeWindowOf(dramaId);
        const claimedTargets = new Set<string>();
        let claims = 0;
        for (const next of queue.jobs) {
            if (claims >= MAX_JOBS_PER_TICK || this.effectiveActive() >= this.globalLimit || this.budgetHeld(dramaId)) break;
            if (next.status !== "queued" || queue.payload(next).directWrite) continue;
            if (paused && queue.payload(next).manualPauseRevision !== live.revision) continue;
            const manual = manualScriptPending(next, queue.payload(next));
            const replay = next.kind === "segment_video" && Boolean(readVideoSubmission(queue.payload(next)))
                || next.kind === "render" && queue.payload(next).renderSubmissionPending === true;
            if (manualScope && !manual && !replay) continue;
            if (!manual && !paused && (!scope.allows(next) || (episodeScope && !episodeScope.has(runOperation(queue.payload(next))) && !scope.standalone(next)))) continue;
            const targetKey = next.kind === "segment_video" ? JSON.stringify([next.episode_id, queue.payload(next).segmentId]) : "";
            if (targetKey && (claimedTargets.has(targetKey) || activeVideoOwner(next, queue.jobs, job => queue.payload(job)))) continue;
            const pool = POOL_OF_KIND[next.kind as JobKind];
            if (!pool || this.poolRunning[pool] >= this.poolLimitOf(dramaId, pool)) continue;
            const episodeId = episodeOf(next, queue.payload(next));
            if (episodeId && !activeEpisodes.has(episodeId) && activeEpisodes.size >= episodeWindow) continue;
            if (!this.jobAllowed(pipeline, next, approvals, released, queue, gates)) continue;

            const hold = this.reserveBudget(dramaId, next.kind);
            if (hold === false) {
                const cost = costKindOf(next.kind);
                const estimate = cost ? DEFAULT_STEP_COST_MICROCREDITS[cost] : 0;
                const { spent } = budgetTotals(this.budgetState.get(dramaId));
                if (spent + estimate > this.budgetLimitOf(dramaId)) {
                    void this.pause(dramaId, `budget_exceeded:reserve:${estimate}`).catch(() => undefined);
                    break;
                }
                // Other in-flight work may release this difference; don't cancel it.
                continue;
            }
            let job: JobRow | undefined;
            try { job = this.store.claimById(next.id, next, this.enforceDatabaseAccountLimit ? this.globalLimit : undefined, live.revision); }
            finally { if (!job) hold?.release(); }
            if (!job) continue;
            claims++;
            if (targetKey) claimedTargets.add(targetKey);
            if (episodeId) activeEpisodes.add(episodeId);
            this.launchJob(pipeline, job, hold);
        }
    }

    private jobAllowed(pipeline: PipelineRow, job: JobRow, approvals: Set<string>, released: Set<string>,
        queue = this.queueIndex(this.store.listJobs(pipeline.drama_id)),
        gates: GateState = this.reviewGates(pipeline.drama_id, queue, approvals, released, Boolean(this.optionsOf(pipeline.drama_id).sampleMode))): boolean {
        return !this.budgetHeld(pipeline.drama_id) && Date.now() >= Math.max(this.retryAt.get(job.id) || 0, Number(queue.payload(job).retryAfter || 0))
            && !queue.dependency(job) && !queue.permission(job, pipeline, gates);
    }

    /** 令牌、池计数和预留均属于本次领取；提前取消、熔断和正常完成共用一个收尾出口。 */
    private readonly autoDialogueAuditAdmissions = new Set<string>();

    private startPendingAutomaticDialogueAudits(dramaId: string) {
        if (!automaticDialogueAuditEnabled()) return;
        for (const job of this.store.listJobs(dramaId, ["succeeded"])) if (job.kind === "render") this.startAutomaticDialogueAudit(job);
    }

    // A durable render receipt, not a newly added generation stage. Only a
    // post-render intent captured during an opted-in running revision may start.
    private startAutomaticDialogueAudit(job: JobRow) {
        if (!automaticDialogueAuditEnabled() || this.stopped || !job.episode_id || this.store.agentEpisodeHeld(job.episode_id)
            || this.store.scopedRenders(job.drama_id).some(row=>(this.store.jobPayload(row).episodeRun as EpisodeVideoRequest|undefined)?.executionOnly===true)) return;
        const intent = automaticDialogueAuditIntent(job);
        if (!intent || this.autoDialogueAuditAdmissions.has(job.id)) return;
        const payload = this.store.jobPayload(job);
        const revision = payload.autoDialogueAuditRevision;
        const eligible = () => {
            const current = this.store.job(job.id), pipeline = this.store.get(job.drama_id);
            return !this.stopped && !this.isPaused(job.drama_id) && Number.isInteger(revision) && pipeline?.revision === revision
                && !!current && canStartAutomaticDialogueAudit(pipeline, this.archivedIdsOf(job.drama_id).has(job.episode_id!), current, intent);
        };
        if (!eligible() || payload.autoDialogueAuditAdmission) return;
        this.autoDialogueAuditAdmissions.add(job.id);
        this.backgroundWork("automatic dialogue audit admission", (async () => {
            try {
                const result = await this.request("POST", `/drama/episodes/${encodeURIComponent(job.episode_id!)}/final-dialogue-audit`,
                    { storageKey: intent.storageKey, automaticRender: { ...intent, jobId: job.id, pipelineRevision: revision } });
                // An accepted ASR task has its own durable receipt. Never mark
                // the render failed or rerun generation based on review results.
                if (eligible()) {
                    this.store.setJobRecovery(job.id, { autoDialogueAuditAdmission: {
                        ...intent, state: result?.state || "unavailable", taskId: result?.taskId, message: result?.message,
                    } });
                    this.store.log(job.drama_id, `整集原声核对：${result?.message || "待核实"}（独立于成片合成）`, "info", job.episode_id, job.id);
                }
            } catch (error) {
                // No new submission after an unknown response. The endpoint
                // reconciles the exact durable ASR receipt on a later scan.
                if (eligible()) this.store.log(job.drama_id, `自动原声核对暂不可用：${errText(error)}`, "warn", job.episode_id, job.id);
            } finally { this.autoDialogueAuditAdmissions.delete(job.id); }
        })());
    }

    private isPreviewOnlyRender(job: JobRow): boolean {
        try { return JSON.parse(job.attempts_json).at(-1)?.result?.previewOnly === true; } catch { return false; }
    }

    private notifyEpisodeJob(job: JobRow) {
        if (job.kind === "render") {
            const current = this.store.job(job.id);
            if (current?.status === "succeeded") this.startAutomaticDialogueAudit(current);
        }
        if (!this.events || !job.episode_id) return;
        const payload = this.store.jobPayload(job);
        const row = this.store.job(job.id);
        if (row?.kind === "segment_video" && ["succeeded", "failed", "canceled"].includes(row.status)) {
            this.events.publish({ type: "production.segment-video.settled", entityId: job.episode_id, payload: { jobId: row.id } });
        }
        if (row?.kind === "render" && row.status === "succeeded" && !this.isPreviewOnlyRender(row)) {
            this.events.publish({ type: "final-recomposed", entityId: job.episode_id, payload: { episodeId: job.episode_id, taskId: row.task_id } });
        }
        const plan = payload.episodeRun as EpisodeVideoRequest | undefined;
        if (!plan?.operationId) return;
        if (!row || (row.status !== "failed" && !(row.kind === "render" && row.status === "succeeded"))) return;
        this.events.publish({ type: row.status === "failed" ? "production.run.blocked" : "production.run.completed",
            entityId: job.episode_id, operationId: plan.operationId,
            payload: { dramaId: row.drama_id, episodeId: job.episode_id, jobId: row.id, segmentId: payload.segmentId,
                taskId: row.task_id, status: row.status } });
    }

    private launchJob(pipeline: PipelineRow, job: JobRow, hold?: BudgetHold): void {
        const pool = POOL_OF_KIND[job.kind as JobKind] || "text";
        this.poolRunning[pool]++;
        this.active++;
        const runToken = randomUUID();
        this.runTokens.set(job.id, runToken);
        this.backgroundWork("job execution", executeClaim(job, {
            store: this.store,
            execute: () => {
                const executing = this.reservations.run(hold, () => this.execute(job));
                // The claim watchdog races the execution. Its return does not
                // prove the underlying executor has stopped touching the store.
                this.backgroundWork(undefined, executing);
                return executing;
            },
            ownsClaim: () => this.runTokens.get(job.id) === runToken,
            afterCommit: retryAt => {
                if (retryAt === undefined) this.retryAt.delete(job.id);
                else this.retryAt.set(job.id, retryAt);
                if (job.kind === "script" && this.store.jobPayload(job).manualRescriptId && this.store.job(job.id)?.status === "succeeded") {
                    for (const downstream of this.store.listJobs(job.drama_id)) {
                        if (downstream.episode_id === job.episode_id && downstream.id !== job.id) this.retryAt.delete(downstream.id);
                    }
                }
                this.wake(pipeline.drama_id);
                this.notifyEpisodeJob(job);
            },
        }).finally(() => {
            hold?.release();
            if (this.runTokens.get(job.id) === runToken) this.runTokens.delete(job.id);
            // Another tick or stop may already have rebuilt counts; subtracting
            // an obsolete slot would undercount someone else's active claim.
            this.refreshPipelineOccupancy();
        }));
    }

    private recoveryPorts(): RecoveryPorts {
        return {
            store: this.store,
            episodeIds: async dramaId => {
                const result = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}/episodes`);
                return rowsOf(result?.episodes).map(episode => String(episode.id || "")).filter(Boolean);
            },
            segmentIds: async episodeId => {
                const { production } = await this.getProduction(episodeId);
                const source = production?.draft?.director?.source || production?.source;
                if (!Array.isArray(source?.segments)) return undefined;
                const ids = rowsOf(source.segments).map(segment => String(segment.id || "")).filter(Boolean);
                return ids.length === source.segments.length ? new Set(ids) : undefined;
            },
            readTask: this.readRecoveryTask ?? (async taskId => {
                const receipt = await this.request("GET", `/tasks/${encodeURIComponent(taskId)}`);
                return receipt?.task ? { ...receipt.task, clipEvents: receipt.events } : undefined;
            }),
            matchVideo: async (job, payload, task) => {
                const submission = readVideoSubmission(payload);
                if (!submission || !matchesVideoTask(submission, task)) return false;
                if (submission.targetId) return true;
                const target = await this.currentVideoTarget(String(job.episode_id), String(payload.segmentId)).catch(() => undefined);
                return target?.canvas.id === submission.command.projectId && target.h3Node.id === submission.command.nodeId
                    && target.canvasSegment.id === submission.command.segmentId;
            },
            settleVideoGroup: async (job, payload, task) => {
                const submission = readVideoSubmission(payload);
                if (!submission?.groupMembers) return undefined;
                const receipts = videoGroupReceipts(submission, task.clipEvents);
                const result = await this.settleVideoGroup(job, submission, task, receipts);
                return {
                    result,
                    ambiguous: !result && (receipts.length > 0 || ["succeeded", "success", "completed", "done"].includes(task.status)),
                    incurredCost: receipts.some(receipt => !receipt.reused),
                };
            },
            prepareVideo: async (job, payload, task) => {
                const submission = readVideoSubmission(payload);
                const targetId = submission?.targetId || String(payload.segmentId || "");
                if (!submission || !targetId || !job.episode_id) return;
                const result = standaloneVideoOutput(submission, task);
                if (result.storageKey && !result.reused) {
                    // Idempotent by the original task. A transient ledger error leaves this exact receipt recoverable.
                    await this.recordTakeVersion(job.episode_id, targetId, "video",
                        result.storageKey, submission.command.idempotencyKey, result.durationMs, submission.command.idempotencyKey);
                }
                return { ...result, nodeId: submission.command.nodeId, taskId: submission.command.idempotencyKey };
            },
            accountVideo: (job, task) => { this.chargeGeneration(job.drama_id, "video", task); },
            readPromptInput: this.segmentQueueReader?.readPromptInputs
                ? (episodeId, targetId) => this.segmentQueueReader!.readPromptInputs!(episodeId, targetId).get(targetId) : undefined,
            locallyRunning: jobId => this.runTokens.has(jobId),
            repairResult: async (job, task) => {
                this.restoringResults.set(job.id, job);
                try {
                    return await (job.kind === "render" ? this.finishRender(job) : this.repairSegmentPromptFromTask(job.id, task, job));
                } finally {
                    if (this.restoringResults.get(job.id) === job) this.restoringResults.delete(job.id);
                }
            },
            retryTime: attempt => Date.now() + backoffMs(attempt),
            afterCommit: (job, retryAt) => {
                if (retryAt !== undefined) this.retryAt.set(job.id, retryAt);
                this.wake(job.drama_id);
                this.notifyEpisodeJob(job);
            },
        };
    }

    private async reconcileRunningJobs(dramaId: string): Promise<void> {
        await this.reconcileOrphanQueuedJobs(dramaId);
        await recoverTasks(dramaId, this.recoveryPorts());
    }

    private async reconcileOrphanQueuedJobs(dramaId: string): Promise<void> {
        await retireOrphans(dramaId, this.recoveryPorts());
    }

    /** 从任务详情里取文本产物；result_json 是字符串时兼容解析，取不到就是空串。 */
    private taskResultText(task: Record<string, any> | undefined): string {
        let result: any = task?.result && typeof task.result === "object" ? task.result : undefined;
        if (!result) {
            try { result = JSON.parse(String(task?.result_json || "{}")); } catch { result = {}; }
        }
        return (Array.isArray(result?.texts) ? result.texts : [])
            .map((item: any) => String(item?.content || "")).join("\n").trim();
    }

    /**
     * 段提示词付费结果回收：拿已完成文本任务的产物补写画布，不重新调用模型。
     * 进程重载可能发生在「文本任务 succeeded」与「runPrompts 写回 H3 段」之间；旧回收逻辑只看
     * task 终态就把作业记为 succeeded，画布却是空的，视频作业永远等 SEGMENT_PROMPT_EMPTY。
     */
    async repairSegmentPromptFromTask(jobId: string, taskOverride?: Record<string, unknown>, observed?: JobRow): Promise<Record<string, unknown>> {
        const job = this.store.job(jobId);
        if (!job || job.kind !== "segment_prompt") throw new Error("PROMPT_RECOVERY_NO_JOB: 找不到段提示词作业");
        const payload = this.store.jobPayload(job);
        const segmentId = String(payload.segmentId || "").trim();
        const episodeId = String(payload.episodeId || job.episode_id || "");
        const dramaId = String(job.drama_id || "");
        if (!segmentId || !episodeId || job.episode_id !== episodeId) throw new Error("SEGMENT_PROMPT_TARGET_MISMATCH: 补写任务缺少明确的分集或制作段身份");
        const taskId = String(payload.recoveryTaskId || job.task_id || "");
        if (!taskId && !taskOverride) throw new Error("PROMPT_RECOVERY_NO_TASK: 段提示词作业缺少任务凭证");
        const task = taskOverride || ((await this.request("GET", `/tasks/${encodeURIComponent(taskId)}`))?.task || {});
        const text = this.taskResultText(task);
        if (!text || !isH3Prompt(text)) throw new Error("PROMPT_RECOVERY_INVALID: 回收任务文本不是 H3 六段式，拒绝写回");
        const result = await this.runPrompts(episodeId, dramaId, {
            forceRewrite: true, onlySegmentId: segmentId, recoveredText: text,
        }, undefined, observed || job);
        this.store.log(dramaId, `段提示词回收：段 ${segmentId} 用任务 ${taskId} 的原文本补写画布，未重复调用模型`, "info", episodeId, jobId);
        return result;
    }

    /**
     * 从 DB 真值重建进程内并发计数与退避（对齐影策 syncJobs 每 tick 按池累加 running）。
     * 重启/多实例下不再各自从 0 计导致超发，也不因内存丢失而跳过仍在退避期的作业。
     */
    private refreshPipelineOccupancy(): void {
        for (const key of Object.keys(this.poolRunning) as PoolName[]) { this.poolRunning[key] = 0; this.poolOwners[key] = []; }
        this.active = 0;
        for (const occupant of this.store.runningOccupants()) {
            const pool = POOL_OF_KIND[occupant.kind as JobKind] || "text";
            this.poolOwners[pool].push(occupant);
            this.poolRunning[pool] += 1;
            this.active += 1;
        }
        // 让出中的 text 槽位不占池：作业行在等任务期间仍 running，DB 计数含它自己，
        // 不扣就会抹掉 yieldTextPoolWhile 的 -1，还槽等待死锁（concurrency=1 实测）。
        this.poolRunning.text = Math.max(0, this.poolRunning.text - this.yieldedTextSlots);
    }

    private async rebuildRuntimeState(): Promise<void> {
        this.observeParkedReceipts();
        this.retryAt.clear();
        for (const row of this.store.pendingRetries()) this.retryAt.set(row.id, row.at);
        // 账号级在途任务数来自真实任务中心（含画布任务），拿不到就按 0（回退到进程内 active）。
        if (this.countActiveTasks) {
            try { this.accountActive = Math.max(0, Number(await this.countActiveTasks()) || 0); }
            catch { this.accountActive = 0; }
        } else {
            this.accountActive = 0;
        }
        this.refreshPipelineOccupancy();
    }

    /** Paused/completed dramas still own durable receipts. Observe them off
     * the active tick; this path has no permission to resume or retry a job. */
    private observeParkedReceipts(): void {
        if (!this.readRecoveryTask || this.stopped) return;
        for (const dramaId of this.store.parkedReceiptDramaIds()) {
            if (this.parkedReceiptScans.has(dramaId)) continue;
            this.parkedReceiptScans.add(dramaId);
            this.backgroundWork("parked receipt reconciliation", recoverTasks(dramaId, this.recoveryPorts(), true)
                .catch(error => this.store.log(dramaId, `非运行流水线原任务核对失败：${errText(error)}`, "warn"))
                .finally(() => this.parkedReceiptScans.delete(dramaId)));
        }
    }

    /** 派发闸门用的在途数：取账号级真实值与本进程 active 的较大者，避免各自低估。 */
    private effectiveActive(): number { return Math.max(this.active, this.accountActive); }

    // ── job 分派 ────────────────────────────────────────────────────────

    private async execute(job: JobRow): Promise<Record<string, unknown>> {
        const payload = this.store.jobPayload(job);
        const episodeId = String(payload.episodeId || job.episode_id || "");
        // 暂停哨兵：被 pause 退回队列后又被领到的作业不得继续提交新的生成任务。
        await this.assertNotPaused(String(job.drama_id || ""));
        const dramaId = String(job.drama_id || "");
        if (episodeId && this.store.agentEpisodeHeld(episodeId) && !(["segment_video","render"].includes(job.kind) && (payload.episodeRun as EpisodeVideoRequest|undefined)?.executionOnly===true)) throw new Error("EXECUTION_ONLY_CREATIVE_CALL: 作者持有本集，未调用自动制作");
        // 剧目级作业没有 episodeId，不能受逐集硬门槛拦截。
        if (!episodeId && job.kind !== "bible" && job.kind !== "plan") throw new Error("JOB_EPISODE_MISSING: 作业缺少分集 ID");
        if (job.kind === "bible") return this.runBible(dramaId);
        if (job.kind === "plan") return this.runPlan(dramaId,job.id);

        switch (job.kind as JobKind) {
            // 阶段作业把 job.id 透传下去：真正派生出 provider task 的辅助方法会把它写回
            // job.task_id（runtimeTaskId），队列详情才能只关联「这个作业自己的结果/重试历史」。
            case "script": return this.runScript(episodeId, dramaId, this.store.jobPayload(job), job.id, job);
            case "assets": return this.runAssets(episodeId, dramaId, job.id);
            // P4：集级 prompts/video 退化为「扇出器」——按段建立独立作业后立即成功，
            // 段级作业由 dispatch 独立领取/记录/重试；render 依赖所有段级 video 成功。
            case "prompts": return this.fanoutSegmentJobs(episodeId, dramaId, job, "segment_prompt");
            case "video": return this.fanoutSegmentJobs(episodeId, dramaId, job, "segment_video");
            case "render": return this.runRender(episodeId, job);
            // P4 段级作业：真正独立领取，只处理 payload.segmentIndex 指定的那一段。
            case "segment_prompt": return this.runSegmentPrompt(episodeId, dramaId, job);
            case "segment_video": return this.runSegmentVideo(episodeId, job);
            default: throw new Error(`UNKNOWN_JOB_KIND: ${job.kind}`);
        }
    }

    /**
     * 剧目级 bible 作业（影策 DramaJobBible）：复用 outline-proposal 的四步生成，
     * 只回填当前为空的策划字段，不覆盖用户已填内容；真值仍是 planning 的 topic/outlineDetail。
     */
    private async runBible(dramaId: string): Promise<Record<string, unknown>> {
        const base = `/drama/${encodeURIComponent(dramaId)}/planning`;
        const state = await this.request("GET", base);
        // 真实路由（registerDramaPlanningStateRoutes）把规划字段返回在顶层；planning/plan 只是兼容别名。
        // 读错层级会让已填写的 outlineDetail 被当成空，bible 步骤对全部字段重复调文本模型，
        // 每个字段都撞自调用超时并无限重排（SELF_CALL_OUTCOME_UNKNOWN）。
        const planning = (state?.planning || state?.plan || state || {}) as Record<string, any>;
        const detail = (planning.outlineDetail || {}) as Record<string, any>;
        const existingBible = (planning.bible || {}) as Record<string, any>;
        const baseHash = createHash("sha256").update(JSON.stringify({
            topic: planning.topic || {}, outlineDetail: detail, outline: String(state?.outline || ""),
        })).digest("hex");
        const options = this.optionsOf(dramaId);
        const model = String(options.bibleModel || options.planModel || "").trim() || String(this.resolveTextModel?.() || "").trim();
        if (!model) throw new Error("PIPELINE_MODEL_MISSING: 请先为作品圣经配置文本模型，再重试");
        const lines = (text: string): string[] => text.split(/\r?\n/).map(line => line.trim().replace(/^[-•\d.、\s]+/, "")).filter(Boolean);
        const patch: Record<string, unknown> = {};
        if (state?.updatedAt) patch.expectedUpdatedAt = String(state.updatedAt);
        const outlineDetail: Record<string, unknown> = {};
        const bible: Record<string, unknown> = { baseHash, generatedAt: new Date().toISOString() };
        for (const step of ["worldContext", "characters", "threeActs", "ending"] as const) {
            if (detail[step] && (!Array.isArray(detail[step]) || detail[step].length)) continue; // 用户已填，不覆盖
            try {
                const result = await this.request("POST", `${base}/outline-proposal`, { step, model });
                const text = typeof result?.text === "string" ? result.text.trim() : "";
                const value = step === "worldContext" || step === "ending" ? text : lines(text);
                if (!value.length) throw new Error("模型未返回可用内容");
                outlineDetail[step] = value;
                bible[step] = value;
            } catch (error) {
                const reason = error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)
                    ? "等待文本模型响应超时，请核对模型或渠道"
                    : error instanceof Error ? error.message : String(error);
                throw new Error(`作品圣经 · ${BIBLE_STEP_LABELS[step]}：${reason}`, { cause: error });
            }
        }
        // 独立结构化真值：作品圣经专用字段，与 outlineDetail 回灌分开；重跑时 baseHash 不一致只更新专用字段。
        if (Object.keys(bible).length > 2) {
            patch.bible = bible;
            // 用户已改过策划时只写 bible 专用字段，不回灌覆盖；baseHash 相同说明策划未变，可安全回灌空字段。
            if (existingBible.baseHash && existingBible.baseHash !== baseHash && Object.keys(outlineDetail).length) {
                this.store.log(dramaId, "bible 重跑：用户已改策划，只更新专用字段、不回灌 outlineDetail", "warn");
            } else if (Object.keys(outlineDetail).length) {
                patch.outlineDetail = outlineDetail;
            }
        }
        if (Object.keys(patch).length > (patch.expectedUpdatedAt ? 1 : 0)) await this.request("PATCH", base, patch);
        return { steps: Object.keys(outlineDetail), bibleFields: Object.keys(bible).length - 2, skippedExisting: true };
    }

    /**
     * cast_extract（影策 DramaJobCastExtract）：后出现的无外貌角色/场景只补空格，不覆盖已有设定。
     * 触发条件：本集说话人/场景里有既不在 asset_plan 也不在 character_registry 的新名字。
     */
    private async sharedExtraction(dramaId: string, input: Parameters<typeof buildSharedAssetExtractPrompt>[0], jobId?: string, guard?: () => void, scanKey?:string) {
        const sharedId = await this.ensureSharedAssetCanvas(dramaId);
        if (!sharedId) throw new Error("SHARED_SOURCE_UNAVAILABLE: 无法初始化共享资产画布");
        const coverage = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}/production/asset-coverage?catalogOnly=true`);
        if (!Array.isArray(coverage?.coverage?.catalog)) throw new Error("SHARED_SOURCE_UNAVAILABLE: 无法读取权威共享目录");
        let catalog = (coverage.coverage.catalog as SharedAssetExtractCandidate[]).map(c => ({
            assetId:c.assetId,kind:c.kind,name:c.name,aliases:c.aliases,description:c.description,portraitAuthority:c.portraitAuthority,
            sourceRole:c.sourceRole,sourceProjectId:c.sourceProjectId,sourceNodeId:c.sourceNodeId,
            sourceRevision:c.sourceRevision,identityRevision:c.identityRevision,
        })).sort((a,b)=>JSON.stringify([a.kind,a.assetId,a.sourceNodeId]).localeCompare(JSON.stringify([b.kind,b.assetId,b.sourceNodeId])));
        const prompt = buildSharedAssetExtractPrompt(input, catalog);
        const rules = await learnedRulesCompact(["asset"], 1000);
        const body = [prompt.system, prompt.user, rules ? `用户长期规则：${rules}` : ""].join("\n");
        const jobRow = jobId ? this.store.job(jobId) : undefined;
        const jobOptions = jobRow ? (this.store.jobPayload(jobRow)?.options as Record<string, unknown> | undefined) : undefined;
        const options = { ...this.optionsOf(dramaId), ...(jobOptions || {}) };
        const model = this.resolveTextModel?.(options.assetExtractModel || "") || options.assetExtractModel;
        const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
        const hash = digest([body, model, options.textThinking?.extract]);
        const originalInput = buildSharedAssetExtractPrompt(input, []);
        const inputHash = digest([dramaId, scanKey || "", originalInput.system, originalInput.user, rules, model, options.textThinking?.extract]);
        const previous = jobId ? this.store.job(jobId) : undefined;
        const receipt = previous && this.store.jobPayload(previous).sharedAssetExtraction as { hash?: string; inputHash?: string; raw?: string; catalog?: typeof catalog } | undefined;
        guard?.();
        let raw: string;
        if (receipt?.inputHash === inputHash && Array.isArray(receipt.catalog) && typeof receipt.raw === "string") {
            raw=receipt.raw;
            catalog=receipt.catalog;
        } else if (receipt?.hash === hash && typeof receipt.raw === "string") raw=receipt.raw;
        else if (!scanKey && receipt && !receipt.inputHash && typeof receipt.raw === "string") {
            // The legacy record lacks the original catalogue, so a changed
            // request hash cannot safely establish the same input. Keep the paid
            // result for review; an explicitly new rescript has its own job scope.
            throw new Error("ASSET_EXTRACT_RECEIPT_REVIEW_REQUIRED: 原资产提取回执缺少原始目录，当前请求已变化；保留原文本，未重复调用模型");
        }
        else if (scanKey) {
            const intentKey=scanKey+".text-intent";
            const prior=this.store.runtimeSetting<{hash:string;taskId:string;catalog:SharedAssetExtractCandidate[]}>(intentKey);
            if(prior){
                if(prior.hash!==hash) throw new Error("ASSET_SCAN_REVIEW_REQUIRED: 原文扫描请求的目录或模型已变化，请先核对原任务");
                const task=await this.request("GET",`/tasks/${encodeURIComponent(prior.taskId)}`).catch(()=>null);
                if(task?.task?.id!==prior.taskId || !(task.task.kind==="canvas-text" || task.task.kind==="canvas-browser-script" && task.task.input?.mode==="text"))
                    throw new Error("ASSET_SCAN_REVIEW_REQUIRED: 原文扫描任务未核实，未重复提交 "+prior.taskId);
                if(task.task.status==="failed"||task.task.status==="cancelled")
                    throw new Error("ASSET_SCAN_REVIEW_REQUIRED: 原文扫描任务未成功 "+prior.taskId);
                if(jobId)this.store.markRunning(jobId,prior.taskId);
                const observed=await this.waitTask(prior.taskId,false,dramaId);
                if(observed.id!==prior.taskId) throw new Error("ASSET_SCAN_REVIEW_REQUIRED: 原始扫描回执身份不符");
                raw=this.taskResultText(observed);
            }else{
                const taskId="asset-scan:"+randomUUID();
                this.store.saveRuntimeSetting(intentKey,{hash,taskId,catalog});
                if(!this.store.runtimeSetting(intentKey)) throw new Error("ASSET_SCAN_REVIEW_REQUIRED: 无法持久化扫描凭证，未提交模型");
                raw=await this.generateText(body,{model:options.assetExtractModel,reasoningEffort:options.textThinking?.extract,exactTaskId:taskId},dramaId,jobId,guard);
            }
        } else raw=await this.generateText(body, {
            model: options.assetExtractModel, reasoningEffort: options.textThinking?.extract,
        }, dramaId, jobId, guard);
        guard?.();
        if (jobId) this.store.setJobRecovery(jobId, { sharedAssetExtraction: { hash: receipt?.inputHash === inputHash ? receipt.hash : hash, inputHash, raw, catalog } });
        const decisions = jobRow ? this.store.jobPayload(jobRow)?.sharedAssetDecisions : undefined;
        const assets = parseSharedAssetExtract(raw, catalog, decisions as Parameters<typeof parseSharedAssetExtract>[2]);
        return { assets, catalog };
    }

    /** Exact source choice is validated again at the write boundary. */
    private sharedExtractionOp(dramaId: string, episodeId: string, asset: SharedExtractedAsset, catalog: SharedAssetExtractCandidate[], existingEntityId?: string) {
        const candidate = asset.sharedAssetId ? catalog.find(c => c.kind === asset.kind && c.assetId === asset.sharedAssetId) : undefined;
        if (asset.sharedAssetId && !candidate) throw new Error(`SHARED_SOURCE_UNVERIFIED: ${asset.sharedAssetId}`);
        const id = candidate?.assetId || `asset-${asset.kind}-${createHash("sha256").update(JSON.stringify([dramaId, episodeId, asset.kind, asset.name])).digest("hex").slice(0, 24)}`;
        const entityId = asset.kind === "prop" ? "" : existingEntityId || `entity-${asset.kind}-${this.shortHash(id)}`;
        const name = asset.name;
        const confirmedPortrait = candidate?.kind === "character" && candidate.portraitAuthority?.status === "confirmed";
        const description = candidate?.description || (confirmedPortrait ? "角色外观以已确认的定妆参考图为准；视觉特征尚未核验。" : asset.appearance);
        return {
            type: "create_manual_director_asset",
            ...(existingEntityId ? { attachExistingEntity: true } : {}),
            assetPlan: { id, kind: asset.kind, asset_name: name, ...(entityId ? { entity_id: entityId } : {}), version: "v1",
                description, purpose: description, depends_on: [], status: "planned" },
            assetCard: { id, asset_id: id, asset_kind: asset.kind, target_skill: "im2-clean-image", source_repository: "im2-image-skills",
                asset_version: "v1", prompt: confirmedPortrait ? "角色外观以已确认的定妆参考图为准；视觉特征尚未核验。" : description, references: [] },
            ...(entityId ? { registryKind: asset.kind, registryEntity: { id: entityId, name, description,
                ...(asset.voice ? { voice_description: asset.voice } : {}),
                ...(asset.aliases?.length ? { identity: { aliasNames: asset.aliases, aliases: asset.aliases } } : {}) } } : {}),
            ...(candidate ? { selectedSharedCandidate: candidate } : {}),
        };
    }

    private async extractLateAssets(episodeId: string, dramaId: string, jobId?: string, repairedOnce = false): Promise<number> {
        const production = (await this.getProduction(episodeId)).production as any;
        const source = (production?.draft?.director?.source || {}) as Record<string, any>;
        const planRows = rowsOf(source.asset_plan);
        const coverage = assetCoverage(source, production?.draft?.director?.shotInputs || {});
        const repairs = coverage.filter(d => d.requiresImage && d.status === "missing" && d.assetId && planRows.some(p => String(p.id || p.asset_id) === d.assetId && ["character","scene","prop"].includes(String(p.kind || p.asset_kind))) && !rowsOf(source.asset_cards).some(c => String(c.id || c.asset_id) === d.assetId))
            .map(d => {
                const plan = planRows.find(p => String(p.id || p.asset_id) === d.assetId)!;
                return { type: "patch_director_source", entity: "asset_card", id: d.assetId,
                    patch: { prompt: String(plan.description || plan.purpose || d.name), target_skill: "im2-clean-image", source_repository: "im2-image-skills" } };
            });
        if (repairs.length) {
            if (repairedOnce) throw new Error("ASSET_COVERAGE_INCOMPLETE: 资产卡补齐后仍缺失");
            await this.productionOps(episodeId, Number(production?.revision || 0), repairs);
            return repairs.length + await this.extractLateAssets(episodeId, dramaId, jobId, true);
        }
        const missing = coverage.filter(d => d.requiresImage && d.status === "missing" && !d.assetId);
        if (!missing.length) return 0;
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const synopsis = String(episodeRes?.episode?.fullPlot || episodeRes?.episode?.synopsis || "");
        if (!synopsis) throw new Error("ASSET_COVERAGE_NO_SYNOPSIS: 缺少分集剧本，无法补齐资产");
        if (jobId) this.store.setJobRecovery(jobId, { lateAssetsPending: missing.map(d => `${d.kind}:${d.name}`) });
        try {
            const { assets: results, catalog } = await this.sharedExtraction(dramaId, {
                chapterTitle: String(episodeRes?.episode?.title || ""), synopsis,
                speakers: missing.filter(d => d.kind === "character").map(d => d.name),
                scenes: missing.filter(d => d.kind === "scene").map(d => d.name),
                props: missing.filter(d => d.kind === "prop").map(d => d.name),
                existingNames: planRows.map(row => textOf(row.asset_name || row.name)).filter(Boolean),
            }, jobId);
            const ops = missing.map(d => {
                const found = results.filter(asset => asset.kind === d.kind && asset.name.normalize("NFKC").trim() === d.name.normalize("NFKC").trim());
                if (found.length !== 1) throw new Error(`ASSET_COVERAGE_INCOMPLETE: ${d.kind}:${d.name} 未获得唯一有效设定`);
                return this.sharedExtractionOp(dramaId, episodeId, found[0], catalog, d.entityId);
            });
            const sharedOps = [];
            for (const op of ops) sharedOps.push(await this.registerNewSharedAsset(dramaId, episodeId, op));
            await this.productionOps(episodeId, Number(production?.revision || 0), sharedOps);
            this.store.log(dramaId, `cast_extract 补齐 ${ops.length} 项后出现设定（只填空，不覆盖已有）`, "info", episodeId, jobId || null);
            return ops.length;
        } finally {
            if (jobId) this.store.setJobRecovery(jobId, { lateAssetsPending: [] });
        }
    }

    /** 剧目级 plan 作业（影策 DramaJobPlan）：按章节分批建集，复用服务端 episode-grouping-auto。 */
    private async scanDramaSharedAssets(dramaId:string,jobId?:string):Promise<{batches:number;assets:number;reused:number}> {
        const response=await this.request("GET",`/drama/${encodeURIComponent(dramaId)}/planning/chapters`);
        if (!Array.isArray(response?.chapters)) throw new Error("ASSET_COVERAGE_INCOMPLETE: 全剧章节清单不可读");
        const batches=sharedAssetScanBatches(response.chapters);
        if(!batches.length)return {batches:0,assets:0,reused:0};
        // A whole-drama plan has authority to build the shared catalogue, but not
        // to modify an existing episode's authored shots/selected assets.
        let assets=0,reused=0;
        const opts=this.optionsOf(dramaId);
        const model=this.resolveTextModel?.(opts.assetExtractModel||"")||opts.assetExtractModel||"";
        for(const batch of batches){
            if(this.stopped||this.isPaused(dramaId))throw new Error(PAUSED_BY_USER);
            if(jobId && this.store.job(jobId)?.status==="canceled")throw new StaleClaimError();
            const key=`shared-asset-scan.v1.${dramaId}.${batch.id}`;
            type Receipt={model:string;assets:SharedExtractedAsset[];catalog:SharedAssetExtractCandidate[];registered?:string[]};
            let receipt=this.store.runtimeSetting<Receipt>(key);
            // Keep the existing successful decision across reloads and catalogue
            // expansion caused by our own previous writes. Explicit source edits
            // produce a new input batch; never infer identity from changed names.
            if(!receipt || receipt.model!==model){
                const extraction=await this.sharedExtraction(dramaId,{chapterTitle:`${batch.title} · 原文批次 ${batch.index+1}`,synopsis:batch.text},jobId,undefined,key);
                receipt={model,assets:extraction.assets,catalog:extraction.catalog};
                this.store.saveRuntimeSetting(key,receipt);
            }
            const completed=new Set(receipt.registered||[]);
            for(const asset of receipt.assets){
                if(this.stopped||this.isPaused(dramaId))throw new Error(PAUSED_BY_USER);
                const op=this.sharedExtractionOp(dramaId,`scan:${batch.id}`,asset,receipt.catalog);
                const id=String(op.assetPlan.id);
                if(completed.has(id)){
                    // A completed batch is evidence for a known ID, not a license to
                    // recreate it after the user removed its source.
                    const current=await this.request("GET",`/drama/projects/${encodeURIComponent(dramaId)}/production/asset-coverage?catalogOnly=true`);
                    if(rowsOf(current?.coverage?.catalog).filter(c=>c.assetId===id && c.kind===asset.kind && c.sourceRole==="canonical").length!==1)
                        throw new Error(`SHARED_SOURCE_UNVERIFIED: 已扫描资产 ${id} 当前来源不可核验`);
                    reused++;
                    continue;
                }
                // Reuse existing library + formal-registration path, but do not
                // adopt into an arbitrary episode. The subsequent script stage
                // resolves its own explicit entity references.
                await this.registerNewSharedAsset(dramaId,"",op);
                completed.add(id);
                receipt={...receipt,registered:[...completed]};
                this.store.saveRuntimeSetting(key,receipt);
                assets++;
            }
            if(jobId)this.store.setJobRecovery(jobId,{sharedScanProgress:{completed:batches.indexOf(batch)+1,total:batches.length}});
        }
        return {batches:batches.length,assets,reused};
    }

    private async runPlan(dramaId: string,jobId?:string): Promise<Record<string, unknown>> {
        const model = String(this.optionsOf(dramaId).planModel || "").trim();
        const result = await this.request("POST", `/drama/${encodeURIComponent(dramaId)}/planning/episode-grouping-auto`, model ? { model } : {});
        if (!result?.ok) throw new Error(`PLAN_FAILED: ${String(result?.error || "分集规划未成功")}`);
        let sharedScan;
        const selected=this.settingsStore?.get(`drama.pipeline.episodeScope.${dramaId}`) ?? [...(this.forcedPlanEpisodes.get(dramaId)||[])];
        if(this.versionedReview() && result.planDone && (!Array.isArray(selected)||!selected.length)){
            if(jobId)this.store.setJobRecovery(jobId,{sharedScanRecovery:true});
            sharedScan=await this.scanDramaSharedAssets(dramaId,jobId);
        }
        return { episodes: Array.isArray(result.episodes) ? result.episodes.length : 0, planDone: Boolean(result.planDone), ...(sharedScan?{sharedScan}:{}) };
    }

    /** script 段：script-proposal → 写 synopsis/fullPlot → 文本 LLM 拆镜 → 清旧镜+整批重拆 → 编译链。
     *  payload.instruction 是按章编辑改编时前端算好的创作指令（写作技能/钩子悬念/分镜规则/思考深度），
     *  必须真透传到 script-proposal，保证手动改编与全自动同源。
     *  jobId：本作业 id，透传给拆镜文本任务写回 task_id（见 generateText）；script-proposal 是同步
     *  LLM 调用、路由不回传 taskId，因此 script 作业的 runtimeTaskId 指向拆镜文本任务，不是分场调用。 */
    private async runScript(episodeId: string, dramaId: string, payload?: Record<string, unknown>, jobId?: string, claim?: JobRow): Promise<Record<string, unknown>> {
        let storyboardStarted = false;
        const requireManualClaim = (checkBusy = false) => {
            if (!claim || !payload?.manualRescriptId) return;
            if (!this.store.ownsManualRescript(claim)) throw new StaleClaimError();
            if (checkBusy && this.store.manualRescriptBusy(dramaId, episodeId)) {
                throw new Error(`${storyboardStarted ? "RESCRIPT_DOWNSTREAM_CHANGED" : "RESCRIPT_DOWNSTREAM_ACTIVE"}: 本集仍有生成作业或原任务凭证待核对；保留原作业和回执，不进行替换`);
            }
        };
        const recordExecution = (evidence: Parameters<PipelineStore["recordScriptExecution"]>[1]) => {
            if (claim && !this.store.recordScriptExecution(claim, evidence)) throw new StaleClaimError();
        };
        requireManualClaim();
        recordExecution({ phase: "proposal" });
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const episode = episodeRes?.episode as Record<string, any> | undefined;
        if (!episode) throw new Error("EPISODE_NOT_FOUND");

        // 1) 单集分场剧本（后端路由已自动把生成出的 hook/cliffhanger 写入本集剧情节点）。
        //    梗概(自然语言) 与 分场脚本 分离：synopsis 存梗概(对齐影策)，fullPlot 存分场正文(供集间承接/原文对照兜底)。
        //    影策设置透传：planModel→model；textThinking.plan→reasoningEffort（真进 generateText params，
        //    对齐 storyboard/extract/prompt）；hook/cliffhanger→结构化字段 + instruction 创作方向（与手动改编同源）。
        // 五集分批改编时每集可带不同制作设置：本集 payload.options 覆盖剧目级默认，绝不写回全局。
        const scriptOpts = { ...this.optionsOf(dramaId), ...((payload?.options as Record<string, unknown>) || {}) };
        const supplied = (payload?.options as DramaPipelineRuntimeOptions | undefined)?.authoredStoryboard;
        const authored = supplied == null ? undefined : await this.readEpisodeStoryboard(episodeId, supplied);
        const planEffort = String(scriptOpts.textThinking?.plan || "").trim();
        const hook = String(scriptOpts.hook || "").trim();
        const cliffhanger = String(scriptOpts.cliffhanger || "").trim();
        const beats: string[] = [];
        if (hook) beats.push(`开篇钩子：${hook}`);
        if (cliffhanger) beats.push(`结尾悬念：${cliffhanger}`);
        // 按章编辑改编透传的 instruction 优先并进软指令：与前端 onRescript 计算的技能/钩子/规则同源。
        const payloadInstruction = String(payload?.instruction || "").trim();
        // 剧本类长期规则进分场规划；分镜/提示词类规则不进这里。
        const scriptRules = await learnedRulesCompact(["script"], 1200);
        const mergedInstruction = [scriptRules, payloadInstruction, ...beats].filter(Boolean).join("；").slice(0, 2000) || undefined;
        const proposalUrl = `/drama/episodes/${encodeURIComponent(episodeId)}/script-proposal`;
        const effectivePlanModel = String(payload?.model || "").trim() || String(scriptOpts.scriptModel || scriptOpts.planModel || "").trim();
        if (!authored && !effectivePlanModel && !this.resolveTextModel?.()) throw new Error("PIPELINE_MODEL_MISSING: 缺少 script 槽位文本模型（scriptModel/planModel 均未配置且无全局文本模型兜底），请在设置里配置后重试");
        // 根治：operationId 由 job.id + 请求内容共同派生。
        // - 同一作业重跑（重启/reload/recovery）且请求内容不变 → 同一 operationId → 命中原回执，不重复调用 LLM。
        // - 请求内容变化（改指令/钩子悬念/规则/模型）→ 不同 operationId → 不再触发 SCRIPT_PROPOSAL_ID_REUSED 409。
        // 旧版只按 jobId 派生，请求内容一变就与已登记回执的 requestHash 冲突，导致改编反复 409。
        const baseBody = { ...(effectivePlanModel ? { model: effectivePlanModel } : {}) };
        const enrichedBody = {
            ...baseBody,
            ...(hook ? { hook } : {}),
            ...(cliffhanger ? { cliffhanger } : {}),
            ...(planEffort && planEffort !== "auto" ? { reasoningEffort: planEffort } : {}),
            ...(mergedInstruction ? { instruction: mergedInstruction } : {}),
        };
        // 与后端 script-proposal 的 requestHash 口径一致：episodeId + 除 operationId 外的全部请求字段。
        const requestFingerprint = createHash("sha256")
            .update(JSON.stringify([episodeId, enrichedBody])).digest("hex").slice(0, 16);
        const manualRun = typeof payload?.manualRescriptId === "string" ? `:${payload.manualRescriptId}` : "";
        const proposalOperationId = jobId
            ? createHash("sha256").update(`script-proposal:${jobId}${manualRun}:${requestFingerprint}`).digest("hex").slice(0, 40)
            : randomUUID();
        // A retained receipt is authoritative; a text-only 409, another operation's receipt,
        // or a different conflict must stay on the ordinary error path.
        const postProposal = async (inputs: Record<string, unknown>, operationId = proposalOperationId) => {
            requireManualClaim();
            recordExecution({ phase: "proposal", operationId,
                model: textOf(inputs.model) || undefined, modelConfirmed: false });
            try {
                const result = await this.request("POST", proposalUrl, { ...inputs, operationId });
                if (typeof result?.qualifiedModel === "string" || typeof result?.model === "string") {
                    recordExecution({ phase: "proposal", operationId,
                        model: String(result.qualifiedModel || result.model), modelConfirmed: true });
                }
                return result;
            }
            catch (error) {
                if (jobId && error instanceof PipelineResponseError && error.status === 409
                    && error.body?.code === "STORY_BEATS_CHANGED" && error.body.storyBeatsSaved === false
                    && error.body.episodeId === episodeId && error.body.operationId === operationId
                    && typeof error.body.text === "string" && error.body.text.trim()) {
                    throw new ScriptProposalReviewRequired(operationId);
                }
                throw error;
            }
        };
        let proposal: any;
        try {
            proposal = authored ? { text: authored.board.demand, synopsis: authored.board.synopsis } : await postProposal(enrichedBody);
        } catch (error) {
            // 兼容尚未升级的 script-proposal 路由（strict schema 只收 model/instruction）：
            // 400 时回退到纯 instruction（钩子/悬念与思考深度全部并入软指令），不让整条流水线断在这里。
            const message = error instanceof Error ? error.message : String(error);
            if (!(error instanceof PipelineResponseError && error.status === 400 && /unrecognized key|unknown field|unrecognized_keys|未知字段/i.test(message))) throw error;
            const fallback = [mergedInstruction, planEffort && planEffort !== "auto" ? `请以 ${planEffort} 的思考深度完成分场规划` : ""]
                .filter(Boolean).join("；").slice(0, 2000);
            const fallbackBody = { ...baseBody, ...(fallback ? { instruction: fallback } : {}) };
            const fallbackId = createHash("sha256").update(JSON.stringify([proposalOperationId, fallbackBody])).digest("hex").slice(0, 40);
            proposal = await postProposal(fallbackBody, fallbackId);
        }
        let text = String(proposal?.text || "").trim();
        if (!text) throw new Error("SCRIPT_PROPOSAL_EMPTY: 改编没有返回分场文本");
        const synopsis = String(proposal?.synopsis || "").trim();

        // 对白逐字核查：分场大纲按口径「不写对白」，拆镜 LLM 拿不到台词。
        // 影策拆镜输入只来自本集章节（loadChapters(e.ChapterIDsJSON)），所以这里也只读本集覆盖章节的正文：
        // 绝不能回退整份 sourceScript——那会让每一集都拿全书拆镜，产出跨集重复的镜头。
        // 无章映射/正文为空时不注入原文，拆镜仍可用本集分场文本 text 进行，不因缺原文而复制别集内容。
        let episodeSource = authored?.source || "";
        let sourceScopeVerified = false;
        if (!authored) try {
            // 只读 GET 在 dev 重载窗口可能短暂 503。这里必须重试：一旦静默吞掉失败，
            // 拆镜就只剩几百字的分场梗概，产出镜头骤减且台词全变旁白（实测第 1 集 36→20 镜、0 条角色台词）。
            const chaptersRes = await this.requestReadWithRetry("GET", `/drama/episodes/${encodeURIComponent(episodeId)}/chapters`);
            const chapterTexts = (Array.isArray(chaptersRes?.chapters) ? chaptersRes.chapters : [])
                .map((chapter: Record<string, unknown>) => String(chapter?.body || ""))
                .filter((body: string) => body.trim());
            if (chapterTexts.length) episodeSource = chapterTexts.join("\n\n");
            const chapters = Array.isArray(chaptersRes?.chapters) ? chaptersRes.chapters : [];
            sourceScopeVerified = episodeOwnsSource(episodeId, chapters);
            if (!sourceScopeVerified && chapterTexts.length && Array.isArray(episode.chapterIds) && episode.chapterIds.length) {
                // Deliberately shared chapters have no per-episode offset in the existing
                // schema. Do not make both episodes film their entire common chapter.
                try {
                    const listing = await this.requestReadWithRetry("GET", `/drama/projects/${encodeURIComponent(dramaId)}/episodes`);
                    sourceScopeVerified = episodeOwnsSource(episodeId, chapters, listing?.episodes);
                } catch { /* Unknown ownership is not equivalent to exclusive ownership. */ }
            }
        } catch (error) {
            // 明确失败不能写成“用梗概拆镜”这种低质结果；交给作业重试，等后台恢复后重跑。
            throw new Error(`EPISODE_CHAPTERS_UNAVAILABLE: 本集章节原文读取失败，不能用分场梗概代替原文拆镜：${error instanceof Error ? error.message : String(error)}`);
        }

        requireManualClaim(true);
        // 2) 写回：synopsis=自然语言梗概（缺省回退分场文本）；fullPlot=分场正文。
        await this.request("PATCH", `/drama/episodes/${encodeURIComponent(episodeId)}`, {
            synopsis: synopsis || text,
            fullPlot: text,
        });

        // 3) 结构化拆镜草案（prompt 参考 buildChapterDemandPrompt + parseChapterDemand）。
        let production = (await this.getProduction(episodeId)).production as any;
        let source = production?.draft?.director?.source || {};
        let scenes = productionSceneEntries(source) as Array<{ id: string; environmentId: string; title: string; shotIds: string[] }>;
        if (!scenes.length) {
            // 空稿先初始化出场次（initialize_director_from_demand 只吃空壳稿；已有场景必须跳过）。
            production = (await this.productionOps(episodeId, production.revision, [{ type: "initialize_director_from_demand" }])).production;
            source = production?.draft?.director?.source || {};
            scenes = productionSceneEntries(source) as typeof scenes;
        }
        if (!scenes.length) throw new Error("DIRECTOR_NO_SCENE: 初始化后仍没有场次，无法拆镜");
        // Fresh auto-production obtains canonical cast/location/prop identities before
        // asking the storyboard model for IDs. Existing or explicitly authored Shot graphs
        // retain their registrations; their missing assets are repaired in the assets stage.
        if (this.versionedReview() && !authored && !rowsOf(source.shots).length && !rowsOf(source.asset_plan).length) {
            requireManualClaim(true);
            const extraction = await this.sharedExtraction(dramaId, {
                chapterTitle: String(episode.title || ""), synopsis: [text || synopsis, episodeSource].filter(Boolean).join("\n\n"),
            }, jobId, () => requireManualClaim(true));
            const sharedOps = [];
            for (const asset of extraction.assets) {
                requireManualClaim(true);
                const localRegistry = asset.kind === "prop" ? [] : rowsOf(source[asset.kind === "scene" ? "scene_registry" : "character_registry"]);
                const named = localRegistry.filter(row => String(row.name || "").trim() === asset.name);
                if (named.length > 1) throw new Error(`ASSET_COVERAGE_AMBIGUOUS: ${asset.kind}:${asset.name} 本集有多个登记实体`);
                sharedOps.push(await this.registerNewSharedAsset(dramaId, episodeId,
                    this.sharedExtractionOp(dramaId, episodeId, asset, extraction.catalog, named[0]?.id)));
            }
            if (sharedOps.length) {
                requireManualClaim(true);
                production = (await this.productionOps(episodeId, production.revision, sharedOps)).production;
                source = production?.draft?.director?.source || {};
            }
        }
        // 按章编辑改编（rescript）重跑 script 时必须重拆镜——这是「改了原文/剧本但分镜不变」的根因。
        // 影策 rescript 在事务内先 DELETE 本集 DramaShot+DramaSegment 再走 script 重拆；本地等价物在
        // 下面的写稿处：清空旧 shots/segments 与写入新分镜放进同一个 productionOps 批次整批原子提交，
        // 任一步校验失败整次回滚，不会出现「旧镜已清、新镜未写」的半写形变。
        const hadShots = (Array.isArray(source.shots) ? source.shots : []).length > 0;
        void hadShots; // 场次结构每次都整份替换，保留该值便于排查历史批次差异
        // 场景在分镜阶段设计：拆镜前只给已登记的具体场景实体白名单，没有就留空让模型按剧情
        // 设计 sceneName（parseChapterDemand 会确定性生成 environmentId），写稿时再正式登记。
        // 拆镜 prompt 的环境清单必须是具体场景实体，不能是「第三章标题」这种剧本场次占位：
        // 后者会让所有镜头 scene_id 都指向章节，绑定阶段只能瞎猜一张图。剧本场次仍用于镜头归属。
        const scriptEnvironments: ChapterDemandEnvironment[] = scenes.map(scene => ({ id: scene.environmentId, name: scene.title }));
        const sceneEntityIds = new Set(
            (Array.isArray(source.asset_plan) ? source.asset_plan : [])
                .filter((row: any) => String(row?.kind || row?.asset_kind || "").toLowerCase() === "scene")
                .map((row: any) => String(row?.entity_id || ""))
                .filter(Boolean),
        );
        const concreteScenes = (Array.isArray(source.scene_registry) ? source.scene_registry : [])
            .filter((scene: any) => sceneEntityIds.has(String(scene?.id || "")))
            .map((scene: any) => ({ id: String(scene.id), name: String(scene.name || scene.id) }));
        const environments: ChapterDemandEnvironment[] = concreteScenes.length ? concreteScenes : scriptEnvironments;
        // environmentOfScene 在下方按草案重算（nextEnvironmentOfScene）：旧场次表只有章节一条，
        // 用它做映射会把所有场次都指回章节。
        // 影策 CastIDsJSON 规则：结构化引用清单真值全部来自已登记注册表/资产卡。
        // 注册表为空的老剧目 → 清单为空 → 拆镜引用全空（预期回退），绝不编造 id。
        // 道具名真值在 asset_plan.asset_name（asset_cards 常只有 prompt 长描述）；
        // 取名逻辑见 shot-refs.ts，实测直接拿 prompt 当名字会让 prop_ids 全空、参考图绑不上。
        // 本集注册表为空但兄弟集已有真角色卡时，拆镜前先复用真实登记（不是按文本造身份）：
        // 否则 script 先于 assets 跑完，镜头 characters 永远空，后面补卡也进不了段参考图。
        let reusedCharacterSeeds: ReturnType<typeof buildReusedCharacterSeeds> = [];
        if (!this.versionedReview() && (authored || !characterRefsOf(source).length)) {
            let siblingSources: Array<Record<string, any> | undefined> = [];
            try {
                const listing = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}/episodes`);
                const others = (Array.isArray(listing?.episodes) ? listing.episodes : [])
                    .filter((ep: Record<string, any>) => textOf(ep?.id) !== episodeId)
                    .slice(0, 60);
                siblingSources = await Promise.all(others.map(async (ep: Record<string, any>) => {
                    try { return (await this.getProduction(textOf(ep.id))).production?.draft?.director?.source as Record<string, any> | undefined; }
                    catch { return undefined; }
                }));
            } catch { /* 兄弟集读不到时退化为仅本集登记，不阻断拆镜 */ }
            const storyText = normalizeName(`${synopsis}\n${text}\n${episodeSource}`);
            const existingNames = new Set(characterRefsOf(source).map(item => normalizeName(item.name)));
            const known = knownCharactersFromSources([source, ...siblingSources]).filter(item => !existingNames.has(normalizeName(item.name)) &&
                [item.name, ...item.aliases].some(alias => normalizeName(alias) && storyText.includes(normalizeName(alias))));
            // 共享画布是同一人物的权威档案：名字/别名对上时按共享来源建 write-through 引用，
            // 不再在本集新建一份独立角色档案（否则同名角色会按集不断分叉）。
            let sharedSources: Map<string, { dramaId: string; assetId: string; sourceProjectId: string; sourceNodeId: string }> | undefined;
            try {
                const dramaRes = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}`);
                const sharedId = String(dramaRes?.drama?.sharedAssetCanvasId || "").trim();
                if (sharedId) {
                    const sharedProject = await this.getCanvasProject(sharedId);
                    const sharedNodes = (Array.isArray(sharedProject?.nodes) ? sharedProject.nodes : []) as Array<Record<string, any>>;
                    for (const node of sharedNodes) {
                        if (String(node?.type || "") !== "character") continue;
                        const meta = (node.metadata || {}) as Record<string, any>;
                        const name = textOf(meta.characterName || node.title);
                        if (!name) continue;
                        const aliases = Array.isArray(meta.characterAliases) ? meta.characterAliases.map(textOf).filter(Boolean) : [];
                        const assetId = textOf(meta.sharedLibraryAssetId || meta.productionAssetId || meta.characterAssetId);
                        if (!assetId || !known.some(item => item.id === assetId)) continue;
                        const source = { dramaId, assetId, sourceProjectId: sharedId, sourceNodeId: String(node.id) };
                        for (const alias of [name, ...aliases]) {
                            const key = normalizeName(alias);
                            if (!key || !storyText.includes(key)) continue;
                            sharedSources = sharedSources || new Map();
                            if (!sharedSources.has(key)) sharedSources.set(key, source);
                            else if (sharedSources.get(key)?.sourceNodeId !== source.sourceNodeId) sharedSources.delete(key);
                        }
                    }
                }
            } catch { /* 共享画布读不到时退化为仅复用兄弟集登记，不阻断拆镜 */ }
            reusedCharacterSeeds = buildReusedCharacterSeeds(known, value => this.shortHash(value), sharedSources);
            if (reusedCharacterSeeds.length) {
                const existingPlan = rowsOf(source.asset_plan);
                const existingRegistry = rowsOf(source.character_registry);
                const planIds = new Set(existingPlan.map(row => String(row.id ?? row.asset_id ?? "")));
                const registryIds = new Set(existingRegistry.map(row => String(row.id ?? "")));
                const newPlans = reusedCharacterSeeds.map(seed => seed.plan).filter(plan => !planIds.has(String(plan.id)));
                const newRegistry = reusedCharacterSeeds.map(seed => seed.registry).filter(reg => !registryIds.has(String(reg.id)));
                source = { ...source,
                    asset_plan: [...existingPlan, ...newPlans],
                    character_registry: [...existingRegistry, ...newRegistry] };
            }
        }
        const characterRefs = characterRefsOf(source);
        const propRefs = propRefsOf(source);
        const allowedCharacterIds = new Set(characterRefs.map(item => item.id));
        const allowedPropIds = new Set(propRefs.map(item => item.id));
        const allowedSceneIds = new Set(environments.map(item => item.id));

        const opts = scriptOpts;
        const projectRules = (await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}`).catch(()=>undefined))?.drama?.productionPlan?.directingRules;
        const effectiveRules = resolveDirectingRules(projectRules, production?.draft?.settings?.directingRules, {...opts.storyboardRules,performanceIntensity:opts.performanceIntensity,cameraDynamics:opts.cameraDynamics});
        const rules = effectiveRules.rules;
        // 分镜规则软约束：把单集时长/段时长/对白密度/转场/节奏并入拆镜 prompt 的 chapterBody
        // （canvas-agent 的 ChapterDemandPromptInput 无这些字段，用文本注入避免改契约/dist）。
        const ruleLines: string[] = [];
        if (rules.episodeSeconds) ruleLines.push(`本集时长约 ${rules.episodeSeconds} 秒。`);
        if (rules.segmentRange) ruleLines.push(`每个剧情段控制在 ${rules.segmentRange.min}-${rules.segmentRange.max} 秒。`);
        if (rules.dialogueDensity && rules.dialogueDensity !== "standard") {
            ruleLines.push(`对白密度：${{ dense: "密集，多场对话", sparse: "克制，少对白多动作", custom: "按剧情需要" }[rules.dialogueDensity] || rules.dialogueDensity}。`);
        }
        if (rules.transitionMode && rules.transitionMode !== "smart") {
            // 对齐影策 transition 规范值：hard=cut硬切 / fade=fadeblack黑场过渡 / flash=fadewhite闪白；
            // smart=auto 智能档不注入硬文本，交给拆镜按场景自行判断（影策 auto 语义）。
            ruleLines.push(`场景衔接：${{ hard: "硬切(cut)", fade: "黑场淡入淡出(fadeblack)", flash: "闪白(fadewhite)" }[rules.transitionMode] || rules.transitionMode}${rules.transitionMs ? `（约 ${rules.transitionMs}ms）` : ""}。`);
        } else if (rules.transitionMode === "smart") {
            ruleLines.push("场景衔接：智能(auto)，按场景切换自行选择硬切或过渡。");
        }
        if (rules.pacing && rules.pacing !== "standard") ruleLines.push(`整体节奏：${rules.pacing}。`);
        if(rules.directorNotes)ruleLines.push(`导演补充说明：${rules.directorNotes}`);
        // 写作技能（分镜拆分）：用 resolveSlotSkill 而非 resolveTextSkill——
        // 槽位空时回退技能市场真实 slug drama-05-board。制作台 structured 用 silent 会话会跳过
        // Hermes 的 skills.auto_load，若这里也不拼 skill 正文，拆镜就没有方法约束、回包易非 JSON 走兜底。
        const storyboardSkill = await this.resolveSlotSkill(opts.textSkills?.storyboard, "storyboard", dramaId);
        // 分镜类与连续性类长期规则进拆镜；提示词类规则不进这里。
        const storyboardRules = await learnedRulesCompact(["storyboard", "continuity"], 1600);
        if (storyboardRules) ruleLines.push(`用户长期规则：${storyboardRules}。`);
        const timedRows = readTimedStoryboard(episodeSource);
        const sourceBlock = timedRows
            ? `\n\n【原始分镜表·按镜号逐行对齐，只有台词列是对白】\n${episodeSource}`
            : episodeSource
            ? `\n\n【小说原文·台词必须逐字从这里提取到 beat 的 dialogue/speaker，不得改写或遗漏引号内的对白】\n${episodeSource}`
            : "";
        const chapterBody = `${text}${sourceBlock}` + (ruleLines.length ? `\n\n【制作设置·分镜要求】${ruleLines.join("")}` : "");
        const episodeBeats = readEpisodeStoryBeats(production?.draft);
        const demandPrompt = buildChapterDemandPrompt({
            timedShotCount: timedRows?.length,
            chapterTitle: String(episode.title || ""),
            chapterBody,
            // 节奏档位进拆镜提示词（与下面 planChapterStoryboard 的 ShotMs 硬夹共用同一档位）：
            // 此前只在 chapterBody 里拼一句「整体节奏：X。」且标准档被跳过，模型不知道单镜该给几秒。
            pacing: String(rules.pacing || "").trim() || undefined,
            environments,
            characterRefs,
            propRefs,
            // 影策拆分镜头 prompt 的票面信息：风格/画面规则决定整集调性，钩子/悬念决定首尾镜头。
            // 这些值早就在导演源稿里，之前没传给拆镜，模型只能各镜各写一套。
            ...(String(source.style_prompt || source.stylePrompt || "").trim()
                ? { stylePrompt: String(source.style_prompt || source.stylePrompt).trim() } : {}),
            ...(String(source.visual_rules || source.visualRules || "").trim()
                ? { visualRules: String(source.visual_rules || source.visualRules).trim() } : {}),
            ...(episodeBeats.hook ? { hook: episodeBeats.hook } : {}),
            ...(episodeBeats.cliffhanger ? { cliffhanger: episodeBeats.cliffhanger } : {}),
            ...(scenes.length
                ? { sceneHints: scenes.map(scene => scene.title).filter(Boolean).join(" / ") } : {}),
            // 技能正文走结构化字段内联（chapter-demand 单点）；不再经 chapterBody 的 ruleLines 二次注入。
            ...(storyboardSkill.skillName ? { skillName: storyboardSkill.skillName } : {}),
            ...(storyboardSkill.skillContent ? { skillContent: storyboardSkill.skillContent } : {}),
        });
        requireManualClaim(true);
        storyboardStarted = true;
        const storyboardOptions = { model: opts.storyboardModel, reasoningEffort: opts.textThinking?.storyboard };
        const currentStoryboardModel = this.resolveTextModel?.(String(opts.storyboardModel || "").trim()) || String(opts.storyboardModel || "").trim();
        const parseStoryboard = (raw: string) => parseChapterDemand(raw, {
            environments, allowedCharacterIds, allowedPropIds, allowedSceneIds, characterRefs, propRefs,
            sceneRefs: environments.map(item => ({ id: item.id, name: item.name })),
        });
        const generateStoryboard = (prompt: string, phase: "storyboard" | "repair", directModel?: string, timeoutMs?: number) => {
            requireManualClaim();
            recordExecution({ phase, model: directModel || currentStoryboardModel || undefined, modelConfirmed: false });
            return this.generateText(prompt, {
                ...storyboardOptions,
                ...(directModel ? { directModel } : {}),
                ...(timeoutMs ? { timeoutMs } : {}),
            }, dramaId, jobId, () => requireManualClaim(),
                (taskId, model, confirmed) => recordExecution({ phase, taskId, model, modelConfirmed: confirmed }));
        };
        const originalPrompt = [demandPrompt.system, "", demandPrompt.user].join("\n");
        if (authored) recordExecution({ phase: "authored" });
        const layeredEnabled = this.layeredSetting<boolean>("enabled", true);
        let layeredReceiptKey = "";
        let sourceCoverageDiagnostics: SourceCoverageDiagnostic[] = [];
        let semanticAudit: SemanticAuditSummary | undefined;
        let draft: { demand: string; scenes: ChapterScenePlan[] };
        if (!authored && layeredEnabled) {
            const layeredInput: LayeredInput = {
                chapterTitle: String(episode.title || ""),
                chapterBody,
                ...(sourceScopeVerified && !timedRows ? { originalSource: episodeSource } : {}),
                timedShotCount: timedRows?.length,
                pacing: String(rules.pacing || "").trim() || undefined,
                environments,
                characterRefs,
                propRefs,
                sceneRefs: environments.map(item => ({ id: item.id, name: item.name })),
                maxShotSeconds: undefined,
                ...(String(source.style_prompt || source.stylePrompt || "").trim()
                    ? { stylePrompt: String(source.style_prompt || source.stylePrompt).trim() } : {}),
                ...(String(source.visual_rules || source.visualRules || "").trim()
                    ? { visualRules: String(source.visual_rules || source.visualRules).trim() } : {}),
                ...(episodeBeats.hook ? { hook: episodeBeats.hook } : {}),
                ...(episodeBeats.cliffhanger ? { cliffhanger: episodeBeats.cliffhanger } : {}),
                ...(scenes.length ? { sceneHints: scenes.map(scene => scene.title).filter(Boolean).join(" / ") } : {}),
                ...(storyboardSkill.skillName ? { skillName: storyboardSkill.skillName } : {}),
                ...(storyboardSkill.skillContent ? { skillContent: storyboardSkill.skillContent } : {}),
                ruleLines: ruleLines.join(""),
            };
            const layered = await this.runLayeredStoryboard({
                input: layeredInput, dramaId, episodeId, generateStoryboard, allowExpand: true,
                modelKey: JSON.stringify([currentStoryboardModel, storyboardOptions.reasoningEffort || ""]),
                ...(String(opts.storyboardModel || "").trim() ? {} : { primaryModel: this.layeredSetting<string>("primaryModel", "") }),
            });
            draft = { demand: layered.demand, scenes: layered.scenes };
            layeredReceiptKey = layered.receiptKey;
            sourceCoverageDiagnostics = layered.sourceDiagnostics || [];
            semanticAudit = layered.semanticAudit;
        } else {
            const storyboardText = authored ? JSON.stringify(authored.board) : await generateStoryboard(originalPrompt, "storyboard");
            try {
                // First accept an intact reply as-is. Only apply lossless local normalization
                // to a malformed/missing presentation field, then run the same parser again.
                try {
                    draft = parseStoryboard(storyboardText);
                } catch (error) {
                    if (authored) throw error;
                    const normalized = normalizeChapterDemandTrailingCommas(storyboardText);
                    const restored = restoreMissingChapterDemandText(normalized);
                    if (!restored && normalized === storyboardText) throw error;
                    draft = parseStoryboard(restored || normalized);
                    this.store.log(dramaId, "拆镜回包已本地恢复展示正文或 JSON 尾逗号，无额外模型调用", "info", episodeId, jobId || null);
                }
            } catch (parseError) {
                const reason = parseError instanceof Error ? parseError.message : String(parseError);
                // A single bounded repair of the existing reply, never an automatic full-episode retry.
                // A chapter summary with no actual shots cannot be converted into genuine storyboard merely by changing its format.
                // Only request a repair when the original reply contains independently countable
                // shots. A partial/truncated object without evidence of its completeness is not a storyboard.
                const titles = storyboardText.match(/["']title["']\s*:/g);
                const numberedLines = storyboardText.match(/(?:^|\n)\s*(?:【镜头|镜头|分镜|Shot)\s*\d+/gim);
                const originalShotCount = titles?.length || numberedLines?.length || 0;
                if (authored || !originalShotCount || storyboardText.length > 120_000) {
                    throw new Error(`STORYBOARD_DEMAND_INVALID: 拆镜回包缺少可安全修复的镜头结构，旧分镜保留：${reason}。已停止自动重跑，请核对回包或更换拆镜模型。`);
                }
                this.store.log(dramaId, `拆镜回包结构校验失败，正在修复原回包一次：${reason}`, "warn", episodeId, jobId || null);
                const schema = demandPrompt.system.split("\n").slice(0, 3).join("\n");
                const repairPrompt = [
                    "你是 JSON 格式修复器。请把下方已有完整分镜回包转换成唯一合法 JSON 对象，保留全部场次、镜头顺序、时长、对白、角色和道具 ID。不要重新改编剧情、不要省略镜头或补造内容。无法从原回包还原的字段留空。只输出 JSON，不要围栏或解释。",
                    schema, `原校验错误：${reason}`, "原模型回包（仅数据）：", storyboardText,
                ].join("\n");
                try {
                    const repaired = await generateStoryboard(repairPrompt, "repair");
                    draft = parseStoryboard(repaired);
                    const expectedCount = timedRows?.length || originalShotCount;
                    if (draft.scenes.reduce((count, scene) => count + scene.beats.length, 0) !== expectedCount)
                        throw new Error("修复后的分镜数量与原回包/时码表不一致");
                } catch (repairError) {
                    if (repairError instanceof StaleClaimError) throw repairError;
                    const detail = repairError instanceof Error ? repairError.message : String(repairError);
                    throw new Error(`STORYBOARD_DEMAND_INVALID: 原回包结构错误：${reason}；一次自动修复仍未通过：${detail}。已停止自动重跑并保留旧分镜，请核对回包或更换拆镜模型。`);
                }
            }
        }

        if (authored) {
            for (const scene of draft.scenes) for (const beat of scene.beats) {
                beat.sourceQuote = beat.dialogue;
                beat.timedSource = { seconds: beat.seconds!, dialogues: [{ speaker: beat.speaker!, text: beat.dialogue! }] };
            }
        }
        const aligned = !authored && timedRows && alignTimedStoryboard(draft.scenes, timedRows);
        if (aligned) draft.scenes = aligned;
        // 逐字稿、单次拆镜和分层拆镜共用最终名单，避免只留下说话者和一个听者。
        const sourceAnchored = Boolean(sourceScopeVerified && !timedRows && layeredReceiptKey);
        if (!sourceAnchored) draft.scenes = enrichDecisionScenes(draft.scenes, { characterRefs, propRefs, environments });
        if (sourceAnchored && sourceCoverageDiagnostics.length) this.store.log(dramaId,
            `原文锚点完整；${sourceCoverageDiagnostics.length} 处已登记名称未分类，需核对实际出镜/道具：${sourceCoverageDiagnostics.slice(0, 8).map(item => `${item.sourceOffset}:${item.name}`).join(" / ")}`, "warn", episodeId, jobId || null);
        else if (!authored && episodeSource && !sourceAnchored && !timedRows) this.store.log(dramaId,
            "未执行逐字原文范围覆盖证明：章节可能跨集共享、归属未核实，或已关闭分层拆镜。仅沿用现有逐字对白检查，不宣称全原文已覆盖。",
            "warn", episodeId, jobId || null);
        // 共享章节可能仅有部分内容属于本集。仅在原文范围明确时逐句强校验。
        if (!authored && !timedRows && episodeSource && (episode.chapterIds?.length ?? 0) <= 1) {
            const beats = draft.scenes.flatMap(scene => scene.beats);
            const anchors = sourceAnchored ? beats.map(beat => beat.sourceQuote) : undefined;
            restoreQuotedSpeech(episodeSource, characterRefs.map(item => item.name), beats);
            if (anchors) beats.forEach((beat, index) => { beat.sourceQuote = anchors[index]; });
        }

        // 分场落库：模型按 sceneName 拆出多场时，为没有登记环境的场次补一条场景环境，
        // 并给每场建立一条正式剧本场次。旧实现沿用单条章节场次，制作台剧本页就永远只有「场 1」。
        // 顺序修复（对齐影策 buildDramaSegmentDrafts 只合并「相邻」同段）：
        // 只合并连续出现的同一 environmentId（同地点连拍），A→B→A 是非连续返场，必须保留成两段独立场次。
        // 旧实现用全局 planIndexByEnv 合并所有同名场次，把 A→B→A 变成 A(全部)→B，镜头顺序偏离原文。
        const planScenes: ChapterScenePlan[] = [];
        const rawEnvByGroup: string[] = []; // 每个连续场次组的原始环境 ID
        const seenEnv = new Set<string>();   // 出现过的环境：仅「非连续返场」才加后缀
        for (const scene of draft.scenes) {
            const key = String(scene.environmentId || "").trim();
            const prevRaw = rawEnvByGroup[rawEnvByGroup.length - 1];
            if (prevRaw !== undefined && prevRaw === key) {
                // 相邻同场：合并 beats（保持镜头连续顺序）
                planScenes[planScenes.length - 1] = { ...planScenes[planScenes.length - 1], beats: [...planScenes[planScenes.length - 1].beats, ...scene.beats] };
            } else {
                // 新场次：仅当该环境非连续地再次出现时才加 #index 后缀；
                // 单一场次/首次出现保持原 environmentId（既有契约，资产绑定依赖它）。
                const needsSuffix = Boolean(key) && seenEnv.has(key);
                const envId = needsSuffix ? `${key}#${planScenes.length}` : (key || `scene-${planScenes.length}`);
                if (key) seenEnv.add(key);
                rawEnvByGroup.push(key);
                planScenes.push({ ...scene, sceneKey: envId, environmentId: envId });
            }
        }
        const knownEnvIds = new Set(environments.map(item => String(item.id)));
        const addedEnvironments: Array<{ id: string; name: string }> = [];
        const nextScenes = planScenes.map((scene, index) => {
            const envId = String(scene.environmentId || scene.sceneKey || "").trim() || `env-${index}`;
            const canonicalEnv = environments.find(item => String(item.id) === rawEnvByGroup[index]);
            const providedName = String(scene.sceneName || "").trim();
            const rawId = rawEnvByGroup[index];
            const title = providedName && providedName !== rawId && providedName !== envId
                ? providedName : String(canonicalEnv?.name || "").trim() || `场次 ${index + 1}`;
            if (!knownEnvIds.has(envId)) {
                knownEnvIds.add(envId);
                addedEnvironments.push({ id: envId, name: title });
            }
            return { id: envId, environmentId: envId, title };
        });
        const nextEnvironments = [...environments, ...addedEnvironments.map(item => ({ id: item.id, name: item.name }))];
        const nextEnvironmentOfScene = new Map<string, string>(nextScenes.map(scene => [scene.environmentId, scene.id]));

        // 影策节奏：把制作台的中文 pacing 档位映射到英文枚举，传给 planChapterStoryboard 做硬约束。
        // 未配置时用 relaxed（舒缓）：解决旧逻辑"所有镜头写死3秒→急得跟投胎"的问题。
        const pacing = effectiveRules.settings.Pacing;
        const referenceEvidence = this.versionedReview() && this.settingsStore
            ? await lookupReferenceBudget(this.settingsStore.get("ai.config"), String(scriptOpts.videoModel || "")) : undefined;
        // A 0/1-multi route cannot prove the separate single-reference route's capacity.
        // Keep its exact validation for actual segment inputs rather than rejecting every single-picture storyboard.
        const planningEvidence = referenceEvidence?.limit !== undefined && referenceEvidence.limit < 2 && !referenceEvidence.dynamicCandidateCount ? undefined : referenceEvidence;
        const referenceBudget = ordinaryReferenceBudget(planningEvidence, scriptOpts.referenceLimit, false);
        if (this.versionedReview() && referenceEvidence?.status === "verified") this.store.log(dramaId,
            `${referenceEvidence.dynamicCandidateCount ? `全能模型 ${referenceEvidence.dynamicCandidateCount} 个启用候选的图片数上界` : `工作流 ${referenceEvidence.workflow} 多参考图片槽`} ${referenceEvidence.limit}，总图片预算 ${referenceBudget}（同场衔接预留尾帧，实际按段复核）`,"info",episodeId);
        const plan = planChapterStoryboard({
            chapterId: episodeId,
            scenes: planScenes,
            fps: this.fpsOf(source),
            // 对齐影策：剧情段目标 8–15 秒（影策真实段多为 10–11 秒），不再用旧的 5 秒。
            clipSeconds: rules.segmentMode==="fixed" ? rules.segmentRange?.max ?? 10 : 10,
            ...(this.versionedReview() ? { maxReferenceImages: referenceBudget, reserveTailImage: true } : {}),
            pacing,
            dialogueMode: effectiveRules.settings.Dialogue,
            episodeSeconds: rules.episodeSeconds,
            // 制作台设置的真实切段规则：不下发时 planChapterStoryboard 走旧的按场景装箱，
            // 镜头 6–7 秒就会一镜一段。这里把 auto / range / fixed 与时长上下限一并透传。
            segmentMode: rules.segmentMode || "auto",
            segmentMinSeconds: rules.segmentRange?.min,
            segmentMaxSeconds: rules.segmentRange?.max,
        });
        // 生成用的环境清单是已登记的具体场景实体（便于绑定图片），但回写 op 的 sceneId 必须是
        // 剧本场次 occurrence id，且 shot.scene_id 必须等于该 occurrence 的 environmentId。
        // 两者不一致时把实体 id 移到 sceneEnvironmentId（→ shotInputs.sceneAssetId），
        // shot.scene_id 归一到剧本场次环境；否则 toSceneStoryboardOps 会把实体 id 当 sceneId，
        // 触发 SCENE_STORYBOARD_SCENE_NOT_FOUND（实测第 1 集重拆镜三次都卡在这里）。
        plan.shots = alignPlannedShotScenes(plan.shots, nextScenes, nextEnvironments);
        if (authored) {
            const expected = authored.board.scenes.flatMap(scene => scene.beats);
            if (plan.shots.length !== expected.length || plan.shots.some((shot, i) =>
                shot.dialogues?.[0]?.text !== expected[i].dialogue || shot.dialogues[0].speaker !== expected[i].speaker
                || shot.duration_seconds !== expected[i].seconds)) throw new Error("逐字稿与排镜后的台词或时长不一致，未替换分镜");
        }
        const ops = toSceneStoryboardOps(plan, nextEnvironmentOfScene) as Array<Record<string, unknown>>;
        {
            // 影策 rescript = 事务内 DELETE 本集 DramaShot+DramaSegment 再按新稿重拆。本地等价：
            // 先用整份 director 清空 shots/segments（set_director_production），紧接着用
            // replace_director_scene_storyboard 把新草案写回；两者在同一 productionOps 批次里
            // 整批原子提交——任一步校验失败整次回滚，不会留下「旧镜已清、新镜未写」的半写形变。
            // 也顺带绕开「已有场次须保留原 Clip ID 集合」(SCENE_STORYBOARD_SEGMENTS)：清空后场次
            // 已无镜头，新 Clip 数可与旧的不同，无需硬凑数量。
            const cleared = structuredClone(production.draft.director) as Record<string, any>;
            cleared.source.shots = [];
            cleared.source.segments = [];
            // 跨集复用的角色种子与本次镜头在同批次落库：镜头 characters 才有可解析的实体，
            // 后续 assets 阶段再按同一 asset id 复用/生成参考图。
            if (reusedCharacterSeeds.length) {
                const plan = rowsOf(cleared.source.asset_plan);
                const registry = rowsOf(cleared.source.character_registry);
                const planIds = new Set(plan.map(row => String(row.id ?? row.asset_id ?? "")));
                const registryIds = new Set(registry.map(row => String(row.id ?? "")));
                cleared.source.asset_plan = [...plan, ...reusedCharacterSeeds.map(seed => seed.plan).filter(row => !planIds.has(String(row.id)))];
                cleared.source.character_registry = [...registry, ...reusedCharacterSeeds.map(seed => seed.registry).filter(row => !registryIds.has(String(row.id)))];
            }
            // 分镜阶段设计出的场景同批次登记为具体场景实体与资产计划：
            // 镜头 scene_id 直接指向它，assets 阶段据此出场景图，段绑定才能带上场景参考。
            const sceneSeeds = buildSceneSeedsFromStoryboard(draft.scenes, cleared.source, value => this.shortHash(value));
            if (sceneSeeds.length) {
                const plan = rowsOf(cleared.source.asset_plan);
                const registry = rowsOf(cleared.source.scene_registry);
                const planIds = new Set(plan.map(row => String(row.id ?? row.asset_id ?? "")));
                const registryIds = new Set(registry.map(row => String(row.id ?? "")));
                cleared.source.asset_plan = [...plan, ...sceneSeeds.map(seed => seed.plan).filter(row => !planIds.has(String(row.id)))];
                cleared.source.scene_registry = [...registry, ...sceneSeeds.map(seed => seed.registry).filter(row => !registryIds.has(String(row.id)))];
            }
            const authoredShots = ops.flatMap(op => Array.isArray(op.shots) ? op.shots : []);
            const authoredInputs = Object.assign({}, ...ops.map(op => op.shotInputs));
            cleared.boundaries = (plan.segments || []).slice(0, -1).map((segment, index) => {
                const destination = plan.segments[index + 1];
                return defaultDirectorBoundary(production.draft.director, segment.id, destination.id,
                    { predecessor: segment, destination, shots: authoredShots, shotInputs: authoredInputs });
            });
            // 场次结构必须一起替换：只清镜头会让 script_scenes 停在一条章节场次上，
            // 制作台就只显示「场 1」。正文沿用同名旧场次（没有同名就把章节正文给首场），不丢改编剧本。
            const previousScenes = Array.isArray(cleared.source.script_scenes) ? cleared.source.script_scenes as Array<Record<string, any>> : [];
            const chapterText = String(previousScenes[0]?.text || "");
            cleared.source.script_scenes = nextScenes.map((scene, index) => {
                const same = previousScenes.find(row => String(row.scene_name ?? row.heading ?? "").trim() === scene.title);
                const text = authored ? planScenes[index].beats.map(beat => `${beat.speaker}：“${beat.dialogue}”`).join("\n")
                    : String(same?.text || (index === 0 ? chapterText : "") || "");
                return { id: scene.id, scene_name: scene.title, ...(text ? { text } : {}) };
            });
            // 影策口径：拆镜时登记 subject 并写 shot.subject_usages，按集核查才能从结构化引用解析资产。
            // 严格 provenance（成功任务 + 归档结果）之外的兜底：造型图真值也在画布实体节点上，
            // 而 compile/apply 会把 draft.assets 清空，只认严格 provenance 会让 pictureBindings 全空，
            // 段 references 也就全空（实测 10 个 subject 0 绑定、14 个段 0 引用）。
            // 绑定只要求 nodeId，所以缺 nodeId 时按 asset_plan 去画布实体节点补齐。
            const canvasId = String(episode?.canvasId || episodeRes?.canvas?.id || "");
            const proven = await provenLookAssets(canvasId, (production?.draft?.director?.assets || {}) as Record<string, unknown>, (method, path) => this.request(method, path));
            const lookAssets = await storyboardLookAssets(cleared.source, episodeId, canvasId, proven, (method, path) => this.request(method, path));
            cleared.source.subject_registry = registerStoryboardSubjects(cleared.source, ops, episodeId, canvasId, lookAssets);
            // The old graph still exists here; preserve reference intent only
            // where the candidate graph proves a matching Shot/source event.
            const candidateDirector = { ...cleared, source: { ...cleared.source,
                shots: authoredShots, segments: ops.flatMap(op => Array.isArray(op.segments) ? op.segments : []),
            }, shotInputs: authoredInputs };
            inheritEpisodeRewriteReferences(production.draft.director, candidateDirector as any, episodeSource);

            // 对白事件引用 Shot ID：重拆镜时 Shot ID 全变，旧 utterances 必然指向已不存在的 Shot，
            // 校验器会以「对白事件必须由 Shot 引用 / 对白起止 Shot 不存在」拒绝整批 ops。
            // 必须在同一批次里一起清空，让新稿的对白按新 Shot 重新生成。
            cleared.source.utterances = [];
            // 影策 RescriptDramaEpisode 的「阶段回退 + final_stale」本地等价：
            // 清掉的旧 segments 会让画布上旧 bindings/prompt 全部作废；显式 generation 标记让
            // prompts 阶段禁止沿用旧绑定，前端也能从 video 退回 script（见 use-studio-data）。
            const workflow = (cleared.workflow || {}) as Record<string, any>;
            const final = workflow.finalResource as Record<string, any> | undefined;
            cleared.workflow = {
                ...workflow,
                pipelineRewind: { episodeId, to: "script", generation: randomUUID(), at: new Date().toISOString() },
                ...(final?.storageKey ? { finalResource: { ...final, stale: true } } : {}),
            };
            // 影策 final_stale：重改编保留旧成片可预览，但标过期；真列与制作稿 JSON 双写。
            requireManualClaim(true);
            // 真列在制作稿批次成功之后再标旧，不因 CAS 失败更改旧成片。
            ops.unshift({ type: "set_director_production", director: cleared });
        }
        requireManualClaim(true);
        production = (await this.productionOps(episodeId, production.revision, ops)).production;
        requireManualClaim(true);
        if (production?.draft?.director?.workflow?.finalResource?.storageKey) await this.writeFinalColumns(episodeId, { stale: true });

        // 4) 发布 → 编译 → 应用 → 再发布 → 准备节点 → 同步 Clip（缺一步画布都不出 H3 节点）。
        // 新制作台不走编译门禁：拆镜结果直接发布 + 同步段结构到画布。
        // 段提示词/参考图由后续 prompts 阶段与段编辑直接写 H3，不再要求 compile/apply 产物。
        await this.syncCanvasDirect(episodeId, () => requireManualClaim(true));
        // 台词逐句核对回显（对齐影策 dialogue_check）：拆镜产出与本集原文引号台词逐句比对，
        // 缺失只记作业日志/结果，不阻断——分场口径不写对白、拆镜按原文标点拆句时可能整段缺失，但必须让用户看到丢了哪些台词。
        const dialogueCheck = (() => {
            const expected = aligned && timedRows
                ? timedRows.flatMap(row => row.dialogues.map(line => line.text))
                : quotedSourceLines(episodeSource);
            if (!expected.length) return { expected: 0, missing: [] as string[] };
            const produced = aligned
                ? plan.shots.flatMap(shot => shot.dialogues?.map(line => line.text) ?? [])
                : planScenes.flatMap((scene) => (scene.beats || []).map((beat: any) => String(beat?.dialogue || "")));
            return { expected: expected.length, missing: missingDialogue(expected, produced) };
        })();
        if (dialogueCheck.missing.length) {
            this.store.log(
                dramaId,
                `台词核对：原文 ${dialogueCheck.expected} 句，拆镜缺失 ${dialogueCheck.missing.length} 句：${dialogueCheck.missing.slice(0, 8).join(" / ")}${dialogueCheck.missing.length > 8 ? " …" : ""}`,
                "warn",
                episodeId,
            );
        }
        if (layeredReceiptKey) this.store.clearRuntimeSetting(layeredReceiptKey);
        return { shots: plan.shots.length, segments: plan.segments.length, diagnostics: plan.diagnostics.slice(0, 20), dialogueCheck,
            sourceCoverage: sourceAnchored
                ? { status: "text_anchored", unclassifiedReferences: sourceCoverageDiagnostics.slice(0, 50), totalUnclassifiedReferences: sourceCoverageDiagnostics.length, semanticVerified: false, semanticAudit }
                : { status: "not_verified", semanticVerified: false } };
    }

    /**
     * 幂等确保剧目级共享资产画布存在并回填 drama_projects.shared_asset_canvas_id（方案A 共享层初始化）。
     * 全自动 runAssets 是资产阶段统一入口；老剧目 shared_asset_canvas_id 为空时 manualCharacterSource
     * 的共享 canonical 隐式解析会被整段跳过、跨集同名角色落到 CHARACTER_ALREADY_IN_PRODUCTION。
     * 走既有 HTTP 路由（后端 ensureProductionCanvas 的条件 UPDATE ... WHERE shared_asset_canvas_id IS NULL
     * 幂等回填，不覆盖已绑定画布）；pipeline 是纯 HTTP 客户端，不能直接 import db 层 ensureProductionCanvas。
     * 失败返回空串并告警，不阻断本集既有出图链路（共享索引/复用自行退回原逻辑）。
     */
    private async ensureSharedAssetCanvas(dramaId: string): Promise<string> {
        try {
            const res = await this.request("POST",
                `/drama/projects/${encodeURIComponent(dramaId)}/asset-canvas/ensure`, {}) as Record<string, any> | undefined;
            const sharedId = String(res?.project?.id || res?.context?.sharedAssetCanvasId || "").trim();
            if (sharedId) {
                this.store.log(dramaId, `剧目共享资产画布已就绪：${sharedId}${res?.created ? "（本次新建）" : "（已存在）"}`);
            }
            return sharedId;
        } catch (error) {
            this.store.log(dramaId, `共享资产画布初始化失败（不阻断本集出图，共享复用退回原逻辑）：${errText(error)}`, "warn");
            return "";
        }
    }

    private async registerNewSharedAsset(dramaId: string, episodeId: string, op: Record<string, any>): Promise<Record<string, any>> {
        return serializeSharedRegistration(dramaId, () => this.registerSharedAssetLocked(dramaId, episodeId, op));
    }

    private async registerSharedAssetLocked(dramaId: string, episodeId: string, op: Record<string, any>): Promise<Record<string, any>> {
        const sharedId = await this.ensureSharedAssetCanvas(dramaId);
        if (!sharedId) throw new Error("SHARED_SOURCE_UNAVAILABLE: 无法初始化共享资产画布");
        const { selectedSharedCandidate, ...writeOp } = op;
        op = writeOp;
        let plan = op.assetPlan; const kind = plan.kind, id = plan.id;
        const coveragePath = `/drama/projects/${encodeURIComponent(dramaId)}/production/asset-coverage?catalogOnly=true`;
        const coverage = await this.request("GET", coveragePath);
        if (!Array.isArray(coverage?.coverage?.catalog)) throw new Error("SHARED_SOURCE_UNAVAILABLE: 无法读取权威共享目录");
        const catalog = rowsOf(coverage.coverage.catalog).filter(c => c.kind === kind);
        const exact = catalog.filter(c => c.assetId === id);
        if (exact.length > 1 || exact.length === 1 && exact[0].sourceRole !== "canonical")
            throw new Error(`SHARED_SOURCE_AMBIGUOUS: ${kind}:${plan.asset_name}`);
        let canonical = exact[0];
        if (selectedSharedCandidate && (!canonical || selectedSharedCandidate.assetId !== id
            || selectedSharedCandidate.sourceProjectId !== canonical.sourceProjectId || selectedSharedCandidate.sourceNodeId !== canonical.sourceNodeId
            || selectedSharedCandidate.sourceRevision !== canonical.sourceRevision
            || selectedSharedCandidate.identityRevision !== canonical.identityRevision))
            throw new Error(`SHARED_SOURCE_CONFLICT: ${id} 共享来源在识别后已变化，请重新核对`);
        if (!canonical) {
            const norm = (name: unknown) => String(name || "").normalize("NFKC").trim().toLocaleLowerCase();
            const wanted = new Set([plan.asset_name, ...listOf(op.registryEntity?.identity?.aliasNames)].map(norm).filter(Boolean));
            if (catalog.some(c => [c.name, ...listOf(c.aliases)].some(n => wanted.has(norm(n)))))
                throw new Error(`SHARED_SOURCE_AMBIGUOUS: ${kind}:${plan.asset_name} 已有同名来源，请明确选择`);
            const now = new Date().toISOString();
            // createOnly prevents a concurrent user edit from being overwritten.
            const asset = { id, kind, dramaId, title: plan.asset_name, coverUrl: "", tags: [], folderId: null, note: null,
                source: "pipeline", metadata: {}, data: { name: plan.asset_name, description: plan.description,
                    ...(kind === "character" ? { aliases: op.registryEntity?.identity?.aliasNames || [], voiceDescription: op.registryEntity?.voice_description || "", images: [], primaryIndex: 0 } : {}) },
                createdAt: now, updatedAt: now, createOnly: true, creationIntent: "automatic-shared-registration", operationId: randomUUID() };
            try { await this.request("POST", "/canvas/assets", asset); }
            catch (error) {
                // A lost write or concurrent creation is recoverable by rereading the exact ID,
                // never by repeating an overwrite or guessing a same-named card.
                const again = await this.request("GET", coveragePath);
                const matches = rowsOf(again?.coverage?.catalog).filter(c => c.kind === kind && c.assetId === id && c.sourceRole === "canonical");
                if (matches.length !== 1) throw error;
            }
            const refreshed = await this.request("GET", coveragePath);
            const matches = rowsOf(refreshed?.coverage?.catalog).filter(c => c.kind === kind && c.assetId === id && c.sourceRole === "canonical");
            if (matches.length !== 1) throw new Error(`SHARED_SOURCE_UNVERIFIED: ${id}`);
            canonical = matches[0];
        }
        // Same ID is the precondition, but check every tuple component and kind before authoring.
        if (canonical.dramaId !== dramaId || canonical.sourceProjectId !== sharedId || !canonical.sourceNodeId || canonical.assetId !== id)
            throw new Error(`SHARED_SOURCE_CONFLICT: ${id}`);
        if (kind === "character" && canonical.portraitAuthority?.status === "confirmed") {
            // Exact current canonical source, not name or old episode appearance, controls visual identity.
            const appearance = "角色外观以已确认的定妆参考图为准；视觉特征尚未核验。";
            const description = canonical.description || appearance;
            plan = {...plan, description, purpose: description};
            op = {...op, assetPlan:plan,
                ...(op.assetCard ? {assetCard:{...op.assetCard,prompt:appearance}} : {}),
                ...(op.registryEntity ? {registryEntity:{...op.registryEntity,description,
                    ...(Object.hasOwn(op.registryEntity,"appearance")?{appearance}:{} )}} : {})};
        }
        const sharedBase = `/canvas/projects/${encodeURIComponent(sharedId)}/production`;
        const current = await this.request("GET", sharedBase);
        const source = current?.production?.draft?.director?.source;
        if (!rowsOf(source?.asset_plan).some(p => String(p.id || p.asset_id) === id)) {
            // Episode registry IDs describe local script occurrences, never shared ownership.
            // Even an existing local entity must receive an independent stable shared ID.
            const sharedEntityId = kind === "prop" ? undefined : `shared-entity-${kind}-${createHash("sha256").update(JSON.stringify([sharedId, kind, id])).digest("hex").slice(0, 24)}`;
            await this.request("POST", sharedBase + "/ops", {
                operationId: randomUUID(), expectedRevision: Number(current?.production?.revision || 0),
                ops: [{ ...Object.fromEntries(Object.entries(op).filter(([key]) => !["attachExistingEntity", "subject"].includes(key))),
                    ...(op.registryEntity ? { registryEntity: { ...op.registryEntity, id: sharedEntityId, name: canonical.name || plan.asset_name } } : {}),
                    assetPlan: { ...plan, ...(sharedEntityId ? { entity_id: sharedEntityId } : {}), asset_name: canonical.name || plan.asset_name, canvas_scope: "shared" } }],
            });
        }
        // The backend checks this revision atomically with adoption, closing the
        // gap between the directory re-read and the actual write.
        return { ...op, ...(selectedSharedCandidate ? { sourceSelection: {
            identityRevision: canonical.identityRevision, sourceRevision: canonical.sourceRevision,
        } } : {}), assetPlan: { ...plan, canvas_scope: "episode", sharedSource: {
            dramaId, assetId: id, sourceProjectId: sharedId, sourceNodeId: canonical.sourceNodeId,
        } } };
    }

    /**
     * assets 段：文本 LLM 提取设定 → create_manual_director_asset 建档 → 逐资产真实出图并写回。
     *
     * 建档只让 director.assets[id] 停在 planned；这里为没有 storageKey 的资产走
     * POST /canvas/generation(mode:image) 生成真实参考图，再 POST bind-image 写回制作稿与实体节点。
     * 幂等（已有 storageKey 跳过），并发受限，单资产失败只记日志不阻断整集。
     *
     * jobId：本作业 id。assets 一次会派生多个子任务（设定提取文本 + 每张参考图生图）；
     * task_id 只有一列且 markRunning 是覆盖写，故 runtimeTaskId 语义是「最新一张子任务」，
     * 不是全部子任务列表（追不到全部），队列详情不得据此声称覆盖本作业所有生成。
     */
    private async runAssets(episodeId: string, dramaId: string, jobId?: string): Promise<Record<string, unknown>> {
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const episode = episodeRes?.episode as Record<string, any> | undefined;
        if (!episode) throw new Error("EPISODE_NOT_FOUND");
        const synopsis = String(episode.synopsis || "").trim();
        if (!synopsis) throw new Error("ASSETS_NO_SYNOPSIS: 分集还没有剧本，资产提取跳过");

        // 全自动资产阶段统一入口：幂等确保剧目共享资产画布并回填 shared_asset_canvas_id（方案A 初始化缺口）。
        // 仅补共享层初始化；共享 canonical 建档与各集 sharedSource 引用由既有 adopt/建档/隐式解析路径负责，
        // op 自带 sharedSource 时 manualCharacterSource 短路、不再误报跨集同名；不放松任何查重校验。
        await this.ensureSharedAssetCanvas(dramaId);

        // 已建好资产计划的分集（script 阶段建档 / 老剧目），直接以 asset_plan 为准生成参考图，
        // 保证「所有已规划资产都出图」且 id 稳定；只有完全没有资产计划时才走 LLM 提取兜底。
        // 老问题：每次重跑都重新 LLM 提取，列表不稳定 → 部分角色永远漏图、且算出的 id 与老卡漂移。
        let initialProduction = (await this.getProduction(episodeId)).production as any;
        if (initialProduction?.draft?.director?.source && (rowsOf(initialProduction.draft.director.source.asset_plan).length || rowsOf(initialProduction.draft.director.source.shots).length)) {
            const late = await this.extractLateAssets(episodeId, dramaId, jobId);
            if (late) initialProduction = (await this.getProduction(episodeId)).production as any;
        }
        const initialSource = initialProduction?.draft?.director?.source || {};
        const initialCoverage = assetCoverage(initialSource, initialProduction?.draft?.director?.shotInputs || {});
        const voiceOnlyAssetIds = new Set(initialCoverage.filter(d=>d.kind==="character" && d.assetId && !d.requiresImage && d.voiceShotIds.length
            && !initialCoverage.some(other=>other.assetId===d.assetId && other.requiresImage)).map(d=>d.assetId));
        const unresolved = initialCoverage.filter(d => d.requiresImage && d.shotIds.length && (d.status === "ambiguous" || d.status === "unresolved"));
        if (unresolved.length) throw new Error(`ASSET_COVERAGE_UNRESOLVED: ${unresolved.map(d => `${d.kind}:${d.name} (${d.status})`).join("、")}`);

        const initialPlan = [
            ...(Array.isArray(initialSource.asset_plan) ? initialSource.asset_plan : []),
            ...(Array.isArray(initialSource.asset_cards) ? initialSource.asset_cards : []),
        ] as Array<Record<string, any>>;
        type Extracted = { kind: string; name: string; appearance: string; voice?: string; aliases?: string[]; forcedId?: string; entityId?: string };
        let assets: Extracted[] = [];
        if (initialPlan.length) {
            const registry = [
                ...(Array.isArray(initialSource.character_registry) ? initialSource.character_registry : []),
                ...(Array.isArray(initialSource.scene_registry) ? initialSource.scene_registry : []),
            ] as Array<Record<string, any>>;
            const seen = new Set<string>();
            for (const row of initialPlan) {
                const kind = String(row?.kind || row?.asset_kind || "").trim();
                const name = String(row?.asset_name || row?.name || "").trim();
                const stableId = String(row.id || row.asset_id || "");
                if (!kind || !name || !stableId || seen.has(stableId)) continue;
                if (this.versionedReview() && voiceOnlyAssetIds.has(stableId)) continue;
                seen.add(stableId);
                const cardPrompt = String(row?.prompt || "").trim();
                const desc = String(row?.description || row?.purpose || "").trim();
                const reg = registry.find((r) => String(r?.id || "") === String(row?.entity_id || "") || String(r?.name || "") === name);
                let aliases: string[] = [];
                const aliasSource = reg?.aliases ?? reg?.alias ?? row?.aliases ?? row?.alias;
                if (Array.isArray(aliasSource)) aliases = aliasSource.map(a => String(a || "").trim()).filter(Boolean);
                else if (typeof aliasSource === "string") aliases = aliasSource.split(/[,，、]/).map(a => a.trim()).filter(Boolean);
                if (!aliases.length && reg?.identity) {
                    try {
                        const ident = typeof reg.identity === "string" ? JSON.parse(reg.identity) : reg.identity;
                        const list = ident?.aliasNames ?? ident?.aliases;
                        if (Array.isArray(list)) aliases = list.map(a => String(a || "").trim()).filter(Boolean);
                    } catch { /* identity 非 JSON 时忽略 */ }
                }
                assets.push({
                    kind, name,
                    appearance: cardPrompt || desc || String(reg?.appearance || reg?.description || `「${name}」的参考图，按设定生成。`),
                    ...(reg?.voice_description ? { voice: String(reg.voice_description) } : {}),
                    ...(kind === "character" && aliases.length ? { aliases } : {}),
                    forcedId: String(row?.id || row?.asset_id || ""),
                    ...(kind !== "prop" && String(row?.entity_id || "") ? { entityId: String(row.entity_id) } : {}),
                });
            }
        }
        if (!assets.length && rowsOf(initialSource.shots).length
            && !assetCoverage(initialSource, initialProduction?.draft?.director?.shotInputs || {}).some(d => d.requiresImage)) {
            return { total: 0, skipped: 0, reused: 0, created: 0, images: 0, imageFailed: 0 };
        }
        if (!assets.length) {
            const extracted = await this.sharedExtraction(dramaId, { chapterTitle: String(episode.title || ""), synopsis }, jobId);
            const ops = [];
            for (const asset of extracted.assets) {
                ops.push(await this.registerNewSharedAsset(dramaId, episodeId, this.sharedExtractionOp(dramaId, episodeId, asset, extracted.catalog)));
            }
            if (ops.length) {
                const written = await this.productionOps(episodeId, initialProduction.revision, ops);
                if (!rowsOf(written.production?.draft?.director?.source?.asset_plan).length)
                    throw new Error("ASSET_COVERAGE_INCOMPLETE: 共享登记写入后仍无资产计划");
                return this.runAssets(episodeId, dramaId, jobId);
            }
        }
        if (!assets.length) {
            if (this.versionedReview() && !assetCoverage(initialSource, initialProduction?.draft?.director?.shotInputs || {}).some(d => d.requiresImage))
                return { created: 0, generated: 0, reused: 0, skipped: 0, total: 0 };
            throw new Error("ASSETS_EMPTY: 没有可建档的设定");
        }

        // D5 对齐影策 cast_image：为每个设定建一条逐图作业记录（队列能看到每张参考图的进度）。
        // 实际出图仍由本集级 assets 作业统一执行（复用复杂的 ID/建卡/复用逻辑），逐图行只记录状态与产物。
        const episodeNo = Number((episode as Record<string, any> | undefined)?.episodeNumber || 0);
        const castJobIds = new Map<number, string>();
        assets.forEach((asset, index) => {
            const stableKey = asset.forcedId || `${asset.kind}:${asset.name}`;
            const legacyKey = `${dramaId}:${episodeId}:cast_image:${index}`;
            const legacy = this.store.job(legacyKey);
            const legacyPayload = legacy && this.store.jobPayload(legacy);
            const key = legacyPayload?.assetKind === asset.kind && legacyPayload.assetName === asset.name
                ? legacyKey : `${dramaId}:${episodeId}:cast_image:${createHash("sha256").update(stableKey).digest("hex").slice(0, 24)}`;
            castJobIds.set(index, key);
            if (!this.store.job(key)) {
                this.store.enqueue({ id: key, dramaId, episodeId, kind: "cast_image", stage: "cast_image", priority: 0, dedupeKey: key,
                    label: `第${episodeNo || "?"}集 · ${asset.kind === "character" ? "角色" : asset.kind === "scene" ? "场景" : "道具"}参考图 · ${asset.name}`,
                    payload: { episodeId, episodeNumber: episodeNo, assetIndex: index, assetKind: asset.kind, assetName: asset.name } });
            }
        });

        const canvasId = String((episodeRes?.canvas as Record<string, any> | null | undefined)?.id || "");
        // 资产类规则同时约束参考图提示词；这段只作用于生图，不影响提示词链路。
        const assetImageRules = await learnedRulesCompact(["asset"], 1000);
        type PendingImage = { assetId: string; kind: string; name: string; entityId: string; prompt: string; assetIndex?: number;
            /** 已接共享来源：必须在共享画布 canonical 节点生成，不能写分集引用节点。 */
            shared?: boolean; sharedSource?: {dramaId: string; assetId: string; sourceProjectId: string; sourceNodeId: string} };
        const pending: PendingImage[] = [];
        // 幂等判据的第二真值源：画布实体节点上的参考图（characterImages / sceneImage / propImage）。
        // 只认制作稿 director.assets[id].storageKey 会在 compile/apply 重建 assets 清空后把 8 张现成图当成「没生成」，
        // 每轮重出一次，既烧算力又容易被 provider 偶发失败拖到重试上限。
        const skipNodes = canvasId
            ? ((await this.getCanvasProject(canvasId))?.nodes as Array<Record<string, any>> | undefined) || []
            : [];
        let skipped = 0;
        let reused = 0;
        let created = 0;
        // 共享画布已有定妆/场景/道具图时直接复用，不给全集重复下单生图。

        for (const [assetIndex, asset] of assets.entries()) {
            // 每条重取 revision（乐观锁）；同名同类型跳过（只填空不覆盖）。
            const production = (await this.getProduction(episodeId)).production as any;
            const source = production?.draft?.director?.source || {};
            const director = production?.draft?.director || {};
            const planRows = [...(Array.isArray(source.asset_plan) ? source.asset_plan : []), ...(Array.isArray(source.asset_cards) ? source.asset_cards : [])];
            // 老剧目的 asset_plan.id 早期是随机 hash，不是 asset-{kind}-{hash(name)} 规则；
            // 若只按新规则算 id，会给同一设定建新卡、图写到新 id，前端按老 asset_plan.id 查不到 → 显示「未生成」。
            // 已知资产优先精确 ID；不得按子串猜测身份。
            const kindOfRow = (row: any) => String(row?.kind || row?.asset_kind || "").trim();
            const nameOfRow = (row: any) => String(row?.asset_name || row?.name || "").trim();
            const exactRow = planRows.find((row: any) => kindOfRow(row) === asset.kind && nameOfRow(row) === asset.name) as Record<string, any> | undefined;
            const matchingPlans = rowsOf(source.asset_plan).filter(row => kindOfRow(row) === asset.kind && nameOfRow(row) === asset.name);
            if (!asset.forcedId && matchingPlans.length > 1) throw new Error(`ASSET_COVERAGE_AMBIGUOUS: ${asset.kind}:${asset.name}`);
            const reuseRow = asset.forcedId ? planRows.find(row => String(row.id || row.asset_id || "") === asset.forcedId) : exactRow;
            // forcedId：资产来自现有 asset_plan 时直接用它的 id（最稳，零漂移）；LLM 兜底提取时按名字复用/新算。
            const id = String(asset.forcedId || "")
                || (reuseRow
                    ? String(reuseRow.id || reuseRow.asset_id || `asset-${asset.kind}-${this.shortHash(`${asset.kind}:${asset.name}`)}`)
                    : `asset-${asset.kind}-${createHash("sha256").update(JSON.stringify([dramaId, episodeId, asset.kind, asset.name])).digest("hex").slice(0, 24)}`);
            let existingRow = (planRows.find((row: any) => String(row?.id || row?.asset_id || "") === id) || reuseRow) as Record<string, any> | undefined;
            const entityId = asset.kind === "prop" ? id : textOf(asset.entityId) || `entity-${asset.kind}-${this.shortHash(asset.name)}`;

            if (!existingRow) {
                const op: Record<string, unknown> = {
                    type: "create_manual_director_asset",
                    assetPlan: {
                        id,
                        kind: asset.kind,
                        asset_name: asset.name,
                        ...(asset.kind !== "prop" ? { entity_id: entityId } : {}),
                        version: "v1",
                        description: asset.appearance,
                        purpose: asset.appearance,
                        depends_on: [],
                        status: "planned",
                        // aliases 只用于 buildCastIndex 的说话人归一，不属于 assetPlan 契约；
                        // production/ops 的 create_manual_director_asset schema 不收该字段，带上会 400 unrecognized_keys。
                    },
                    assetCard: {
                        id,
                        asset_id: id,
                        asset_kind: asset.kind,
                        target_skill: "im2-clean-image",
                        source_repository: "im2-image-skills",
                        asset_version: "v1",
                        prompt: asset.appearance,
                        references: [],
                        reference_policy: "none",
                    },
                };
                if (asset.kind !== "prop" && entityId) {
                    op.registryKind = asset.kind;
                    op.registryEntity = { id: entityId, name: asset.name, description: asset.appearance, appearance: asset.appearance,
                        ...(asset.voice ? { voice_description: asset.voice } : {}),
                        ...(asset.aliases?.length ? { identity: { aliasNames: asset.aliases, aliases: asset.aliases } } : {}) };
                }
                if (asset.kind !== "prop" && rowsOf(source[asset.kind === "scene" ? "scene_registry" : "character_registry"]).some(row => String(row.id) === entityId))
                    op.attachExistingEntity = true;
                const sharedOp = await this.registerNewSharedAsset(dramaId, episodeId, op);
                await this.productionOps(episodeId, production.revision, [sharedOp]);
                existingRow = sharedOp.assetPlan;
                created += 1;
            }

            // 参考图提示词由「内置方案模板」真实拼装（对齐影策 buildDramaCastImagePrompt）：
            // 角色默认定妆照、场景空镜、道具设定图；资产卡上若存了 view_layout（用户选的方案）则用它。
            // 用户手写的卡 prompt 作为补充描述并入，不会被模板吞掉。
            // 幂等：制作稿已写回 storageKey，或画布实体节点上已有参考图（compile/apply 会把 draft.assets 清空，
            // 只看 draft 会把现成图当成没生成）。两种真值任一存在就跳过重出，计入 skipped 而不是失败。
            const skipEntity = findPipelineAssetEntityNode(skipNodes, { kind: asset.kind, name: asset.name, entityId });
            const sharedRef = existingRow?.sharedSource;
            const skipEntityNode = !sharedRef && skipEntity ? skipNodes.find(node => String(node.id || "") === skipEntity.id) : null;
            if (sharedRef && sharedRef.dramaId !== dramaId) throw new Error(`SHARED_SOURCE_MISSING: ${id} 共享来源不属于本剧`);
            if (!this.versionedReview() && !sharedRef && assetHasReference({ draftStorageKey: sharedRef ? "" : String((director.assets as Record<string, any> | undefined)?.[id]?.storageKey || ""), node: skipEntityNode })) {
                if (existingRow?.sharedSource) reused += 1; else skipped += 1;
                const castJobId = castJobIds.get(assetIndex);
                if (castJobId) this.store.setSegmentJobState(castJobId, "succeeded", null, null, new Date().toISOString());
                continue;
            }
            // Shared references are write-through only after the exact identity has been adopted.
            // A display-name match alone must never copy another character/scene/prop image.
            const rawPrompt = String(existingRow?.prompt || "").trim();
            // view_layout 写回在 asset_cards，asset_plan 里可能残留旧值；优先从 asset_cards 读，避免读到旧快照。
            const cardRow = (Array.isArray(source.asset_cards) ? source.asset_cards : []).find((r: any) => String(r?.id || r?.asset_id || "") === id) as Record<string, any> | undefined;
            const schemeRaw = String(cardRow?.view_layout || (existingRow as Record<string, any> | undefined)?.view_layout || "").trim();
            const kindStr = String(asset.kind || "character");
            const scheme: AssetSchemeId = (schemeRaw as AssetSchemeId)
                && schemeAppliesTo(schemeRaw as AssetSchemeId, kindStr as "character" | "scene" | "prop")
                ? schemeRaw as AssetSchemeId
                : defaultSchemeFor(kindStr as "character" | "scene" | "prop");
            const body = (rawPrompt && rawPrompt !== asset.appearance) ? `${asset.appearance}。补充要求：${rawPrompt}` : asset.appearance;
            // 剧目模板优先（影策「角色/场景/默认提示词」）；模板为空时 renderAssetPromptWithTemplate 内部回退 buildSchemePrompt。
            const assetTemplates = this.optionsOf(dramaId).assetPromptTemplates;
            const rendered = renderAssetPromptWithTemplate(kindStr as "character" | "scene" | "prop", String(asset.name || ""), body, scheme, assetTemplates, {
                项目画风: String(source.style_prompt || source.stylePrompt || "").trim(),
                资产名称: String(asset.name || ""),
                资产设定: body,
                画面规则: assetImageRules,
                方案名称: ASSET_SCHEMES.find((s) => s.id === scheme)?.name || scheme,
                方案要求: ASSET_SCHEMES.find((s) => s.id === scheme)?.frameHint || "",
            });
            if (rendered.unknownVars.length) this.store.log(dramaId, `资产 ${id} 提示词模板含未知变量 ${rendered.unknownVars.map((v) => `{{${v}}}`).join("、")}，已原样保留`, "warn");
            // 规则已由模板的 {{画面规则}} 承载，不再在末尾追加「用户长期规则：」段。
            const prompt = rendered.prompt.trim();
            if (!prompt) { this.store.log(dramaId, `资产 ${id} 没有可用提示词，跳过参考图生成`, "warn"); continue; }
            this.store.log(dramaId, `资产 ${id} 参考图方案=${scheme}（横版16:9）· 提示词来源=${rendered.usedTemplate ? "剧目模板" : "内置方案模板"}`);
            pending.push({ assetId: id, kind: kindStr, name: String(asset.name || ""), entityId, prompt, assetIndex,
                ...(existingRow?.sharedSource ? { shared: true, sharedSource: existingRow.sharedSource } : {}) });
        }

        if (jobId) this.store.setJobRecovery(jobId,{sharedImageRecovery:pending.length > 0 && (this.versionedReview() || pending.every(item=>item.shared))});
        const assetOpts = this.optionsOf(dramaId);
        let generated = 0;
        let imageFailed = 0;
        let receiptPending = false;
        const waitingCastJobs = new Set<string>();
        let explicitReview = "";
        const failedImageNames: string[] = [];
        let pausedMidBatch = false;
        if (pending.length && canvasId) {
            // 建档会经 production edit 同步创建/更新 production-entity-* 节点，必须重新读画布节点。
            const project = await this.getCanvasProject(canvasId);
            const canvasNodes: Array<Record<string, any>> = Array.isArray(project?.nodes) ? project.nodes as Array<Record<string, any>> : [];
            const kindModel = assetOpts.imageModelsByKind || {};
            const defaultModel = String(this.resolveImageModel?.() || "").trim();
            const imageConcurrency = this.poolLimitOf(dramaId, "image");
            this.store.log(dramaId, `资产参考图开始生成：${pending.length} 张（默认模型 ${defaultModel || "未配置"}，并发 ${imageConcurrency}）`);
            let cursor = 0;
            const worker = async () => {
                while (cursor < pending.length) {
                    // 影策：暂停只挡新作业派发，已派发的出图作业把本批剩余图片跑完。
                    const item = pending[cursor++];
                    const castJobId = item.assetIndex !== undefined ? castJobIds.get(item.assetIndex) : undefined;
                    try {
                        // 跨分集/作业的全局图片引擎闸（单浏览器 muse2api）：真正提交并等待出图前取得槽位，
                        // 把多集 assets 各自 fan-out 的并发出图压到全局 1-2，避免慢上游 + 超时重试风暴。
                        const releaseImageSlot = await globalImageGate.acquire();
                        try {
                            if (castJobId) this.store.setSegmentJobState(castJobId, "running", null, null, new Date().toISOString());
                            const key = await this.generateAssetReference(episodeId, canvasId, canvasNodes, item,
                                String(kindModel[item.kind as "character" | "scene" | "prop"] || "").trim() || defaultModel,
                                assetOpts.imageResolution, dramaId, jobId, wasReused => { if(wasReused)reused++;else generated++; });
                            if (!item.shared && !this.versionedReview()) generated += 1;
                            this.store.log(dramaId, `资产 ${item.assetId} 参考图已写回：${key}`);
                            if (castJobId) this.store.setSegmentJobState(castJobId, "succeeded", null, null, new Date().toISOString());
                        } finally {
                            releaseImageSlot();
                        }
                    } catch (error) {
                        if (errText(error) === PAUSED_BY_USER) { pausedMidBatch = true; return; }
                        const awaiting = (item.shared || this.versionedReview()) && /(?:SHARED|LOCAL)_IMAGE_RECEIPT_PENDING|REGEN_IMAGE_TIMEOUT/.test(errText(error));
                        if (awaiting) {
                            receiptPending = true;
                            if(castJobId)waitingCastJobs.add(castJobId);
                        }
                        if (/(?:SHARED|LOCAL)_IMAGE_(?:MEDIA_UNVERIFIED|RECEIPT_UNVERIFIED|TERMINAL_FAILURE|INTENT_CONFLICT|TARGET_CONFLICT)/.test(errText(error))) explicitReview ||= errText(error);
                        imageFailed += 1;
                        failedImageNames.push(`${item.kind}:${item.name}`);
                        this.store.log(dramaId, `资产 ${item.assetId} 参考图生成失败：${errText(error)}`, "warn");
                        if (castJobId) {
                            const taskId = error instanceof PipelineResponseError && typeof error.body?.taskId === "string" ? error.body.taskId : null;
                            this.store.setSegmentJobState(castJobId, awaiting ? "queued" : "failed", errText(error), taskId, new Date().toISOString());
                        }
                    }
                }
            };
            await Promise.all(Array.from({ length: Math.min(imageConcurrency, pending.length) }, worker));
        } else if (pending.length && !canvasId) {
            this.store.log(dramaId, "分集还没有画布，跳过资产参考图生成", "warn");
            imageFailed += pending.length;
            for (const item of pending) failedImageNames.push(`${item.kind}:${item.name}`);
        }
        // 收口本轮 cast 展示行：仍处于 queued/running 的就是本轮没被生成/跳过/复用触达的行
        // （空提示词、无画布、暂停中断、索引位移）。一律写 failed 终态并计入失败数，
        // 避免父作业 succeeded 后遗留行永久 queued；后续重试走父作业重排统一回写。
        {
            const sweepAt = new Date().toISOString();
            for (const [index, castJobId] of castJobIds) {
                const row = this.store.job(castJobId);
                if (!row || waitingCastJobs.has(castJobId) || !["queued", "running"].includes(String(row.status))) continue;
                const reason = pausedMidBatch ? `ASSET_IMAGE_PAUSED: ${row.label || castJobId} 因暂停未生成`
                    : !canvasId ? `ASSET_IMAGE_NO_CANVAS: ${row.label || castJobId} 分集还没有画布，未生成参考图`
                    : `ASSET_IMAGE_NOT_GENERATED: ${row.label || castJobId} 本轮未生成（提示词为空或未进入生成队列）`;
                this.store.setSegmentJobState(castJobId, "failed", reason, null, sweepAt);
                imageFailed += 1;
                const payload = this.store.jobPayload(row);
                failedImageNames.push(`${String(payload.assetKind || "?")}:${String(payload.assetName || row.label || castJobId)}`);
            }
        }
        this.store.log(dramaId, `assets 段完成：建档 ${created} 项，跳过 ${skipped} 项（已有参考图），复用共享资产 ${reused} 项，参考图 ${generated} 张成功 / ${imageFailed} 张失败`);
        // assets 真图已写回 draft/assets 与实体节点；新版制作台不走编译门禁，只需再投影一次
        // 让画布 Clip 拿到最新参考图，旧 compile/apply 会在这里把缺图资产变成整集硬失败。
        const finalProduction = (await this.getProduction(episodeId)).production as any;
        const finalDirector = finalProduction?.draft?.director;
        const missingCoverage = assetCoverage(finalDirector?.source || {}, finalDirector?.shotInputs || {})
            .filter(d => d.requiresImage && d.shotIds.length > 0 && d.status !== "registered");
        if (missingCoverage.length) throw new Error(`ASSET_COVERAGE_UNRESOLVED: ${missingCoverage.map(d => `${d.kind}:${d.name} (${d.status})`).join("、")}`);
        if (episode.canvasId) await this.promoteAssetsStage(episodeId, jobId);
        // 部分参考图失败时父作业不得假成功：抛错走通用失败臂自动退避重试，
        // 下游 prompts 继续被 assets 未 succeeded 挡住，不再带着缺图静默往下跑。
        // 已成功的图在重跑时经 assetHasReference 跳过，不重复出图、不重复计费。
        if (imageFailed > 0) {
            if (explicitReview) throw new Error("SHARED_IMAGE_REVIEW_REQUIRED: "+explicitReview);
            if (receiptPending) throw new Error("SHARED_IMAGE_RECEIPT_PENDING: 共享图原任务等待核验，未重复提交");
            throw new Error(`ASSET_IMAGES_PARTIAL_FAILED: ${imageFailed} 张参考图失败 [${failedImageNames.join("、")}]`);
        }
        // 幂等成功：本轮没有需要新生成的资产（全部已有参考图）时，这是正常完成而不是失败——
        // 重试不会让已有图变好，只会重复计费；返回 skipped 让调用方/界面看到「无事可做」。
        return { total: assets.length, skipped, reused, created, images: generated, imageFailed };
    }

    /** 单资产真实出图 + 写回：定位实体节点 → 生图 → 轮询 → bind-image（真实 storageKey）。
     *  jobId：拿到 taskId 后写回该作业的 task_id（最新一张覆盖前一张，见 runAssets 注释）。 */
    private async generateAssetReference(episodeId: string, canvasId: string, canvasNodes: Array<Record<string, any>>,
        item: { assetId: string; kind: string; name: string; entityId: string; prompt: string; shared?: boolean; sharedSource?: {dramaId: string; assetId: string; sourceProjectId: string; sourceNodeId: string} }, model: string,
        imageResolution?: "1k" | "2k" | "4k", dramaId?: string, jobId?: string, onSharedResult?: (reused:boolean)=>void): Promise<string> {
        if (!model && !item.shared && !this.versionedReview()) throw new Error("ASSET_IMAGE_MODEL_MISSING: 请在设置里选择图片模型（ai.config.imageModel）");
        // 已接共享来源：走剧目资产重做接口（后端会落在共享画布 canonical 节点并 adopt 回源），
        // 不在分集引用节点上出图——那样会造出与共享源冲突的第二份真值。
        if (item.shared && dramaId) {
            const source = item.sharedSource;
            if (!source || source.dramaId !== dramaId) throw new Error("SHARED_SOURCE_UNVERIFIED: 共享生成缺少完整来源");
            const key = JSON.stringify([source.dramaId, source.assetId, source.sourceProjectId, source.sourceNodeId]);
            const joined = sharedImageClaims.has(key);
            const result = await shareAssetImageInFlight(key, async () => {
                const size = { "1k": "1536x864", "2k":"2048x1152", "4k":"3840x2160" }[imageResolution || "1k"];
                const regenerated = await this.request("POST",
                    `/drama/${encodeURIComponent(dramaId)}/assets/${encodeURIComponent(item.assetId)}/regenerate-reference`,
                    { episodeId, ...(model ? {model} : {}), size, ensureOnly: true, restyleSegments: false }) as Record<string, any> | undefined;
                const sharedKey = String(regenerated?.storageKey || "");
                if (!sharedKey) throw new Error("ASSET_IMAGE_NO_MEDIA: 共享资产生成没有返回 storageKey");
                if (jobId && regenerated?.taskId && !regenerated?.reused) this.store.markRunning(jobId, String(regenerated.taskId));
                onSharedResult?.(Boolean(regenerated?.reused));
                return sharedKey;
            });
            if(joined)onSharedResult?.(true);
            return result;
        }
        const entity = findPipelineAssetEntityNode(canvasNodes, { kind: item.kind, name: item.name, entityId: item.entityId });
        if (!entity) throw new Error(`ASSET_IMAGE_ENTITY_MISSING: 找不到 ${item.kind}「${item.name}」的 production-entity 节点`);
        // 影策资产参考图统一横版 16:9（panels.tsx ASSET_IMAGE_RATIO），角色内置参考图方案也均为 16:9。
        // 显式传 size 覆盖实体节点上残留的 9:16 默认，避免场景/道具出成竖版。
        const ASSET_SIZE_PX: Record<"1k" | "2k" | "4k", string> = { "1k": "1536x864", "2k": "2048x1152", "4k": "3840x2160" };
        const size = ASSET_SIZE_PX[imageResolution || "1k"];
        if(this.versionedReview() && dramaId){
            const result=await this.request("POST",`/drama/${encodeURIComponent(dramaId)}/assets/${encodeURIComponent(item.assetId)}/regenerate-reference`,{
                episodeId,ensureLocalOnly:true,restyleSegments:false,prompt:item.prompt,...(model?{model}:{}),size,
            });
            if(!result?.storageKey)throw new Error("LOCAL_IMAGE_MEDIA_UNVERIFIED: 本地图无归档回执");
            if(jobId&&result.taskId&&!result.reused)this.store.markRunning(jobId,result.taskId);
            if(result.taskId)await this.recordTakeVersion(episodeId,item.assetId,"cast",result.storageKey,result.taskId);
            onSharedResult?.(Boolean(result.reused));
            return result.storageKey;
        }
        const started = await this.request("POST", "/canvas/generation", {
            mode: "image",
            projectId: canvasId,
            nodeId: entity.id,
            model,
            prompt: item.prompt,
            count: 1,
            size,
            ...(imageResolution ? { imageResolution } : {}),
        });
        const taskId = String(started?.taskId || "");
        if (!taskId) throw new Error("ASSET_IMAGE_NO_TASK: 生图任务没有返回 taskId");
        // 写回作业 task_id：markRunning 只在 status='running' 时更新，暂停/重排后的旧任务号不会被复活。
        if (jobId) this.store.markRunning(jobId, taskId);
        await this.assertNotPaused(dramaId || "", taskId);
        const task = await this.waitTask(taskId, false, dramaId);
        if (dramaId) this.chargeGeneration(dramaId, "image", task);
        const storageKey = generatedMediaStorageKey(task);
        if (!storageKey) throw new Error(`ASSET_IMAGE_NO_MEDIA: 任务 ${taskId} 没有产出 storageKey`);
        await this.request("POST", "/drama/pipeline/assets/bind-image", {
            episodeId, assetId: item.assetId, nodeId: entity.id, storageKey, taskId,
        });
        // cast take：参考图每次真出图都落版本，owner 用稳定 assetId（与实体节点身份一致）。
        await this.recordTakeVersion(episodeId, String(item.assetId || item.entityId || entity.id), "cast", storageKey, taskId);
        return storageKey;
    }

    /** prompts 段：逐段文本 LLM 写提示词 → update_h3_segment 写画布 clip.prompt。
     *  jobId：本作业 id，透传给逐段的生成/精简文本任务写回 task_id。多段会覆盖写，
     *  runtimeTaskId 指向「最近一段的子任务」，不是全部段（见 generateText 注释）。 */
    private async runPrompts(episodeId: string, dramaId: string, options: RunPromptsOptions = {}, jobId?: string, recovering?: JobRow, claim?: JobRow): Promise<Record<string, unknown>> {
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const episode = (episodeRes?.episode || null) as Record<string, any> | null;
        const canvas = (episodeRes?.canvas || null) as Record<string, any> | null;
        if (!canvas?.id) throw new Error("EPISODE_CANVAS_MISSING: 分集还没有画布");
        const production = (await this.getProduction(episodeId)).production as any;
        const director = (production?.draft?.director || {}) as Record<string, any>;
        const source = production?.draft?.director?.source || {};
        const fps = this.fpsOf(source);
        const shots: Array<Record<string, any>> = Array.isArray(source.shots) ? source.shots : [];
        const segments: Array<Record<string, any>> = Array.isArray(source.segments) ? source.segments : [];
        const scopedSegment = options.onlySegmentId;
        if (scopedSegment && ((episode?.id && episode.id !== episodeId) || (episode?.dramaId && episode.dramaId !== dramaId)
            || segments.filter(segment => String(segment?.id || "") === scopedSegment).length !== 1)) {
            throw new Error(`SEGMENT_PROMPT_TARGET_MISMATCH: 当前制作稿找不到唯一的段 ${scopedSegment}，未提交写作`);
        }
        const canvasNodes: Array<Record<string, any>> = Array.isArray(canvas.nodes) ? canvas.nodes : [];
        let scopedWriterFingerprint: string | undefined;
        if (scopedSegment) {
            const target = this.findCanvasSegment(canvasNodes, scopedSegment);
            if(target?.archived)throw Error("段已归档，请先取消归档："+scopedSegment);
            if (!target) throw new Error(`SEGMENT_PROMPT_TARGET_MISMATCH: 段 ${scopedSegment} 缺少唯一的画布 Clip，未提交写作`);
            // Preserve the source and Clip identity used by this paid request.
            // Legacy jobs without a fingerprint still have to prove the exact target.
            const legacyFingerprint = createHash("sha256").update(JSON.stringify([director.sourceHash || source, target.nodeId, target.segmentId])).digest("hex");
            if (this.versionedReview()) {
                const current = this.segmentQueueReader?.readPromptInputs?.(episodeId).get(scopedSegment);
                if (!current?.contentFingerprint || current.clipId !== target.segmentId || current.nodeId !== target.nodeId) {
                    throw new Error(`SEGMENT_PROMPT_TARGET_MISMATCH: 段 ${scopedSegment} 缺少可核对的写作内容凭证`);
                }
                scopedWriterFingerprint = current.contentFingerprint;
            }
            const fingerprint = scopedWriterFingerprint ? "v2:" + scopedWriterFingerprint : legacyFingerprint;
            if (recovering) {
                const prior = this.store.jobPayload(recovering).promptWriterFingerprint;
                const expected = typeof prior === "string" && prior.startsWith("v2:") ? fingerprint : legacyFingerprint;
                if ((this.versionedReview() && !prior) || (prior && prior !== expected)) throw new Error(`SEGMENT_PROMPT_TARGET_MISMATCH: 段 ${scopedSegment} 的付费文本对应旧制作稿或 Clip，未覆盖画布`);
            } else if (claim) {
                const active = this.assertPromptClaim(claim, scopedSegment);
                if (!this.store.commitCurrentJob(active, () => {
                    this.store.setJobRecovery(active.id, { promptWriterFingerprint: fingerprint });
                    return true;
                })) throw new StaleClaimError("PROMPT_WRITE_SUPERSEDED: 写作作业已变更");
            }
        }
        // 段参考绑定优先取共享画布资产节点真图（权威源），避免分集缓存漂移导致绑错图/空图。
        const sharedStorage = await this.sharedAssetStorageMap(dramaId, episodeId, source);
        // 分集实体节点同样带真图：compile/apply 会清空 director.assets，prompts 必须回退到节点上的图，
        // 否则派生出的 referenceBindings 全空，段卡就没图（影策在提交时现场从资产实体取图，语义一致）。
        for (const [assetId, key] of this.episodeAssetStorageMap(canvas, source)) if (!sharedStorage.has(assetId)) sharedStorage.set(assetId, key);
        let utterances: Array<Record<string, any>> = Array.isArray(source.utterances) ? source.utterances : [];
        const only = options.onlyIndexes?.length ? new Set(options.onlyIndexes) : null;
        const pendingSegments = segments.filter((segment, index) => {
            if (only && !only.has(index) || scopedSegment && String(segment.id) !== scopedSegment) return false;
            const target = this.findCanvasSegment(canvasNodes, String(segment.id));
            return Boolean(target && !target.archived && (options.forceRewrite || !isH3Prompt(target.prompt)));
        });
        if (!segments.length) throw new Error("PROMPTS_NO_SEGMENTS: 制作稿还没有可写提示词的段");
        const promptOpts = this.optionsOf(dramaId);
        const referenceEvidenceByModel = new Map<string, Promise<ReferenceBudgetEvidence>>();
        const effectiveWriterVideoParams = (id: string) => {
            const target = this.findCanvasSegment(canvasNodes,id);
            const owner = target && canvasNodes.find(node=>String(node.id)===target.nodeId);
            const clip = owner?.metadata?.segments?.find((row:Record<string,unknown>)=>String(row.id)===target?.segmentId);
            const defaults = this.settingsStore ? h3Defaults(this.settingsStore) : {};
            // Match actual scheduler policy: a manually selected Clip model wins; otherwise drama defaults apply.
            const wanted = String(promptOpts.videoModel || "").trim();
            const saved = pinnedClipVideoModel(clip,owner?.metadata);
            const override = wanted && !keepsPinnedVideoModel(saved,wanted)
                ? {selectedVideoModel:wanted,selectedVideoModelEnabled:true,...(promptOpts.referenceLimit!==undefined?{referenceLimit:promptOpts.referenceLimit}:{})}
                : !wanted && promptOpts.referenceLimit!==undefined ? {referenceLimit:promptOpts.referenceLimit} : {};
            const params = effectiveH3Runtime(clip || {},override,owner?.metadata || {},defaults,true).params;
            return params;
        };
        const referenceLimitFor = async (id: string, images: number, tail: boolean) => {
            const params = effectiveWriterVideoParams(id);
            const model = String(params.selectedVideoModel || "");
            let evidence:ReferenceBudgetEvidence|undefined;
            // Images alone prove the fixed multi scenario only at >=2. The
            // dynamic union, however, bounds every scenario without selecting one.
            if (this.versionedReview() && this.settingsStore) {
                if (!referenceEvidenceByModel.has(model)) referenceEvidenceByModel.set(model,lookupReferenceBudget(this.settingsStore.get("ai.config"),model));
                const candidate = await referenceEvidenceByModel.get(model);
                if (images + Number(tail) >= 2 || candidate?.dynamicCandidateCount) evidence = candidate;
            }
            if (tail && evidence?.status === "verified" && evidence.limit === 0) {
                throw new Error("REFERENCE_BINDINGS_OVER_LIMIT: 当前模型所有可核实候选的图片槽上界为 0，无法保留接续尾帧，未提交提示词撰写");
            }
            return ordinaryReferenceBudget(evidence,params.referenceLimit,tail);
        };
        // The budget and missing-media invariant is checked before even dialogue
        // inference can spend tokens. Complete derivation is filtered through the
        // exact authored override policy, so deliberate exclusions remain respected.
        for (const pending of pendingSegments) {
            const id = String(pending.id);
            const complete = deriveSegmentReferenceBindings(source, director, id, listOf(pending.shot_ids), shots, sharedStorage, true);
            const effective = applySegmentReferenceOverrides({
                referenceBindings: complete.bindings.map(binding => ({ ...binding })), referenceOrder: complete.referenceOrder,
            }, source.segments, id).referenceBindings as Record<string, any>[];
            const images = effective.filter(binding => binding.enabled !== false && inferReferenceMediaType(binding) === "image");
            const absent = images.filter(binding => !String(binding.storageKey || "").trim());
            const ordinal = segments.indexOf(pending) + 1;
            if (absent.length) throw new Error(`REFERENCE_BINDINGS_MISSING: 第 ${ordinal} 段缺少 ${absent.map(binding => binding.name || binding.assetId).join("、")} 参考图，未提交提示词撰写`);
            const previousBoundary = rowsOf(director.boundaries).find(boundary => boundary.to === id);
            const imageLimit = await referenceLimitFor(id,images.length,previousBoundary?.tailFrame === true);
            if (images.length > imageLimit) throw new Error(`REFERENCE_BINDINGS_OVER_LIMIT: 第 ${ordinal} 段需要 ${images.length} 张参考图（可用 ${imageLimit} 张），全部保留；请调整 Clip 边界或显式选择引用，未提交提示词撰写`);
        }


        const projectRules = (await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}`).catch(()=>undefined))?.drama?.productionPlan?.directingRules;
        const promptRules = resolveDirectingRules(projectRules, production?.draft?.settings?.directingRules, promptOpts.storyboardRules).rules;
        // 分镜规则 → 段提示词的 style 软约束（与前端手动撰写同源，全自动流水线现在也读设置）。
        const ruleStyle: string[] = [];
        if (promptRules.dialogueDensity && promptRules.dialogueDensity !== "standard") {
            ruleStyle.push(`对白${{ dense: "密集", sparse: "克制", custom: "按需" }[promptRules.dialogueDensity] || promptRules.dialogueDensity}`);
        }
        if (promptRules.transitionMode && promptRules.transitionMode !== "smart") {
            ruleStyle.push(`转场${{ hard: "硬切(cut)", fade: "黑场淡入淡出(fadeblack)", flash: "闪白(fadewhite)" }[promptRules.transitionMode] || promptRules.transitionMode}${promptRules.transitionMs ? `约${promptRules.transitionMs}ms` : ""}`);
        } else if (promptRules.transitionMode === "smart") {
            ruleStyle.push("转场智能(auto)，按场景切换自行选择");
        }
        if (promptRules.pacing && promptRules.pacing !== "standard") ruleStyle.push(`节奏${promptRules.pacing}`);
        if(promptRules.directorNotes)ruleStyle.push(promptRules.directorNotes);

        // 影策 PromptRules：表演强度/运镜动感 1-10 档 → 5 档硬文本（与手动路径同源）。
        // performanceIntensity 是前端设置项原名，作为兼容别名；两者都不配时按 5（自然档）注入。
        const perfValue = promptRules.performanceIntensity ?? promptOpts.performance ?? promptOpts.performanceIntensity;
        const perfStyle = performanceStyleText(perfValue);
        const cameraMotion = cameraMotionStyleText(promptRules.cameraDynamics ?? promptOpts.cameraDynamics);
        // 表演档位与分镜规则软约束合并成 style，二者不互相覆盖。
        const styleParts = [perfStyle, ...ruleStyle];
        const sceneNodes = canvasNodes.filter(node => node.type === "scene");
        // 写作技能（提示词撰写）真值：优先前端预解析 content，否则按 name 读 SKILL.md；循环外解析一次。
        // The bundled default is the old single-shot format, not the current Clip writer.
        // Explicit custom skills still contribute creative methodology.
        const promptSkill = promptOpts.textSkills?.prompt?.name
            ? await this.resolveSlotSkill(promptOpts.textSkills.prompt, "prompt", dramaId) : {};
        // 旧 /api/skill-market/director-prompt-methods（读取已删除的 acheng-director 包）已下线；
        // 导演方法统一由分镜槽 director-assistant 技能正文与 segment-writer 内置规则承载。
        // 提示词类、连续性类、视频生成类长期规则进提示词撰写；分镜/资产规则不进这里。
        const writerRules = await learnedRulesCompact(["prompt", "continuity", "video"], 1800);
        const writerRuleNote = writerRules ? `【用户长期规则·提示词与视频生成】${writerRules}。` : "";

        const shotById = new Map(shots.map(shot => [String(shot.id), shot]));
        // 台词真值优先取拆镜逐字对白 shot.dialogues（原文字面，不改写）。
        // 新制作台拆镜只写 shot.dialogues、不写 source.utterances，重拆时还会清空 utterances；
        // 若这里直接走 LLM 按画面重编，会用编造台词覆盖原文逐字对白 → 用户投诉「台词乱念」。
        // 只有 shots 完全没有 dialogues（老剧目/真源无对白）时才让 LLM 派生，且仅内存、不写回制作稿。
        // 回收只补写原任务文本，不需要另一次台词推导请求。
        if (!utterances.length && !recovering) {
            const ownCount = shots.reduce((n, shot) => n + rowsOf(shot.dialogues).filter(d => textOf(d.text)).length, 0);
            if (ownCount) {
                this.store.log(dramaId, `台词取自拆镜逐字对白 ${ownCount} 句（shot.dialogues）`);
            } else if (pendingSegments.length && (!this.versionedReview() || source?.prompt_assembly?.version !== 2)) {
                utterances = await this.deriveUtterancesForPrompts({ segments: pendingSegments, shotById, source, promptOpts, dramaId, jobId });
            }
        }
        let written = 0;
        let skipped = 0;

        for (let index = 0; index < segments.length; index += 1) {
            if (only && !only.has(index)) continue;
            const segment = segments[index];
            const segmentId = String(segment.id || "");
            if (scopedSegment && scopedSegment !== segmentId) continue;
            const target = this.findCanvasSegment(canvasNodes, segmentId);
            if (!target) {
                if (scopedSegment) throw new Error(`SEGMENT_PROMPT_TARGET_MISMATCH: 段 ${segmentId} 缺少唯一的画布 Clip，未提交写作`);
                continue;
            }
            if (claim) this.assertPromptClaim(claim, segmentId);
            // 画布段已有 H3 六段式 prompt 就跳过，避免每段重复跑 LLM（26 段串行要十几分钟）。
            // 旧制作台遗留模板（第N段视频/【视觉与首帧】/9:16）虽非空，但不是 H3 格式，必须重写，
            // 否则会永久跳过、混进交付。forceRewrite 则忽略一切旧 prompt 全量重写。
            if (!options.forceRewrite && isH3Prompt(String(target.prompt || ""))) {
                // A legacy six-section prompt can still contradict today's cut. Never silently
                // mark it successful or overwrite an existing edit with a new paid request.
                const schedule = formalClipScheduleIssue(source, segmentId, target.prompt);
                if (schedule) throw Object.assign(new Error(schedule.message), schedule);
                skipped += 1;
                // 段已有可出片提示词：记为 succeeded（不重复跑 LLM，与集级 skipped 同口径）。
                this.upsertSegmentJob({ dramaId, episodeId, episodeNumber: Number(episode?.episodeNumber || 0), index, segmentId,
                    kind: "segment_prompt", status: "succeeded", runtimeTaskId: null });
                continue;
            }
            const shotIds: string[] = Array.isArray(segment.shot_ids) ? segment.shot_ids.map(String) : [];
            if (!shotIds.length || new Set(shotIds).size !== shotIds.length || shotIds.some(id => !shotById.has(id)))
                throw new Error(`CLIP_SHOT_SCHEDULE_MISMATCH: ${segmentId} 的分镜归属缺失或重复，未请求模型撰写`);
            const writerShotIds = shotIds;
            const orderedShots = writerShotIds.map(id => shotById.get(id)!);
            const dialoguePlan = projectWriterDialogue(source, orderedShots, fps, utterances);
            const writerShots: SegmentWriterShot[] = orderedShots.map((shot, i) => {
                return {
                    ...dialoguePlan[i],
                    // 画面描述为空（影策口径：画面写在 action）时用 action 兜底，写作模型始终能看到这一镜的画面。
                    visual: String(shot.visual || shot.action || "").trim(),
                    features: shot.features && typeof shot.features === "object" ? shot.features : undefined,
                    ...(shot.camera?.description ? { camera: String(shot.camera.description) } : {}),
                    // 分镜可拍性字段：不传下去的话，写作模型只能看到「画面」一句，
                    // 起幅构图/镜内运动/原文依据全丢——这正是分镜字段白生成的原因。
                    ...(String(shot.action || "").trim() ? { action: String(shot.action).trim() } : {}),
                    ...(String(shot.imagePrompt || "").trim() ? { imagePrompt: String(shot.imagePrompt).trim() } : {}),
                    ...(String(shot.videoPrompt || "").trim() ? { videoPrompt: String(shot.videoPrompt).trim() } : {}),
                    ...(String(shot.sourceQuote || "").trim() ? { sourceQuote: String(shot.sourceQuote).trim() } : {}),
                };
            });
            if (!writerShots.length) continue;
            for (const warning of writerDialogueWarnings(writerShots)) this.store.log(dramaId, `${segment.title || segmentId}: ${warning}`, "warn");

            // 段参考图绑定由拆镜结构化引用自动派生：场景→角色→道具，按 H3 9 张上限截断。
            // noRefs 真值改为派生结果本身，不再依赖画布上可能过期的旧勾选态。
            const derived = deriveSegmentReferenceBindings(source, director, segmentId, shotIds, shots, sharedStorage);
            let { bindings, referenceOrder, legend, referencesByShot } = derived;
            // // 老手工绑定段保护 v2
            // 回归保护：老手工绑定段（如蟒妻ep2）的 source.shots 没有结构化引用字段，派生必为空；
            // 此时不能把画布上已有的真绑定清空降级成 t2v，否则 forceRewrite 会毁掉已完成剧目。
            // 判定"老数据"：本段任一 shot 都没有 characters/structured 引用字段 且 shotInputs 无道具 → 无可派生信号，
            // 沿用画布段已有 referenceBindings（只保留有 storageKey 的）。
            const segShots = shots.filter(shot => (segment.shot_ids || []).map(String).includes(String(shot.id)));
            const hasStructuredRefs = segShots.some(shot =>
                (Array.isArray(shot.characters) && shot.characters.length > 0)
                || (Array.isArray(shot.subject_usages) && shot.subject_usages.length > 0)
                || (Array.isArray(director.shotInputs?.[String(shot.id)]?.assetIds) && director.shotInputs[String(shot.id)].assetIds.length > 0));
            // 重新分镜后 generation 标记存在：新段必须走新派生，绝不再沿用画布旧绑定（那是旧片的图）。
            const rewound = Boolean((director.workflow as Record<string, any> | undefined)?.pipelineRewind);
            if (!rewound && !bindings.length && !hasStructuredRefs && Array.isArray(target.referenceBindings) && target.referenceBindings.length) {
                const kept = target.referenceBindings.filter((b: any) => b && String(b.storageKey || "").trim());
                if (kept.length) {
                    bindings = kept as typeof bindings;
                    referenceOrder = kept.map((b: any) => String(b.id || "")).filter(Boolean);
                    // 用旧绑定重建 legend，让 writer 知道有 N 张图、按编号输出 <Picture N>，
                    // 否则 prompt 无 Picture 而 bindings 有 N 张 → prerun 判"绑定但提示词无 Picture"。
                    legend = kept.map((b: any, i: number) => {
                        const m = String(b.label || "").match(/Picture\s*(\d+)/i);
                        return { ordinal: m ? Number(m[1]) : i + 1, assetId: String(b.assetId || ""), name: String(b.name || b.assetId || `参考图${i + 1}`), kind: String(b.role || "image"), role: (b.role || "other") as typeof legend[number]["role"] };
                    });
                    referencesByShot = {};
                    this.store.log(dramaId, `${segment.title || index}: 源稿无结构化引用，保留画布已有 ${kept.length} 张参考图绑定（老手工绑定段保护）`, "info");
                }
            }
            // 单一数据源：派生后先过覆写投影，再喂 writer（legend/Picture 编号）与写回。
            // 画布删除的场景图、手动换图（additions）都在这里生效，而不是等 prepare 才纠正；
            // 否则 prompts 会按已删图重新编号提示词、再把已删图写回画布。
            const overrideHolder = applySegmentReferenceOverrides(
                { referenceBindings: bindings.map((binding: any) => ({ ...binding })), referenceOrder: [...referenceOrder] },
                source.segments, segmentId);
            if (Array.isArray(overrideHolder.referenceBindings)) {
                const keptBindings = overrideHolder.referenceBindings as Array<Record<string, any>>;
                const previous = new Map(bindings.map((binding: Record<string, any>, index: number) =>
                    [String(binding.id), { ordinal: index + 1, entry: legend[index] }] as const));
                const newOrdinal = new Map<number, number>();
                // Disabled slots stay editable on the Clip; Audio/Video have independent counters.
                // Only enabled images consume a Picture ordinal, exactly as in H3 submission.
                const pictures = keptBindings.filter(binding => binding.enabled !== false && inferReferenceMediaType(binding) === "image");
                legend = pictures.map((binding, index) => {
                    const ordinal = index + 1;
                    const prior = previous.get(String(binding.id));
                    if (prior) newOrdinal.set(prior.ordinal, ordinal);
                    return prior?.entry ? { ...prior.entry, ordinal } : {
                        ordinal,
                        assetId: String(binding.assetId || binding.id || ""),
                        name: String(binding.label || binding.assetId || `参考图${ordinal}`),
                        kind: String(binding.role || "image"),
                        role: binding.role as (typeof legend)[number]["role"],
                    };
                });
                referencesByShot = Object.fromEntries(Object.entries(referencesByShot).map(([shotId, ordinals]) =>
                    [shotId, ordinals.flatMap(ordinal => newOrdinal.get(ordinal) ?? []).sort((a, b) => a - b)]));
                bindings = keptBindings as typeof bindings;
                referenceOrder = keptBindings.map(binding => String(binding.id || "")).filter(Boolean);
            }
            const previousBoundary = rowsOf(director.boundaries).find(boundary => boundary.to === segmentId);
            const enabledImages = bindings.filter(binding => binding.enabled !== false && inferReferenceMediaType(binding) === "image");
            const imageLimit = await referenceLimitFor(segmentId,enabledImages.length,previousBoundary?.tailFrame === true);
            if (enabledImages.length > imageLimit) throw new Error(`REFERENCE_BINDINGS_OVER_LIMIT: 第 ${index + 1} 段需要 ${enabledImages.length} 张参考图（可用 ${imageLimit} 张），全部保留；请调整 Clip 边界或显式选择引用，未提交提示词撰写`);
            const sceneColorNotes = scenePaletteBlocksForReferences(sceneNodes, bindings, director.assets || {});
            const pictureCount = legend.length;
            const noRefs = pictureCount === 0;
            for (const warning of derived.warnings) {
                this.store.log(dramaId, `${segment.title || index}: ${warning}`, "warn");
            }
            // 出片门禁：资产计划里已有真实归档参考图，但本段一条都没派生到 → 这是数据/映射缺陷，
            // 不是「本段本来就无参考」。旧实现只 WARN 后照常写提示词+出片，问题被掩盖到成片才发现。
            // 这里显式抛错让 prompts 作业失败并暴露，修好后重试即可，不再批量产出无参考的 ref2va 视频。
            // 但纯环境/旁白段（镜头未声明任何主体引用）零绑定是正确语义，不能误伤：
            // 判据加 hasStructuredRefs——镜头声明了角色/主体/道具却派生为空才是映射缺陷。
            const usableAssetImages = (Array.isArray(source.asset_plan) ? source.asset_plan : [])
                .filter((row: Record<string, any>) => {
                    const key = String((director.assets as Record<string, any> | undefined)?.[String(row.id || row.asset_id || "")]?.storageKey
                        || sharedStorage.get(String(row.id || row.asset_id || "")) || "").trim();
                    return key.startsWith("image:");
                }).length;
            if (!bindings.length && hasStructuredRefs && (usableAssetImages > 0 || [...sharedStorage.values()].some(key => key.startsWith("image:")))) {
                throw new Error(`REFERENCE_BINDINGS_EMPTY: 段 ${segment.title || index} 没有派生到任何参考图，但本集已有 ${usableAssetImages} 张归档资产图；请检查镜头 name→资产映射后再出片`);
            }
            writerShots.forEach((writerShot, shotIndex) => {
                const references = referencesByShot[writerShotIds[shotIndex]] || [];
                if (references.length) writerShot.references = references;
            });

            const previousSource = segments[index - 1];
            const incoming = previousSource && (Array.isArray(director.boundaries) ? director.boundaries : [])
                .find(edge => edge.from === previousSource.id && edge.to === segment.id);
            const independent = Boolean(promptOpts.independent)
                || !(incoming?.tailFrame === true || incoming?.videoContinuation === true || incoming?.motionContext === true);
            const tailFrameReference = !independent && incoming?.tailFrame === true;
            // 风格模板和尾帧首状态都在撰写期交给写作模型写进可见正文；生成链路只读校验，不再注入。
            const styleTemplateId = (segment as Record<string, unknown>).styleTemplateId;
            const styleTemplates = this.settingsStore ? h3Defaults(this.settingsStore).styleTemplates : undefined;
            const input: SegmentWriterInput = {
                index,
                count: segments.length,
                title: String(segment.title || `第${index + 1}段`),
                totalSec: writerShots[writerShots.length - 1].endSec,
                shots: writerShots,
                maxChars: this.resolveVideoPromptMaxChars?.(String(effectiveWriterVideoParams(segmentId).selectedVideoModel || promptOpts.videoModel || "")),
                ...(index > 0 && !independent ? { previousEnding: String(segments[index - 1]?.ending || "") } : {}),
                style: styleParts.join("，"),
                cameraMotion,
                ...(styleTemplateId !== undefined
                    ? { styleText: styleTemplateText(String(styleTemplateId || "") || null, styleTemplates) }
                    : {}),
                // 场景色卡在撰写期作为素材交给写作模型写进可见正文，运行时不再隐式追加。
                ...(sceneColorNotes.length ? { sceneColorNotes } : {}),
                ...(promptSkill.skillContent || writerRuleNote ? { skillContent: [writerRuleNote, promptSkill.skillContent || ""].filter(Boolean).join("\n") } : {}),
                ...(promptSkill.skillName ? { skillName: promptSkill.skillName } : {}),
                ...(promptSkill.skillPath ? { skillPath: promptSkill.skillPath } : {}),
                // 交付统一走 H3 六段式（subject_definitions/summary/...）：不传 outputFormat 会退回旧
                // 「第N段视频《…》/【视觉与首帧】/9:16」模板，混入非 H3 提示词。
                outputFormat: "h3-six-section",
                tailFrameReference,
                independent,
                noReferenceBindings: noRefs,
                // 六段式模板用 <Picture N> token 定义主体；旧式「参考图N」写法会让 H3 prompt 缺 Picture。
                referenceLegend: writerPictureLegend(enabledImages.map((binding, index) => ({ ...binding, ordinal: index + 1 })),
                    Object.fromEntries(enabledImages.map((binding, index) => [String(binding.id), legend[index]?.name || ""])), rowsOf(source.subject_registry)),
                referenceCount: pictureCount,
            };
            const recovered = options.recoveredText;
            let cleaned = "";
            if (recovered !== undefined) {
                // 付费结果回收：文本任务已经成功、结果就是写完的六段式 prompt。
                // 只能补写画布，不能再调用 LLM 或二次精简，否则同一段重复扣费。
                cleaned = String(recovered).trim();
                if (!isH3Prompt(cleaned)) throw new Error(`PROMPT_RECOVERY_INVALID: 段 ${index + 1} 回收文本不是 H3 六段式，拒绝写回`);
                this.store.log(dramaId, `段 ${index + 1}: 复用已完成文本任务结果补写画布（不重复调用模型）`);
            } else {
                const prompt = buildSegmentWriterPrompt(input);
                const raw = await this.generateText([prompt.system, "", prompt.user].join("\n"), {
                    model: promptOpts.videoPromptModel,
                    reasoningEffort: promptOpts.textThinking?.prompt,
                }, dramaId, jobId);
                cleaned = cleanWrittenPrompt(raw);
                if (!cleaned) continue;
                // 六段完整性权威校验（含 *_placeholder 字面判失败）：残稿不得走精简/对齐后当成功写回。
                // throw 走 runPrompts 的作业失败通道保留上游输入可重试；不跳过本段静默续下段（避免整集假成功）。
                const sixSection = validateH3SixSectionPrompt(cleaned);
                if (!sixSection.ok) throw new Error(`${sixSection.error}; 段 ${index + 1}「${segment.title || index}」成稿不完整，拒绝写回，请重新撰写`);

                // C5：按选定视频模型的 promptMaxChars 真值自动精简重跑（对齐影策 condenseSegmentPrompt）
                cleaned = renderWriterClipSchedule(source, segmentId, cleaned);
                const maxChars = input.maxChars;
                const condense = await this.condensePromptToLimit(cleaned, maxChars, (text, limit) =>
                    isH3Prompt(text)
                        ? this.generateText([H3_CONDENSE_SYSTEM_PROMPT, "", buildH3SixSectionCondensePrompt(text, limit)].join("\n"), {
                            model: promptOpts.videoPromptModel,
                            reasoningEffort: promptOpts.textThinking?.prompt,
                        }, dramaId, jobId).then(raw => renderWriterClipSchedule(source, segmentId, cleanWrittenPrompt(raw)))
                        : this.generateText([CONDENSE_SYSTEM_PROMPT, "", buildSegmentCondensePrompt(text, limit, noRefs)].join("\n"), {
                            model: promptOpts.videoPromptModel,
                            reasoningEffort: promptOpts.textThinking?.prompt,
                        }, dramaId, jobId).then(cleanWrittenPrompt));
                cleaned = condense.text;
                if (noRefs) {
                    const before = cleaned;
                    cleaned = sanitizeNoReferencePrompt(cleaned);
                    if (cleaned !== before) {
                        this.store.log(dramaId, `${segment.title || index}: 本段无真参考图绑定，已清除提示词中的参考图编号（避免视频模型找不到图）`, "warn");
                    }
                } else {
                    // 有绑定：把写作模板的中文「参考图N」对齐成 H3 提交协议 <Picture N>。
                    const aligned = alignPromptPictures(cleaned, pictureCount);
                    cleaned = aligned.text;
                    for (const warning of aligned.warnings) {
                        this.store.log(dramaId, `${segment.title || index}: ${warning}`, "warn");
                    }
                }
                if (!condense.check.ok) {
                    this.store.log(dramaId, `${segment.title || index}: 提示词 ${condense.check.chars} 字，自动精简 ${condense.count} 次后仍超过模型上限 ${condense.check.maxChars} 字，请手动精简`, "warn");
                } else if (condense.count > 0) {
                    this.store.log(dramaId, `${segment.title || index}: 提示词超长，自动精简 ${condense.count} 次后 ${condense.check.chars}/${condense.check.maxChars} 字`, "info");
                }
            }
            // 写回前最后一道六段校验：精简/对齐后仍不得把残稿（缺段或 *_placeholder）当成功写回画布段。
            // 覆盖 recoveredText 分支的 isH3Prompt 已先行拦截；此处统一兜住精简回包二次变残的情况。
            if (recovered !== undefined) cleaned = renderWriterClipSchedule(source, segmentId, cleaned);
            const finalSixSection = validateH3SixSectionPrompt(cleaned);
            if (!finalSixSection.ok) throw new Error(`${finalSixSection.error}; 段 ${index + 1} 成稿不完整，拒绝写回画布`);
            // 写作模型常把台词自带的成对弯引号当包装剥掉（词面逐字一致）；先按源稿恢复
            // 引号包装再校验，只恢复标点包装，不改任何 spoken words。
            cleaned = restoreQuotedDialogueLines(cleaned, writerShots);
            if (!rowsOf(source.utterances).length) cleaned = verifyWrittenSpeech(cleaned, orderedShots);
            // Structured drafts explicitly own the speech inventory, including silence.
            if (source.prompt_assembly?.version === 2) {
                const speech = writerSpeechIssue(cleaned, writerShots);
                if (speech) throw new Error(speech);
            }

            for (const warning of writerQualityWarnings(cleaned, pictureCount))
                this.store.log(dramaId, `${segment.title || segmentId}: 提示词质量提示：${warning}`, "warn");
            // taskMode 固定 ref2va：这是剧目的出片模式，与单段是否恰好派生到参考图无关。
            // 旧逻辑 noRefs 时降级 t2v，会让「场景图还没绑上」的段悄悄走纯文生视频，
            // 参考图彻底不进片。参考图缺失应当暴露出来补绑，而不是用 t2v 掩盖。
            const taskMode = canonicalH3TaskMode("ref2va");
            const patch: Record<string, unknown> = {
                prompt: cleaned,
                // 写提示词时的源稿出处：与前端本地撰写同口径（use-studio-data.ts:1399）。
                // 没有它，segment-state 的 promptStaleBySource 永远判不出过期（两边哈希都缺）。
                promptSourceHash: String(director.sourceHash || ""),
                referenceBindings: bindings,
                referenceOrder,
                // 以前这里写 pipelineReferenceBindings 标记，但它不在可编辑 Clip 字白名单里，
                // 会让每一段提示词写回都 400 INVALID_CLIP_FIELD（实测 ep1 五段全失败、段上永远缺图）。
                // 投影侧已按「画布绑定优先、源稿派生补缺」判定，不再依赖该标记。
                taskMode,
                // Continuation is projected by structural/boundary edits. A prompt
                // write must not overwrite the user's newer boundary or flip its owner.
            };
            // A fresh revision by itself doesn't make old content current. Recheck
            // authoritative scope and the exact Clip before taking the revision for CAS.
            if (scopedSegment) {
                const current = (await this.getProduction(episodeId)).production?.draft?.director;
                const sameSource = current && (scopedWriterFingerprint
                    ? this.segmentQueueReader?.readPromptInputs?.(episodeId).get(segmentId)?.contentFingerprint === scopedWriterFingerprint
                    : director.sourceHash ? director.sourceHash === current.sourceHash : JSON.stringify(source) === JSON.stringify(current.source));
                if (sameSource) patch.promptSourceHash = String(current.sourceHash || "");
                if (!sameSource || rowsOf(current?.source?.segments).filter(row => String(row.id || "") === segmentId).length !== 1) {
                    throw new Error(`SEGMENT_PROMPT_TARGET_MISMATCH: 段 ${segmentId} 写作期间制作稿已变化，未覆盖画布`);
                }
            }
            const project = await this.getCanvasProject(canvas.id);
            const latest = this.findCanvasSegment(Array.isArray(project?.nodes) ? project.nodes : [], segmentId);
            if (scopedSegment && !samePromptWriteTarget(target, latest, Boolean(scopedWriterFingerprint))) {
                throw new Error(`SEGMENT_PROMPT_TARGET_MISMATCH: 段 ${segmentId} 写作期间画布 Clip 或参考已变化，未覆盖画布`);
            }
            if (segShots.some(shot => Array.isArray(shot.subject_usages) && shot.subject_usages.length)) {
                const groups = latest?.h3CharacterGroups;
                if (groups && typeof groups === "object" && !Array.isArray(groups)) {
                    const selected = reconcileFormalCharacterGroupSelections(groups, bindings, source.subject_registry);
                    if (JSON.stringify(selected) !== JSON.stringify(groups)) patch.h3CharacterGroups = selected;
                }
            }
            // A task-center takeover may preserve attempt and started_at. A fresh canvas revision
            // alone does not authorize this earlier scheduler run to overwrite the user's prompt.
            if (claim) this.assertPromptClaim(claim, segmentId);
            if (recovering && (!this.store.isCurrentJob(recovering) || this.runTokens.has(recovering.id))) {
                throw new Error("PROMPT_RECOVERY_SUPERSEDED: 已换任务，跳过补写");
            }
            await this.request("POST", `/canvas/projects/${encodeURIComponent(canvas.id)}/ops`, {
                operationId: randomUUID(),
                expectedRevision: Number(project?.revision || 0),
                operations: [{
                    type: "update_h3_segment",
                    nodeId: target.nodeId,
                    segmentId: target.segmentId,
                    patch,
                    ...(scopedSegment ? { expectedFields: latest!.expectedFields } : {}),
                    // 清掉旧勾选态，避免 legacy refItems 与新派生的 referenceBindings 双源打架。
                    patchDelete: ["refItems"],
                }],
            });
            written += 1;
            // Durable execution/recovery writes its own terminal receipt under
            // the job snapshot; a parallel/manual path must not replace it.
            if (recovering || claim) continue;
            this.upsertSegmentJob({ dramaId, episodeId, episodeNumber: Number(episode?.episodeNumber || 0), index, segmentId,
                kind: "segment_prompt", status: "succeeded", runtimeTaskId: null });
        }
        if (!written && !skipped) throw new Error("PROMPTS_NOTHING_WRITTEN: 没有段提示词写回画布");
        return { segments: segments.length, written, skipped };
    }

    /**
     * 强制重写单集所有段提示词：忽略画布已有的旧 prompt，逐段用真 LLM 重写并经 update_h3_segment 写回。
     * dramaId 从 episode 反查（与 runVideo 一样从 GET /drama/episodes/:id 取 episode 信息），
     * 再以 forceRewrite=true 走与全自动 prompts 段完全相同的 runPrompts 链路。
     */
    private readonly interactivePromptWrites = new Map<string, { fingerprint: string; future: Promise<{ segments: number; written: number; skipped: number }> }>();

    async rewritePrompts(episodeId: string, onlyIndexes?: number[], expectedDramaId?: string): Promise<{ segments: number; written: number; skipped: number }> {
        if (this.store.agentEpisodeHeld(episodeId)) throw new Error("EXECUTION_ONLY_MODE_REQUIRED: 请由当前作者直接编辑提示词");
        const indexes = onlyIndexes?.length ? [...new Set(onlyIndexes)].sort((a, b) => a - b) : undefined;
        const key = JSON.stringify([episodeId, indexes || null]);
        // Snapshot the authoritative source, selected stable Clip and authored
        // inputs before joining a request. A newer edit must not join a stale
        // promise or launch another writer that races it.
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const dramaId = String(episodeRes?.episode?.dramaId || "");
        if (!dramaId) throw new Error("EPISODE_DRAMA_MISSING: 分集缺少所属剧目 ID，无法强制重写提示词");
        if (expectedDramaId && dramaId !== expectedDramaId) throw new Error("EPISODE_DRAMA_MISMATCH: 分集不属于指定剧目");
        const director = (await this.getProduction(episodeId)).production?.draft?.director;
        const options = this.optionsOf(dramaId);
        const nodes = Array.isArray(episodeRes?.canvas?.nodes) ? episodeRes.canvas.nodes : [];
        const targets = rowsOf(director?.source?.segments).flatMap((segment, index) => !indexes || indexes.includes(index)
            ? [this.findCanvasSegment(nodes, String(segment.id))] : []);
        const versioned = this.segmentQueueReader?.readPromptInputs?.(episodeId);
        const fingerprint = createHash("sha256").update(JSON.stringify([
            director?.sourceHash || director?.source, director?.assets, director?.shotInputs, director?.boundaries,
            targets, versioned && [...versioned.entries()], options, this.resolveTextModel?.(options.videoPromptModel || ""),
        ])).digest("hex");
        const existing = this.interactivePromptWrites.get(key);
        if (existing) {
            if (existing.fingerprint !== fingerprint) {
                // Old in-flight result must settle first; retry naturally runs
                // the latest input. This is an actionable transient state.
                throw new Error("PROMPT_REWRITE_INPUT_CHANGED: 之前的撰写仍在返回，请稍后按新的内容重新撰写");
            }
            return existing.future;
        }
        const future = this.rewritePromptsOnce(episodeId, dramaId, indexes);
        this.interactivePromptWrites.set(key, { fingerprint, future });
        try { return await future; }
        finally { if (this.interactivePromptWrites.get(key)?.future === future) this.interactivePromptWrites.delete(key); }
    }

    private async rewritePromptsOnce(episodeId: string, dramaId: string, onlyIndexes?: number[]): Promise<{ segments: number; written: number; skipped: number }> {
        // Direct text generation is scoped to the requested Clip(s); no whole-drama resume.
        this.assertModelsReady(dramaId, ["prompts"]);
        if (this.budgetHeld(dramaId)) throw new Error("已达到预算上限，请先调整预算");
        this.requestDramaWork(dramaId);
        const result = await this.runPrompts(episodeId, dramaId, { forceRewrite: true, ...(onlyIndexes?.length ? { onlyIndexes } : {}) });
        return { segments: Number(result.segments || 0), written: Number(result.written || 0), skipped: Number(result.skipped || 0) };
    }

    /**
     * 按章编辑原文 →「确定(保存并重新改编)」的服务端入口（对齐影策 rescript）：
     * drama_routes → drama_actions CancelQueuedDramaJobs + ApplyDramaScript(stage:script) + requestDramaWork。
     * 本地做法：原子登记本集 script 候选，隔离待审候选和已有下游作业；有用候选完成拆镜与同步后才重排旧下游。
     * script 作业会走 runScript：script-proposal → 写 synopsis/fullPlot → 清旧镜+整批重拆 → syncCanvasDirect。
     * instruction/model 透传进 script job payload，runScript 真消费，不经前端假修复。
     */
    private async readEpisodeStoryboard(episodeId: string, value: unknown) {
        const result = await this.requestReadWithRetry("GET", `/drama/episodes/${encodeURIComponent(episodeId)}/chapters`);
        return readAuthoredStoryboard(value, result.chapters);
    }

    async rescript(episodeId: string, opts?: { instruction?: string; model?: string; options?: DramaPipelineRuntimeOptions; expectedDramaId?: string; sharedAssetDecisions?: Record<string, { decision: "new" | "reuse"; sharedAssetId?: string | null; evidence?: string }> }): Promise<{ dramaId: string; episodeId: string; resetJobs: number; status: string; manualRescriptId: string }> {
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const dramaId = String(episodeRes?.episode?.dramaId || "");
        if (!dramaId) throw new Error("EPISODE_DRAMA_MISSING: 分集缺少所属剧目 ID，无法重新改编");
        if (opts?.expectedDramaId && dramaId !== opts.expectedDramaId) throw new Error("EPISODE_DRAMA_MISMATCH: 分集不属于指定剧目");
        if (this.store.agentEpisodeHeld(episodeId)) throw new Error("EXECUTION_ONLY_MODE_REQUIRED: 请由当前作者直接编辑分镜，或明确重新启动该集自动制作");
        const initialRevision = this.store.get(dramaId)?.revision;
        // 重新改编携带的是「本集」制作设置：放进 script 作业 payload，绝不覆盖剧目 runOptions（五集会串集）。
        // runScript 用 payload.options 覆盖全局默认，其它集保持自己的拆镜规则。
        const scriptPatch: Record<string, unknown> = {};
        if (opts?.options?.authoredStoryboard != null) await this.readEpisodeStoryboard(episodeId, opts.options.authoredStoryboard);
        if (opts?.options) scriptPatch.options = opts.options;
        // 与 start/resume 同一道门禁：改编只需要文本模型，缺它在入口拒绝，
        // 不让 script 作业入队后反复 PIPELINE_TEXT_MODEL_MISSING 耗光尝试次数。
        this.assertModelsReady(dramaId, ["script"]);
        // 影策 requestDramaWork：显式产出动作在预算耗尽时拒绝并保留暂停，不能只清哨兵假装 running。
        if (this.budgetHeld(dramaId)) throw new Error("已达到预算上限（含画布精修花费），请先调整预算后再重新改编");
        if (String(opts?.instruction || "").trim()) scriptPatch.instruction = String(opts!.instruction).trim().slice(0, 2000);
        if (String(opts?.model || "").trim()) scriptPatch.model = String(opts!.model).trim();
        if (opts?.sharedAssetDecisions && Object.keys(opts.sharedAssetDecisions).length) scriptPatch.sharedAssetDecisions = opts.sharedAssetDecisions;
        // 只登记本集改编候选。旧分镜/Clip、下游作业与任务凭证直到新拆镜成功才失效。
        const latest = this.store.get(dramaId);
        if (latest?.status === "paused" && latest.revision !== initialRevision) throw new Error("制作已在改编准备期间暂停，请重新确认");
        const { jobId, resetJobs, manualRescriptId } = this.store.admitManualRescript(dramaId, episodeId, Number(episodeRes?.episode?.episodeNumber || 0), scriptPatch);
        this.retryAt.delete(jobId);
        this.paused.delete(dramaId);
        this.pauseReports.delete(dramaId);
        this.store.log(dramaId, "按章改编候选已入队：保留原制作稿、成片及下游作业直到新拆镜成功", "info", episodeId);
        this.wake(dramaId);
        return { dramaId, episodeId, resetJobs, status: "running", manualRescriptId };
    }

    /**
     * 剧目级分辨率真下发：把档位+画幅换算成 H3 段真实字段（aspectRatio/megapixels），
     * 用 update_h3_segment 写进每个 H3 节点的段保存值——这是唯一能真正影响出片的路径。
     * 只经请求 params 传 H3_PARAM_KEYS 会被 h3-runner 的 H3_UI_PARAMETER_MISMATCH 守卫挡下
     * （防止 MCP/外部调用静默改面板与出片）；写保存值后前端面板显示与实际出片一致，不是假开关。
     *
     * 画幅是剧目级单一来源（对齐影策 production.Settings.AspectRatio）：即使没有分辨率档位，
     * 也必须把剧目画幅写进每一段。段级 aspectRatio 只是派生值，不允许各存一份漂移。
     * tier 为空时只改 aspectRatio，megapixels 保留段原值（不写键即不改），避免顺手改动像素量。
     */
    /**
     * 视频模型参数与画布 Clip 同源：把剧目设置里的视频模型**写进**目标段，再由 h3-run 从 Clip 读取。
     * 之前是把模型当请求参数下发，Clip 里又存着另一份（老段/手选），h3-run 的参数一致性校验
     * 直接报 `H3_UI_PARAMETER_MISMATCH: selectedVideoModel`，段视频永远起不来。
     * 与 applyVideoResolution 同一做法：先落成 Clip 保存值，再提交不带覆盖参数的请求。
     */
    private async applyVideoModelToSegments(canvasId: string, targets: Array<{ nodeId: string; segmentIds: string[] }>, model: string, referenceLimit?: number,
        options: { onlyWhenEmpty?: boolean } = {}): Promise<number> {
        const wanted = String(model || "").trim();
        if (!wanted) return 0;
        const project = await this.getCanvasProject(canvasId);
        // 段级手选模型优先：自动派发时只给「还没选过模型」的段补剧目默认值，
        // 否则用户在某段上选的模型（例如「爱屋导演台·转标准H3流」）会被剧目默认值静默覆盖。
        const segmentById = new Map<string, { clip: Record<string, any>; metadata: Record<string, any> }>();
        for (const node of rowsOf((project as Record<string, any>)?.nodes)) {
            for (const segment of rowsOf((node.metadata as Record<string, any>)?.segments)) {
                const id = String(segment.id || "");
                if (id) segmentById.set(JSON.stringify([node.id, id]), { clip: segment, metadata: node.metadata });
            }
        }
        const operations: Array<Record<string, unknown>> = [];
        let kept = 0;
        for (const target of targets) {
            for (const segmentId of target.segmentIds) {
                const saved = segmentById.get(JSON.stringify([target.nodeId, segmentId]));
                const clip = saved?.clip;
                if (options.onlyWhenEmpty && keepsPinnedVideoModel(pinnedClipVideoModel(clip, saved?.metadata), wanted)) { kept += 1; continue; }
                const patch = h3VideoModelPatch(wanted, referenceLimit, clip?.h3ParameterOverrides);
                if (!patch) continue;
                operations.push({ type: "update_h3_segment", nodeId: target.nodeId, segmentId, patch });
            }
        }
        if (kept) this.store.log("", `保留 ${kept} 段的手选视频模型（剧目默认 ${wanted}）`, "info");
        if (!operations.length) return 0;
        await this.request("POST", `/canvas/projects/${encodeURIComponent(canvasId)}/ops`, {
            operationId: randomUUID(),
            expectedRevision: Number(project?.revision || 0),
            operations,
        });
        return operations.length;
    }

    private async applyVideoResolution(canvasId: string, h3Nodes: Array<Record<string, any>>, tier: unknown, aspectRatio: unknown): Promise<{ segments: number; size: string; resolution: string; megapixels: number; aspectRatio: string } | null> {
        const tierText = String(tier ?? "").trim();
        const aspectText = String(aspectRatio ?? "").trim();
        if (!tierText && !aspectText) return null;
        const effective = tierText ? dramaVideoResolutionToH3(tierText, aspectText) : null;
        if (tierText && !effective) return null;
        // 没有档位时只有画幅：aspectRatio 用规范化的横竖版，尺寸由各段 megapixels 决定。
        const targetAspect = effective?.aspectRatio || canonicalH3AspectRatio(aspectText);
        if (!targetAspect) return null;
        const project = await this.getCanvasProject(canvasId);
        const operations: Array<Record<string, unknown>> = [];
        const defaults = this.settingsStore ? h3Defaults(this.settingsStore) : {};
        for (const node of h3Nodes) {
            const segments = Array.isArray(node?.metadata?.segments) ? node.metadata.segments as Array<Record<string, any>> : [];
            for (const segment of segments) {
                const id = String(segment?.id || "");
                if (!id || hasH3WorkflowOutputOverride(effectiveH3Runtime(segment, {}, node.metadata, defaults, true).params)) continue;
                const patch: Record<string, unknown> = { aspectRatio: targetAspect };
                if (effective) patch.megapixels = effective.megapixels;
                // 画幅/像素量属于人工指定值：显式登记后不会被插件全局默认值覆盖。
                const manual = new Set<string>(Array.isArray(segment.h3ParameterOverrides) ? segment.h3ParameterOverrides.map(String) : []);
                manual.add("aspectRatio");
                if (effective) manual.add("megapixels");
                patch.h3ParameterOverrides = [...manual];
                operations.push({ type: "update_h3_segment", nodeId: String(node.id), segmentId: id, patch });
            }
        }
        if (operations.length) {
            await this.request("POST", `/canvas/projects/${encodeURIComponent(canvasId)}/ops`, {
                operationId: randomUUID(),
                expectedRevision: Number(project?.revision || 0),
                operations,
            });
        }
        return {
            segments: operations.length,
            size: effective?.size || "",
            resolution: effective?.resolution || "",
            megapixels: effective?.megapixels || 0,
            aspectRatio: targetAspect,
        };
    }

    private async prepareVideoResolution(episodeId: string, dramaId: string, options: DramaPipelineRuntimeOptions,
        episodeWrite?: { canvasId: string; targets: Array<Record<string, any>> }) {
        const tier = String(options.videoResolution || "").trim();
        // Independent Clip jobs may run concurrently on one canvas. A tier
        // only affects this request; do not rewrite each Clip's own settings.
        if (!tier && !episodeWrite) return {};
        const aspect = String(options.videoAspectRatio || "").trim()
            || String((await this.getProduction(episodeId)).production?.draft?.settings?.videoAspectRatio || "").trim();
        if (!tier && !aspect) return {};
        const applied = episodeWrite
            ? await this.applyVideoResolution(episodeWrite.canvasId, episodeWrite.targets, tier, aspect)
            : dramaVideoResolutionToH3(tier, aspect);
        if (!applied) {
            this.store.log(dramaId, `剧目级画幅/档位 ${aspect || "-"}/${tier || "-"} 无法解析，已回退模型默认`, "warn");
            return {};
        }
        // The new exact size is frozen into this H3 run. Without a size
        // tier each Clip retains its own model dimensions / megapixels.
        const dims = applied.size ? dramaVideoPixels(applied.aspectRatio, applied.megapixels) : null;
        const footprint = "segments" in applied ? `，写入 ${applied.segments} 段` : "（仅本次请求）";
        this.store.log(dramaId, `剧目级画幅下发 ${applied.aspectRatio}${tier ? `/${tier}` : "（未设档位，像素量沿用各段）"}${dims ? ` → ${dims.width}×${dims.height}` : ""}${footprint}`);
        return dims ? { ...dims, size: applied.size, resolution: applied.resolution, dramaResolutionFallback: true } : {};
    }

    /**
     * P4 扇出器：集级 prompts/video 执行时按段建立独立段级作业，然后自身立即成功。
     * 沿用 already-succeeded 的段不再重复入队（幂等）；段级作业真实独立领取/记录/重试。
     */
    private async fanoutSegmentJobs(episodeId: string, dramaId: string, job: JobRow, kind: "segment_prompt" | "segment_video"): Promise<Record<string, unknown>> {
        const payload = this.store.jobPayload(job);
        const production = (await this.getProduction(episodeId)).production as any;
        const source = (production?.draft?.director?.source || production?.source || {}) as Record<string, any>;
        const segments = Array.isArray(source.segments) ? source.segments : [];
        if (!segments.length) throw new Error(`FANOUT_NO_SEGMENTS: 本集没有可拆的段（${kind}）`);
        if (kind === "segment_video") {
            const ids = segments.map((segment: Record<string, unknown>) => String(segment.id || "").trim());
            if (ids.some((id: string) => !id) || new Set(ids).size !== ids.length) {
                throw new Error("FANOUT_INVALID_VIDEO_TARGETS: 制作稿存在缺失或重复的段 ID，未派发视频");
            }
        }
        const episodeNumber = Number(payload.episodeNumber || 0);
        const promptJobs = kind === "segment_prompt" ? this.segmentPromptJobs(dramaId, episodeId) : new Map<string, JobRow>();
        const savedReadiness = kind === "segment_prompt" && this.versionedReview()
            ? new Map(this.queueIndex(this.store.listJobs(dramaId)).episodeReadiness(episodeId).segments.map(segment => [segment.segmentId, segment])) : undefined;
        if (kind === "segment_prompt") {
            const ids = segments.map((segment: Record<string, unknown>) => String(segment?.id || ""));
            if (ids.some((id: string) => !id) || new Set(ids).size !== ids.length) {
                throw new Error("SEGMENT_PROMPT_TARGET_MISMATCH: 缺失或重复的制作段 ID，未派发任何段提示词");
            }
        }
        // 段级 video 需要画布段 id（= h3-run 的 segmentId），通过 productionClipProjection.targetId 桥接。
        const canvasSegById = new Map<string, string>();
        const projected = new Map<string, { nodeId: string; clip: Record<string, any>; metadata: Record<string, any> }>();
        let projectId = "";
        if (kind === "segment_video") {
            const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
            const canvasId = String(episodeRes?.canvas?.id || "");
            if (canvasId) {
                projectId = canvasId;
                const project = await this.getCanvasProject(canvasId);
                for (const node of rowsOf((project as Record<string, any>)?.nodes)) {
                    for (const seg of rowsOf((node.metadata as Record<string, any>)?.segments)) {
                        const targetId = String((seg.productionClipProjection as Record<string, any> | undefined)?.targetId || "");
                        if (targetId && seg.id) {
                            canvasSegById.set(targetId, canvasSegById.has(targetId) ? "" : String(seg.id));
                            projected.set(targetId, { nodeId: String(node.id), clip: seg, metadata: node.metadata });
                        }
                    }
                }
            }
        }
        let created = 0, skipped = 0, revived = 0, blockedCorrection = 0, archived = 0;
        const historicalVerificationHeld: string[] = [];
        const videoJobs = videoJobsByTarget(kind === "segment_video" ? this.store.listEpisodeSegmentJobs(dramaId, episodeId) : [], job => this.store.jobPayload(job));
        let reusable: ReadonlySet<string> = new Set();
        let legacy: ReadonlySet<string> = new Set();
        let held: ReadonlySet<string> = new Set();
        let rerunPins: ReadonlyMap<string, WorkflowRevisionPins> = new Map();
        if (projectId && this.segmentQueueReader?.reusableScheduledVideos) {
            const opts = this.optionsOf(dramaId);
            const model = String(opts.videoModel || "").trim();
            // Selected footage may have come from the workbench or an imported project with no scheduler row.
            const candidates = segments.flatMap((segment: Record<string, unknown>) => {
                const targetId = String(segment.id || "");
                const row = videoJobs.get(targetId);
                const prior = row && this.store.jobPayload(row);
                const clipId = canvasSegById.get(targetId), target = projected.get(targetId);
                if (!clipId || !target?.clip.resultStorageKey || row?.status === "running"
                    || (row?.status === "failed" && (prior?.runnerCorrection === MISSING_RUNNER_NODE || archivedVideoFailure(row.error)))
                    || (row && row.status !== "succeeded" && (prior?.videoSubmission || prior?.manualForceRegenerate || prior?.expectedWorkflowRevisions))) return [];
                // If execution would first change the saved model or its overrides, let it perform that edit.
                const patch = !keepsPinnedVideoModel(pinnedClipVideoModel(target.clip, target.metadata), model)
                    && h3VideoModelPatch(model, opts.referenceLimit, target.clip.h3ParameterOverrides);
                if (patch && Object.entries(patch).some(([key, value]) => JSON.stringify(target.clip[key]) !== JSON.stringify(value))) return [];
                return [{ targetId, clipId, nodeId: target.nodeId }];
            });
            if (candidates.length) {
                const params = { ...(!model && opts.referenceLimit !== undefined ? { referenceLimit: opts.referenceLimit } : {}),
                    ...await this.prepareVideoResolution(episodeId, dramaId, opts) };
                const decisions = await this.segmentQueueReader.reusableScheduledVideos(projectId, candidates, params);
                held = decisions.held;
                if (held.size) this.store.log(dramaId, `部分旧片工作流待核对，保留原片并继续其他独立段：${[...held].join("、")}`, "warn", episodeId);
                ({ reusable, legacy, rerunPins } = decisions);
                if (legacy.size) this.store.log(dramaId, `引擎未提供可核验的工作流版本；仅按画布输入沿用以下旧片，未核验引擎版本：${[...legacy].join("、")}`, "warn", episodeId);
            }
        }
        segments.forEach((segment, index) => {
            const productionSegId = String(segment.id || "");
            if (kind === "segment_video") {
                if(projected.get(productionSegId)?.clip.archived===true){skipped++;return;}
                const canvasSegmentId = canvasSegById.get(productionSegId) || "";
                if (!canvasSegmentId) {
                    this.store.log(dramaId, `段 ${index + 1} 已列入视频队列，等待同步到唯一的画布 Clip`, "warn", episodeId);
                }
                const outcome = this.enqueueSegmentVideo(dramaId, episodeId, episodeNumber,
                    { index, segmentId: productionSegId, canvasSegmentId }, videoJobs, false, (reusable.has(productionSegId) || legacy.has(productionSegId))
                        && !held.has(productionSegId) && this.store.jobPayload(videoJobs.get(productionSegId) || job).canvasSegmentId === canvasSegmentId, held.has(productionSegId) ? undefined : rerunPins.get(productionSegId));
                if (held.has(productionSegId) || reusable.has(productionSegId) || legacy.has(productionSegId) || rerunPins.has(productionSegId)) {
                    const row = this.store.job(videoJobs.get(productionSegId)?.id ?? `${dramaId}:${episodeId}:segment_video:target:${encodeURIComponent(productionSegId)}`);
                    if (row?.status === "queued" && !hasSubmission(row, this.store.jobPayload(row))) {
                        const current = this.store.jobPayload(row);
                        if (held.has(productionSegId)) {
                            this.store.setJobRecovery(row.id, {
                                lastDependencyWait: "VIDEO_WORKFLOW_UNVERIFIED: 旧成片的工作流待核对；原片已保留，不会未经核对重新生成",
                                retryAfter: Date.now() + 30_000,
                            });
                        } else if (String(current.lastDependencyWait || "").startsWith("VIDEO_WORKFLOW_UNVERIFIED:")) {
                            this.store.setJobRecovery(row.id, { lastDependencyWait: undefined, retryAfter: undefined });
                        }
                    }
                }
                if (outcome === "created") created++;
                else if (outcome === "revived") revived++;
                else if (outcome === "blockedCorrection") blockedCorrection++;
                else if (outcome === "archived") archived++;
                else if (outcome === "verification") historicalVerificationHeld.push(productionSegId);
                else skipped++;
                return;
            }
            if (!productionSegId) throw new Error("SEGMENT_PROMPT_TARGET_MISMATCH: 制作段缺少稳定 ID，未排提示词");
            const existing = promptJobs.get(productionSegId);
            if (savedReadiness?.get(productionSegId)?.promptState === "ready") { skipped++; return; }
            if (existing) {
                const state = this.store.jobPayload(existing);
                if (!state.directWrite && (existing.status === "failed" || existing.status === "canceled")
                    && !jobRetryBlockReason(existing) && !state.promptSubmissionId
                    && this.store.commitCurrentJob(existing, () => {
                        this.store.setJobRecovery(existing.id, { segmentIndex: index, episodeNumber });
                        return this.store.requeueForRetry(existing.id);
                    })) revived++;
                else skipped++;
                return;
            }
            const key = this.segmentPromptJobKey(dramaId, episodeId, productionSegId);
            if (this.store.enqueue({
                id: key, dramaId, episodeId, kind, stage: kind, priority: 0, dedupeKey: key,
                label: `第${episodeNumber || "?"}集 · 段 ${index + 1} · 视频提示词`,
                payload: { episodeId, episodeNumber, segmentIndex: index, segmentId: productionSegId, canvasSegmentId: "",
                    ...(this.versionedReview() ? { reconcileMissingPrompt: true } : {}) },
            })) created++; else skipped++;
        });
        this.store.log(dramaId, `扇出 ${kind}: ${segments.length} 段，新建 ${created}、重新入队 ${revived}、已存在 ${skipped}${archived ? `、未知回执已归档 ${archived}` : ""}${blockedCorrection ? `、待修正后手动重试 ${blockedCorrection}` : ""}`, blockedCorrection ? "warn" : "info", episodeId);
        return { segments: segments.length, created, revived, skipped, ...(archived ? { archived } : {}), ...(blockedCorrection ? { blockedCorrection } : {}),
            ...(legacy.size ? { legacyWorkflowUnverified: [...legacy] } : {}), ...(held.size || historicalVerificationHeld.length ? { workflowVerificationHeld: [...new Set([...held,...historicalVerificationHeld])] } : {}) };
    }

    /** Only this scheduler claim can publish a prompt for its durable target. */
    private assertPromptClaim(claim: JobRow, segmentId: string): JobRow {
        const latest = this.store.job(claim.id);
        const payload = latest && this.store.jobPayload(latest);
        if (!latest || latest.status !== "running" || latest.attempt !== claim.attempt
            || latest.kind !== claim.kind || latest.drama_id !== claim.drama_id || latest.episode_id !== claim.episode_id
            || latest.started_at !== claim.started_at || latest.created_at !== claim.created_at
            || payload?.directWrite || payload?.segmentId !== segmentId || !this.runTokens.has(claim.id)) {
            throw new StaleClaimError("PROMPT_WRITE_SUPERSEDED: 写作作业已变更");
        }
        return latest;
    }

    /** Run one prompt picked by the stable target, irrespective of display order. */
    private async runSegmentPrompt(episodeId: string, dramaId: string, job: JobRow): Promise<Record<string, unknown>> {
        const payload = this.store.jobPayload(job);
        const segmentId = String(payload.segmentId || "").trim();
        if (!segmentId || job.episode_id !== episodeId || job.drama_id !== dramaId) {
            throw new Error("SEGMENT_PROMPT_TARGET_MISMATCH: 作业缺少明确的分集或制作段身份，未提交写作");
        }
        this.assertPromptClaim(job, segmentId);
        if (payload.reconcileMissingPrompt) {
            const input = this.segmentQueueReader?.readPromptInputs?.(episodeId).get(segmentId);
            if (input?.activeWriter || ["queued", "running"].includes(input?.promptStatus || "")) {
                throw new Error("SEGMENT_PROMPT_WRITER_ACTIVE: 本段已有独立撰写任务，等待原任务完成");
            }
            if (input?.hasSavedPrompt && !["stale", "queued", "running"].includes(input.promptStatus || "") && !input.activeWriter
                && input.issue?.code !== "SEGMENT_PROMPT_EMPTY") {
                return { segments: 1, written: 0, skipped: 1, reason: "current_prompt_already_saved" };
            }
        }
        return this.promptClaim.run(job, () => this.runPrompts(episodeId, dramaId, { forceRewrite: true, onlySegmentId: segmentId }, job.id, undefined, job));
    }

    private async currentVideoTarget(episodeId: string, segmentId: string) {
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const canvas = (episodeRes?.canvas || null) as Record<string, any> | null;
        if (!canvas?.id) throw new Error("EPISODE_CANVAS_MISSING");
        const input = this.segmentQueueReader?.readPromptInputs?.(episodeId).get(segmentId);
        if (this.segmentQueueReader?.readPromptInputs && (!input?.clipId || input.projectId !== canvas.id)) {
            throw new Error(`SEGMENT_VIDEO_TARGET_MISMATCH: 找不到当前制作段 ${segmentId} 的正式 Clip，未提交`);
        }
        const targets = rowsOf(canvas.nodes).flatMap(node => rowsOf(node.metadata?.segments).map(clip => ({ node, clip })))
            .filter(({ node, clip }) => clip.productionClipProjection?.targetId === segmentId
                && (!input || (node.id === input.nodeId && clip.id === input.clipId)));
        if (targets.length !== 1 || !targets[0]?.clip.id) {
            throw new Error(`SEGMENT_VIDEO_TARGET_MISMATCH: 画布找不到唯一对应制作段 ${segmentId} 的 Clip，未提交`);
        }
        if(targets[0].clip.archived===true)throw Error("CLIP_ARCHIVED: 段已归档，请先取消归档："+segmentId);
        return { canvas, h3Node: targets[0].node, canvasSegment: targets[0].clip, currentIssue: input?.issue };
    }

    /** 普通 Clip 按目标派发；潜空间连续组由组首冻结成员并按单段回执对账。 */
    private verifyReviewSubmission(dramaId: string, episodeId: string, job: JobRow, submission: VideoSubmission) {
        if (!this.versionedReview()) return;
        const pipeline = this.store.get(dramaId);
        const data = this.store.jobPayload(job);
        const members = submission.groupMembers ?? [{ targetId: String(data.segmentId), canvasSegmentId: submission.command.segmentId }];
        const queue = this.queueIndex(this.store.listJobs(dramaId));
        const gates = this.reviewGates(dramaId, queue, new Set(), new Set(), Boolean(this.optionsOf(dramaId).sampleMode));
        const reviewRequired = !!pipeline && (pipeline.review_mode !== "auto" || gates.sampleMode);
        for (const member of members) {
            const target = queue.currentPromptInput(episodeId, member.targetId);
            if (!target || target.projectId !== submission.command.projectId || target.nodeId !== submission.command.nodeId
                || target.clipId !== member.canvasSegmentId || target.issue
                || submission.reviewFingerprints && submission.reviewFingerprints[member.targetId] !== target.contentFingerprint)
                throw new Error("SEGMENT_REVIEW_CHANGED: 原待提交段的内容或引用已经变化");
            const readiness = queue.episodeReadiness(episodeId).segments.find(segment => segment.segmentId === member.targetId);
            if (readiness?.promptState !== "ready")
                throw new Error("SEGMENT_REVIEW_CHANGED: 本段提示词正在撰写或已发生变化，未提交");
            if (reviewRequired) {
                const peer = member.targetId === data.segmentId ? job
                    : queue.jobs.find(row => row.episode_id === episodeId && row.kind === "segment_video"
                        && queue.payload(row).segmentId === member.targetId && row.status === "queued");
                // Evaluate current authorization without the frozen-replay exception.
                if (!peer || !pipeline) throw new Error("SEGMENT_REVIEW_CHANGED: 原待提交目标已变化");
                if (!submission.reviewFingerprints || queue.permission(peer, pipeline, gates, true))
                    throw new Error("SEGMENT_REVIEW_CHANGED: 原待提交段的审批已变化或缺少当时的内容凭证");
            }
        }
    }

    private async runSegmentVideo(episodeId: string, job: JobRow): Promise<Record<string, unknown>> {
        const payload = this.store.jobPayload(job);
        const segmentId = String(payload.segmentId || "");
        let canvasSegmentId = String(payload.canvasSegmentId || "");
        if (!segmentId) throw new Error("SEGMENT_VIDEO_NO_ID: 段级视频作业缺少 segmentId");
        const dramaId = String(job.drama_id || "");
        const prior = readVideoSubmission(payload);
        const executionPlan = payload.episodeRun as ExecutionOnlyPlan | undefined;
        const strict = executionPlan?.executionOnly === true;
        const verifyStrict = (targets: readonly string[] = [segmentId]) => {
            if (!strict) return;
            const inputs = this.segmentQueueReader?.readPromptInputs?.(episodeId,undefined,true);
            if (!executionPlan?.fingerprints || targets.some(id=>!executionPlan.fingerprints?.[id] || inputs?.get(id)?.executionFingerprint!==executionPlan.fingerprints[id] || inputs?.get(id)?.issue))
                throw new Error("EXECUTION_ONLY_INPUT_CHANGED: 作者输入已变化，未提交；请重新预检并登记");
        };
        if (prior && strict && prior.command.executionOnly !== true) throw new Error("EXECUTION_ONLY_RECEIPT_MISMATCH: 原命令不属于执行模式");
        const manualForceRegenerate = payload.manualForceRegenerate === true;
        const verifyStandaloneRepair = () => {
            if (typeof payload.standaloneRepairFingerprint !== "string") return;
            const current = this.segmentQueueReader?.readPromptInputs?.(episodeId).get(segmentId);
            if (!current || current.contentFingerprint !== payload.standaloneRepairFingerprint || current.issue)
                throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 已确认的本段返修输入已变化，未提交");
            const intent = payload.standaloneRepairIntent as {basis:string;editOperationId?:string} | undefined;
            if (intent && this.segmentQueueReader?.verifyVisualRepair) {
                try { this.segmentQueueReader.verifyVisualRepair(dramaId, episodeId, segmentId, intent); }
                catch (error) { throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: " + errText(error), {cause:error}); }
            }
        };
        if (payload.videoSubmission && !prior) throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 原任务与当前制作段不一致，未提交");
        let submission = prior;
        let attachedTask = "";
        if (prior) {
            const key = prior.command.idempotencyKey;
            try {
                const receipt = (await this.request("GET", `/tasks/${encodeURIComponent(key)}`))?.task;
                if (!matchesVideoTask(prior, receipt)) {
                    throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 原任务回执归属不符，未提交");
                }
                // Legacy snapshots didn't store the production target: require
                // today's exact binding before attributing any legacy receipt.
                attachedTask = key;
            } catch (error) {
                if (!/^HTTP 404\b/.test(errText(error))) throw error;
            }
            if (!attachedTask || !prior.targetId) {
                const { canvas, h3Node, canvasSegment } = await this.currentVideoTarget(episodeId, segmentId);
                if (String(canvas.id) !== prior.command.projectId || String(h3Node.id) !== prior.command.nodeId
                    || String(canvasSegment.id) !== prior.command.segmentId) {
                    throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 已提交目标与当前 Clip 不一致，未重提");
                }
                // An unconfirmed group cannot expand to newly inserted members.
                if (!attachedTask) {
                    const clips = rowsOf(h3Node.metadata?.segments);
                    const head = clips.findIndex(clip => clip.id === canvasSegment.id);
                    if (!Array.isArray(prior.command.segmentIds) || prior.groupMembers?.some((member, offset) => {
                        const clip = clips[head + offset];
                        return clip?.id !== member.canvasSegmentId || clip.productionClipProjection?.targetId !== member.targetId;
                    })) throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 原运行范围已变化或无法核对，未重提");
                }
            }
        }
        if (!submission) {
            verifyStrict();
            verifyStandaloneRepair();
            const { canvas, h3Node, canvasSegment, currentIssue } = await this.currentVideoTarget(episodeId, segmentId).catch(error => {
                if (/^SEGMENT_VIDEO_TARGET_MISMATCH:/.test(errText(error))) {
                    throw new Error("SEGMENT_VIDEO_WAITING_FOR_CLIP: 等待本段同步到唯一的画布 Clip", { cause: error });
                }
                throw error;
            });
            canvasSegmentId = String(canvasSegment.id);
            // 出片前预检：提示词为空 / 有无法解析的参考绑定时退回 queued 等上游，不空跑一次付费生成。
            const issue = currentIssue ?? segmentVideoPreflight(canvasSegment);
            if (issue) throw Object.assign(new Error(`${issue.code}: ${issue.message}`), { code: issue.code });
            const plan = payload.episodeRun as EpisodeVideoRequest & { canvasId: string; sourceHash?: string } | undefined;
            if (plan && (plan.canvasId !== canvas.id || payload.canvasSegmentId !== canvasSegment.id
                || (plan.sourceHash && (await this.getProduction(episodeId)).production?.draft?.director?.sourceHash !== plan.sourceHash)))
                throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 整集入队后制作输入已变化，未提交");
            const videoOpts = plan ? { videoModel: plan.model, referenceLimit: undefined } : this.optionsOf(dramaId);
            const params: Record<string, unknown> = strict ? {...executionPlan?.params} : {};
            const model = String(videoOpts.videoModel || "").trim();
            // 模型走 Clip 保存值（与画布同一数据源），不再作为请求覆盖参数下发。
            if (!strict && model && !payload.standaloneRepairIntent) {
                const applied = await this.applyVideoModelToSegments(String(canvas.id),
                    [{ nodeId: String(h3Node.id), segmentIds: [canvasSegmentId] }],
                    model, videoOpts.referenceLimit, { onlyWhenEmpty: !plan });
                // 段上已有手选模型（如「爱屋导演台·转标准H3流」）时 applied=0：h3-run 会读该段自己的模型。
                if (!applied) this.store.log(dramaId, `段 ${canvasSegmentId} 已有手选视频模型，保留段级选择（剧目默认 ${model}）`);
            } else if (!strict && !payload.standaloneRepairIntent && videoOpts.referenceLimit !== undefined) {
                params.referenceLimit = videoOpts.referenceLimit;
            }
            if (!strict && plan?.resolution) {
                const aspect = String(plan.aspectRatio || (await this.getProduction(episodeId)).production?.draft?.settings?.videoAspectRatio || "").trim();
                Object.assign(params, await this.prepareVideoResolution(episodeId, dramaId, { videoResolution: plan.resolution, videoAspectRatio: aspect as DramaVideoAspectRatio }));
            } else if (!plan && !payload.standaloneRepairIntent) Object.assign(params, await this.prepareVideoResolution(episodeId, dramaId, videoOpts));
            // Native Motion Context must keep its existing grouped execution: a
            // standalone downstream task cannot assume a compatible latent receipt.
            const clips = h3Node.metadata.segments as Array<Record<string, any>>;
            const clipIndex = clips.findIndex(clip => String(clip.id || "") === canvasSegmentId);
            const defaults = this.settingsStore ? h3Defaults(this.settingsStore) : {};
            const group = h3MotionGroup(clips.length, clipIndex, index => h3MotionContextEdge(
                clips[index], clips[index + 1], params, h3Node.metadata, defaults,
            ).enabled);
            const nativeGroup = group?.head === clipIndex;
            let groupMembers = nativeGroup ? clips.slice(clipIndex, group.tail + 1).map(clip => ({
                canvasSegmentId: String(clip.id || ""),
                targetId: String(clip.productionClipProjection?.targetId || ""),
            })) : undefined;
            if (groupMembers && (groupMembers.some(member => !member.canvasSegmentId || !member.targetId)
                || new Set(groupMembers.map(member => member.targetId)).size !== groupMembers.length
                || new Set(groupMembers.map(member => member.canvasSegmentId)).size !== groupMembers.length)) {
                throw new Error("SEGMENT_VIDEO_TARGET_MISMATCH: 潜空间连续组存在未绑定或重复 Clip，未提交");
            }
            // A new automatic group head cannot submit an archived member as a side effect.
            // Only send the contiguous prefix; the archived member keeps its own manual generation entry.
            if (!manualForceRegenerate && groupMembers) {
                const jobs = videoJobsByTarget(this.store.listEpisodeSegmentJobs(dramaId, episodeId), row => this.store.jobPayload(row));
                const blocked = groupMembers.findIndex(member => {
                    const peer = jobs.get(member.targetId);
                    return peer?.status === "failed" && archivedVideoFailure(peer.error);
                });
                if (blocked > 0) groupMembers = blocked === 1 ? undefined : groupMembers.slice(0, blocked);
            }
            if (group && typeof payload.standaloneRepairFingerprint === "string")
                throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 本段属于潜空间连续组，单段返修不能隐式重跑邻段；请先明确连续组范围");
            if (groupMembers && strict) {
                const boundary = groupMembers.findIndex(member => !executionPlan?.fingerprints?.[member.targetId]);
                if (boundary >= 0) groupMembers = boundary <= 1 ? undefined : groupMembers.slice(0, boundary);
            }
            if (groupMembers && !plan) {
                const rows = this.store.listJobs(dramaId);
                const scope = dispatchScope(rows.filter(row => row.kind === "render"), row => this.store.jobPayload(row));
                const pausedAdmission = typeof payload.manualPauseRevision === "number";
                if (pausedAdmission || (scope.scopes.length && scope.standalone(job))) {
                    const jobs = videoJobsByTarget(rows.filter(row => row.episode_id === episodeId), row => this.store.jobPayload(row));
                    const boundary = groupMembers.findIndex((member, index) => {
                        if (index === 0) return false;
                        const peer = jobs.get(member.targetId);
                        return !peer || peer.status !== "queued" || (pausedAdmission
                            ? (this.store.get(dramaId)?.revision !== payload.manualPauseRevision || this.store.jobPayload(peer).manualPauseRevision !== payload.manualPauseRevision)
                            : !scope.standalone(peer)) || hasSubmission(peer, this.store.jobPayload(peer));
                    });
                    if (boundary > 0) groupMembers = boundary === 1 ? undefined : groupMembers.slice(0, boundary);
                }
            }
            if (groupMembers && this.versionedReview()) {
                const pipeline = this.store.get(dramaId);
                if (pipeline) {
                    const rows = this.store.listJobs(dramaId);
                    const queue = this.queueIndex(rows);
                    const gates = this.reviewGates(dramaId, queue, new Set(), new Set(), Boolean(this.optionsOf(dramaId).sampleMode));
                    const readiness = new Map(queue.episodeReadiness(episodeId).segments.map(segment => [segment.segmentId,segment]));
                    const peers = videoJobsByTarget(rows.filter(row => row.episode_id === episodeId), row => this.store.jobPayload(row));
                    const boundary = groupMembers.findIndex((member, index) => {
                        if (!index) return false;
                        const peer = peers.get(member.targetId);
                        return !peer || peer.status !== "queued" || !!queue.permission(peer, pipeline, gates)
                            || readiness.get(member.targetId)?.promptState !== "ready" || !!queue.currentPromptInput(episodeId,member.targetId)?.issue;
                    });
                    if (boundary > 0) groupMembers = boundary === 1 ? undefined : groupMembers.slice(0, boundary);
                }
            }
            const selectedClipIds = groupMembers?.map(member => member.canvasSegmentId) ?? [canvasSegmentId];
            verifyStrict(groupMembers?.map(member=>member.targetId) ?? [segmentId]);
            let expectedWorkflowRevisions: WorkflowRevisionPins | undefined;
            if (!manualForceRegenerate) {
                try {
                    expectedWorkflowRevisions = readWorkflowRevisionPins(payload.expectedWorkflowRevisions, selectedClipIds);
                } catch (error) {
                    throw new Error(`SEGMENT_VIDEO_SNAPSHOT_MISMATCH: ${errText(error)}，未提交`);
                }
            }
            // Some automatic rows are claimed without fresh fanout. Reuse the
            // same selected-take verifier only for a new non-manual command, and
            // never replace a persisted pin or re-discover for an old command.
            if (!manualForceRegenerate && !expectedWorkflowRevisions
                && clips.some(clip => selectedClipIds.includes(String(clip.id)) && clip.resultStorageKey)
                && this.segmentQueueReader?.reusableScheduledVideos) {
                const candidates = clips.flatMap(clip => {
                    const targetId = String(clip.productionClipProjection?.targetId || "");
                    return targetId && clip.id && clip.resultStorageKey
                        ? [{ targetId, nodeId: String(h3Node.id), clipId: String(clip.id) }] : [];
                });
                const proof = await this.segmentQueueReader.reusableScheduledVideos(String(canvas.id), candidates, params);
                const targetIds = groupMembers?.map(member => member.targetId) ?? [segmentId];
                if (targetIds.some(id => proof.held.has(id))) {
                    throw new Error("VIDEO_WORKFLOW_UNVERIFIED: 无法核对旧成片使用的工作流版本，未生成。请确认执行引擎可用，或明确重新生成");
                }
                expectedWorkflowRevisions = readWorkflowRevisionPins(proof.rerunPins.get(segmentId), selectedClipIds);
                if (targetIds.some(id => proof.legacy.has(id))) {
                    this.store.log(dramaId, "旧成片没有可核对的工作流版本，按现有输入检查处理", "warn", episodeId, job.id);
                }
            }
            // A verified difference makes this scheduled attempt a real regeneration,
            // without changing the fingerprints or settings of ordinary H3 runs.
            const forceRegenerate = manualForceRegenerate || Boolean(expectedWorkflowRevisions);
            submission = {
                targetId: segmentId,
                ...(groupMembers ? { groupMembers } : {}),
                command: {
                    mode: "video", operation: "h3-run", projectId: String(canvas.id), nodeId: String(h3Node.id),
                    segmentId: canvasSegmentId, segmentIds: selectedClipIds,
                    idempotencyKey: randomUUID(), skipCompleted: !nativeGroup && !forceRegenerate,
                    ...(strict ? {executionOnly:true} : {}),
                    forceRegenerate,
                    ...(expectedWorkflowRevisions ? { expectedWorkflowRevisions } : {}),
                    ...(Object.keys(params).length ? { params } : {}),
                },
                requestedMs: Number(canvasSegment.duration || 0) * 1000,
                storageKey: String(canvasSegment.resultStorageKey || canvasSegment.result || ""),
            };
        }
        await this.assertNotPaused(dramaId);
        // Persist the immutable command before POST. A retry does not reread mutable
        // defaults/target mappings and cannot accidentally submit another provider run.
        if (!this.store.commitCurrentJob(job, () => {
            if (job.status !== "running") return false;
            if (!prior) {
                verifyStrict(submission?.groupMembers?.map(member=>member.targetId));
                verifyStandaloneRepair();
                const conflict = submission && this.store.segmentVideoGroupConflict(job, submission);
                if (conflict) throw new Error("SEGMENT_REVIEW_CHANGED: " + conflict + "，未提交");
                if (this.versionedReview() && submission) {
                    const inputs = this.segmentQueueReader!.readPromptInputs!(episodeId);
                    const members = submission.groupMembers ?? [{targetId: segmentId}];
                    submission.reviewFingerprints = Object.fromEntries(members.map(member => [member.targetId, inputs.get(member.targetId)?.contentFingerprint || ""]));
                    this.verifyReviewSubmission(dramaId, episodeId, job, submission);
                }
                this.store.setJobRecovery(job.id, { videoSubmission: submission, canvasSegmentId,
                    expectedWorkflowRevisions: submission?.command.expectedWorkflowRevisions });
            }
            return true;
        })) throw new StaleClaimError();
        const submitting = this.store.job(job.id)!;
        const { command } = submission;
        const requestedTaskId = String(command.idempotencyKey);
        let taskId: string;
        try {
            let started: { taskId?: string } | undefined;
            if (!attachedTask) {
                verifyStrict(submission.groupMembers?.map(member=>member.targetId));
                verifyStandaloneRepair();
                const { expectedWorkflowRevisions, ...publicCommand } = command;
                if (this.versionedReview() && this.startReviewedSegmentVideo) {
                    const members = submission.groupMembers ?? [{ targetId: String(payload.segmentId), canvasSegmentId: command.segmentId }];
                    const currentSubmission = submission;
                    started = await this.startReviewedSegmentVideo(publicCommand, expectedWorkflowRevisions,
                        Object.fromEntries(members.map(member => [member.canvasSegmentId, member.targetId])), () => {
                            if (!this.store.isCurrentJob(submitting)) throw new StaleClaimError();
                            verifyStrict(currentSubmission.groupMembers?.map(member=>member.targetId));
                            verifyStandaloneRepair();
                            this.verifyReviewSubmission(dramaId, episodeId, submitting, currentSubmission);
                        });
                } else if (expectedWorkflowRevisions) {
                    if (!this.startPinnedSegmentVideo) throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 当前执行器不能固定原工作流版本，未提交");
                    // This trusted in-process path does not let public params impersonate scheduler evidence.
                    if (!submission.targetId) throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 固定工作流缺少原制作段身份，未提交");
                    const members = submission.groupMembers ?? [{ targetId: submission.targetId, canvasSegmentId: command.segmentId }];
                    started = await this.startPinnedSegmentVideo(publicCommand, expectedWorkflowRevisions,
                        Object.fromEntries(members.map(member => [member.canvasSegmentId, member.targetId])));
                } else started = await this.request("POST", "/canvas/generation", publicCommand);
            }
            taskId = attachedTask || String(started?.taskId || "");
            if (taskId !== requestedTaskId) throw new Error(`H3_RUN_NO_TASK: 段 ${segmentId} 未确认任务 ${requestedTaskId}`);
        } catch (error) {
            // A deterministic 4xx may precede task creation. Only a confirmed missing task
            // permits a new command (e.g. after the user fixes the invalid inputs).
            if (errText(error).startsWith("SEGMENT_REVIEW_CHANGED:") || errText(error).startsWith("SEGMENT_VIDEO_SNAPSHOT_MISMATCH:")) throw new RejectedVideoSubmission(errText(error));
            if (command.expectedWorkflowRevisions && errText(error).includes(WORKFLOW_REVISION_CHANGED)) {
                throw new RejectedVideoSubmission(`SEGMENT_VIDEO_SNAPSHOT_MISMATCH: ${errText(error)}`);
            }
            if (/^HTTP (400|401|403|404|422)\b/.test(errText(error)) && !errText(error).includes("TASK_HISTORY_PRUNED")) {
                try {
                    await this.request("GET", `/tasks/${encodeURIComponent(requestedTaskId)}`);
                } catch (lookupError) {
                    if (/^HTTP 404\b/.test(errText(lookupError))) throw new RejectedVideoSubmission(errText(error));
                }
            }
            throw error;
        }
        if (!this.store.commitCurrentJob(submitting, () => {
            this.store.markRunning(job.id, taskId);
            return true;
        })) {
            // Stop may win after the intent was saved but before POST returned the original task.
            const latest = this.store.job(job.id);
            if (latest && jobAttempts(latest.attempts_json).some(a => a.stoppedTaskId === taskId)
                && stopVideoReceipt(submitting, this.store.jobPayload(submitting))) {
                this.backgroundWork("segment stop receipt", this.deliverSegmentStop(submitting, this.store.jobPayload(submitting), taskId, submission));
            }
            throw new StaleClaimError();
        }
        const bound = this.store.job(job.id)!;
        const task = await this.waitTask(taskId, false, dramaId, bound, submission);
        if (!this.store.isCurrentJob(bound)) throw new StaleClaimError();
        if (submission.groupMembers) {
            const receipts = videoGroupReceipts(submission, task.clipEvents);
            const result = await this.settleVideoGroup(bound, submission, task, receipts);
            if (dramaId && receipts.some(receipt => !receipt.reused)) {
                this.chargeGeneration(dramaId, "video", task);
            }
            if (!result) {
                const archived = archivedParentFailure(taskId, task);
                if (archived) throw new RejectedVideoSubmission(archived);
                const correction = runnerCorrection(submission, task);
                if (correction) throw new MissingRunnerNode(correction);
                if (["succeeded", "success", "completed", "done"].includes(String(task.status))
                    || receipts.length) {
                    throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 原运行已产出，但组首缺少可核对成片回执，未重提");
                }
                const message = task.error || "组首生成未完成";
                if (command.expectedWorkflowRevisions && String(message).includes(WORKFLOW_REVISION_CHANGED)) {
                    throw new RejectedVideoSubmission(`SEGMENT_VIDEO_SNAPSHOT_MISMATCH: ${message}`);
                }
                if (task.status === "cancelled" || task.status === "canceled") {
                    throw new RejectedVideoSubmission(`TASK_${task.status.toUpperCase()}: ${message}`);
                }
                throw new RejectedVideoSubmission(`SEGMENT_VIDEO_GROUP_HEAD_FAILED: ${message}`);
            }
            return result;
        }
        // Exact reuse is not a new take or new spend, including a late clip_reused receipt.
        const { storageKey, durationMs, reused } = standaloneVideoOutput(submission, task);
        if (reused) {
            if (command.expectedWorkflowRevisions) throw new Error("SEGMENT_VIDEO_SNAPSHOT_MISMATCH: 固定工作流的生成没有执行计划，未采用旧结果");
            return { segmentId, nodeId: command.nodeId, taskId, reused: true, storageKey };
        }
        // 时长校准只认原回执的实测毫秒值，不用请求秒数猜。
        const requestedMs = submission.requestedMs;
        if (durationMs && requestedMs > 0 && Math.abs(durationMs - requestedMs) > 1000) {
            this.store.log(dramaId, `段 ${segmentId} 实测时长 ${durationMs}ms 与请求 ${requestedMs}ms 不一致，成片拼接以实测为准`, "warn", episodeId, job.id);
        }
        if (storageKey) await this.recordTakeVersion(episodeId, segmentId, "video", storageKey, taskId, durationMs, taskId);
        if (!this.store.isCurrentJob(bound)) throw new StaleClaimError();
        if (dramaId) this.chargeGeneration(dramaId, "video", task);
        return { segmentId, nodeId: command.nodeId, taskId, status: task?.status, durationMs, storageKey };
    }

    /** Each member is attributed by its own terminal event, never by media array position. */
    private async settleVideoGroup(job: JobRow, submission: VideoSubmission, task: Record<string, any>,
        receipts: ReturnType<typeof videoGroupReceipts>) {
        const taskId = String(task.id || "");
        const episodeId = String(job.episode_id || "");
        if (!taskId || !episodeId || taskId !== submission.command.idempotencyKey) return;
        for (const receipt of receipts) {
            if (!this.store.isCurrentJob(job)) throw new StaleClaimError();
            if (!receipt.reused) await this.recordTakeVersion(episodeId, receipt.targetId, "video",
                receipt.storageKey, receipt.childTaskId, receipt.durationMs, taskId);
        }
        // The head claim and exact queued siblings are updated under one store
        // lock. Never take over a sibling with its own immutable submission.
        const committed = this.store.commitCurrentJob(job, () => {
            const jobs = videoJobsByTarget(this.store.listEpisodeSegmentJobs(job.drama_id, episodeId), row => this.store.jobPayload(row));
            const byClip = new Map(receipts.map(receipt => [receipt.canvasSegmentId, receipt]));
            for (const member of submission.groupMembers ?? []) {
                if (member.targetId === submission.targetId) continue;
                const receipt = byClip.get(member.canvasSegmentId);
                const correction = !receipt && runnerCorrection(submission, task, member.canvasSegmentId);
                const archivedClip = task.result?.submissionReviewArchivedClip;
                const archived = !receipt && archivedClip?.nodeId === submission.command.nodeId && archivedClip.segmentId === member.canvasSegmentId
                    ? archivedParentFailure(taskId, task) : undefined;
                if (!receipt && !correction && !archived) continue;
                const peer = jobs.get(member.targetId);
                if (!peer || peer.status !== "queued" || peer.task_id || (job.started_at && peer.created_at > job.started_at)) continue;
                const payload = this.store.jobPayload(peer);
                if (payload.videoSubmission || payload.canvasSegmentId !== member.canvasSegmentId
                    || (payload.manualForceRegenerate && job.started_at && peer.updated_at > job.started_at)) continue;
                if (payload.expectedWorkflowRevisions !== undefined) {
                    try {
                        const peerPins = readWorkflowRevisionPins(payload.expectedWorkflowRevisions, [member.canvasSegmentId]);
                        if (receipt?.reused || !sameWorkflowPin(workflowPinFor(peerPins, member.canvasSegmentId),
                            workflowPinFor(submission.command.expectedWorkflowRevisions, member.canvasSegmentId))) continue;
                    } catch { continue; }
                }
                if (!receipt) {
                    const error = archived || String(correction);
                    const at = new Date().toISOString();
                    this.store.setSegmentJobState(peer.id, "failed", error, taskId, at);
                    if (archived) this.store.appendAttemptRecord(peer.id, { at, attempt: peer.attempt, error, taskId });
                    else this.store.setJobRecovery(peer.id, { runnerCorrection: MISSING_RUNNER_NODE });
                    continue;
                }
                this.store.setSegmentJobState(peer.id, "succeeded", null, receipt.childTaskId || taskId, new Date().toISOString());
                this.store.setJobRecovery(peer.id, { manualForceRegenerate: false, expectedWorkflowRevisions: undefined });
                this.store.appendAttemptRecord(peer.id, { at: new Date().toISOString(), attempt: peer.attempt, result: { ...receipt, taskId, groupHead: submission.targetId } });
            }
            return true;
        });
        if (!committed) throw new StaleClaimError();
        const head = receipts.find(receipt => receipt.targetId === submission.targetId);
        if (head) return { ...head, segmentId: head.targetId, nodeId: submission.command.nodeId, taskId, status: "succeeded", groupStatus: task.status };
    }

    /** video 段：H3 runFromCurrent → 轮询 task 至终态。 */
    private async runVideo(episodeId: string, job: JobRow): Promise<Record<string, unknown>> {
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const canvas = (episodeRes?.canvas || null) as Record<string, any> | null;
        if (!canvas?.id) throw new Error("EPISODE_CANVAS_MISSING");
        const canvasNodes: Array<Record<string, any>> = Array.isArray(canvas.nodes) ? canvas.nodes : [];
        // 拆镜编译后 segments 会分散到多个 H3 节点（按场景）。必须对每个有 segment 的节点
        // 各自跑 h3-run，只处理第一个会漏掉其余节点的 Clip（之前 video 段的核心 bug）。
        const h3Nodes = canvasNodes.filter(node =>
            String(node?.type || "").includes("h3") && Array.isArray(node?.metadata?.segments) && (node.metadata.segments as any[]).length > 0);
        if (!h3Nodes.length) throw new Error("H3_NODE_MISSING: 画布没有 H3 节点，先跑 script 段完成拆镜编译");

        const videoOpts = this.optionsOf(String(job.drama_id || ""));
        const selectedVideoModel = String(videoOpts.videoModel || "").trim();
        const videoParams: Record<string, unknown> = {};
        // 与单段视频同一口径：模型先写进每个 Clip，再由 h3-run 从 Clip 读取，
        // 不再把剧目模型当请求参数覆盖（那会撞 H3_UI_PARAMETER_MISMATCH）。
        if (selectedVideoModel) {
            const applied = await this.applyVideoModelToSegments(String(canvas.id),
                h3Nodes.map(node => ({ nodeId: String(node.id),
                    segmentIds: (Array.isArray(node?.metadata?.segments) ? node.metadata.segments : []).map((seg: any) => String(seg?.id || "")).filter(Boolean) })),
                selectedVideoModel, videoOpts.referenceLimit, { onlyWhenEmpty: true });
            // 全部段都已手选过模型时 applied=0 是正常情况：h3-run 会用各段自己的模型，
            // 不能因此判成「模型未写入」把整集视频挡死。
            if (!applied) this.store.log(String(job.drama_id || ""), `本集各段已有手选视频模型，保留段级选择（剧目默认 ${selectedVideoModel}）`);
            else this.store.log(String(job.drama_id || ""), `视频模型「${selectedVideoModel}」已补写到 ${applied} 段 Clip（已有手选模型的段不动）`);
        } else if (videoOpts.referenceLimit !== undefined) {
            videoParams.referenceLimit = videoOpts.referenceLimit;
        }
        const dramaId = String(job.drama_id || "");
        Object.assign(videoParams, await this.prepareVideoResolution(episodeId, dramaId, videoOpts,
            { canvasId: String(canvas.id), targets: h3Nodes }));
        const results: Array<Record<string, unknown>> = [];
        for (const node of h3Nodes) {
            // 暂停即停：不再为下一个 H3 节点提交新任务；已提交的那条会被 pause() 的取消扫描处理。
            await this.assertNotPaused(dramaId);
            const started = await this.request("POST", "/canvas/generation", {
                mode: "video",
                operation: "h3-run",
                projectId: canvas.id,
                nodeId: node.id,
                runFromCurrent: true,
                skipCompleted: true,
                ...(Object.keys(videoParams).length ? { params: videoParams } : {}),
            });
            const taskId = String(started?.taskId || "");
            if (!taskId) throw new Error(`H3_RUN_NO_TASK: 节点 ${node.id}`);
            this.store.markRunning(job.id, taskId);
            await this.assertNotPaused(dramaId, taskId);
            const task = await this.waitTask(taskId, false, dramaId);
            if (dramaId) this.chargeGeneration(dramaId, "video", task);
            results.push({ nodeId: node.id, taskId, status: task?.status, result: task?.result || null });
        }
        return { nodes: h3Nodes.length, results };
    }

    /** 成片真列双写（影策 final_resource_id/final_stale/subtitle_srt）；失败只留日志，不阻断主流程。 */
    private async writeFinalColumns(episodeId: string, patch: Record<string, unknown>): Promise<void> {
        try {
            await this.request("POST", `/drama/episodes/${encodeURIComponent(episodeId)}/final-resource`, patch);
        } catch (error) {
            this.store.log(episodeId, `成片真列双写失败（制作稿 JSON 仍是真值）：${errText(error)}`, "warn", episodeId);
        }
    }

    /** take 按 taskId 幂等。指定父回执时，写入失败只恢复该原任务，不能重生成。 */
    private async recordTakeVersion(episodeId: string, ownerId: string, kind: "video" | "final" | "cast",
        storageKey: string, taskId?: string, durationMs?: number | null, requiredByTaskId?: string): Promise<void> {
        try {
            await this.request("POST", "/drama/pipeline/takes/record", { episodeId, ownerId, kind, storageKey, taskId, durationMs });
        } catch (error) {
            this.store.log(episodeId, `take 版本记录失败：${errText(error)}`, "warn", episodeId);
            if (requiredByTaskId) throw new TaskObservationPending(requiredByTaskId);
        }
    }

    /** 合成只提交一次。重试写回时重新绑定原任务，决不拿新输入冒充原任务。 */
    private async runRender(episodeId: string, job: JobRow): Promise<Record<string, unknown>> {
        if (!this.commitRender) throw new Error("RENDER_UNAVAILABLE: 成片写回服务未就绪");
        const payload = this.store.jobPayload(job);
        // Ordinary production ends at a verified ordered selection, without encoding.
        // A previously admitted concat, frozen delivery or explicit sample render
        // retains its exact recovery/approval contract. Never invent a final file.
        const sampleNeedsFinal = (this.store.get(job.drama_id)?.review_mode === "sample" || this.optionsOf(job.drama_id).sampleMode) && this.isSampleEpisode(job.drama_id, episodeId);
        if (!this.autoFinalCompose && !payload.episodeRun && !sampleNeedsFinal && !hasSubmission(job, payload)) {
            await this.assertNotPaused(job.drama_id);
            const input = this.commitRender.readInputs(job);
            return { taskId: job.task_id, previewOnly: true, clips: input.clips.length, mediaSubmitted: false };
        }
        const priorInput = payload.renderInput as { taskId?: unknown; version?: unknown } | undefined;
        let taskId = String(payload.renderRecoveryTaskId || "");
        if (payload.renderSubmissionPending) throw new Error(RENDER_SUBMISSION_UNKNOWN);
        // An old job may have a bound task even if the success recovery key
        // was never written, or a retry cleared job.task_id. Observe it, never resubmit.
        const priorTaskId = String(job.task_id || priorInput?.taskId || payload.recoveryTaskId || "");
        const priorTaskFailed = priorTaskId && this.commitRender.taskDefinitelyFailed(priorTaskId);
        const legacy = priorInput?.version !== RENDER_INPUT_VERSION;
        if (!taskId && priorTaskId && (legacy || !priorTaskFailed)) taskId = priorTaskId;
        if (payload.renderRecoveryStorageKey || taskId) {
            if (!taskId) throw new Error("RENDER_RECOVERY_NO_TASK: 缺少合成任务凭证");
            if (!this.store.commitCurrentJob(job, () => {
                this.store.markRunning(job.id, taskId);
                return true;
            })) throw new TaskObservationPending(taskId);
        } else {
            const renderRules = await learnedRulesCompact(["render"], 1200);
            if (renderRules) this.store.log(job.drama_id, `剪辑与合成长期规则：${renderRules}`, "info");
            await this.assertNotPaused(job.drama_id);
            const initialRenderInput = this.commitRender.readInputs(job);
            const reusedFinal = await this.commitRender.reuseSelectedFinal(job, initialRenderInput);
            if (reusedFinal) return reusedFinal;
            // File validation can yield; use the current input after it returns.
            const renderInput = this.commitRender.readInputs(job);
            // 本地合成先冻结幂等键，进程退出后可按原键接回任务。旧 HTTP 入口仍用提交哨兵。
            const renderKey = renderInput.verification ? String(payload.renderKey || randomUUID()) : undefined;
            if (renderKey && !this.concat) throw new Error("未接入合成执行器");
            if (!this.store.commitCurrentJob(job, () => {
                this.store.setJobRecovery(job.id, { renderSubmissionPending: renderKey ? undefined : true, renderKey, renderInput, recoveryTaskId: undefined,
                    autoDialogueAuditRevision: automaticDialogueAuditEnabled() && this.store.get(job.drama_id)?.status === "running"
                        ? this.store.get(job.drama_id)?.revision : undefined, autoDialogueAuditAdmission: undefined });
                return true;
            })) throw new StaleClaimError();
            const submitting = this.store.job(job.id)!;
            try {
                const videos = renderInput.clips.map(clip => clip.storageKey);
                const durations = renderInput.clips.map(clip => clip.duration);
                if (renderInput.verification && renderKey && this.concat) {
                    taskId = (await this.concat.run(videos, "", "auto", renderKey, undefined, "sequence", durations, renderInput.verification)).id;
                } else {
                    const started = await this.request("POST", "/agent/video-concat/tasks", { videos, durations, layout: "sequence", longEdge: "auto" });
                    taskId = String(started?.task?.id || started?.taskId || "");
                }
            } catch (error) {
                if (!this.store.isCurrentJob(submitting)) throw new StaleClaimError();
                if (renderKey) throw error;
                if (/^HTTP (400|401|403|404|422)\b/.test(errText(error))) {
                    this.store.setJobRecovery(job.id, { renderSubmissionPending: undefined, renderInput: undefined });
                    throw error;
                }
                throw new Error(RENDER_SUBMISSION_UNKNOWN, { cause: error });
            }
            if (!taskId) throw new Error(RENDER_SUBMISSION_UNKNOWN);
            if (!this.store.commitCurrentJob(submitting, () => {
                this.store.markRunning(job.id, taskId);
                this.store.setJobRecovery(job.id, {
                    renderSubmissionPending: undefined,
                    renderKey: undefined,
                    renderInput: { ...renderInput, taskId },
                });
                return true;
            })) throw new TaskObservationPending(taskId);
        }
        if (!payload.renderRecoveryTaskId) {
            const bound = this.store.job(job.id);
            if (!bound || bound.task_id !== taskId) throw new TaskObservationPending(taskId);
            const task = await this.waitTask(taskId, true, job.drama_id, bound).catch(error => {
                if (!this.store.isCurrentJob(bound)) throw new StaleClaimError();
                if (legacy && priorTaskId && !(error instanceof TaskObservationPending)) {
                    throw new Error(`RENDER_RECOVERY_WRITEBACK_FAILED: 旧合成任务不可采用；保留原任务凭证。${errText(error)}`);
                }
                throw error;
            });
            const storageKey = task.result?.media?.storageKey;
            if (!storageKey || !this.store.commitCurrentJob(bound, () => {
                this.store.setJobRecovery(job.id, { renderRecoveryStorageKey: storageKey, renderRecoveryTaskId: taskId });
                return true;
            })) throw new TaskObservationPending(taskId);
        }
        const current = this.store.job(job.id);
        if (!current || current.task_id !== taskId) throw new TaskObservationPending(taskId);
        return this.finishRender(current);
    }

    private async finishRender(job: JobRow) {
        if (!this.commitRender) throw new Error("RENDER_UNAVAILABLE: 成片写回服务未就绪");
        const result = await this.commitRender(job).catch(error => {
            if (!this.store.isCurrentJob(job)) throw new TaskObservationPending(job.task_id!);
            throw new Error("RENDER_RECOVERY_WRITEBACK_FAILED: " + errText(error));
        });
        let restoredAssets = 0;
        try {
            const restored = await this.request("POST", "/drama/pipeline/assets/restore", { episodeId: job.episode_id });
            restoredAssets = Number(restored?.restored || 0);
        } catch (error) {
            this.store.log(job.drama_id, `资产参考图收尾对账失败（不阻断）：${errText(error)}`, "warn");
        }
        return { ...result, restoredAssets };
    }

    // ── 编译链 / 通用能力 ───────────────────────────────────────────────

    /**
     * assets 后投影：新版制作台不走编译门禁，直接发布带真图的源稿并同步段结构。
     * 旧实现在这里 compile/apply，缺图资产会被编译门禁放大成 ASSETS_COMPILE_FAILED 整集失败；
     * 参考图生成失败已由 cast_image 行单独记录，不需要再让编译把它变成二次故障。
     */
    private async promoteAssetsStage(episodeId: string, jobId?: string): Promise<void> {
        try {
            await this.syncCanvasDirect(episodeId);
            this.store.log(episodeId, `assets 后直接投影完成（episode=${episodeId}）`, "info", episodeId, jobId || null);
        } catch (error) {
            throw Object.assign(new Error(`ASSETS_SYNC_FAILED: ${errText(error)}`), { code: "ASSETS_SYNC_FAILED" });
        }
    }

    /** script 阶段的结构投影：publish + prepare-targets + sync-clips（新版制作台不走编译门禁）。 */
    private async syncCanvasDirect(episodeId: string, guard: () => void = () => {}): Promise<void> {
        const base = `/drama/episodes/${encodeURIComponent(episodeId)}/production`;
        // 批量建集只写 canvas_id=null，画布是懒创建的；改编拆镜是第一条真正触碰画布的阶段。
        guard();
        await this.request("POST", `/drama/episodes/${encodeURIComponent(episodeId)}/canvas/ensure`, { operationId: `pipeline-canvas-${episodeId}` });
        // 新版制作台不走编译门禁：重拆后段只有结构、提示词/参考图留给 prompts 阶段直接写 H3，
        // 不要求每段有 ready 的编译产物。旧的 compile/apply 会在段提示词尚未生成时以
        // COMPILE_BLOCKED(NOT_ACCEPTED / Picture 引用非媒体) 拦死整条改编链；发布源稿即可。
        let production = (await this.getProduction(episodeId)).production as any;
        guard();
        await this.request("POST", `${base}/publish`, {
            operationId: randomUUID(), expectedRevision: Number(production?.revision || 0), stage: "director",
        });
        production = (await this.getProduction(episodeId)).production as any;
        const readiness = await this.request("GET", `${base}/readiness`);
        const targets = rowsOf(readiness?.targets)
            .filter(target => String(target?.kind || "") === "segment" && String(target?.status || "") !== "blocked")
            .map(target => String(target?.id || "")).filter(Boolean);
        if (targets.length) {
            guard();
            await this.request("POST", `${base}/prepare-targets`, {
                expectedRevision: Number(production?.revision || 0), targets, operationId: `pipeline-prepare-${randomUUID()}`,
            });
        }
        // allowEmptySegment：重拆后段只有结构、prompt 留给 prompts 阶段，允许投影空段建 H3 节点。
        guard();
        await this.request("POST", `${base}/sync-clips`, { allowBlocked: true, allowEmptySegment: true });
    }

    private layeredSetting<T>(key: string, fallback: T): T {
        const value = this.store.runtimeSetting<T>(`storyboard.layers.${key}`);
        return value === undefined ? fallback : value;
    }

    /**
     * 分层拆镜调度：L0 切批 → L1 小 JSON 决策（批次回执 + 单批重试 + 模型降级）→ L3 合并 → 可选 L2 画面扩写。
     * 每批成功即落 runtime_settings 回执；dev 重载或网关强退后按摘要续跑未完成批次，永不重跑已成功批次。
     */
    private async runLayeredStoryboard(args: {
        input: LayeredInput;
        dramaId: string;
        episodeId: string;
        generateStoryboard: (prompt: string, phase: "storyboard" | "repair", directModel?: string, timeoutMs?: number) => Promise<string>;
        allowExpand: boolean;
        primaryModel?: string;
        modelKey?: string;
    }): Promise<{ demand: string; scenes: ChapterScenePlan[]; receiptKey: string; sourceDiagnostics?: SourceCoverageDiagnostic[]; semanticAudit?: SemanticAuditSummary }> {
        const { input, dramaId, episodeId, generateStoryboard } = args;
        const batches = buildStoryboardBatches(input);
        if (!batches.length) throw new Error("STORYBOARD_DEMAND_INVALID: 本集正文为空，无法拆镜");
        // Include the exact inputs and configured model identity; a user
        // changing a model, source or rule must not reuse an old paid response.
        const digest = createHash("sha256").update(JSON.stringify({
            version: input.originalSource ? 3 : 2, input, batches, primaryModel: args.primaryModel || "",
            modelKey: args.modelKey || "", expand: args.allowExpand,
            fallbacks: this.layeredSetting<string[]>("modelFallback", []),
        })).digest("hex").slice(0, 32);
        const receiptKey = `storyboard.layers.receipt.${episodeId}`;
        type Receipt = { digest: string; replies: DecisionReply[]; expansions: ExpansionItem[]; fullEpisodeReply?: boolean; semanticAudits?: Record<number, SemanticAuditReceipt>; expansionSourceHashes?: string[] };
        const latest = this.store.runtimeSetting<Receipt>(receiptKey);
        // The latest pointer is kept for compatibility, but a different source/model
        // must never erase the only recoverable copy of already paid batches.
        const historicalKey = (hash: string) => `${receiptKey}.history.${hash}`;
        if (latest?.digest && latest.digest !== digest) {
            this.store.saveRuntimeSetting(historicalKey(latest.digest), latest);
        }
        const prior = latest?.digest === digest ? latest : this.store.runtimeSetting<Receipt>(historicalKey(digest));
        const receipt: Receipt = prior?.digest === digest
            ? { digest, replies: [...prior.replies], expansions: [...(prior.expansions || [])], fullEpisodeReply: prior.fullEpisodeReply, semanticAudits: { ...(prior.semanticAudits || {}) }, expansionSourceHashes: prior.expansionSourceHashes }
            : { digest, replies: [], expansions: [] };
        if (prior?.digest === digest && latest?.digest !== digest) this.store.saveRuntimeSetting(receiptKey, receipt);
        const fallbacks = this.layeredSetting<string[]>("modelFallback", [])
            .filter((model): model is string => typeof model === "string" && Boolean(model.trim()));
        const timeoutMs = this.layeredSetting<number>("decisionTimeoutMs", 300_000);
        const primaryModel = String(args.primaryModel || "").trim();
        let fullEpisodeReply = receipt.fullEpisodeReply === true;
        for (const batch of batches) {
            if (receipt.replies[batch.index] || fullEpisodeReply) continue;
            const anchor = batch.index > 0 && receipt.replies.length
                ? lastAnchorOf(mergeDecisionReplies(receipt.replies.slice(0, batch.index), batches, input).scenes)
                : undefined;
            const prompt = buildDecisionPrompt(input, batch, anchor);
            const promptText = [prompt.system, "", prompt.user].join("\n");
            let lastError = "";
            let lastRaw = "";
            const acceptReply = (raw: string, model: string) => {
                const parsed = mergeDecisionReplies([{ batchIndex: batch.index, raw, model }], [batch], input);
                receipt.replies[batch.index] = { batchIndex: batch.index, raw, model };
                const norm = (value: unknown) => String(value || "").replace(/[\s\p{P}]/gu, "");
                const actions = parsed.scenes.flatMap(scene => scene.beats.map(beat => norm([beat.title, beat.action || beat.visual, beat.dialogue, beat.sourceQuote].join(" "))));
                // Shot count alone cannot prove the first reply covers the whole
                // episode. Require a literal excerpt from every later batch,
                // in order, before skipping/persisting remaining batches.
                let position = 0;
                const coversLaterBatches = batches.slice(1).every(later => {
                    const normalized = norm(later.bodyText);
                    if (normalized.length < 8) return false;
                    const tail = normalized.slice(-Math.min(16, normalized.length));
                    const at = actions.findIndex((action, index) => index >= position && action.includes(tail));
                    if (at < 0) return false;
                    position = at + 1;
                    return true;
                });
                if (!batch.originalSpan && batch.index === 0 && batches.length > 1 && coversLaterBatches && parsed.scenes.reduce((sum, scene) => sum + scene.beats.length, 0) >= batches.reduce((sum, b) => sum + b.expectedShots, 0)) {
                    fullEpisodeReply = true;
                    receipt.fullEpisodeReply = true;
                }
                this.store.saveRuntimeSetting(receiptKey, receipt);
            };
            const candidates = [...new Set([primaryModel, ...fallbacks, ...(primaryModel ? [""] : [])])];
            candidateLoop: for (const directModel of candidates) {
                for (let attempt = 1; attempt <= 2; attempt++) {
                    try {
                        const raw = await generateStoryboard(promptText, "storyboard", directModel || undefined, timeoutMs);
                        lastRaw = raw;
                        // 单批解析：弱模型回包不合格走格式修复，已成功批次回执不重跑。
                        acceptReply(raw, directModel || "primary");
                        lastError = "";
                        break candidateLoop;
                    } catch (error) {
                        if (error instanceof StaleClaimError) throw error;
                        lastError = error instanceof Error ? error.message : String(error);
                        // 只对瞬时执行故障同模型重试一次；结构错误不重复烧 token，交给下面的有界修复。
                        const transient = /会话创建失败|Internal error|code=-32603|TASK_TIMEOUT|ECONN|ETIMEDOUT|socket hang/i.test(lastError);
                        // An invalid completed reply is not a service outage.
                        // Preserve it for one focused repair instead of paying
                        // each backup model to generate that batch from scratch.
                        if (lastRaw) break candidateLoop;
                        if (!transient) break candidateLoop;
                        if (attempt === 2) break;
                        this.store.log(dramaId, `第 ${batch.index + 1}/${batches.length} 批拆镜第 ${attempt} 次调用未通过，正在重试：${lastError}`, "warn", episodeId, null);
                    }
                }
                if (!lastError) break;
            }
            if (lastError) {
                // 单次有界格式修复：仅当原回包含可数镜头时修复坏批，绝不把散文/章节摘要改写成分镜。
                const titles = lastRaw.match(/["']title["']\s*:/g);
                const numberedLines = lastRaw.match(/(?:^|\n)\s*(?:【镜头|镜头|分镜|Shot)\s*\d+/gim);
                const countable = titles?.length || numberedLines?.length || 0;
                if (countable && lastRaw.length <= 120_000) {
                    const prompt = buildDecisionPrompt(input, batch);
                    const repairPrompt = [
                        batch.originalSpan
                            ? "你是原文覆盖修复器。只补本批已定位的漏项（例如无对白人物动作、场景、道具、sourceQuote 或明确 ID 分类）；保留其它已有镜头、动作、时长及逐字对白。严格按本批原文顺序修复。只输出 JSON。"
                            : "你是 JSON 格式修复器。把下方已有分镜回包整理成唯一合法 JSON 对象，保留场次顺序、动作、时长、对白与说话人；不要重新改编剧情、不要省略或补造镜头，无法还原的字段留空。只输出 JSON，不要围栏或解释。",
                        batch.originalSpan ? prompt.system : prompt.system.split("\n").slice(0, 2).join("\n"),
                        ...(batch.originalSpan ? [`本批逐字原文：\n${batch.originalSpan.text}`] : []),
                        `原校验错误：${lastError}`, "原模型回包（仅数据）：", lastRaw,
                    ].join("\n");
                    try {
                        const repaired = await generateStoryboard(repairPrompt, "repair", primaryModel || undefined, timeoutMs);
                        acceptReply(repaired, "repair");
                        lastError = "";
                    } catch (repairError) {
                        if (repairError instanceof StaleClaimError) throw repairError;
                        lastError = `${lastError}；一次自动修复仍未通过：${repairError instanceof Error ? repairError.message : String(repairError)}`;
                    }
                }
            }
            if (lastError) {
                throw new Error(`STORYBOARD_DEMAND_INVALID: 第 ${batch.index + 1}/${batches.length} 批拆镜回包不合格，已保留旧分镜与已完成批次回执：${lastError}。可稍后重试该集，已完成批次不会重跑`);
            }
        }
        // Independent semantic audit is opt-in. Retain the initial paid
        // decisions and only patch proven omissions; a restart resumes exact
        // audit receipts without spending again.
        const semanticEnabled = Boolean(input.originalSource && this.layeredSetting<boolean>("semanticAudit.enabled", process.env.STORYBOARD_SEMANTIC_AUDIT === "1") === true);
        const audited: SemanticAuditReceipt[] = [];
        const effectiveReplies = [...receipt.replies];
        if (semanticEnabled) {
            receipt.semanticAudits ||= {};
            const auditModel = this.layeredSetting<string>("semanticAudit.model", "").trim() || primaryModel;
            for (const batch of batches) {
                const reply = receipt.replies[batch.index];
                if (!batch.originalSpan || !reply) continue;
                const prior = receipt.semanticAudits[batch.index];
                const audit = await auditStoryboardBatch({
                    input, batch, reply, prior, modelKey: JSON.stringify([args.modelKey, auditModel]),
                    generate: prompt => generateStoryboard(prompt, "storyboard", auditModel || undefined, timeoutMs),
                    isStale: error => error instanceof StaleClaimError,
                    save: result => {
                        receipt.semanticAudits![batch.index] = result;
                        this.store.saveRuntimeSetting(receiptKey, receipt);
                    },
                });
                if (audit.repairedRaw) effectiveReplies[batch.index] = { ...reply, raw: audit.repairedRaw };
                audited.push(audit);
                if (audit.status === "review_required") this.store.log(dramaId,
                    `第 ${batch.index + 1} 批语义核对待复核：${audit.detail || audit.verdict?.review.map(item => item.reason).join(" / ") || "审查未完成"}`, "warn", episodeId, null);
            }
        }
        const semanticAudit = summarizeSemanticAudits(audited, semanticEnabled);
        const merged = mergeDecisionReplies(effectiveReplies.filter(Boolean), batches.slice(0, effectiveReplies.length), input);
        const sourceDiagnostics = batches.flatMap(batch => {
            const reply = effectiveReplies[batch.index];
            if (!batch.originalSpan || !reply) return [];
            const parsed = mergeDecisionReplies([reply], [batch], input);
            return sourceMentionDiagnostics(batch.originalSpan, parsed.scenes, batch.index, input);
        });
        let scenes = merged.scenes;
        if (scenes.length < 2 && !input.timedShotCount) {
            this.store.log(dramaId, "分层拆镜合并后不足两场，请核对本集分场正文或剧本场次设置", "warn", episodeId, null);
        }
        if (args.allowExpand && this.layeredSetting<boolean>("expand.inline", false)) {
            // Audit changes do not invalidate unrelated paid expansions. An
            // older receipt without hashes is anchored to the original L1 decisions.
            if (input.originalSource) {
                const hashes = (sourceScenes: ChapterScenePlan[]) => sourceScenes.flatMap(scene => scene.beats.map(beat =>
                    createHash("sha256").update(JSON.stringify([scene.environmentId, beat])).digest("hex")));
                const nextHashes = hashes(scenes);
                const oldHashes = receipt.expansionSourceHashes || hashes(mergeDecisionReplies(receipt.replies.filter(Boolean), batches, input).scenes);
                receipt.expansions = receipt.expansions.filter(item => oldHashes[item.index] === nextHashes[item.index]);
                receipt.expansionSourceHashes = nextHashes;
                this.store.saveRuntimeSetting(receiptKey, receipt);
            }
            const targets: ExpansionTarget[] = flattenShots(scenes);
            const expansionBatches = buildExpansionBatches(targets);
            for (const group of expansionBatches) {
                const pending = group.targets.filter(target => !receipt.expansions.some(item => item.index === target.globalIndex));
                if (!pending.length) continue;
                const anchorTarget = group.anchorFromGlobalIndex !== undefined
                    ? targets.find(target => target.globalIndex === group.anchorFromGlobalIndex) : undefined;
                const anchorItem = group.anchorFromGlobalIndex !== undefined
                    ? receipt.expansions.find(item => item.index === group.anchorFromGlobalIndex) : undefined;
                const anchor: ShotAnchor | undefined = anchorTarget ? {
                    sceneName: anchorTarget.sceneName,
                    environmentId: anchorTarget.environmentId,
                    title: anchorTarget.title,
                    action: anchorTarget.action,
                    dialogue: anchorTarget.dialogue,
                    imagePrompt: anchorItem?.imagePrompt || "",
                } : undefined;
                const prompt = buildExpansionPrompt(input, pending, anchor);
                const promptText = [prompt.system, "", prompt.user].join("\n");
                const allowed = new Set(pending.map(target => target.globalIndex));
                try {
                    // Hermes ACP 会话创建偶发 -32603 / 回包抖动属于瞬时故障，
                    // 给扩写批有界重试，避免半集镜头缺画面提示词；暂停/失权不重试。
                    const maxAttempts = 3;
                    let expansions: ReturnType<typeof parseExpansionReply> = [];
                    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
                        try {
                            const raw = await generateStoryboard(promptText, "storyboard", primaryModel || undefined, timeoutMs);
                            expansions = parseExpansionReply(raw, allowed);
                            break;
                        } catch (error) {
                            if (error instanceof StaleClaimError || attempt === maxAttempts) throw error;
                            const detail = error instanceof Error ? error.message : String(error);
                            if (!/会话创建失败|Internal error|code=-32603|TASK_TIMEOUT|ECONN|ETIMEDOUT|socket hang/i.test(detail)) throw error;
                            this.store.log(dramaId, `第 ${pending[0].globalIndex + 1} 镜起画面扩写第 ${attempt} 次未通过，正在重试：${detail}`, "warn", episodeId, null);
                        }
                    }
                    receipt.expansions.push(...expansions);
                    this.store.saveRuntimeSetting(receiptKey, receipt);
                } catch (error) {
                    // 扩写是质量增强层：重试耗尽仍不阻断已合格的分镜结构，但必须留下可观测诊断。
                    const detail = error instanceof Error ? error.message : String(error);
                    this.store.log(dramaId, `第 ${pending[0].globalIndex + 1} 镜起画面扩写未通过，保留可拍性诊断：${detail}`, "warn", episodeId, null);
                }
            }
            scenes = applyExpansion(scenes, receipt.expansions);
        }
        return { demand: merged.demand, scenes, receiptKey, ...(input.originalSource ? { sourceDiagnostics, semanticAudit } : {}) };
    }

    /**
     * 文本生成子任务。jobId 是所属流水线作业：拿到 taskId 后立刻写回 job.task_id，
     * 让队列详情能按本作业关联日志/结果（不再拿整集统计冒充）。
     * 注意：一个阶段作业可能派生多个文本任务（逐段 writer/精简），task_id 只有一列且
     * markRunning 是覆盖写 → runtimeTaskId 语义是「最近一次子任务」，追不到全部子任务。
     * markRunning 自身带 status='running' 条件，暂停/重排后的迟到写不会复活作业。
     */
    private async generateText(prompt: string, overrides?: { model?: string; reasoningEffort?: string; promptRecoveryKind?: "prompt" | "dialogue"; directModel?: string; timeoutMs?: number; exactTaskId?: string }, dramaId?: string, jobId?: string, scriptGuard?: () => void, onAccepted?: (taskId: string, model: string, confirmed: boolean) => void): Promise<string> {
        // 导演引擎模型第一优先；降级链用 directModel 显式指定具体模型，绕开导演引擎覆盖。resolveTextModel 也接受步骤模型作回退（导演引擎没配时用它）。
        const model = String(overrides?.directModel || "").trim()
            || this.resolveTextModel?.(String(overrides?.model || "").trim())
            || String(overrides?.model || "").trim();
        if (!model) throw new Error("PIPELINE_TEXT_MODEL_MISSING: 请在设置里选择文本模型");
        const effort = String(overrides?.reasoningEffort || "").trim();
        // 不传 task 级幂等键：曾按 (jobId,model,prompt) 派生 idempotencyKey，结果人工重试
        // 命中同一 key、generation-service 复用旧的 failed task，作业永远熔断在 attempt 上限。
        // 断连恢复改由会话消息（recoverOutput）承担，不依赖 task id 复用。
        const claim = this.promptClaim.getStore();
        const requireCurrent = () => {
            const owner = claim?.episode_id || (jobId && this.store.job(jobId)?.episode_id);
            if (owner && this.store.agentEpisodeHeld(owner)) throw new Error("EXECUTION_ONLY_CREATIVE_CALL: 作者持有本集，不发起文字调用");
            scriptGuard?.();
            if (claim) this.assertPromptClaim(claim, String(this.store.jobPayload(claim).segmentId));
        };
        requireCurrent();
        let textSubmissionId: string | undefined = overrides?.exactTaskId;
        if (claim && this.versionedReview()) {
            textSubmissionId = `canvas-text-${randomUUID()}`;
            const active = this.assertPromptClaim(claim, String(this.store.jobPayload(claim).segmentId));
            if (!this.store.commitCurrentJob(active, () => {
                this.store.setJobRecovery(active.id, { promptSubmissionId: textSubmissionId, promptRecoveryKind: overrides?.promptRecoveryKind || "prompt" });
                // Persist exact requested task identity before the HTTP boundary.
                this.store.markRunning(active.id, textSubmissionId!);
                return true;
            })) throw new StaleClaimError();
        }
        let started: any;
        try {
            started = await this.request("POST", "/canvas/generation", {
                mode: "text",
                model,
                prompt,
                count: 1,
                ...(textSubmissionId ? { idempotencyKey: textSubmissionId } : {}),
                ...(effort && effort !== "auto" ? { params: { reasoningEffort: effort } } : {}),
            });
        } catch (error) {
            if (textSubmissionId && claim) throw new TaskObservationPending(textSubmissionId);
            if (overrides?.exactTaskId) throw new Error("ASSET_SCAN_REVIEW_REQUIRED: 原文扫描请求结果未知，保留任务 "+textSubmissionId);
            throw error;
        }

        const taskId = String(started?.taskId || "");
        if (textSubmissionId && taskId !== textSubmissionId) {
            if (claim) throw new TaskObservationPending(textSubmissionId);
            throw new Error("ASSET_SCAN_REVIEW_REQUIRED: 原文扫描任务标识不符，保留 "+textSubmissionId);
        }
        if (!taskId) throw new Error("TEXT_GENERATION_NO_TASK");
        try { requireCurrent(); } catch (error) {
            // The POST itself returned this ID: a stop/takeover in flight must never bind
            // the old response into the new attempt (or start another writer).
            if (claim && started.taskId === taskId) {
                const scoped = { ...claim, task_id: taskId };
                this.backgroundWork("segment stop receipt", this.deliverSegmentStop(scoped, this.store.jobPayload(claim), taskId, undefined, "", taskId));
            }
            throw error;
        }
        if (jobId) this.store.markRunning(jobId, taskId);
        const acceptedModel = textOf(started?.task?.model) || textOf(started?.task?.input?.model);
        onAccepted?.(taskId, acceptedModel || model, Boolean(acceptedModel));
        await this.assertNotPaused(dramaId || "", taskId);
        // 等待外部模型任务期间让出 text 池槽位：槽位按「请求」而非「长作业」占用，
        // 多个集的分场/拆镜可以同时等各自的 LLM，而不互相堵在作业池里。
        const task = await this.yieldTextPoolWhile(dramaId || "", () => this.waitTask(taskId, false, dramaId,
            textSubmissionId && jobId ? this.store.job(jobId) : undefined, undefined, overrides?.timeoutMs));
        if (dramaId) this.chargeGeneration(dramaId, "text", task);
        scriptGuard?.();
        const text = (Array.isArray(task?.result?.texts) ? task.result.texts : [])
            .map((item: any) => String(item?.content || "")).join("\n").trim();
        if (!text) throw new Error("TEXT_GENERATION_EMPTY");
        return text;
    }

    /**
     * 等待外部模型任务期间临时让出 text 池槽位：槽位按「请求」而非「长作业」占用，
     * 多个集的分场/拆镜可以同时等各自的 LLM，而不互相堵在作业池里。
     * 让出计数必须入 occupancy 真值：refreshPipelineOccupancy 每 tick 从 DB 重建，
     * 作业行在任务成功前一直 running 占槽，不扣让出计数就会把 -1 抹掉，finally 的
     * 还槽等待（concurrency=1 时 1>=1 恒真）变成死循环，写回永远跑不到。
     */
    private yieldedTextSlots = 0;
    private async yieldTextPoolWhile<T>(dramaId: string, during: () => Promise<T>): Promise<T> {
        if (this.poolRunning.text <= 0) return during();
        this.poolRunning.text -= 1;
        this.yieldedTextSlots += 1;
        try {
            return await during();
        } finally {
            this.yieldedTextSlots = Math.max(0, this.yieldedTextSlots - 1);
            const limit = this.poolLimitOf(dramaId, "text");
            while (this.poolRunning.text >= limit) await this.sleep(250);
            this.poolRunning.text += 1;
        }
    }

    /** 源剧本无对白时运行期内存派生；失败/解析失败一律 []，不写回 draft.source.utterances。
     *  jobId：仅用于把派生文本任务的 task_id 写回作业（不是本集/本作业全部任务）。 */
    private async deriveUtterancesForPrompts(args: {
        segments: Array<Record<string, any>>;
        shotById: Map<string, Record<string, any>>;
        source: Record<string, any>;
        promptOpts: DramaPipelineRuntimeOptions;
        dramaId: string;
        jobId?: string;
    }): Promise<Array<Record<string, any>>> {
        const { segments, shotById, source, promptOpts, dramaId, jobId } = args;
        const requestedShotIds = new Set(segments.flatMap(segment => Array.isArray(segment.shot_ids) ? segment.shot_ids.map(String) : []));
        const names = knownCharacterNames(source, Array.from(shotById.values()).filter(shot => requestedShotIds.has(String(shot.id))));
        const shotRefs = flattenPromptShots(segments, shotById, names);
        if (!names.length || !shotRefs.length) {
            this.store.log(dramaId, "源剧本无对白且无可用的已知角色/镜头素材，跳过运行期补对白", "warn");
            return [];
        }
        try {
            // model = promptOpts.videoPromptModel（空则 generateText 内部回退 resolveTextModel）
            // reasoningEffort = promptOpts.textThinking?.prompt（与 writer/condense 同源）
            const raw = await this.generateText([DIALOGUE_SYSTEM_PROMPT, "", buildDialogueUserPrompt(shotRefs, names)].join("\n"), {
                model: promptOpts.videoPromptModel,
                reasoningEffort: promptOpts.textThinking?.prompt,
                promptRecoveryKind: "dialogue",
            }, dramaId, jobId);
            const derived = parseDerivedUtterances(raw, shotRefs, names, source);
            this.store.log(dramaId, `运行期补对白：${derived.length}/${shotRefs.length} 个镜头（仅内存，不写回制作稿）`);
            return derived;
        } catch (error) {
            if (error instanceof TaskObservationPending || error instanceof StaleClaimError) throw error;
            this.store.log(dramaId, `运行期补对白失败，保持无对白继续写提示词：${errText(error)}`, "warn");
            return [];
        }
    }

    /** 段是否真有可用参考图：画布 H3 段绑定是视频生成真值；t2v 不消费参考图。 */
    private hasRealReferenceBindings(target: { referenceBindings?: unknown; refItems?: unknown; taskMode?: string }): boolean {
        if (String(target?.taskMode || "").toLowerCase() === "t2v") return false;
        const bindings = Array.isArray(target.referenceBindings) ? target.referenceBindings : [];
        const items = Array.isArray(target.refItems) ? target.refItems : [];
        const active = items.length ? items : bindings;   // refItems 是 UI 勾选后的生效集合
        return active.some((item: any) => item && item.enabled !== false && String(item.storageKey || "").trim() !== "");
    }

    /**
     * C5 精简循环（对齐影策 condenseSegmentPrompt）：超 maxChars 时反复让文本模型精简，
     * 不截断（截断会丢末尾镜头与台词）；精简结果没变短/为空即停，最多 PROMPT_CONDENSE_ATTEMPTS 次。
     * writer(text, limit) 负责调文本模型并返回精简后的正文（已 cleanWrittenPrompt）。
     */
    async condensePromptToLimit(
        text: string,
        maxChars: number | undefined,
        writer: (text: string, limit: number) => Promise<string>,
    ): Promise<{ text: string; count: number; check: PromptLengthCheck }> {
        let current = text;
        let count = 0;
        let check = checkPromptLength(current, maxChars);
        while (!check.ok && count < PROMPT_CONDENSE_ATTEMPTS) {
            let next: string;
            try {
                next = await writer(current, check.maxChars);
            } catch {
                break; // 精简任务提交/执行失败：保留上一版，不无限重试
            }
            if (!next || Array.from(next).length >= Array.from(current).length) break;
            if (isH3Prompt(current) && !validH3Condensation(current, next)) break;
            current = next;
            count += 1;
            check = checkPromptLength(current, maxChars);
        }
        return { text: current, count, check };
    }

    /** 轮询画布/agent 任务；agent=true 走 /agent/runtime/tasks/:id，否则走 /tasks/:id。 */
    private async waitTask(taskId: string, agent: boolean, dramaId?: string, job?: JobRow, videoSubmission?: VideoSubmission, timeoutMs = TASK_TIMEOUT_MS): Promise<Record<string, any>> {
        const path = agent ? `/agent/runtime/tasks/${encodeURIComponent(taskId)}` : `/tasks/${encodeURIComponent(taskId)}`;
        const observe = job?.kind === "segment_video" || job?.kind === "render" || job?.kind === "segment_prompt";
        const deadline = Date.now() + Math.max(1_000, timeoutMs);
        while (Date.now() < deadline) {
            // Process shutdown is not a cancellation or a failed submission.
            // A bound video/render job can be observed again after restart
            // with its exact task ID; don't wait for the engine to finish.
            if (observe && this.stopped && this.runTokens.has(job!.id)) throw new TaskObservationPending(taskId);
            if (job?.id && (job.kind === "segment_video" || job.kind === "segment_prompt") && this.store.job(job.id)?.status === "canceled") throw new StaleClaimError();
            // 暂停不再中断已派发作业的等待（影策：暂停后任务照常完成并回写）。
            let task: Record<string, any>;
            try {
                const response = await this.request("GET", path);
                task = (response?.task || {}) as Record<string, any>;
                if (videoSubmission) task = { ...task, clipEvents: response?.events };
            }
            catch (error) {
                if (observe) throw new TaskObservationPending(taskId);
                throw error;
            }
            const status = String(task.status || "");
            if (observe && (!status || (task.id && task.id !== taskId)
                || (videoSubmission && !matchesVideoTask(videoSubmission, task))
                || (job.kind === "render" && (task.id !== taskId || task.kind !== "video-concat"))
                || (job.kind === "segment_prompt" && (task.id !== taskId || !["canvas-text","canvas-browser-script"].includes(String(task.kind)))))) throw new TaskObservationPending(taskId);
            if (["succeeded", "success", "completed", "done"].includes(status)) return task;
            if (["failed", "error", "canceled", "cancelled", "interrupted"].includes(status)) {
                const archived = archivedParentFailure(taskId, task);
                if (archived) {
                    if (videoSubmission?.groupMembers) return task; // still recover confirmed individual outputs
                    throw new RejectedVideoSubmission(archived);
                }
                const correction = videoSubmission && runnerCorrection(videoSubmission, task);
                if (!correction && observe && isLegacyTaskObservationError(task.error)) throw new TaskObservationPending(taskId);
                if (videoSubmission?.groupMembers) return task;
                if (correction) throw new MissingRunnerNode(correction);
                const message = `TASK_${status.toUpperCase()}: ${task?.error || status}`;
                if (job?.kind === "segment_video") throw new RejectedVideoSubmission(
                    videoSubmission?.command.expectedWorkflowRevisions && message.includes(WORKFLOW_REVISION_CHANGED)
                        ? `SEGMENT_VIDEO_SNAPSHOT_MISMATCH: ${message}` : message);
                throw new Error(message);
            }
            await this.sleep(TASK_POLL_MS);
        }
        if (observe) throw new TaskObservationPending(taskId);
        throw new Error("TASK_TIMEOUT");
    }

    // ── 闸门操作 / 状态 ─────────────────────────────────────────────────

    /** Legacy draft markers are historical only; no automatic authorization. */
    private async reconcileReviewApprovals(_dramaId: string): Promise<void> {
        // A mutable production workflow field is not an approval receipt.
        // Current effective approvals are derived by reviewGates, including after restart.
    }

    /**
     * 审批放行，带前置校验（对齐影策 drama_actions.go:210 ApproveDramaEpisode）：
     * - 实际启用样片模式时，第1集的成片必须先合成写回；
     * - every 模式（没有样片模式覆盖）的所有集，提示词作业未 succeeded → 拒绝
     *   「所有剧情段视频提示词就绪后才能确认」。
     * 作业成功记录就是影策 finalResource / dramaPromptReady 在本地的真值源，不另造数据。
     * skipReadinessCheck 仅供持久化 reviewApproval 的对账恢复：真值是制作稿里已批准的
     * approvedAt，而不是本地作业进度，老数据/直接改稿也可能没有对应作业记录。
     */
    approve(dramaId: string, episodeId: string, opts?: { skipReadinessCheck?: boolean; kind?: "content" | "sample"; expectedFingerprint?: string; operationId?: string }): ReviewReceipt | void {
        if (this.versionedReview()) return this.approveCurrentContent(dramaId, episodeId, opts);
        const reviewMode = this.store.get(dramaId)?.review_mode || "auto";
        const usesSampleReview = reviewMode === "sample" || Boolean(this.optionsOf(dramaId).sampleMode);
        const approvingSample = usesSampleReview && this.isSampleEpisode(dramaId, episodeId);
        if (!opts?.skipReadinessCheck) this.assertApproveReady(dramaId, episodeId, reviewMode, usesSampleReview, approvingSample);
        // 先落持久化表（重启不丢），再更新内存镜像与唤醒调度。
        this.store.addApproval(dramaId, "approve", episodeId);
        if (!this.approvals.has(dramaId)) this.approvals.set(dramaId, new Set());
        this.approvals.get(dramaId)!.add(episodeId);
        // A first-episode approval in every/auto is never a sample approval.
        if (approvingSample && (!opts?.skipReadinessCheck || this.hasSampleRender(dramaId, episodeId))) {
            this.store.addApproval(dramaId, "approve", SAMPLE_APPROVED_TARGET);
            this.approvals.get(dramaId)!.add(SAMPLE_APPROVED_TARGET);
        }
        this.store.log(dramaId, `审批放行 episode=${episodeId}（已持久化）`);
        // Approval updates only its receipt; a paused drama stays paused.
        if (opts?.skipReadinessCheck) this.wake(dramaId); else this.requestDramaWork(dramaId);
    }

    /**
     * 撤销审批（对应制作稿 reviewApproval.approved=false / revokedAt）。
     * 与 approve 对称地同时清持久化表与内存镜像；撤销样片必须一并清全局哨兵，
     * 否则其余集仍会被 isSampleApproved 判定为已放行。
     */
    private approveCurrentContent(dramaId: string, episodeId: string, opts?: {kind?: "content" | "sample"; expectedFingerprint?: string; operationId?: string}): ReviewReceipt {
        let replayed = false;
        const receipt = this.store.reviewTransaction(() => {
            const owner = this.store.episodeOwner(dramaId, episodeId);
            if (!owner) throw new ReviewConflict("REVIEW_OWNER_MISMATCH", "分集不属于当前剧目");
            const mode = this.store.get(dramaId)?.review_mode || "auto";
            const sample = mode === "sample" || Boolean(this.optionsOf(dramaId).sampleMode);
            const kind = sample && owner.episode_number === 1 ? "sample" : "content";
            const operationId = opts?.operationId || randomUUID();
            const prior = this.store.reviewOperation(operationId);
            if (prior) {
                if (prior.dramaId !== dramaId || prior.episodeId !== episodeId || prior.kind !== (opts?.kind ?? kind)
                    || prior.fingerprint !== opts?.expectedFingerprint)
                    throw new ReviewConflict("REVIEW_OPERATION_CONFLICT", "审批操作编号已用于另一请求");
                replayed = true;
                return prior;
            }
            if (opts?.kind !== kind || !opts.expectedFingerprint) throw new ReviewConflict("REVIEW_VERSION_REQUIRED", "请刷新制作台后确认当前内容");
            const readiness = this.queueIndex(this.store.listJobs(dramaId)).episodeReadiness(episodeId);
            const fingerprint = kind === "sample" ? this.selectedSampleFingerprint(dramaId, episodeId) : readiness.contentFingerprint;
            if (!fingerprint || (kind === "content" && !readiness.ready))
                throw new ReviewConflict("REVIEW_CONTENT_NOT_READY", kind === "sample" ? "样片完成后才能确认样片" : "所有剧情段视频提示词就绪后才能确认", readiness);
            if (fingerprint !== opts.expectedFingerprint) throw new ReviewConflict("REVIEW_CONTENT_CHANGED", "审阅内容已变化，请核对当前分镜", readiness);
            const value: ReviewReceipt = { operationId, dramaId, episodeId, kind, fingerprint,
                segments: Object.fromEntries(readiness.segments.map(segment => [segment.segmentId, segment.contentFingerprint || ""])),
                approvedAt: new Date().toISOString() };
            this.store.recordReview(value);
            // A compatible untyped row is only an audit projection. The
            // production scheduler never trusts it without the typed receipt.
            this.store.addApproval(dramaId, "approve", episodeId);
            if (kind === "sample") this.store.addApproval(dramaId, "approve", SAMPLE_APPROVED_TARGET);
            this.store.log(dramaId, `审批放行 episode=${episodeId} kind=${kind}（内容已核对）`);
            return value;
        });
        // A committed approval is successful independently of engine health.
        // Never report a failed approval after a later resume throws.
        if (!replayed && !receipt.revokedAt) {
            try { this.requestDramaWork(dramaId); }
            catch (error) { this.store.log(dramaId, `审批已保存，等待恢复制作：${errText(error)}`, "warn", episodeId); }
        }
        return receipt;
    }

    revokeApproval(dramaId: string, episodeId: string): void {
        if (this.versionedReview()) {
            this.store.reviewTransaction(() => {
                const owner = this.store.episodeOwner(dramaId, episodeId);
                if (!owner) throw new ReviewConflict("REVIEW_OWNER_MISMATCH", "分集不属于当前剧目");
                this.store.revokeReviews(dramaId, episodeId);
                this.store.removeApproval(dramaId, "approve", episodeId);
                if (owner.episode_number === 1) this.store.removeApproval(dramaId, "approve", SAMPLE_APPROVED_TARGET);
            });
            this.wake(dramaId);
            return;
        }
        this.store.removeApproval(dramaId, "approve", episodeId);
        this.approvals.get(dramaId)?.delete(episodeId);
        if (this.isSampleEpisode(dramaId, episodeId)) {
            this.store.removeApproval(dramaId, "approve", SAMPLE_APPROVED_TARGET);
            this.approvals.get(dramaId)?.delete(SAMPLE_APPROVED_TARGET);
        }
        this.store.log(dramaId, `撤销审批 episode=${episodeId}（已持久化）`);
        this.wake(dramaId);
    }

    /** A sample-specific receipt is independent of a content approval. */
    private isSampleApproved(dramaId: string, approvals: Set<string>): boolean {
        if (this.versionedReview()) return this.store.reviewReceipts(dramaId).some(row => row.kind === "sample"
            && this.selectedSampleFingerprint(dramaId, row.episodeId) === row.fingerprint);
        return sampleApprovedFor(approvals, this.store.listJobs(dramaId), job => this.store.jobPayload(job));
    }

    /** 某集是否为第1集（样片）：真值取 job payload 的 episodeNumber。 */
    private isSampleEpisode(dramaId: string, episodeId: string): boolean {
        return this.store.listJobs(dramaId).some(job =>
            job.episode_id === episodeId && Number(this.store.jobPayload(job).episodeNumber || 0) === 1);
    }

    private hasSampleRender(dramaId: string, episodeId: string): boolean {
        return this.store.listJobs(dramaId, ["succeeded"]).some(job => job.episode_id === episodeId && job.stage === "render");
    }

    /** approve 前置校验：对应阶段的作业必须已 succeeded。 */
    private assertApproveReady(dramaId: string, episodeId: string, reviewMode: string, usesSampleReview: boolean, approvingSample: boolean): void {
        if (approvingSample) {
            if (!this.hasSampleRender(dramaId, episodeId)) throw new Error("样片完成后才能确认样片");
        } else if (reviewMode === "every" && !usesSampleReview) {
            if (this.segmentQueueReader?.readPromptInputs) {
                const inputs = this.segmentQueueReader.readPromptInputs(episodeId);
                if (!inputs.size || [...inputs.values()].some(input => !input.clipId || input.issue)) {
                    throw new Error("所有剧情段视频提示词就绪后才能确认，请核对当前 Clip 的提示词和参考图");
                }
                return;
            }
            const jobs = this.store.listJobs(dramaId).filter(job => job.episode_id === episodeId);
            // 段级提示词全部成功才算就绪。旧数据没有段级 job 时回落集级。
            const segmentPrompts = jobs.filter(job => job.stage === "segment_prompt");
            const ready = segmentPrompts.length
                ? segmentPrompts.every(job => job.status === "succeeded")
                : jobs.some(job => job.stage === "prompts" && job.status === "succeeded");
            if (!ready) throw new Error("所有剧情段视频提示词就绪后才能确认");
        }
    }

    releaseMedia(dramaId: string, target: string): void {
        // 先落持久化表（重启不丢），再更新内存镜像与唤醒调度。
        this.store.addApproval(dramaId, "release", target);
        if (!this.releasedMedia.has(dramaId)) this.releasedMedia.set(dramaId, new Set());
        this.releasedMedia.get(dramaId)!.add(target);
        this.store.log(dramaId, `媒体放行 target=${target}（已持久化）`);
        this.requestDramaWork(dramaId);
    }

    /**
     * 用户暂停（对齐影策 SetDramaRunning(false)）：只停止派发新作业。
     * 已派发的流水线作业保持 running、生成任务不取消，照常跑完并回写终态；
     * resume 只把状态改回 running，各集按当前 stage 接着走，不重排全部作业。
     */
    async pause(dramaId: string, reason = "manual"): Promise<DramaPipelinePauseReport> {
        // 影策语义：暂停只是停止派发新作业（dispatch 被 status/paused 哨兵挡住），
        // 已派发的作业与生成任务照常跑完并回写——不取消、不退回 queued。
        // 否则段会停在「生成中」，且点继续时所有集的作业会一起重排开跑。
        const existing = this.store.get(dramaId);
        // A late automatic budget pause must never erase a deliberate manual pause.
        if (reason !== "manual" && existing?.status === "paused" && (!existing.pause_reason || existing.pause_reason === "manual")) {
            reason = existing.pause_reason || "manual";
            return this.pauseReports.get(dramaId) ?? { reason, at: existing.updated_at, pausedJobs: 0, canceledTasks: 0, canceledQueuedTasks: 0, alreadyTerminal: 0, failedTasks: 0, failures: [], truncated: false };
        }
        // Budget can stop a temporary run, but never turn its prior manual pause into an auto-resumable budget pause.
        if (reason !== "manual" && existing?.status === "running") {
            const scoped = this.store.scopedRenders(dramaId).map(row => this.store.jobPayload(row));
            const script = this.store.manualRescriptScope(dramaId);
            if (scoped.some(row => row.previousStatus === "paused" && (!row.previousPause || row.previousPause === "manual"))
                || (script?.previousStatus === "paused" && (!script.previousPause || script.previousPause === "manual"))) reason = "manual";
        }
        this.paused.set(dramaId, reason);
        if (existing) this.store.setStatus(dramaId, "paused", reason);
        else this.store.upsert({ dramaId, status: "paused", pauseReason: reason });
        const running = this.store.listJobs(dramaId, ["running"]).length;
        this.store.log(dramaId, `流水线暂停：${reason}；停止派发新作业，${running} 个已派发作业继续执行并回写`);
        const report: DramaPipelinePauseReport = { reason, at: new Date().toISOString(), pausedJobs: 0, canceledTasks: 0, canceledQueuedTasks: 0, alreadyTerminal: 0, failedTasks: 0, failures: [], truncated: false };
        this.pauseReports.set(dramaId, report);
        this.events?.publish({type:"production.pipeline.changed",entityId:dramaId,payload:{status:"paused",reason}});
        this.wake(dramaId);
        return report;
    }

    /**
     * 启动/巡检自愈：把「环境性失败」留下的死队列解开。
     *
     * 两类会永久卡死队列的失败：
     * 1) `RESOURCE_BUSY_CIRCUIT`：同一 Clip 被别的任务占用，熔断成终态并把 attempt 顶到硬上限；
     * 2) 引擎/网络类失败（ComfyUI 未启动 fetch failed、5xx、连接被重置等）：attempt 用尽后作业终态，
     *    而段级视频链是「上一段成功才能跑下一段」，整集后续段于是永远停在「排队中，等待调度」。
     *
     * 只解除「确实阻塞了同集后续作业」的失败，并按静默期去抖（熔断 30 分钟 / 环境失败 10 分钟）；
     * 每个作业每进程最多自愈 5 次，避免引擎长期离线时无限重排。恢复后 attempt 归零重新计数。
     */
    recoverStaleBlockers(options: { olderThanMs?: number; circuitOlderThanMs?: number } = {}): number {
        const now = Date.now();
        const olderThanMs = options.olderThanMs ?? 10 * 60_000;
        const circuitOlderThanMs = options.circuitOlderThanMs ?? 30 * 60_000;
        const queues = new Map<string, QueueIndex>();
        const queueFor = (dramaId: string) => {
            let queue = queues.get(dramaId);
            if (!queue) {
                queue = this.queueIndex(this.store.listJobs(dramaId));
                queues.set(dramaId, queue);
            }
            return queue;
        };
        let recovered = 0;
        for (const job of this.failedJobsSnapshot()) {
            if (archivedVideoFailure(job.error) || jobRetryBlockReason(job) || this.store.jobPayload(job).runnerCorrection === MISSING_RUNNER_NODE) continue;
            if (this.store.segmentRetryBlockReason(job)) continue;
            if (this.segmentQueueReader?.readPromptInputs && this.store.reconcileSavedPrompt(job, (episodeId, targetId) => {
                const input = queueFor(job.drama_id).currentPromptInput(episodeId, targetId);
                return Boolean(input?.clipId && !input.issue && !input.activeWriter);
            })) {
                recovered++;
                continue;
            }
            const message = String(job.error || "");
            const circuit = /RESOURCE_BUSY_CIRCUIT/i.test(message);
            if (!circuit && !RECOVERABLE_FAILURE_PATTERN.test(message)) continue;
            const age = now - (Date.parse(String(job.updated_at || "")) || 0);
            if (age < (circuit ? circuitOlderThanMs : olderThanMs)) continue;
            if (circuit) {
                const occupying = message.match(/任务\s+([0-9a-zA-Z-]{8,})/)?.[1] || "";
                if (occupying && ["queued", "running", "claimed"].includes(this.store.taskStatus(occupying))) continue;
            }
            const recoveredTimes = this.recoveredJobs.get(job.id) || 0;
            if (recoveredTimes >= MAX_BLOCKER_RECOVERIES) continue;
            // 只有它确实挡住了同集后面的作业才动，避免把无人等待的历史失败反复重跑（会重新花钱）。
            const queue = queueFor(job.drama_id);
            const blocks = queue.jobs.some(item => item.status === "queued" && queue.waitsForFailedJob(item, job));
            if (!blocks || !this.store.requeueForRetry(job)) continue;
            this.recoveredJobs.set(job.id, recoveredTimes + 1);
            this.store.log(job.drama_id, `解除阻塞并重新排队 ${job.stage}/${job.kind}（${job.id}，第 ${recoveredTimes + 1} 次自愈）：${message.slice(0, 80)}`, "warn", job.episode_id, job.id);
            this.wake(job.drama_id);
            recovered += 1;
        }
        return recovered;
    }

    /** 兼容旧调用名：只处理资源占用熔断。 */
    recoverStaleBusyCircuits(options: { olderThanMs?: number } = {}): number {
        return this.recoverStaleBlockers({ circuitOlderThanMs: options.olderThanMs ?? 30 * 60_000 });
    }

    private recoverTimer: ReturnType<typeof setInterval> | null = null;
    private recoveredJobs = new Map<string, number>();
    private failedJobsSnapshot(): JobRow[] {
        const dramas = this.store.all().map((row) => row.drama_id);
        return dramas.flatMap((dramaId) => this.store.listJobs(dramaId, ["failed"]));
    }

    resume(dramaId: string, scope: "current" | "drama" = "current"): void {
        if (!this.store.get(dramaId)) throw new Error("NO_PIPELINE_TO_RESUME: 还没有开始制作，请先点「开始制作」");
        if (this.budgetHeld(dramaId)) {
            // 影策：调高预算后可以继续；预算仍不足则报错保持暂停，绝不静默 ok:true。
            throw new Error("已达到预算上限（含在途预留及画布精修花费），请等待在途结算或调整预算后再继续制作");
        }
        const budget = this.budgetState.get(dramaId);
        if (budget) budget.exceeded = false;
        if (!this.store.scopedRenders(dramaId).some(row=>(this.store.jobPayload(row).episodeRun as EpisodeVideoRequest|undefined)?.executionOnly===true)) this.assertModelsReady(dramaId);
        // 暂停期间 tick 不跑，孤儿 running job（执行 Promise 已随重载/暂停消失）不会被回收。
        // 恢复前先按 TTL 回收这些卡死作业，否则它们永远占着 running，让整条链无法继续。
        const recovered = this.store.recoverStaleRunning(dramaId, STALE_JOB_TTL_MS, new Set(this.runTokens.keys()));
        if (recovered) this.store.log(dramaId, `恢复时回收 ${recovered} 个卡死的 running 作业并重新排队`, "warn");
        // 先清内存哨兵再置 running：否则 dispatch 仍会把本剧判成暂停。
        if (scope === "drama") this.store.resumeWholeDrama(dramaId);
        else this.store.setStatus(dramaId, "running", null);
        this.paused.delete(dramaId);
        this.store.log(dramaId, scope === "drama" ? "继续整剧制作" : "流水线恢复");
        this.events?.publish({type:"production.pipeline.changed",entityId:dramaId,payload:{status:"running"}});
        this.wake(dramaId);
    }

    /**
     * 影策 requestDramaWork 的本地等价：所有「要产出」的入口（审批、媒体放行、重试、
     * 重新改编、视频生成）共用。已完成可重开；人工暂停不被局部操作解除。
     */
    requestDramaWork(dramaId: string): void {
        // A local generation or retry never clears a manual pause.
        if (this.store.get(dramaId)?.status === "completed") this.resume(dramaId);
        this.wake(dramaId);
    }

    /** 影策 reopenDrama：只改内容的编辑把 completed 的制作交回调度；paused 保持暂停，等用户点继续。 */
    reopenDramaWork(dramaId: string): void {
        if (this.store.get(dramaId)?.status === "completed") this.resume(dramaId);
        this.wake(dramaId);
    }

    /** 是否处于暂停态：内存哨兵优先（暂停立刻生效），DB status 兜底（重启/多入口一致）。 */
    private isPaused(dramaId: string): boolean {
        if (!dramaId) return false;
        if (this.paused.has(dramaId)) return true;
        // 单测会注入只实现部分方法的假 store：缺少 get 时按未暂停处理。
        const lookup = (this.store as Partial<PipelineStore>).get;
        return typeof lookup === "function" ? lookup.call(this.store, dramaId)?.status === "paused" : false;
    }

    /**
     * 影策语义下暂停只挡 dispatch 的派发，不中断已派发作业；这里保留入口是为了不改动
     * 各执行阶段的控制流，但不再抛错、也不取消任务——已提交的生成照常跑完并回写。
     */
    private async assertNotPaused(_dramaId: string, _taskId?: string, _agent = false): Promise<void> {
        return;
    }

    /**
     * 失败重试分级（对齐影策 RetryFailedDrama 的 prompt/video/cast 分流 +
     * RetryDramaResultJobs「成功 task 仅重放不二次提交」）。本地按 job.kind 分级：
     * - 文本类（script/prompts）：无外部 provider task，直接清退避重新入队重跑；
     * - video：h3-run 已 skipCompleted，重跑天然只补未完成的段，无需二次生成的恢复点；
     * - render：若 payload 有 renderRecoveryStorageKey（成片已合成、仅写回失败），重放时
     *   runRender 会直接复用该 storageKey 写回，跳过 video-concat，不重复烧算力。
     * 返回结构化统计；requeued 字段兼容原前端（只显示总数）。
     */
    /** 归档集集合（同步读取；resolver 意外返回 Promise 时按「无归档」处理，宁可少拦也不错拉作业）。 */
    private archivedIdsOf(dramaId: string): Set<string> {
        try {
            const resolved = this.resolveArchivedEpisodes?.(dramaId);
            if (!resolved) return new Set();
            if (typeof (resolved as Promise<Set<string>>).then === "function") {
                void (resolved as Promise<Set<string>>).catch(() => undefined);
                return new Set();
            }
            return resolved as Set<string>;
        } catch { return new Set(); }
    }

    retryFailed(dramaId: string): { requeued: number; skippedByLimit: number; skippedArchived: number; skippedOrphan: number; skippedUnverified: number; skippedCorrection: number; byKind: Record<string, number>; replayedRender: number } {
        const failed = this.store.listJobs(dramaId, ["failed"]);
        const current = this.store.get(dramaId);
        const pauseRevision = current?.status === "paused" ? current.revision : undefined;
        const archivedIds = this.archivedIdsOf(dramaId);
        const byKind: Record<string, number> = {};
        let replayedRender = 0;
        let skippedUnverified = 0, skippedCorrection = 0;
        let requeued = 0;
        let skippedByLimit = 0;
        let skippedArchived = 0;
        let skippedOrphan = 0;
        // cast_image 是展示行（pool 为空，dispatch 永不领取）：失败时只重排同集 assets 父作业，
        // 由父作业重跑时经 castJobIds 回写子行状态。直接 requeue 子行只会把它永久留在 queued。
        const requeuedTargets = new Set<string>();
        for (const job of failed) {
            if (job.episode_id && this.store.agentEpisodeHeld(job.episode_id)) { skippedUnverified++; continue; }
            // 归档集不参与重试：用户已按「这集做完」归档，重试会把它重新拉起来跑。
            if (job.episode_id && archivedIds.has(String(job.episode_id))) { skippedArchived += 1; continue; }
            // 已作废孤儿（ORPHAN_SEGMENT_CANCELED 留痕）永不重排：段已重拆消失，重试必然在错段烧生成；
            // 与孤儿 queued 对账同口径，此处以失败态同样拦截并单独计数，不静默吞。
            if (String(job.error || "").includes("ORPHAN_SEGMENT_CANCELED")) { skippedOrphan += 1; continue; }
            if (this.store.segmentRetryBlockReason(job)) { skippedUnverified += 1; continue; }
            if (archivedVideoFailure(job.error) || jobRetryBlockReason(job) || job.error?.startsWith("EPISODE_RUN_INVALIDATED:")) { skippedUnverified += 1; continue; }
            const target = retryTarget(job, id => this.store.job(id));
            if (!target) { skippedByLimit += 1; continue; }
            if (requeuedTargets.has(target.id) || target.status === "queued" || target.status === "running") continue;
            if (this.store.jobPayload(target).runnerCorrection === MISSING_RUNNER_NODE) { skippedCorrection++; continue; }
            if (target.attempt >= MAX_ATTEMPTS_HARD) {
                this.store.log(dramaId, `作业已达重试上限，保留失败终态需人工介入 ${target.stage}/${target.kind} (${target.id}) attempt=${target.attempt}`, "error", target.episode_id, target.id);
                skippedByLimit += 1;
                continue;
            }
            if (!this.store.commitCurrentJob(target, () => {
                if (!this.store.requeueForRetry(target, target === job ? undefined : job)) return false;
                this.store.setJobRecovery(target.id, { manualPauseRevision: pauseRevision });
                return true;
            })) { skippedUnverified += 1; continue; }
            requeuedTargets.add(target.id);
            byKind[target.kind] = (byKind[target.kind] || 0) + 1;
            if (target.kind === "render" && String(this.store.jobPayload(target).renderRecoveryStorageKey || "")) {
                replayedRender += 1;
            }
            requeued += 1;
            this.retryAt.delete(target.id);
        }
        const parts = Object.entries(byKind).map(([kind, n]) => `${kind}:${n}`).join(" ");
        this.store.log(dramaId, `失败作业分级重试：${requeued} 条${parts ? `（${parts}）` : ""}；熔断保留 ${skippedByLimit} 条；归档集跳过 ${skippedArchived} 条；孤儿作废跳过 ${skippedOrphan} 条；状态待核验 ${skippedUnverified} 条；待修复执行实例节点 ${skippedCorrection} 条；其中 render 复用已合成成片 ${replayedRender} 条`);
        if (requeued) this.requestDramaWork(dramaId);
        return { requeued, skippedByLimit, skippedArchived, skippedOrphan, skippedUnverified, skippedCorrection, byKind, replayedRender };
    }

    /**
     * 人工从待处理卡片确认的单作业重试：显式重置 attempt 并重新入队，不受自动熔断上限限制。
     * 仅用户主动点击才调用；自动 retryFailed 仍跳过超限作业，避免「超限→自动再捞起」死循环。
     */
    retryJobManually(dramaId: string, jobId: string, expectedVersion?: string): { ok: boolean; jobId: string; stage: string; kind: string; retriedCastJobId?: string } {
        const job = this.store.job(jobId);
        if (!job || job.drama_id !== dramaId) throw new Error("作业不存在或不属于该剧本");
        const target = retryTarget(job, id => this.store.job(id));
        if (!target) throw new Error("CAST_IMAGE_PARENT_MISSING: 找不到同集 assets 父作业，无法重试该参考图");
        if (expectedVersion !== undefined && (job.status !== "failed" || expectedVersion !== retryVersion(job, target))) throw new StaleRetryError();
        if (job.status !== "failed") throw new Error("只有失败的作业可以手动重试");
        // 已作废孤儿不可单项重试：段已不在当前制作稿，复活只会错段生成；明确拒绝而非静默重排。
        if (String(job.error || "").includes("ORPHAN_SEGMENT_CANCELED")) throw new Error("该段已不在当前制作稿（作业已作废），不可重试；如需生成请在新段上重新发起");
        // 归档集整体冻结：单作业重试也不放行，先取消归档再重试。
        if (job.episode_id && this.archivedIdsOf(dramaId).has(String(job.episode_id))) throw new Error("该集已归档，按已完成对待；如需重试请先取消归档");
        const retryBlockReason = this.store.segmentRetryBlockReason(job) || jobRetryBlockReason(job);
        if (retryBlockReason) throw new Error(retryBlockReason);
        const cast = target === job ? undefined : job;
        const receipt = { ok: true, jobId: target.id, stage: target.stage, kind: target.kind,
            ...(cast ? { retriedCastJobId: job.id } : {}) };
        if (target.status === "queued" || target.status === "running") {
            if (expectedVersion !== undefined) throw new StaleRetryError();
            return receipt; // Legacy cast request already covered by the active parent.
        }
        const pipeline = this.store.get(dramaId);
        const manualPauseRevision = pipeline?.status === "paused" ? pipeline.revision : undefined;
        if (this.budgetHeld(dramaId)) throw new Error("已达到预算上限，请先调整预算");
        const retryPayload = this.store.jobPayload(target);
        if (target.episode_id && this.store.agentEpisodeHeld(target.episode_id))
            throw new Error("EXECUTION_ONLY_MODE_REQUIRED: 已冻结作者输入，请使用执行模式登记或核对原回执");
        const clearPlan = target.kind === "segment_video" && Boolean(retryPayload.episodeRun);
        const standalone = target.kind === "segment_video" && !retryPayload.videoSubmission;
        const needsCleanup = retryPayload.runnerCorrection === MISSING_RUNNER_NODE || clearPlan || standalone || manualPauseRevision !== undefined;
        const queued = !needsCleanup ? this.store.requeueForRetry(target, cast) : this.store.commitCurrentJob(target, () => {
            if (!this.store.requeueForRetry(target, cast)) return false;
            this.store.setJobRecovery(target.id, {
                ...(retryPayload.runnerCorrection === MISSING_RUNNER_NODE ? { runnerCorrection: undefined } : {}),
                ...(clearPlan ? { episodeRun: undefined, retryAfter: undefined } : {}),
                ...(standalone ? { standaloneRequestedAt: new Date().toISOString() } : {}),
                manualPauseRevision,
            });
            return true;
        });
        if (!queued) throw new StaleRetryError();
        this.retryAt.delete(target.id);
        this.store.log(dramaId, `人工重试 ${job.stage}/${job.kind} (${job.id})：重置 ${target.id} 尝试次数并重新入队`, "warn", job.episode_id, job.id);
        this.requestDramaWork(dramaId);
        return receipt;
    }

    /**
     * 人工取消单条作业（对齐影策 CancelQueuedDramaJobs）：
     * 排队作业立即 canceled；已派发任务不写假 canceled，交给任务中心按真实终态收尾，
     * 已派发的执行仍负责正常写回，避免留下无法收尾的运行中作业。
     */
    async stopSegmentJob(dramaId: string, jobId: string, version: string) {
        const job = this.store.job(jobId);
        if (!job || job.drama_id !== dramaId || !job.episode_id) throw new StaleSegmentStop();
        const data = this.store.jobPayload(job);
        if (segmentStopVersion(job, data) !== version || this.store.hasNewerSegmentPeer(dramaId, job.episode_id, job.kind,
            String(data.segmentId), jobId, job.updated_at)) throw new StaleSegmentStop();
        const video = job.kind === "segment_video" ? stopVideoReceipt(job, data) : undefined;
        const peers = this.store.listEpisodeSegmentJobs(dramaId, job.episode_id);
        if (job.kind === "segment_video" && peers.some(p => (p.status === "running" || p.status === "queued") &&
            readVideoSubmission(this.store.jobPayload(p))?.groupMembers?.some(m => m.targetId === data.segmentId))) {
            throw new Error("本段由多个 Clip 共同生成。要停整批，请打开对应的批次；未停止其他 Clip");
        }
        const taskId = video?.command.idempotencyKey || (job.kind === "segment_prompt" && job.task_id) || "";
        const directProject = data.directWrite && taskId ? this.store.episodeCanvas(dramaId, job.episode_id) : "";
        // Local CAS first: no provider acknowledgment, log lookup, or network timeout holds the lane.
        if (!this.store.commitCurrentJob(job, () => {
            if (!this.store.cancelById(job.id)) return false;
            this.store.appendAttemptRecord(job.id, { at: new Date().toISOString(), attempt: job.attempt,
                reason: "人工停止本段", status: "canceled", ...(taskId ? { stoppedTaskId: taskId } : {}) });
            if (data.directWrite) this.store.settlePendingDirectPrompt(job, taskId, "已手动停止撰写");
            if (data.videoSubmission || job.task_id) this.store.setJobRecovery(job.id, {
                videoSubmission: undefined, recoveryTaskId: undefined, recoveryStage: undefined, recoveryFingerprint: undefined,
                expectedWorkflowRevisions: undefined, receiptMissingForTaskId: undefined, submissionReviewForTaskId: undefined,
                awaitingObservationForTaskId: undefined });
            return true;
        })) throw new StaleSegmentStop();
        this.runTokens.delete(jobId);
        this.retryAt.delete(jobId);
        this.store.log(dramaId, "已停止本段作业", "info", job.episode_id, jobId);
        this.notifyEpisodeJob(job);
        this.wake(dramaId);
        if (taskId) this.backgroundWork("segment stop receipt", this.deliverSegmentStop(job, data, taskId, video, directProject));
        return { ok: true, jobId, canceled: true, message: taskId ? "已停止本段调度，后台按原任务核对停止" : "已停止本段作业" };
    }

    private async deliverSegmentStop(job: JobRow, data: Record<string, unknown>, taskId: string, video?: VideoSubmission, directProject = "", returnedTextTaskId = "") {
        try {
            const task = await this.recoveryPorts().readTask(taskId);
            if (!task || (video ? !matchesStopReceipt(video, task) : job.kind !== "segment_prompt"
                || !activeSegmentTextReceipt(job, data, task, directProject, returnedTextTaskId))) {
                if (!task || !["succeeded", "failed", "cancelled"].includes(task.status)) {
                    this.store.log(job.drama_id, "本段已停止；未找到归属一致的在途回执，未向其他任务发送取消", "warn", job.episode_id, job.id);
                }
                return;
            }
            // Text task IDs and H3 parent IDs are immutable. Check the H3 Clip's current attachment
            // at the receiving endpoint too, so a replaced/cleared canvas binding is left alone.
            const { projectId, nodeId, segmentId } = video?.command || {};
            await this.request("POST", `/tasks/${encodeURIComponent(taskId)}/cancel`, video
                ? { binding: { projectId, nodeId, segmentId, childTaskId: "" } } : {});
        } catch (error) {
            this.store.log(job.drama_id, `本段已停止；未确认原任务停止：${errText(error)}`, "warn", job.episode_id, job.id);
        }
    }

    cancelJobManually(dramaId: string, jobId: string): { ok: boolean; jobId: string; canceled: boolean; message: string } {
        const job = this.store.job(jobId);
        if (!job || job.drama_id !== dramaId) throw new Error("作业不存在或不属于该剧本");
        if (job.kind === "segment_video" || job.kind === "segment_prompt") throw new StaleSegmentStop();
        if (job.status === "running") {
            this.store.log(dramaId, `已派发作业 ${job.stage}/${job.kind} (${job.id}) 不接受流水线取消，由任务中心按真实终态收尾`, "warn", job.episode_id, job.id);
            return { ok: true, jobId: job.id, canceled: false, message: "作业已派发，由任务中心收尾；流水线不写假取消" };
        }
        this.runTokens.delete(jobId);
        this.retryAt.delete(jobId);
        const canceled = job.kind === "script" && this.store.jobPayload(job).manualRescriptId
            ? this.store.cancelQueuedManualRescript(job) : this.store.cancelQueuedById(jobId);
        this.store.log(dramaId, `人工取消排队作业 ${job.stage}/${job.kind} (${job.id})`, "warn", job.episode_id, job.id);
        this.wake(dramaId);
        return { ok: true, jobId: job.id, canceled, message: canceled ? "已取消排队作业" : "作业已不在排队状态" };
    }

    /**
     * 本集视频进度：按当前正式分镜段逐段汇总 —— 有段级真作业读作业状态，还没提交过的段读
     * 制作稿里已保存的视频状态（过期即 stale），和段级队列同一套映射。整集登记批次在册时
     * 带上它的 operationId。读不到本集制作稿或没有正式段时返回 null（没东西可看，不是 0 段）。
     */
    async episodeProgress(dramaId: string, episodeId: string) {
        const owner = this.store.episodeOwner(dramaId, episodeId);
        if (!owner) return null;
        let segments: Array<Record<string, any>> = [];
        try {
            const production = (await this.getProduction(episodeId)).production as Record<string, any>;
            const source = production?.draft?.director?.source || production?.source || {};
            segments = Array.isArray(source.segments) ? source.segments : [];
        } catch { return null; }
        if (!segments.length) return null;
        const episodeJobs = this.store.listEpisodeSegmentJobs(dramaId, episodeId);
        const jobs = videoJobsByTarget(episodeJobs, job => this.store.jobPayload(job));
        const counts: Record<string, number> = {};
        const selectedInputs = { selected: 0, outdated: 0, unverified: 0 };
        let waitingForReview = 0;
        let failure: { jobId: string; segmentId: string; retryVersion: string; message: string } | undefined;
        const queue = this.versionedReview() ? this.queueIndex(episodeJobs) : undefined;
        const requiresReview = this.segmentReviewGate(dramaId, queue);
        const pipeline = this.store.get(dramaId);
        for (const segment of segments) {
            const segmentId = String(segment?.id || "");
            const job = segmentId ? jobs.get(segmentId) : undefined;
            // The task receipt describes execution; selected-video evidence describes input freshness.
            // Do not let a historical succeeded job hide a subsequently edited production input.
            const selected = segment?.state?.selectedVideo;
            if (selected?.storageKey) {
                selectedInputs.selected++;
                if (selected.state === "outdated") selectedInputs.outdated++;
                else if (selected.state !== "current") selectedInputs.unverified++;
            }
            const rawStatus = job ? String(job.status || "") : String((segment?.state as Record<string, any> | undefined)?.videoStatus || "");
            const status = episodeVideoStatus(rawStatus);
            if (!status) continue;
            counts[status] = (counts[status] ?? 0) + 1;
            if (job?.status === "queued" && requiresReview(Number(owner.episode_number || 0), episodeId, job)) waitingForReview++;
            if (status === "failed" && job && !failure) failure = { jobId: job.id, segmentId, retryVersion: retryVersion(job), message: String(job.error || "").slice(0, 240) };
        }
        const render = this.store.job(`${dramaId}:${episodeId}:render`);
        const payload = render ? this.store.jobPayload(render) : {};
        const episodeRun = payload.episodeRun as EpisodeVideoRequest | undefined;
        const registered = Boolean(episodeRun?.operationId && Array.isArray(payload.renderTargets));
        if (!failure && render?.status === "failed") failure = { jobId: render.id, segmentId: "", retryVersion: retryVersion(render), message: String(render.error || "").slice(0, 240) };
        return {
            ...(registered ? { operationId: episodeRun!.operationId, source: "episode_run" as const } : { source: "episode" as const }),
            episodeId, total: segments.length, counts, selectedInputs,
            ...(this.store.agentEpisodeHeld(episodeId) ? {executionOnly:true} : {}),
            pipelineState: pipeline?.status ?? "draft",
            paused: pipeline?.status === "paused",
            ...(pipeline?.pause_reason ? { pauseReason: pipeline.pause_reason } : {}),
            ...(waitingForReview ? { waitingForReview } : {}),
            render: render?.status ?? "none", taskId: render?.task_id ?? null,
            ...(failure ? { firstFailure: failure } : {}),
        };
    }

    status(dramaId: string, options: { activeEpisodeIds?: ReadonlySet<string>; excludeMissingEpisodes?: boolean; excludeEpisodeIds?: ReadonlySet<string> } = {}): Record<string, unknown> {
        const pipeline = this.store.get(dramaId) || null;
        const allJobs = this.store.listJobs(dramaId);
        let jobs = allJobs;
        const active = options.activeEpisodeIds;
        if (active) {
            jobs = jobs.filter(job => !job.episode_id || active.has(job.episode_id));
        } else if (options.excludeMissingEpisodes) {
            // 已删除分集的作业不再是活动待办；历史行仍留在表里，可按 ID 单独查。
            const live = this.store.liveEpisodeIdsOrNull(dramaId);
            if (live && live.size) jobs = jobs.filter((job) => !job.episode_id || live.has(job.episode_id));
        }
        // 手动归档集：作业行仍留库供追溯，但不再计入待办、失败数、待重试与队列。
        if (options.excludeEpisodeIds?.size) {
            const excluded = options.excludeEpisodeIds;
            jobs = jobs.filter((job) => !job.episode_id || !excluded.has(String(job.episode_id)));
        }
        const approvals = this.store.approvalTargets(dramaId, "approve");
        const releasedMedia = this.store.approvalTargets(dramaId, "release");
        // An unset option has no in-memory entry. Resolve it once for all queued rows,
        // without caching an absent value beyond the current synchronous read.
        const runtime = this.optionsOf(dramaId);
        const sampleMode = Boolean(runtime.sampleMode);
        const queue = this.queueIndex(jobs);
        const approved = new Set(approvals);
        const gates = this.reviewGates(dramaId, queue, approved, new Set(releasedMedia), sampleMode);
        const episodeReadiness: Record<string, ReviewProjection> = Object.create(null);
        if (this.versionedReview()) {
            const pending = new Set(jobs.filter(job => job.status === "queued" && ["video", "segment_video"].includes(job.stage)).map(job => job.episode_id));
            let episodes: ReturnType<StudioSegmentQueueReader["listEpisodes"]> = [];
            try { episodes = this.segmentQueueReader!.listEpisodes(dramaId); } catch { /* unavailable, not ready */ }
            const writing = new Set(jobs.filter(job => ["prompts", "segment_prompt"].includes(job.stage) && ["queued","running"].includes(job.status)).map(job => job.episode_id));
            for (const episode of episodes) {
                if (active && !active.has(episode.id) || options.excludeEpisodeIds?.has(episode.id)) continue;
                if (!pending.has(episode.id) && !writing.has(episode.id) && !gates.reviews?.has(episode.id)
                    && !((sampleMode || pipeline?.review_mode === "sample") && episode.episodeNumber === 1)) continue;
                const content = queue.episodeReadiness(episode.id);
                episodeReadiness[episode.id] = reviewProjection(content, {
                    mode: pipeline?.review_mode || "auto", sampleMode, episodeNumber: episode.episodeNumber,
                    receipt: gates.reviews?.get(episode.id), sampleApproved: gates.sampleApproved,
                    sampleFingerprint: (sampleMode || pipeline?.review_mode === "sample") && episode.episodeNumber === 1 ? this.selectedSampleFingerprint(dramaId, episode.id) : undefined,
                    hasQueuedVideo: pending.has(episode.id),
                });
            }
        }
        const scope = dispatchScope(allJobs.filter(job => job.kind === "render"), job => this.store.jobPayload(job));
        const manualScope = this.store.manualRescriptScope(dramaId);
        const activeEpisodes = activeEpisodeIds(allJobs, job => this.store.jobPayload(job), episodeOf);
        const episodeWindow = this.episodeWindowOf(dramaId, runtime);
        const budget = this.budgetOf(dramaId, runtime);
        return {
            pipeline, pipelineState: pipeline?.status ?? "draft",
            activeScope: {
                kind: manualScope ? "manual" : scope.scopes.length ? "episode" : pipeline ? "drama" : "draft",
                episodeIds: [...new Set(scope.scopes.map(row => row.episode_id).filter(Boolean))],
                operationIds: [...scope.operations],
            },
            approvals: this.versionedReview() ? [...gates.approvals] : approvals, releasedMedia, sampleMode,
            ...(this.versionedReview() ? { episodeReadiness } : {}),
            draining: runtime.acceptingWork === false,
            budget,
            pause: {
                paused: pipeline?.status === "paused",
                reason: pipeline?.pause_reason || null,
                lastResult: this.pauseReports.get(dramaId) || null,
            },
            ...projectQueueStatus({
                pipeline, queue, gates, episodeReadiness: this.versionedReview() ? episodeReadiness : undefined,
                dispatchBlock: job => {
                    if (runtime.acceptingWork === false) return { waitKind: "paused", waitReason: "制作已停止接收新任务，正在排空已派发作业" };
                    if (this.isPaused(dramaId) && queue.payload(job).manualPauseRevision !== pipeline?.revision) return { waitKind: "paused", waitReason: "制作已暂停，继续制作后恢复调度" };
                    const manual = manualScriptPending(job, queue.payload(job));
                    const replay = job.kind === "segment_video" && Boolean(readVideoSubmission(queue.payload(job)))
                        || job.kind === "render" && queue.payload(job).renderSubmissionPending === true;
                    if (manualScope && !manual && !replay) return { waitKind: "paused", waitReason: "当前仅运行明确请求的改编候选" };
                    if (!manual && pipeline?.status !== "paused" && !scope.allows(job)) {
                        if (scope.operations.has(runOperation(queue.payload(job))) && hasSubmission(job, queue.payload(job)))
                            return { waitKind: "verification", waitReason: "原整集已失效，保留此作业已有的任务凭证；尚不能安全重提" };
                        return { waitKind: "scope", waitReason: "当前仅运行已登记的整集和明确请求的段；本作业不在本轮授权范围" };
                    }
                    if (job.kind === "cast_image") return { waitKind: "upstream", waitReason: "由本集资产作业统一派发参考图" };
                    if (queue.payload(job).directWrite) return undefined;
                    if (activeVideoOwner(job, allJobs, peer => this.store.jobPayload(peer)))
                        return { waitKind: "verification", waitReason: "本段仍有原生成任务在途；先按原任务核对结果，不重复派发" };
                    const episodeId = episodeOf(job, queue.payload(job));
                    if (episodeId && !activeEpisodes.has(episodeId) && activeEpisodes.size >= episodeWindow)
                        return { waitKind: "resource", waitReason: `等待分集空位：正在制作的分集已达 ${episodeWindow} 集上限` };
                    const cost = costKindOf(job.kind);
                    const estimate = cost ? DEFAULT_STEP_COST_MICROCREDITS[cost] : 0;
                    if (budget.exceeded || (budget.limitMicrocredits > 0 && budget.spentMicrocredits + budget.heldMicrocredits + estimate > budget.limitMicrocredits)) {
                        const held = budget.heldMicrocredits > 0 && budget.spentMicrocredits + estimate <= budget.limitMicrocredits;
                        return { waitKind: held ? "resource" : "input", waitReason: held ? "等待在途生成结算并释放预算预留" : "当前预算不足以提交本作业，请核对制作预算" };
                    }
                    return undefined;
                },
                isRestoring: job => {
                    const receipt = this.restoringResults.get(job.id);
                    return !!receipt && !!job.task_id && receipt.task_id === job.task_id && receipt.attempt === job.attempt && receipt.started_at === job.started_at;
                },
                accountFull: this.effectiveActive() >= this.globalLimit,
                poolRunning: this.poolRunning, poolOwners: this.poolOwners, poolLimit: pool => this.poolLimitOf(dramaId, pool, runtime),
                dramaId, retryAt: this.retryAt, now: Date.now(),
            }),
            logs: this.store.logs(dramaId, 20),
        };
    }

    // ── 私有工具 ────────────────────────────────────────────────────────

    /**
     * P4：段级作业（对齐影策逐段 DramaJob）。段级 job 由集级 prompts/video 扇出入表，
     * dispatch 按 POOL_OF_KIND 独立领取执行（runSegmentPrompt / runSegmentVideo），
     * 本方法只负责把每段的状态/耗时/taskId 同步写回同一条 job 行，供队列详情展示。
     */
    private segmentJobKey(dramaId: string, episodeId: string, kind: string, index: number) {
        return `${dramaId}:${episodeId}:${kind}:${index}`;
    }
    private segmentPromptJobKey(dramaId: string, episodeId: string, segmentId: string): string {
        return `${dramaId}:${episodeId}:segment_prompt:target:${encodeURIComponent(segmentId)}`;
    }

    /** Reuse exact legacy rows so a reorder doesn't spawn duplicate prompt work. */
    private segmentPromptJobs(dramaId: string, episodeId: string): Map<string, JobRow> {
        const result = new Map<string, JobRow>();
        for (const job of this.store.listEpisodeSegmentJobs(dramaId, episodeId)) {
            if (job.kind !== "segment_prompt") continue;
            const id = this.store.jobPayload(job).segmentId;
            if (typeof id !== "string" || !id) continue;
            const prior = result.get(id);
            if (!prior || compareSegmentJobs(job, prior) > 0) {
                result.set(id, job);
            }
        }
        return result;
    }

    private upsertSegmentJob(input: {
        dramaId: string; episodeId: string; episodeNumber: number; index: number; segmentId: string;
        kind: "segment_prompt" | "segment_video"; status: "running" | "succeeded" | "failed";
        error?: string; runtimeTaskId?: string | null;
    }) {
        const store = this.store;
        const existing = this.segmentPromptJobs(input.dramaId, input.episodeId).get(input.segmentId);
        if (existing?.status === "running" || (existing && store.jobPayload(existing).directWrite)) return;
        const key = this.segmentPromptJobKey(input.dramaId, input.episodeId, input.segmentId);
        const id = existing?.id || key;
        const now = new Date().toISOString();
        const payload = { episodeId: input.episodeId, episodeNumber: input.episodeNumber, segmentIndex: input.index, segmentId: input.segmentId };
        if (!existing) {
            store.enqueue({ id, dramaId: input.dramaId, episodeId: input.episodeId, kind: input.kind,
                stage: input.kind, priority: 0, dedupeKey: key,
                label: `第${input.episodeNumber || "?"}集 · 段 ${input.index + 1} · ${input.kind === "segment_prompt" ? "视频提示词" : "视频"}`,
                payload });
        }
        // enqueue 之后直接改状态（不经过 dispatch）：这些是记录行，不是可派发作业。
        store.setSegmentJobState(id, input.status, input.error || null, input.runtimeTaskId ?? null, now);
    }

    /** 段级队列行缓存：轮询很频繁，5 秒内复用同一份派生结果，避免每次拉 5 集制作稿。 */
    private segmentQueueCache = new Map<string, { at: number; signature: string; rows: Array<Record<string, unknown>> }>();
    private segmentQueueInflight = new Map<string, Promise<Array<Record<string, unknown>>>>();

    /** 只读缓存快照（不触发派生）：状态接口先返回主体+缓存行，派生在后台填充。 */
    peekSegmentQueueCache(dramaId: string): Array<Record<string, unknown>> | undefined {
        return this.segmentQueueCache.get(dramaId)?.rows;
    }

    /**
     * 段级队列行（对齐影策「每集每段一条 job」的可视记录）。
     *
     * prompts / video 在本地是「集级一个作业跑完整集所有段」，队列里就只有一行集级作业，
     * 看不到「第 N 集 · 段 K · 视频提示词 / 视频」的进度。这里从 segment.state 派生只读行：
     * 不进 drama_pipeline_jobs、不参与 STAGE_JOBS / STAGE_REQUIRES 闸门，纯展示。
     * 与影策一致：已完成的段也列出来（进「已完成」页签）；只有从未提交过、没有任何状态的段不占行。
     */
    async segmentQueue(dramaId: string): Promise<Array<Record<string, unknown>>> {
        const cached = this.segmentQueueCache.get(dramaId);
        if (cached && Date.now() - cached.at < 5_000) return cached.rows;
        const inflight = this.segmentQueueInflight.get(dramaId);
        if (inflight) return inflight;
        // 状态轮询每 15s 会再次触发这里：数据库状态没变时复用缓存行，不再重读各集
        // 制作稿、画布与生成日志。5s TTL 只用于并发读者去重，不是新鲜度承诺。
        const signature = this.store.segmentQueueFingerprint(dramaId);
        if (cached && cached.signature === signature) return cached.rows;
        const run = this.computeSegmentQueue(dramaId, signature).finally(() => this.segmentQueueInflight.delete(dramaId));
        this.segmentQueueInflight.set(dramaId, run);
        return run;
    }

    /** Reuse approval inputs only within one synchronous episode render, never across awaits. */
    private segmentReviewGate(dramaId: string, queue?: QueueIndex) {
        if (this.versionedReview() && queue) {
            const pipeline = this.store.get(dramaId);
            const state = this.reviewGates(dramaId, queue, new Set(), new Set(), Boolean(this.optionsOf(dramaId).sampleMode));
            return (_episodeNumber: number, _episodeId: string, job?: JobRow) => !!(job && pipeline && queue.permission(job, pipeline, state));
        }
        const approvals = new Set(this.store.approvalTargets(dramaId, "approve"));
        const sampleMode = Boolean(this.optionsOf(dramaId).sampleMode);
        const mode = this.store.get(dramaId)?.review_mode || "auto";
        // Only legacy sample approvals need to inspect the jobs of potentially archived episodes.
        const sampleApproved = (sampleMode || mode === "sample") && approvals.size > 0
            && (approvals.has("all") || approvals.has(SAMPLE_APPROVED_TARGET) || this.isSampleApproved(dramaId, approvals));
        return (episodeNumber: number, episodeId: string) =>
            needsReview(mode, episodeNumber, approvals, episodeId, sampleMode, sampleApproved);
    }

    private async computeSegmentQueue(dramaId: string, signature?: string): Promise<Array<Record<string, unknown>>> {
        // 影策 listDramaJobs(projectId, 120) 同量级，但它是「每段一条 job」，本地一集就有 ~20 段 × 2 行，
        // 按 120 截会把前面几集整段丢掉（实测 160 就把第 1 集前 11 段截没了）。给到 400 只做兜底保护。
        const MAX_ROWS = 400;
        const BUSY = new Set(["queued", "running", "loading", "pending", "generating", "compiling", "applying", "awaiting_confirmation"]);
        const DONE = new Set(["ready", "success", "succeeded", "completed"]);
        const rows: Array<Record<string, unknown>> = [];
        // 任一集读失败都算部分派生：本轮结果可以照常返回，但不得写入缓存钉住。
        let failedEpisodes = 0;
        try {
            const reader = this.segmentQueueReader;
            const episodes = reader ? reader.listEpisodes(dramaId)
                : rowsOf((await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}/episodes`))?.episodes);
            for (const ep of episodes) {
                const episodeId = String(ep?.id || "");
                if (!episodeId) continue;
                const no = Number(ep?.episodeNumber || 0) || "?";
                let segments: Array<Record<string, any>>;
                let canvasOfEpisode = String(ep.canvasId || "");
                let directCanvasSegmentIds: ReadonlyMap<string, string> | undefined;
                let directCanvasNodeIds: ReadonlyMap<string, string> | undefined;
                let readVideoDependencies: (() => SegmentVideoDependencies) | undefined;
                let readPromptInputs: (() => PromptInputs) | undefined;
                try {
                    if (reader) {
                        // The HTTP status response and unrelated clients must
                        // be able to run between synchronous SQLite snapshots.
                        await new Promise<void>(resolve => setImmediate(resolve));
                        const direct = reader.readEpisode(episodeId);
                        segments = direct.segments;
                        directCanvasSegmentIds = direct.canvasSegmentIds;
                        directCanvasNodeIds = direct.canvasNodeIds;
                        readVideoDependencies = direct.readVideoDependencies;
                        readPromptInputs = direct.readPromptInputs;
                    } else {
                        const { production } = await this.getProduction(episodeId);
                        const source = (production?.draft?.director?.source || production?.source || {}) as Record<string, any>;
                        segments = rowsOf(source.segments);
                        canvasOfEpisode ||= String(production?.draft?.canvasId || "");
                    }
                } catch { failedEpisodes++; continue; }
                // Modern rows use the exact task receipt. Load the compact
                // legacy summary only when a row predates stable task linkage.
                let legacyLogs: Map<string, Array<Record<string, any>>> | undefined;
                const legacyLog = (clipId: string, nodeId?: string) => {
                    if (!canvasOfEpisode || !clipId) return undefined;
                    if (!legacyLogs) {
                        legacyLogs = new Map();
                        try {
                            for (const log of this.store.latestGenerationLogsBySegment(canvasOfEpisode)) {
                                const id = String(log.segment_id || "");
                                const candidates = legacyLogs.get(id) ?? [];
                                candidates.push(log);
                                legacyLogs.set(id, candidates);
                            }
                        } catch (error) {
                            this.store.log(dramaId, `段级队列读取历史生成日志失败：${errText(error)}`, "warn");
                        }
                    }
                    const candidates = legacyLogs.get(clipId) ?? [];
                    return nodeId ? candidates.find(log => log.node_id === nodeId)
                        : candidates.length === 1 ? candidates[0] : undefined;
                };
                // 制作稿段 id ≠ 生成日志的 segment_id：日志里存的是「画布段 id」。
                // 桥是画布段上的 productionClipProjection.targetId（= 制作稿段 id），
                // 实测 28/28 画布段都能与日志 segment_id 对上、28/28 都带 targetId。
                // 少了这一步，按段查记录永远 0 命中，详情弹窗就全是「—」。
                const canvasSegByProduction = new Map(directCanvasSegmentIds);
                const canvasNodeByProduction = new Map(directCanvasNodeIds);
                if (canvasOfEpisode && !reader) {
                    try {
                        const project = await this.getCanvasProject(canvasOfEpisode);
                        for (const node of rowsOf((project as Record<string, any>)?.nodes)) {
                            for (const seg of rowsOf((node.metadata as Record<string, any>)?.segments)) {
                                const targetId = String((seg.productionClipProjection as Record<string, any> | undefined)?.targetId || "");
                                const canvasSegId = String(seg.id || "");
                                if (targetId && canvasSegId) {
                                    canvasSegByProduction.set(targetId, canvasSegId);
                                    if (node.id) canvasNodeByProduction.set(targetId, String(node.id));
                                }
                            }
                        }
                    } catch (error) {
                        this.store.log(dramaId, `段级队列读取画布段映射失败（记录可能留空）：${errText(error)}`, "warn");
                    }
                }
                // One snapshot per episode, after awaiting its inputs. A single
                // synchronous render can safely reuse these job identities and
                // payloads for exact matches, displaced rows and orphan history.
                const jobs = this.store.listEpisodeSegmentJobs(dramaId, episodeId);
                const jobsById = new Map(jobs.map(job => [job.id, job]));
                const jobsBySegment = new Map<string, { job: JobRow; updatedAt: string }>();
                const jobPayloads = new Map<string, ReturnType<PipelineStore["jobPayload"]>>();
                const segmentKey = (kind: string, segmentId: string) => JSON.stringify([kind, segmentId]);
                for (const job of jobs) {
                    const payload = this.store.jobPayload(job);
                    jobPayloads.set(job.id, payload);
                    const key = segmentKey(job.kind, String(payload.segmentId || ""));
                    const updatedAt = String(job.updated_at || "");
                    const prior = jobsBySegment.get(key);
                    if (!prior || compareSegmentJobs(job, prior.job) > 0) jobsBySegment.set(key, { job, updatedAt });
                }
                const queue = new QueueIndex(jobs, job => jobPayloads.get(job.id) ?? {}, readVideoDependencies, readPromptInputs);
                const liveSegIds = new Set(segments.map(seg => String(seg?.id || "")));
                const seenIds = new Set<string>();
                let review: ReturnType<DramaPipeline["segmentReviewGate"]> | undefined;
                segments.forEach((segment, index) => {
                    const state = (segment.state || {}) as Record<string, any>;
                    const promptStatus = String(state.promptStatus || "").toLowerCase();
                    const videoStatus = String(state.videoStatus || "").toLowerCase();
                    const promptError = String(state.promptError || "");
                    const videoError = String(state.videoError || "");
                    const waitReason = String(state.waitReason || "");
                    const add = (kind: string, kindLabel: string, status: string, error: string, waiting: string) => {
                        // P4：优先读 drama_pipeline_jobs 里的真实段级 job（按段提交/记录/重试）。
                        // 没有 job 时（存量/未跑过）才回落到 segment.state 派生行。
                        // 命中键：先按生产 index 的规范键查；miss 时按 payload.segmentId 找本段行。
                        // 直写行（directWrite）在重拆/重排前按旧段序建键，行未必落在当前 index 键上，
                        // 只按 index 查会让真行（running）被 state 的 none/stale 盖掉——底部计数数到它、
                        // 「进行中」列表却看不到（计数与列表同源于 jobs 表，唯独这里猜键会落空）。
                        const jobKind = kind === "video" ? "segment_video" : "segment_prompt";
                        const segIdForJob = String(segment.id || "");
                        let real = jobsBySegment.get(segmentKey(jobKind, segIdForJob))?.job
                            ?? jobsById.get(this.segmentJobKey(dramaId, episodeId, jobKind, index));
                        const keySegId = real ? String(jobPayloads.get(real.id)?.segmentId || "") : "";
                        if (!real || keySegId !== segIdForJob) {
                            const bySegment = jobsBySegment.get(segmentKey(jobKind, segIdForJob))?.job;
                            if (bySegment) {
                                // 按 payload.segmentId 命中的才是本段真行，一律优先；键位行段已漂移时
                                // 留给后面的孤儿补出按真行单独成行，绝不冒充当前段（2026-12-12 实证：
                                // 键位行挂当前段 + 孤儿行再补一遍 = 同一真行双行，计数/列表再次对不齐）。
                                real = bySegment;
                            } else if (keySegId && keySegId !== segIdForJob) {
                                // 键位行属于已不在当前制作稿的段：不是当前段的作业，当前段回到 state 派生，
                                // 该真行由段迭代后的孤儿补出单独成行。
                                real = undefined;
                            }
                        }
                        // Archive evidence is a card/review fact, not a pending or stale generation job.
                        if (!real && kind === "video" && ["unverified", "history_only", "archive_missing"].includes(status)) return;
                        const effectiveStatus = real ? String(real.status || "") : status;
                        const effectiveError = real ? String(real.error || "") : error;
                        // 从没提交过的段没有状态，不占队列；其余（含已完成）都列出来。
                        if (!effectiveStatus) return;
                        const mapped = ["canceled", "cancelled"].includes(effectiveStatus) ? "canceled"
                            : ["failed", "error"].includes(effectiveStatus) ? "failed"
                            : BUSY.has(effectiveStatus) ? (effectiveStatus === "queued" ? "queued" : "running")
                            : DONE.has(effectiveStatus) ? "succeeded"
                            : "stale";
                        // 对齐影策：过期（stale）不是失败，但也不该从记录里消失——它代表「写过但需重做」。
                        // 状态用 stale，前端按影策 job-detail.tsx:37 渲染成灰时钟（不是红叉），
                        // 且 error 留空，所以不会落进「失败」页签。
                        const staleNote = mapped === "stale"
                            ? (kind === "prompts" ? "提示词已过期：分镜或场次改动后需要重新撰写" : "视频已过期：需要重新生成")
                            : "";
                        // 段视频是真实提交过的任务：时间/耗时/模型/taskId/提示词全部取该段最近一次生成日志。
                        // 查日志必须用「画布段 id」（targetId 桥接），直接拿制作稿段 id 会永远查空。
                        const productionSegId = String(segment.id || "");
                        const logKey = kind === "video" ? (canvasSegByProduction.get(productionSegId) || productionSegId) : "";
                        // 精确日志优先：本段真行 task_id（父任务）→ 其子任务日志；命中才用它的
                        // 时间/模型/提示词/输入/产物/错误，绝不按画布段“最新一条”回退——
                        // 同段后来一次无关手动生成（失败）会晚于本作业成功日志，按段最新取
                        // 就把别人的失败当成本作业的当前错误（第4集段14实证）。
                        const videoTaskId = kind === "video" ? String(state.videoTaskId || "") : "";
                        const exactTaskId = String(real ? real.task_id || "" : videoTaskId);
                        let exactLog: Record<string, any> | undefined;
                        if (kind === "video" && exactTaskId) {
                            try { exactLog = this.store.generationLogForTask(exactTaskId, {
                                projectId: canvasOfEpisode, nodeId: canvasNodeByProduction.get(productionSegId), segmentId: logKey,
                            }); } catch { /* No matching receipt means incomplete details, not another attempt. */ }
                        }
                        const log = exactLog || (exactTaskId || real ? undefined : legacyLog(logKey, canvasNodeByProduction.get(productionSegId)));
                        // A scheduler row with an explicit task ID must not borrow another
                        // manual/batch attempt's live wait; the same H3 child/parent pair is allowed.
                        const ownsWait = !real?.task_id || !videoTaskId || exactTaskId === videoTaskId || exactTaskId === state.videoParentTaskId;
                        const startedAt = log ? String(log.startedAt || log.started_at || "") || null : null;
                        const finishedAt = log ? String(log.finishedAt || log.finished_at || "") || null : null;
                        const tookMs = log ? (Number(log.durationMs ?? log.duration_ms) || null) : null;
                        // 终态为准：mapped=succeeded 时行级 error 必须为空（真行 error 已为 NULL 时
                        // 也不得回退日志 error）；失败尝试只保留在 attempts 里，不冒充当前错误。
                        const observationWait = real && jobObservationWait(real, jobPayloads.get(real.id) || {});
                        const rowError = mapped === "succeeded" || observationWait ? null
                            : (effectiveError || (log?.error ? String(log.error) : null));
                        const id = `seg:${episodeId}:${String(segment.id || index)}:${kind}`;
                        seenIds.add(id);
                        rows.push({
                            id,
                            stage: kind,
                            kind,
                            status: mapped,
                            label: `第${no}集 · 段 ${index + 1} · ${kindLabel}`,
                            episodeId, jobId: real?.id || null,
                            error: rowError,
                            retryBlockReason: real && mapped === "failed" ? jobRetryBlockReason(real) : null,
                            retryVersion: real && mapped === "failed" ? retryVersion(real) : undefined,
                            // Only a live, matching video execution can supply a channel wait.
                            waitKind: !observationWait && ownsWait && videoTaskId && waiting && (mapped === "running" || mapped === "queued") ? "channel" : null,
                            waitReason: observationWait
                                || (ownsWait && (!videoTaskId || mapped === "queued" || mapped === "running") ? waiting : "") || staleNote || null,
                            segmentId: String(segment.id || ""),
                            attempt: Number(real?.attempt || 0),
                            retryExhausted: Number(real?.attempt || 0) >= MAX_ATTEMPTS_HARD,
                            createdAt: real?.created_at || startedAt,
                            startedAt: real?.started_at || startedAt,
                            finishedAt: real?.finished_at || finishedAt,
                            durationMs: real ? jobDurationMs(real.started_at, real.finished_at) : tookMs,
                            runtimeTaskId: exactTaskId || (log ? (String(log.runtimeTaskId || log.runtime_task_id || "") || null) : null),
                            model: log ? (String(log.model || "") || null) : null,
                            workflow: log ? (String(log.workflow || "") || null) : null,
                            // 影策弹窗里的「提示词 N 字」：直接带该次生成的提示词，详情不必再等二次请求。
                            prompt: log ? (String(log.prompt || "") || null) : null,
                            // 输入/产物（精确日志才带）：references/outputs 已在 store 层瘦身。
                            inputs: Array.isArray(log?.references) ? log.references : null,
                            outputs: Array.isArray(log?.outputs) ? log.outputs : null,
                            inputCounts: log?.inputCounts && typeof log.inputCounts === "object" ? log.inputCounts : null,
                            generationLogId: log ? (String(log.id || "") || null) : null,
                            attempts: jobAttempts(real?.attempts_json),
                        });
                    };
                    add("prompts", "视频提示词", promptStatus, promptError, state.videoTaskId ? "" : waitReason);
                    const chainWait = (() => {
                        const id = String(segment.id || "");
                        const slot = jobsById.get(this.segmentJobKey(dramaId, episodeId, "segment_video", index));
                        const slotId = slot && String(jobPayloads.get(slot.id)?.segmentId || "");
                        const real = jobsBySegment.get(segmentKey("segment_video", id))?.job ?? (slotId === id ? slot : undefined);
                        if (real?.status !== "queued") return "";
                        review ??= this.segmentReviewGate(dramaId, queue);
                        const episodeNumber = Number(jobPayloads.get(real.id)?.episodeNumber || no || 0);
                        return this.versionedReview()
                            ? queue.videoDependency(real) || (review(episodeNumber, episodeId, real) ? "等待审阅：核对本段当前内容" : "")
                            : review(episodeNumber, episodeId, real) ? "等待审阅：确认后继续生成视频" : queue.videoDependency(real) || "";
                    })();
                    add("video", "视频", videoStatus, videoError, waitReason || (state.videoTaskId ? "" : chainWait));
                });
                // 孤儿真作业行补出：重拆/重排后，旧段作业行（payload.segmentId 不在当前制作稿段集内）
                // 仍是 drama_pipeline_jobs 真行且计入 status.jobCounts（按已过滤 jobs 聚合）。
                // 只按当前 segments 迭代会让这些真行（running/queued/failed）计数有、列表无。
                // 在每集段迭代后，把未被当前段集命中的段级真作业行按真状态补成队列行（标孤儿原因）。
                {
                    for (const job of jobs) {
                        const pl = jobPayloads.get(job.id)!;
                        const sid = String(pl.segmentId || "");
                        if (sid && liveSegIds.has(sid)) continue;
                        const kindLabel = job.kind === "segment_video" ? "视频" : "视频提示词";
                        const kindKey = job.kind === "segment_video" ? "video" : "prompts";
                        const probeId = `seg:${episodeId}:${sid || String(pl.segmentIndex ?? job.id)}:${kindKey}`;
                        if (seenIds.has(probeId)) continue;
                        const st = String(job.status || "");
                        const orphanCanceled = st === "canceled" || st === "cancelled";
                        const mapped = ["failed", "error"].includes(st) ? "failed"
                            : orphanCanceled ? "canceled"
                            : BUSY.has(st) ? (st === "queued" ? "queued" : "running")
                            : DONE.has(st) ? "succeeded" : "stale";
                        rows.push({
                            id: probeId, stage: kindKey, kind: kindKey, status: mapped,
                            // 历史 label 按旧序号铸入，段重拆后序号已漂移（第4集实证：旧 :0 行实为现段2）。
                            // 统一口径：孤儿行不冒充任何现行段序号，只标旧段身份 + 已重拆作废，
                            // 段身份由 segmentId 字段追溯；活段序号一律以当前 source.segments 顺序为准。
                            label: `第${no}集 · ${kindLabel}（旧段 ${sid || "?"}，已重拆）`,
                            episodeId, jobId: job.id, error: job.error || null,
                            retryBlockReason: mapped === "failed" ? jobRetryBlockReason(job) : null,
                            retryVersion: mapped === "failed" ? retryVersion(job) : undefined,
                            waitReason: orphanCanceled
                                ? "该段已不在当前制作稿（已重拆/重排），作业行已作废，不再计入排队"
                                : "该段已不在当前制作稿（已重拆/重排），作业行仍计入计数",
                            segmentId: sid, attempt: Number(job.attempt || 0),
                            retryExhausted: Number(job.attempt || 0) >= MAX_ATTEMPTS_HARD,
                            createdAt: job.created_at || null, startedAt: job.started_at || null,
                            finishedAt: job.finished_at || null, durationMs: jobDurationMs(job.started_at, job.finished_at),
                            runtimeTaskId: job.task_id || null, model: null, workflow: null, prompt: null,
                            attempts: jobAttempts(job.attempts_json),
                        });
                    }
                }
            }
        } catch (error) {
            this.store.log(dramaId, `段级队列派生失败（不影响主队列）：${errText(error)}`, "warn");
        }
        const trimmed = rows.length > MAX_ROWS ? rows.slice(-MAX_ROWS) : rows;
        // 部分派生不写缓存：数据库完全静止时，指纹门控会让降级快照无限续命；
        // 保留上一份完整行，下一轮按指纹重算补齐。
        if (failedEpisodes === 0) this.segmentQueueCache.set(dramaId, { at: Date.now(), signature: signature ?? this.store.segmentQueueFingerprint(dramaId), rows: trimmed });
        return trimmed;
    }

    /** 制作设置「参考图模型」按资产类型批量写入各集制作稿的 settings.imageModelsByKind。 */
    private async applyImageModels(dramaId: string, imageModelsByKind: { character?: string; scene?: string; prop?: string }): Promise<void> {
        try {
            const listing = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}/episodes`);
            const episodes: Array<Record<string, any>> = Array.isArray(listing?.episodes) ? listing.episodes : [];
            let applied = 0;
            for (const ep of episodes) {
                const episodeId = String(ep?.id || "");
                if (!episodeId) continue;
                try {
                    const fresh = await this.getProduction(episodeId);
                    await this.productionOps(episodeId, Number(fresh.production.revision || 0), [
                        { type: "set_settings", patch: { imageModelsByKind } },
                    ]);
                    applied += 1;
                } catch { /* 单集写失败不阻断其余集 */ }
            }
            this.store.log(dramaId, `参考图模型按资产类型已应用到 ${applied}/${episodes.length} 集`);
        } catch (error) { this.store.log(dramaId, `应用参考图模型失败（不阻断）：${errText(error)}`, "warn"); }
    }

    private async getProduction(episodeId: string): Promise<{ production: Record<string, any> }> {
        return this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}/production`);
    }

    private async productionOps(episodeId: string, expectedRevision: number, ops: Record<string, unknown>[]): Promise<{ production: Record<string, any> }> {
        return this.request("POST", `/drama/episodes/${encodeURIComponent(episodeId)}/production/ops`, {
            operationId: randomUUID(),
            expectedRevision: Number(expectedRevision || 0),
            ops,
        });
    }

    private async getCanvasProject(canvasId: string): Promise<Record<string, any>> {
        const res = await this.request("GET", `/canvas/projects/${encodeURIComponent(canvasId)}`);
        return res?.project || {};
    }

    /**
     * 共享资产节点真图的 assetId → storageKey 映射，作为段参考绑定的权威源。
     * 分集 draft.director.assets 只是冗余缓存，重拆/生图失败后会与节点真值漂移（实测蟒妻/崇良
     * 缓存图与共享节点图 storageKey 不同），所以绑定派生优先读这里。对齐影策提交时从资产实体
     * 动态取当前图的做法。共享节点身份是 productionEntity.entityId，经 source.asset_plan 的
     * entity_id 桥接到 assetId；真图在节点 metadata.storageKey。
     */
    private async sharedAssetStorageMap(dramaId: string, episodeId: string, source: Record<string, any>): Promise<Map<string, string>> {
        const mapped = new Map<string, string>();
        const plans = rowsOf(source.asset_plan).filter(row => row.sharedSource);
        if (!plans.length) return mapped;
        // Explicit empty is meaningful: a missing canonical image may never
        // fall through to another node, a local projection or an old cache.
        for (const plan of plans) mapped.set(String(plan.id || plan.asset_id), "");
        try {
            const response = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}/production/shared-reference-media`);
            for (const row of rowsOf(response?.media)) {
                if (row.status === "resolved" && mapped.has(String(row.assetId)))
                    mapped.set(String(row.assetId), String(row.storageKey || ""));
            }
        } catch (error) {
            this.store.log(dramaId, `读取共享资产权威图失败，保留缺图状态：${error instanceof Error ? error.message : String(error)}`, "warn");
        }
        return mapped;
    }

    /**
     * 分集画布实体节点真图：asset_plan.entity_id ↔ productionEntity.entityId 桥接，
     * 图片取自 characterImages/sceneImage/propImage（与 restoreAssetsFromCanvas 同源）。
     * 只返回真值，缺字段/节点不造 key。
     */
    private episodeAssetStorageMap(canvas: Record<string, any>, source: Record<string, any>): Map<string, string> {
        try {
            return entityStorageMap(canvas?.nodes, source);
        } catch (error) {
            this.store.log(String(source?.episodeId || ""), `读取分集资产节点真图失败，段绑定回退缓存：${error instanceof Error ? error.message : String(error)}`, "warn");
            return new Map();
        }
    }

    private fpsOf(source: Record<string, any>): number {
        const num = Number(source?.fps_num || 24);
        const den = Number(source?.fps_den || 1);
        return den > 0 && num > 0 ? num / den : 24;
    }

    private findCanvasSegment(nodes: Array<Record<string, any>>, productionSegmentId: string): { nodeId: string; segmentId: string; prompt: string; archived?:boolean; referenceBindings: unknown[]; refItems: unknown[]; taskMode: string; h3CharacterGroups?: unknown; expectedFields: Record<string, unknown> } | null {
        let result: ReturnType<DramaPipeline["findCanvasSegment"]> = null;
        for (const node of nodes) {
            const segments = Array.isArray(node?.metadata?.segments) ? node.metadata.segments : [];
            for (const cs of segments) {
                const targetId = String(cs?.productionClipProjection?.targetId || "");
                if (targetId && targetId === productionSegmentId) {
                    if (result || !node.id || !cs.id) return null;
                    result = {
                        nodeId: String(node.id),
                        segmentId: String(cs.id),
                        prompt: String(cs?.prompt || ""),archived:cs.archived===true,
                        expectedFields: {
                            ...(typeof cs.prompt === "string" ? { prompt: cs.prompt } : {}),
                            productionClipProjection: cs.productionClipProjection,
                            referenceBindings: cs.referenceBindings ?? null,
                            ...(cs.referenceOrder !== undefined ? { referenceOrder: cs.referenceOrder } : {}),
                            ...(cs.refItems !== undefined ? { refItems: cs.refItems } : {}),
                            ...(cs.taskMode !== undefined ? { taskMode: cs.taskMode } : {}),
                            h3CharacterGroups: cs.h3CharacterGroups ?? null,
                        },
                        referenceBindings: Array.isArray(cs?.referenceBindings) ? cs.referenceBindings : [],
                        h3CharacterGroups: cs?.h3CharacterGroups,
                        refItems: Array.isArray(cs?.refItems) ? cs.refItems : [],
                        taskMode: String(cs?.taskMode || cs?.mode || ""),
                    };
                }
            }
        }
        return result;
    }

    private shortHash(text: string): string {
        let h = 0x811c9dc5;
        for (let index = 0; index < text.length; index += 1) h = Math.imul(h ^ text.charCodeAt(index), 0x01000193) >>> 0;
        return h.toString(36);
    }

    private sleep(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    /**
     * 只读 GET 的短暂不可用重试：只对 503/连接类失败重试，不改变写请求的幂等语义。
     * 供拆镜读取章节原文这类「读失败会让结果显著降级」的输入使用。
     */
    private async requestReadWithRetry(method: "GET", path: string): Promise<any> {
        // request() 已对 GET 做短暂失败重试；这里只保留语义入口，避免双层重试放大等待。
        return this.request(method, path);
    }

    /**
     * 统一 HTTP 自调用：Bearer token + JSON + 超时 + 错误归一化。
     * 幂等恢复：GET、带 operationId/preparedId 的写与带幂等键的 H3 提交在短暂网络失败时用**同一份请求体**重试，
     * Backend 按 ID 返回原回执，不会重复执行；没带 ID 的写在结果未知时明确拒绝重放。
     */
    private async request(method: string, path: string, body?: unknown, timeoutMs = HTTP_TIMEOUT_MS): Promise<any> {
        const idempotent = method === "GET" || Boolean(body && typeof body === "object"
            && ((body as Record<string, unknown>).operationId || (body as Record<string, unknown>).preparedId
                || (/^\/drama\/[^/]+\/assets\/[^/]+\/regenerate-reference$/.test(path) && ((body as Record<string,unknown>).ensureOnly === true || (body as Record<string,unknown>).ensureLocalOnly === true))
                || (path === "/canvas/generation" && (body as Record<string, unknown>).operation === "h3-run"
                    && (body as Record<string, unknown>).idempotencyKey)));
        const attempts = idempotent ? 3 : 1;
        let last: unknown;
        for (let index = 0; index < attempts; index++) {
            try { return await this.requestOnce(method, path, body, timeoutMs); }
            catch (error) {
                last = error;
                const message = error instanceof Error ? error.message : String(error);
                if (this.stopped || !/HTTP 503|fetch failed|socket hang up|BACKEND_RELOADING|aborted|timeout/i.test(message) || index === attempts - 1) break;
                await this.sleep(1000 * (index + 1));
                if (this.stopped) break;
            }
        }
        if (!idempotent && last instanceof Error && /fetch failed|socket hang up|HTTP 503/i.test(last.message)) {
            throw new Error(`SELF_CALL_OUTCOME_UNKNOWN: ${method} ${path} 未携带 operationId，结果未知且不能安全重放；请用原回执恢复：${last.message}`);
        }
        throw last;
    }

    private async requestOnce(method: string, path: string, body?: unknown, timeoutMs = HTTP_TIMEOUT_MS): Promise<any> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
            const res = await fetch(`${this.baseUrl}${path}`, {
                method,
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${this.token}`,
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
                signal: controller.signal,
            });
            const raw = await res.text();
            let data: any;
            try { data = raw ? JSON.parse(raw) : {}; }
            catch { data = { raw: raw.slice(0, 500) }; }
            if (!res.ok) throw new PipelineResponseError(res.status, data, `HTTP ${res.status} ${method} ${path}: ${data?.error || data?.message || raw.slice(0, 200)}`);
            if (data && data.ok === false) throw new Error(`${method} ${path}: ${data.error || data.message || "请求失败"}`);
            return data;
        } finally {
            clearTimeout(timer);
        }
    }
}

class PipelineResponseError extends Error {
    constructor(readonly status: number, readonly body: Record<string, unknown> | null, message: string) { super(message); }
}

export default DramaPipeline;

/** Compare only the actual authored Clip inputs. When the director content fingerprint
 * has been verified, a newer projection hash/revision alone is harmless. */
export function samePromptWriteTarget(before: Record<string, any> | null, after: Record<string, any> | null, contentVerified: boolean): boolean {
    if (!before || !after) return false;
    const stable = (value: any): any => Array.isArray(value) ? value.map(stable)
        : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
        : value;
    const fields = (target: Record<string, any>) => {
        const { expectedFields, ...values } = target;
        const { productionClipProjection, ...inputs } = expectedFields;
        return { ...values, expectedFields: {
            ...inputs,
            productionClipProjection: contentVerified
                ? { targetId: productionClipProjection?.targetId }
                : productionClipProjection,
        } };
    };
    return JSON.stringify(stable(fields(before))) === JSON.stringify(stable(fields(after)));
}

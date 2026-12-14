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
 *     POST .../production/{publish,compile,apply-compilation,prepare-targets,sync-clips}
 *     GET  .../production/compilations/:op              (drama-production-routes.ts:129)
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
import {
    buildChapterDemandPrompt,
    parseChapterDemand,
    type ChapterDemandEnvironment,
} from "@basketikun/canvas-agent/drama/chapter-demand";
import {
    planChapterStoryboard,
    toSceneStoryboardOps,
    type ChapterScenePlan,
} from "@basketikun/canvas-agent/drama/chapter-storyboard";
import {
    buildAssetExtractPrompt,
    fallbackAssetExtract,
    parseAssetExtract,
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
    buildSegmentCondensePrompt,
    buildH3SixSectionCondensePrompt,
    cleanWrittenPrompt,
    validateH3SixSectionPrompt,
    type SegmentWriterInput,
    type SegmentWriterShot,
} from "@basketikun/canvas-agent/drama/segment-writer";
import { canonicalH3TaskMode } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { deriveSegmentReferenceBindings, alignPromptPictures } from "./segment-reference-bindings.js";
import { applySegmentReferenceOverrides } from "./clip-inputs.js";
import { entityStorageMap } from "./reference-storage.js";
import { characterRefsOf, propRefsOf } from "./shot-refs.js";
import { checkPromptLength, type PromptLengthCheck } from "../canvas/model-video-capability.js";
import { productionSceneEntries } from "@basketikun/canvas-agent/drama/production-contract";
import { dramaVideoResolutionToH3, dramaVideoPixels, type DramaVideoAspectRatio, type DramaVideoResolutionTier } from "@basketikun/canvas-agent/drama/video-resolution";
import { canonicalH3AspectRatio } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { learnedRulesCompact } from "./learned-rules.js";
import { missingDialogue, quotedSourceLines } from "./shot-dialogue-backfill.js";

import { PipelineStore, type JobRow, type PipelineRow } from "./pipeline-store.js";
import { collectFinalClips, collectFinalVideos, renderReadiness } from "./final-composer.js";
import { productionSubtitleTracks } from "./jianying-export.js";
import { findPipelineAssetEntityNode, generatedMediaStorageKey } from "./pipeline-asset-image.js";

// ── 常量 ─────────────────────────────────────────────────────────────────
const DEFAULT_BASE_URL = "http://127.0.0.1:17370";
const TICK_MS = 3000;
const LEASE_TTL_MS = 2 * 60 * 1000;
// 同步 script-proposal 是一次完整 LLM 分场生成，实测 flash 档也要 3-10 分钟；
// 3 分钟会把正常在跑的请求 abort（This operation was aborted），作业重跑只是重复烧一次生成。
// 只对 Backend 自调用生效；失败仍走既有错误归一化与作业重试，不静默吞结果。
const HTTP_TIMEOUT_MS = 600_000;
// 单段 H3 生成常需 20-40 分钟（十步采样），15 分钟会把正常在跑的段误判 TASK_TIMEOUT，
// 外层随后重提撞占用、重复出片。对齐引擎 canvas/engine-client.ts 的 DEFAULT_TIMEOUT_MS（60 分钟）。
export const TASK_TIMEOUT_MS = 60 * 60 * 1000;
/** 进程重启后 running 作业的执行上下文丢失；超过此时长未更新的作业需重新入队。
 *  必须大于 TASK_TIMEOUT_MS，否则 20-40 分钟的正常 H3 段会在等待期被当成僵尸回收。 */
// running 作业的「超时重排」阈值：必须大于最慢阶段的真实耗时（video 可达 40+ 分钟），
// 又不能像旧值 90 分钟那样让卡死作业占着阶段闸门一小时半。阶段卡死由 STAGE_STALL_MS 兜住，
// 这里只负责「进程挂了、没人收尾」的遗留行，取 45 分钟。
const STALE_JOB_TTL_MS = 45 * 60 * 1000;
const TASK_POLL_MS = 1200;
const DEFAULT_POOL_LIMIT = 4;
const DEFAULT_GLOBAL_LIMIT = 16;
/** 影策 dramaEpisodeWindow：同时最多 N 集在制；满窗时其它集的 queued 作业不派发（仍可见）。 */
const DEFAULT_EPISODE_WINDOW = 12;
const MAX_JOBS_PER_TICK = 32;
const MAX_ATTEMPTS = 3;
/** 绝对重试红线：无论外部如何 requeue，attempt 超过此值一律强制终态，防止死循环。 */
const MAX_ATTEMPTS_HARD = 6;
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
/**
 * C6 依赖未就绪类错误码：这些不是作业本身失败，而是上游（本体参考图/素材/前置产物）还没就绪。
 * 对齐影策「本体未 ready 不排队」：这类失败不消耗 attempt，只延长退避等下一轮，避免 busy-loop。
 */
const DEPENDENCY_NOT_READY_CODES = [
    "RENDER_NO_VIDEO",          // 成片作业：画布还没有分镜视频
    "RENDER_SEGMENTS_NOT_READY",// 成片作业：还有段没出片或产物已过期，不合成半成品
    "EPISODE_CANVAS_MISSING",   // 提示词/视频：分集还没有画布
    "H3_NODE_MISSING",          // 视频：还没拆镜编译
    "PROMPTS_NO_SEGMENTS",      // 提示词：制作稿还没有段
    "ASSETS_NO_SYNOPSIS",       // 资产：分集还没有剧本
    "SEGMENT_PROMPT_EMPTY",     // 段视频：本段提示词还没写好，等 prompts 阶段
    "SEGMENT_UNKNOWN_REFERENCES", // 段视频：还有无效参考绑定，等资产/提示词阶段修正
] as const;
const DEPENDENCY_RETRY_MS = 30_000;
/**
 * 资源占用类错误：视频/图片作业撞到「同一 clip 正被别的任务占用」。
 * 这类不是作业本身失败——重排无意义（占用任务还在跑/卡住），只会秒失败再重排形成死循环
 * （实测 EP1 video attempt 1→4，每次启动即 HTTP 400「H3 Clip 正被任务…占用」）。
 * 命中即熔断：顶到硬上限终态，等占用任务结束或人工介入，不再 requeue/retryFailed 捞起。
 */
const RESOURCE_BUSY_PATTERN = /H3 Clip 正被任务|H3_CLIP_OCCUPIED|正被任务 .* 占用|Clip.*占用.*请先完成|resource.*busy|HERMES_POOL_BUSY/i;
/** approve 哨兵：样片（第1集）已批准，放行 sample 模式其余集（对齐影策 production.SampleApproved）。 */
const SAMPLE_APPROVED_TARGET = "sample";
/** 持久化 reviewApproval → 审批闸门的对账间隔；后端 HTTP 尚未就绪时下一 tick 自动重试。 */
const REVIEW_RECONCILE_COOLDOWN_MS = 60_000;
/** 旧执行令牌被显式重置时留下的可恢复错误码（暂停本身不再用它中断作业）。 */
const PAUSED_BY_USER = "paused_by_user";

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

/** 影策七段机；queued/done 是边界，真正入队的作业阶段是 script/assets/prompts/video/render。 */
export const PIPELINE_STAGES = ["queued", "script", "assets", "prompts", "review", "video", "render", "done"] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];

type JobKind = "bible" | "plan" | "script" | "assets" | "prompts" | "video" | "render" | "segment_prompt" | "segment_video" | "cast_image";
type PoolName = "text" | "image" | "video" | "render" | "";
type CostKind = "text" | "image" | "video" | null;

/**
 * 阶段元数据单一真值（对齐影策按 kind 声明式的 stage 集合）。
 * 新增阶段只在此表加一行：入队顺序、前置、池、超时、中文名、预算口径、等待汇总文案全部派生，
 * 不再需要同步改 6 张手写表。段级作业由集级扇出，不进 STAGE_JOBS。
 */
type StageSpec = {
    stage: string;
    kind: JobKind;
    requires: string[];
    pool: PoolName;
    label: string;
    /** 等待汇总用的短名（「等待X完成」），与详细 label 同源一行声明。 */
    shortLabel: string;
    stallMs: number;
    cost: CostKind;
    scope: "drama" | "episode" | "segment" | "display";
};
const STAGE_REGISTRY: StageSpec[] = [
    // 剧目级：没有分集也要先跑圣经与分集规划。
    { stage: "bible", kind: "bible", requires: [], pool: "text", label: "作品圣经", shortLabel: "圣经", stallMs: 20 * 60_000, cost: "text", scope: "drama" },
    { stage: "plan", kind: "plan", requires: ["bible"], pool: "text", label: "分集规划", shortLabel: "分集", stallMs: 30 * 60_000, cost: "text", scope: "drama" },
    // 集级：入队顺序即阶段顺序（review 是闸门、不建作业）。
    { stage: "script", kind: "script", requires: [], pool: "text", label: "改编拆镜", shortLabel: "剧本", stallMs: 45 * 60_000, cost: "text", scope: "episode" },
    { stage: "assets", kind: "assets", requires: ["script"], pool: "image", label: "资产参考图", shortLabel: "参考图", stallMs: 25 * 60_000, cost: "image", scope: "episode" },
    { stage: "prompts", kind: "prompts", requires: ["assets"], pool: "text", label: "整集提示词", shortLabel: "提示词", stallMs: 40 * 60_000, cost: "text", scope: "episode" },
    { stage: "video", kind: "video", requires: ["prompts"], pool: "video", label: "整集视频", shortLabel: "视频", stallMs: 60 * 60_000, cost: "video", scope: "episode" },
    { stage: "render", kind: "render", requires: ["video"], pool: "render", label: "合成成片", shortLabel: "成片", stallMs: 40 * 60_000, cost: null, scope: "episode" },
    // 段级：同段提示词/上一段视频的额外依赖在 jobAllowed 里按 segmentIndex 判定。
    { stage: "segment_prompt", kind: "segment_prompt", requires: ["assets"], pool: "text", label: "视频提示词", shortLabel: "段提示词", stallMs: 15 * 60_000, cost: "text", scope: "segment" },
    { stage: "segment_video", kind: "segment_video", requires: ["prompts"], pool: "video", label: "视频", shortLabel: "段视频", stallMs: 20 * 60_000, cost: "video", scope: "segment" },
    // 展示行：由 assets 派生逐图记录，pool 为空 → dispatch 不领取，避免 UNKNOWN_JOB_KIND。
    { stage: "cast_image", kind: "cast_image", requires: [], pool: "", label: "参考图", shortLabel: "参考图", stallMs: 20 * 60_000, cost: "image", scope: "display" },
];
/** 只读快照：供测试与前端/文档核对阶段元数据完整性，不提供写入口。 */
export const PIPELINE_STAGE_SPECS = STAGE_REGISTRY.map(spec => ({ ...spec }));
const STAGE_BY_KIND = new Map(STAGE_REGISTRY.map(spec => [spec.kind, spec]));
const DEFAULT_STAGE_STALL_MS = 20 * 60_000;
const DEFAULT_STAGE_SPEC: StageSpec = { stage: "", kind: "script", requires: [], pool: "text", label: "", shortLabel: "", stallMs: DEFAULT_STAGE_STALL_MS, cost: null, scope: "display" };

const specOf = (kind: string): StageSpec => STAGE_BY_KIND.get(kind as JobKind) || DEFAULT_STAGE_SPEC;
/** 预算口径按 kind 单一分派，替代此前 dispatch/applier/recovery 三处重复 if 链。 */
const costKindOf = (kind: string): CostKind => specOf(kind).cost;

/** 剧目级作业（episodeId=null）：新剧目没有分集也要先跑圣经与分集规划。 */
const DRAMA_LEVEL_JOBS = STAGE_REGISTRY.filter(spec => spec.scope === "drama")
    .map(spec => ({ stage: spec.stage, kind: spec.kind as "bible" | "plan", requires: spec.requires }));
/** 入队顺序即阶段顺序（review 是闸门、不建作业）。 */
const STAGE_JOBS = STAGE_REGISTRY.filter(spec => spec.scope === "episode").map(spec => ({ stage: spec.stage, kind: spec.kind }));
/** 每个作业阶段的前置阶段（严格保序；auto 只跳过审批闸门，不跳过真实前置作业）。 */
const STAGE_REQUIRES: Record<string, string[]> = Object.fromEntries(STAGE_REGISTRY.map(spec => [spec.stage, spec.requires]));
/** 阶段先后顺序（自愈时判断「这个失败是否还挡着后面的作业」）。 */
const STAGE_ORDER = STAGE_REGISTRY.map(spec => String(spec.stage));
const stageRank = (stage: string) => { const index = STAGE_ORDER.indexOf(String(stage || "")); return index < 0 ? STAGE_ORDER.length : index; };
/** 环境性失败：恢复环境后应自动重排，不该把整条段级链永久卡死。 */
const RECOVERABLE_FAILURE_PATTERN = /RESOURCE_BUSY_CIRCUIT|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|提交 ComfyUI 工作流失败|HTTP 5\d\d|engine offline/i;
/** 同一作业每进程最多自愈次数：引擎长期离线时不无限重排。 */
const MAX_BLOCKER_RECOVERIES = 5;
/** 集级阶段中文名（与段级「段 N · 视频提示词 / 视频」区分粒度）。 */
const STAGE_LABEL: Record<string, string> = Object.fromEntries(STAGE_REGISTRY.map(spec => [spec.stage, spec.label]));
const STAGE_SHORT_LABEL: Record<string, string> = Object.fromEntries(STAGE_REGISTRY.map(spec => [spec.stage, spec.shortLabel]));
const STAGE_STALL_MS: Record<string, number> = Object.fromEntries(STAGE_REGISTRY.map(spec => [spec.stage, spec.stallMs]));
const POOL_OF_KIND: Record<JobKind, PoolName> = Object.fromEntries(STAGE_REGISTRY.map(spec => [spec.kind, spec.pool])) as Record<JobKind, PoolName>;
/** 池的中文名，等待文案与影策 dramaPoolLabels 对齐。 */
const POOL_LABEL: Record<PoolName, string> = { text: "文字", image: "参考图", video: "段视频", render: "成片合成", "": "" };

const errText = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * 作业真实耗时（毫秒）。DB 只存 started_at/finished_at（ISO 串），不落 duration，故在此计算：
 * 任一端缺失、时间不可解析或 finished < started 一律 null（前端显示 —），不猜、不用整集聚合值。
 */
function jobDurationMs(startedAt: unknown, finishedAt: unknown): number | null {
    if (typeof startedAt !== "string" || typeof finishedAt !== "string" || !startedAt || !finishedAt) return null;
    const started = Date.parse(startedAt);
    const finished = Date.parse(finishedAt);
    if (!Number.isFinite(started) || !Number.isFinite(finished) || finished < started) return null;
    return finished - started;
}

/**
 * attempts_json → 逐次尝试数组 [{ at, attempt?, error?, result? }]（按写入顺序，最旧在前）。
 * 旧作业/脏数据解析失败给 []，前端据此显示「历史数据未采集」，不猜也不伪造。
 */
function jobAttempts(attemptsJson: unknown): Array<Record<string, unknown>> {
    if (typeof attemptsJson !== "string" || !attemptsJson) return [];
    try { return rowsOf(JSON.parse(attemptsJson)); } catch { return []; }
}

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

/**
 * 阶段卡死判定的唯一裁决点：超时到点先问引擎侧的任务状态，而不是由流水线自己判死。
 *
 * - 任务仍 queued/running/claimed → 引擎没判失败，延长一档（上限 maxExtensions 档）；
 * - 任务已终态 / 任务 id 丢了 → 作业却还挂着，是真卡住，立即失败；
 * - 延长次数用完仍无终态 → 失败（兜底，避免无限占用池槽位）。
 */
export function stallWatchdogDecision(input: {
    taskState: string;
    deadlineMs: number;
    stallMs: number;
    maxExtensions?: number;
}): { action: "extend" | "fail"; reason: string } {
    const alive = ["queued", "running", "claimed"].includes(input.taskState);
    const maxExtensions = input.maxExtensions ?? 3;
    if (alive) {
        const used = Math.round(input.deadlineMs / Math.max(1, input.stallMs)) - 1;
        if (used < maxExtensions) return { action: "extend", reason: `任务仍在 ${input.taskState}` };
        return { action: "fail", reason: `任务仍是 ${input.taskState}，但已延长 ${used} 档（约 ${Math.round(input.deadlineMs / 60_000)} 分钟）仍无终态` };
    }
    if (!input.taskState) {
        return { action: "fail", reason: `超过 ${Math.round(input.deadlineMs / 60_000)} 分钟没有终态，且作业没有可核对的 canvas 任务` };
    }
    return { action: "fail", reason: `任务已是 ${input.taskState}，作业却仍未收尾；按卡住处理，可重试` };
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
            ? [item.name, ...item.aliases].map(alias => sharedSources.get(normalizeName(alias))).find(Boolean)
            : undefined;
        return {
            registry: { id: entityId, name: item.name, aliases: item.aliases },
            plan: { id: assetId, kind: "character", entity_id: entityId, asset_name: item.name, version: "v1", status: "planned",
                description: appearance, purpose: appearance, depends_on: [], ...(shared ? { sharedSource: shared } : {}) },
        };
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
    return String(text || "")
        .replace(/（[^）]{0,16}参考图[^）]{0,16}）/g, "")
        .replace(/@?参考图\s*\d+(?:\s*[-~—至到、,，]\s*\d+)*/g, "已设定的角色形象")
        .replace(/参考图编号/g, "已设定的角色形象")
        .replace(/以参考图为准/g, "以已设定的角色形象为准")
        .replace(/参考图/g, "已设定的角色形象");
}

/**
 * 出片前预检（对齐影策 submitSegmentVideo 的 PromptSeconds/UnknownReferences 校验）：
 * 只报真问题——提示词还是空的、或存在既无 storageKey/url 又无 assetId 的启用参考绑定。
 * 时长不在此处硬拦：本地提示词阶段不写 promptSeconds，拿请求秒数当真值会误杀正常出片。
 */
export function segmentVideoPreflight(segment: Record<string, any> | null | undefined): { code: string; message: string } | null {
    const prompt = typeof segment?.prompt === "string" ? segment.prompt.trim() : "";
    if (!prompt) return { code: "SEGMENT_PROMPT_EMPTY", message: "本段视频提示词为空，等提示词阶段写回后再出片" };
    const bindings = Array.isArray(segment?.referenceBindings) ? segment.referenceBindings as Array<Record<string, any>> : [];
    const unknown = bindings.filter(binding => {
        if (!binding || binding.enabled === false) return false;
        // id 只是绑定槽位标识，不是媒体身份；只有 storageKey/url/assetId 才能证明这条引用可解析。
        const identity = [binding.storageKey, binding.url, binding.assetId, binding.subjectId, binding.groupId]
            .map(value => typeof value === "string" ? value.trim() : "").join("");
        return !identity;
    });
    if (unknown.length) return { code: "SEGMENT_UNKNOWN_REFERENCES", message: `本段有 ${unknown.length} 条无法解析的参考绑定，等资产/提示词阶段修正` };
    return null;
}

/**
 * 预算口径（影策 Charged+Held 的本地等价）：只认 generation_logs.params_json.costMicrocredits 真值，
 * 且排除本轮流水线自己派生的 taskId（避免把 pipeline 花费重复计成画布花费）。没有成本记录的日志按 0，不猜。
 */
export function sumExternalSpend(logs: readonly Record<string, any>[], pipelineTaskIds: ReadonlySet<string>): number {
    let total = 0;
    for (const log of logs) {
        const taskId = String(log?.runtimeTaskId || log?.runtime_task_id || "");
        if (taskId && pipelineTaskIds.has(taskId)) continue;
        const cost = Number(log?.params?.costMicrocredits ?? log?.costMicrocredits ?? 0);
        if (Number.isFinite(cost) && cost > 0) total += cost;
    }
    return Math.round(total * 1000) / 1000;
}

/**
 * 影策 Held（未结算订单冻结额）的本地等价：画布侧仍 running 的任务按步骤估算单价冻结，
 * 排除本流水线自己的 task（它们由 pipeline 自己的 held 预留记账），避免重复占额。
 */
export function sumExternalHeld(tasks: readonly Record<string, any>[], pipelineTaskIds: ReadonlySet<string>): number {
    let total = 0;
    for (const task of tasks) {
        const id = String(task?.id || "");
        if (!id || pipelineTaskIds.has(id)) continue;
        const status = String(task?.status || "");
        if (status !== "running" && status !== "queued") continue;
        const kind = String(task?.kind || "");
        const cost = kind.includes("video") ? DEFAULT_STEP_COST_MICROCREDITS.video
            : kind.includes("image") ? DEFAULT_STEP_COST_MICROCREDITS.image
                : kind.includes("text") || kind.includes("canvas") ? DEFAULT_STEP_COST_MICROCREDITS.text : 0;
        if (cost > 0) total += cost;
    }
    return Math.round(total * 1000) / 1000;
}

// ── 闸门（纯函数，对齐影策 sample/media/approve 三闸门） ───────────────────

/**
 * sample 模式跨集闸门（对齐影策 drama_orchestrator.go:631 `sampleBlocked`）：
 * reviewMode=sample 且样片（第1集）尚未批准时，阻断所有非第1集；第1集自身放行。
 * auto / every 不走这条跨集闸门。
 */
export function sampleBlocked(reviewMode: string, episodeNumber: number, sampleApproved: boolean): boolean {
    return reviewMode === "sample" && !sampleApproved && episodeNumber !== 1;
}

/** media 模式非 auto 且未放行目标（assets/all/某集）时挡住对应作业。 */
export function mediaHeld(mediaMode: string, released: Set<string>, target: string): boolean {
    if (mediaMode === "auto") return false;
    return !released.has("all") && !released.has(target);
}

/**
 * 某集的 video 作业是否需要人工 approve 才放行。对齐影策两条闸门：
 * - sample（跨集闸门，对齐影策 needsReview/sampleBlocked）：第1集=样片本身自动出片，
 *   无需本集 approve；非第1集在样片批准前一律阻断，批准后放行；
 * - every（逐集闸门）：每集都要 approve；
 * - auto：全放行。
 * sampleMode 是逐剧目运行期开关（等价于启用样片模式），与 reviewMode=sample 取并集。
 * "all" 是全集放行哨兵。
 */
export function needsReview(
    reviewMode: string,
    episodeNumber: number,
    approved: Set<string>,
    episodeId: string,
    sampleMode = false,
    sampleApproved = false,
): boolean {
    if (approved.has("all")) return false;
    if (sampleMode || reviewMode === "sample") {
        // 影策 sample：第1集是样片，自动出片；用户确认样片只放行其余集。
        if (episodeNumber === 1) return false;
        return sampleBlocked("sample", episodeNumber, sampleApproved);
    }
    if (reviewMode === "auto") return false;
    if (reviewMode === "every") return !approved.has(episodeId);
    return false;
}

// ── 预算上限（budgetMicrocredits）────────────────────────────────────────

/**
 * 生成步骤缺省单价（微积分）。本仓没有模型计价/用量回传接口：影策的
 * unitPriceMicrocredits 只存在于外部渠道配置，画布 generation task 也不回传 usage。
 * 因此在关键生成步骤后按此表做保守估算累计；task 真带 usage 时以真值为准（见下）。
 */
export const DEFAULT_STEP_COST_MICROCREDITS: Record<"text" | "image" | "video", number> = {
    text: 150,
    image: 1000,
    video: 5000,
};

/** 从生成任务回包提取真实花费（微积分）；没有可信字段时回退估算值。 */
export function taskCostMicrocredits(task: Record<string, any> | undefined, fallbackMicrocredits: number): number {
    const candidates: unknown[] = [
        task?.usage?.costMicrocredits, task?.usage?.microcredits,
        task?.usageResponse?.costMicrocredits, task?.usageResponse?.microcredits,
        task?.result?.usage?.costMicrocredits, task?.result?.usage?.microcredits,
        task?.result?.usageResponse?.costMicrocredits,
    ];
    for (const value of candidates) {
        if (value === undefined || value === null || value === "") continue;
        const n = Number(value);
        if (Number.isFinite(n) && n >= 0) return n;
    }
    return fallbackMicrocredits;
}

/** 累计花费是否达到预算上限（0/未设/非法值=不限）。 */
export function budgetReached(spentMicrocredits: number, limitMicrocredits: number | undefined): boolean {
    const limit = Number(limitMicrocredits ?? 0);
    const spent = Number(spentMicrocredits ?? 0);
    return Number.isFinite(limit) && limit > 0 && Number.isFinite(spent) && spent >= limit;
}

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

export type DramaPipelineOptions = {
    store: PipelineStore;
    token: string;
    baseUrl?: string;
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
    /** 剧目级段视频分辨率档位（影策 videoResolution）：480p/720p/1080p，短边像素；空串=跟随模型默认。真实写进 H3 段 aspectRatio+megapixels。 */
    videoResolution?: DramaVideoResolutionTier | "";
    /** 剧目级画幅（影策 final-view aspectRatioValue）：16:9 横屏 / 9:16 竖屏，与 videoResolution 联动。 */
    videoAspectRatio?: DramaVideoAspectRatio;
    /** 样片模式（影策 sampleMode）：第 1 集视频阶段需人工 approve 才继续。 */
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
     * 不传则维持保守策略：有分镜的集一律不自动碰。
     */
    episodes?: string[];
};

/** runPrompts 可选项：forceRewrite=true 时忽略画布已有 prompt，强制重写每一段。
 *  onlyIndexes 限定只写指定段（0 起，对齐影策 RequestDramaSegmentPrompts 的选段能力）——
 *  整集重写是同步长任务，44 段会因 HTTP 空闲连接超时只写前几段；选段可分批断点续跑。 */
export interface RunPromptsOptions {
    forceRewrite?: boolean;
    onlyIndexes?: number[];
    /** 进程重载后的付费结果回收：复用已完成任务文本写回画布，绝不再次调用文本模型。 */
    recoveredTexts?: Record<number, string>;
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
        const nodeId = String((directorAssets[assetId] as Record<string, unknown> | undefined)?.nodeId || "");
        // 绑定指向本集实体节点，selection=node_selection 让编译按节点当前选中的造型图解析；
        // 按集核查因此显示本段请求真的带的那张造型图，而不是资产主图。
        const bindings = nodeId && canvasId ? [{
            id: `pb-${id}`, assetId, sourceNode: { projectId: canvasId, nodeId },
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
    for (const op of ops) {
        if (op.type !== "replace_director_scene_storyboard") continue;
        const shotInputs = (op.shotInputs || {}) as Record<string, any>;
        for (const shot of rowsOf(op.shots)) {
            const usages: Array<Record<string, unknown>> = [];
            for (const raw of Array.isArray(shot.characters) ? shot.characters.map(String) : []) {
                if (subjects.has(raw)) usages.push(usageOf(raw, "visible", "identity"));
            }
            const sceneId = String(shot.scene_id || "");
            if (subjects.has(sceneId)) usages.push(usageOf(sceneId, "state_context", "environment"));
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
 * 段级视频作业重试时能否复用现有成片。
 * 失败作业被 retryFailed 重新入队不代表这段视频本身失败：段可能已有真实成片
 * （resultStorageKey / result），只是上一次作业在写回或后处理阶段失败。
 * 只有输入已变更（inputOutdated）才必须重出；否则不能二次提交烧算力。
 */
export function canReuseSegmentVideo(segment: unknown): boolean {
    if (!segment || typeof segment !== "object" || Array.isArray(segment)) return false;
    const s = segment as Record<string, unknown>;
    const hasResult = Boolean(String(s.resultStorageKey || "").trim() || String(s.result || "").trim());
    return hasResult && s.inputOutdated !== true;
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

export function h3VideoModelPatch(model: string, referenceLimit: number | undefined, existingOverrides: unknown): Record<string, unknown> | null {
    const wanted = String(model || "").trim();
    if (!wanted) return null;
    const manual = new Set<string>(Array.isArray(existingOverrides) ? existingOverrides.map(String) : []);
    manual.add("selectedVideoModel");
    manual.add("selectedVideoModelEnabled");
    return {
        selectedVideoModelEnabled: true,
        selectedVideoModel: wanted,
        ...(referenceLimit && referenceLimit > 0 ? { referenceLimit } : {}),
        h3ParameterOverrides: [...manual],
    };
}

export class DramaPipeline {
    private readonly store: PipelineStore;
    private readonly token: string;
    private readonly baseUrl: string;
    private readonly poolLimit: number;
    private readonly globalLimit: number;
    private readonly countActiveTasks?: () => number | Promise<number>;
    private readonly resolveArchivedEpisodes?: (dramaId: string) => Set<string> | Promise<Set<string>>;
    private readonly resolveTextModel?: (override?: string) => string;
    private readonly resolveImageModel?: () => string;
    private readonly resolveVideoPromptMaxChars?: (modelValue: string) => number | undefined;
    /** 运行期设置持久化（runtime_settings）；没有则只在内存里保留。 */
    private readonly settingsStore?: { get: (key: string) => unknown; set: (key: string, value: unknown) => void };

    private timer: ReturnType<typeof setInterval> | null = null;
    /** stop() 后不再派发或唤醒，避免测试/关闭后的迟到 tick 访问已关闭的 DB。 */
    private stopped = false;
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

    private readonly poolRunning: Record<PoolName, number> = { text: 0, image: 0, video: 0, render: 0, "": 0 };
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
    /** 显式重写提示词的剧目豁免集合：重写期间允许绕过暂停闸门，但不改变流水线 status，
     *  避免制造「pause_reason=manual 但 status=running」的分裂状态（界面显示暂停却仍在派发出片）。 */
    private readonly promptRewriteBypass = new Set<string>();
    /** 上次成功对账持久化 reviewApproval 的时间戳（dramaId → ts）；失败会清掉以便下一 tick 重试。 */
    private readonly reviewReconcileAt = new Map<string, number>();
    /** dramaId → 本剧目累计生成花费（微积分）/预算是否已耗尽（内存计数，重启或重新 start 归零）。 */
    private readonly budgetState = new Map<string, { spent: number; held: number; exceeded: boolean }>();
    /** dramaId → 暂停原因：调度与在跑作业的即时哨兵（DB status 仍是权威，这里让暂停在下一个循环点生效）。 */
    private readonly paused = new Map<string, string>();
    /** dramaId → 最近一次暂停结果摘要（供 status 可观测；重启后由 pipeline.pause_reason 顶替）。 */
    private readonly pauseReports = new Map<string, DramaPipelinePauseReport>();
    /** jobId → 当前这次执行的令牌：暂停后退回队列又被 resume 重新领取时，旧执行的迟到结果不得结算新作业。 */
    private readonly runTokens = new Map<string, string>();

    constructor(options: DramaPipelineOptions) {
        this.store = options.store;
        this.token = options.token;
        this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "");
        this.poolLimit = Math.max(1, options.poolLimit ?? DEFAULT_POOL_LIMIT);
        this.globalLimit = Math.max(this.poolLimit, options.globalLimit ?? DEFAULT_GLOBAL_LIMIT);
        this.countActiveTasks = options.countActiveTasks;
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
        // 影策 drama_actions.go:33-57：开工后改画幅必须即时生效或明确拒绝，不能让用户以为生效。
        const wantsAspect = options.videoAspectRatio !== undefined || options.videoResolution !== undefined;
        if (wantsAspect) {
            const produced = this.store.listJobs(dramaId)
                .some(job => ["video", "segment_video", "render"].includes(job.stage) && job.status === "succeeded");
            if (produced) throw new Error("ASPECT_LOCKED: 本剧目已有视频/成片产物，画幅不能热改；请重做后再改");
        }
        const merged = { ...this.optionsOf(dramaId), ...options };
        this.runOptions.set(dramaId, merged);
        try { this.settingsStore?.set(`drama.pipeline.options.${dramaId}`, merged); } catch { /* 持久化失败不影响本次运行 */ }
        // 预算调额（影策 drama_actions.go:71-86）：提高上限后若已花费低于新上限，自动清暂停原因。
        if (options.budgetMicrocredits !== undefined && this.budgetLimitOf(dramaId) > 0 && !this.budgetHeld(dramaId)) {
            const row = this.store.get(dramaId);
            if (row?.status === "paused" && String(row.pause_reason || "").startsWith("budget_exceeded:")) {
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
                appliedSegments += Number(await this.applyVideoModelToSegments(String(canvas.id), targets, model, merged.referenceLimit || undefined) || 0);
            } catch (error) {
                this.store.log(dramaId, `制作设置热更新：分集 ${episodeId} 视频模型写入失败：${errText(error)}`, "warn", episodeId);
            }
        }
        this.store.log(dramaId, `制作设置已热更新：视频模型「${model}」写入 ${appliedSegments} 段 Clip（运行选项已同步）`);
        return { appliedSegments };
    }

    /** 本剧目预算上限（0/不设/非法=不限）。 */
    private budgetLimitOf(dramaId: string): number {
        const raw = Number(this.optionsOf(dramaId).budgetMicrocredits ?? 0);
        return Number.isFinite(raw) && raw > 0 ? raw : 0;
    }

    /** 预算是否已耗尽（含冻结预留）：与 needsReview 闸门同一层，供调度器与 resume 读取。 */
    private budgetHeld(dramaId: string): boolean {
        const state = this.budgetState.get(dramaId);
        if (state?.exceeded) return true;
        const limit = this.budgetLimitOf(dramaId);
        return limit > 0 && (state?.spent || 0) + (state?.held || 0) >= limit;
    }

    /** 派发前预留预算：影策 committed = 实收 + 冻结，防止并发任务一起通过预算检查后集体超支。 */
    private reserveBudget(dramaId: string, cost: number): boolean {
        const limit = this.budgetLimitOf(dramaId);
        if (limit <= 0) return true; // 不限预算无需预留
        const state = this.budgetState.get(dramaId) || { spent: 0, held: 0, exceeded: false };
        if (state.spent + state.held + cost > limit) return false;
        state.held += cost;
        this.budgetState.set(dramaId, state);
        return true;
    }
    /** 任务结算后释放预留（费用已在 chargeGeneration 计入 spent）。 */
    private releaseBudgetHold(dramaId: string, cost: number): void {
        const state = this.budgetState.get(dramaId);
        if (!state) return;
        state.held = Math.max(0, Math.round((state.held - cost) * 1000) / 1000);
    }

    /** 本剧目预算快照（供 status 可观测；不落库，随进程重启/重新 start 归零）。 */
    budgetOf(dramaId: string): { limitMicrocredits: number; spentMicrocredits: number; heldMicrocredits: number; exceeded: boolean } {
        return {
            limitMicrocredits: this.budgetLimitOf(dramaId),
            spentMicrocredits: this.budgetState.get(dramaId)?.spent || 0,
            heldMicrocredits: this.budgetState.get(dramaId)?.held || 0,
            exceeded: this.budgetHeld(dramaId),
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
        this.releaseBudgetHold(dramaId, DEFAULT_STEP_COST_MICROCREDITS[kind]);
        state.spent = Math.round((state.spent + cost) * 1000) / 1000; // 抑制浮点漂移
        this.budgetState.set(dramaId, state);
        // 成本台账（params_json，无 schema 变更）：供下次 start 汇总画布/外部花费时识别本流水线已计部分。
        this.recordGenerationCost(String(task?.id || task?.runtimeTaskId || ""), cost);
        if (!state.exceeded && budgetReached(state.spent, limit)) {
            state.exceeded = true;
            this.store.log(dramaId, `预算耗尽：${kind} 步骤 +${cost} 微积分后累计 ${state.spent}/${limit}，流水线自动暂停（budgetMicrocredits）`, "warn");
            // 预算暂停同样要停掉在跑的产出（不再只是停派发）；失败只记日志，不阻断本次计费返回。
            void this.pause(dramaId, `budget_exceeded:${state.spent}/${limit}`)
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
     * 分镜槽默认使用项目自带的 Acheng Director 方法文件，而不是技能市场的 drama-05-board。
     * 关键：不用 modules/shots/SKILL.md——它只是路由入口（讲回包协议与字段白名单），
     * 真正的方法在它引用的 references 里。若只注入入口，模型拿到的是空壳，分镜会退化为少切镜。
     * 这里按影策验证过的方式，直接注入含具体方法的深层文件全文：多切镜偏好、分镜编译器、剪辑法。
     * 只有显式在设置里选了别的技能（ref.name）才尊重用户选择。
     */
    private achengShotsSkill(): { skillName: string; skillContent: string } | undefined {
        const methodFiles = [
            "121-user-shot-preferences.md",       // 多切镜、景别密度、焦外风格（防镜头变少的核心）
            "20-storyboard-compiler.md",          // 每镜必答的摄影问题、事件切分
            "22-movie-storyboard-shot-cutting.md",// 影视分镜剪辑与镜头排布实例
        ];
        const homes = [
            path.resolve(process.cwd(), "..", ".agents", "skills", "acheng-director"),
            path.resolve(process.cwd(), ".agents", "skills", "acheng-director"),
        ];
        for (const home of homes) {
            const parts: string[] = [];
            let ok = true;
            for (const file of methodFiles) {
                try {
                    const content = fs.readFileSync(path.join(home, "references", file), "utf8").trim();
                    if (!content) { ok = false; break; }
                    parts.push(`<skill name="acheng-director/${file}">\n${content}\n</skill>`);
                } catch { ok = false; break; }
            }
            if (ok && parts.length) {
                return { skillName: "Acheng Director · shots 方法", skillContent: parts.join("\n\n") };
            }
        }
        return undefined;
    }

    private async resolveSlotSkill(ref: DramaPipelineTextSkill | null | undefined, slot: "plan" | "extract" | "storyboard" | "prompt", dramaId: string): Promise<{ skillName?: string; skillPath?: string; skillContent?: string }> {
        if (slot === "storyboard" && !ref?.name) {
            const acheng = this.achengShotsSkill();
            if (acheng) return acheng;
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
    private poolLimitOf(dramaId: string, pool: PoolName): number {
        const raw = this.optionsOf(dramaId).concurrency as unknown;
        const configured = raw && typeof raw === "object"
            ? Number((raw as Record<string, unknown>)[pool] || 0)
            : Number(raw || 0);
        if (configured >= 1 && configured <= 16) return configured;
        return this.poolLimit;
    }

    /** 在制集并行窗口：设置项 drama.episodeWindow（可选）覆盖默认 12；>=1 生效。 */
    private episodeWindowOf(dramaId: string): number {
        const raw = this.optionsOf(dramaId).episodeWindow as unknown;
        const n = Number(raw || 0);
        return Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_EPISODE_WINDOW;
    }
    /** 窗口判定：已在制的集不受限；新集只有在窗口未满时才允许开跑。 */
    private episodeWindowAllows(job: JobRow, activeEpisodes: Set<string>, window: number): boolean {
        const episodeId = String(this.store.jobPayload(job).episodeId || job.episode_id || "");
        if (!episodeId || activeEpisodes.has(episodeId)) return true;
        return activeEpisodes.size < window;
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
        const now = Date.now();
        if (!force && now - (this.budgetReconcileAt.get(dramaId) || 0) < REVIEW_RECONCILE_COOLDOWN_MS) return;
        try {
            const listed = await this.request("GET", `/generation-logs?dramaId=${encodeURIComponent(dramaId)}&limit=500`);
            const ownTasks = new Set(this.store.listJobs(dramaId).map(job => String(job.task_id || "")).filter(Boolean));
            const external = sumExternalSpend(rowsOf(listed?.logs), ownTasks);
            const state = this.budgetState.get(dramaId);
            if (state && external > state.spent) {
                state.spent = external;
                this.store.log(dramaId, `预算对账：画布/非流水线花费 ${external} 微积分（generation_logs 真值，排除本流水线任务）`);
            }
        } catch (error) {
            this.store.log(dramaId, `外部花费汇总失败（预算仅按本流水线计）：${errText(error)}`, "warn");
        }
        try {
            const listed = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}/episodes`);
            const canvasIds = rowsOf(listed?.episodes).map(ep => String(ep?.canvasId || "")).filter(Boolean);
            const ownTasks = new Set(this.store.listJobs(dramaId).map(job => String(job.task_id || "")).filter(Boolean));
            let held = 0;
            for (const canvasId of new Set(canvasIds)) {
                const res = await this.request("GET", `/tasks?projectId=${encodeURIComponent(canvasId)}&status=running&summary=true&limit=500`);
                held += sumExternalHeld(rowsOf(res?.tasks), ownTasks);
            }
            const state = this.budgetState.get(dramaId);
            if (state && held > state.held) {
                state.held = held;
                this.store.log(dramaId, `预算对账：冻结画布侧在途任务 ${held} 微积分（committed=spent+held）`);
            }
        } catch (error) {
            this.store.log(dramaId, `外部冻结额汇总失败（预算仅按本流水线计）：${errText(error)}`, "warn");
        }
        if (!force) this.budgetReconcileAt.set(dramaId, now);
        if (this.budgetLimitOf(dramaId) > 0) {
            const state = this.budgetState.get(dramaId);
            if (state && !state.exceeded && (state.spent + state.held) >= this.budgetLimitOf(dramaId)) {
                state.exceeded = true;
                this.store.log(dramaId, "预算对账：committed 已达上限，暂停派发", "warn");
                void this.pause(dramaId, "budget_exceeded:reconciled").catch(() => undefined);
            }
        }
    }

    async start(dramaId: string, opts: DramaPipelineStartOpts): Promise<Record<string, unknown>> {
        await this.ensureTopic(dramaId);
        // 新一轮 start 是显式开工：清掉暂停哨兵与上次暂停摘要，否则内存里的 paused 会让调度一直停摆。
        this.paused.delete(dramaId);
        this.pauseReports.delete(dramaId);
        // 显式点名的分集：plan 时放宽老集闸门（不传则清空，回到保守策略）。
        const forced = (opts?.episodes || []).map(String).filter(Boolean);
        if (forced.length) this.forcedPlanEpisodes.set(dramaId, new Set(forced));
        else this.forcedPlanEpisodes.delete(dramaId);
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
            void this.applyImageModels(dramaId, opts.options.imageModelsByKind);
        }
        try {
            await this.plan(dramaId);
        } catch (error) {
            this.store.log(dramaId, `首次编排失败：${errText(error)}`, "warn");
        }
        this.wake(dramaId);
        return { dramaId, status: row.status, reviewMode: row.review_mode, mediaMode: row.media_mode, queued: this.store.listJobs(dramaId, ["queued"]).length };
    }

    startLoop(): void {
        if (this.timer) return;
        this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
        // 巡检自愈：引擎掉线/重启造成的环境性失败会把整条段级链卡在「排队中」，
        // 每 5 分钟扫一次，环境恢复后自动接着跑，不用等人工点重试。
        this.recoverTimer = setInterval(() => {
            try { this.recoverStaleBlockers(); } catch (error) { this.store.log("", `阻塞自愈巡检失败：${errText(error)}`, "warn"); }
        }, 5 * 60_000);
        this.recoverTimer.unref?.();
        this.wake();
    }

    stop(): void {
        this.stopped = true;
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        if (this.wakeTimer) { clearTimeout(this.wakeTimer); this.wakeTimer = null; }
        if (this.recoverTimer) { clearInterval(this.recoverTimer); this.recoverTimer = null; }
        for (const dramaId of this.leases.keys()) this.store.releaseLease(dramaId, this.leaseOwner);
        this.leases.clear();
    }

    /** 立即唤醒（清掉该剧目的 lease，让下一个 tick 真的跑）；不传 dramaId 则唤醒全部。 */
    wake(dramaId?: string): void {
        if (this.stopped) return;
        // 只释放自己持有的租约：无条件清会抢掉另一个实例正在推进的同一剧目。
        if (dramaId) {
            if (this.leases.delete(dramaId)) this.store.releaseLease(dramaId, this.leaseOwner);
        } else {
            const owned = [...this.leases.keys()];
            this.leases.clear();
            for (const id of owned) this.store.releaseLease(id, this.leaseOwner);
        }
        if (this.wakeTimer) clearTimeout(this.wakeTimer);
        this.wakeTimer = setTimeout(() => { void this.tick(); }, 0);
    }

    /**
     * 任务终态即时唤醒（影策 wakeDramaAfterTask）：事件只带 taskId，
     * 反查流水线作业得到 dramaId 后立刻唤醒，不等 3s tick。
     * 只有仍在本流水线队列里的 task 才唤醒；无关任务不产生多余 tick。
     */
    wakeForTask(taskId: string): boolean {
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
                // 持久化 reviewApproval → 审批闸门的对账（限速；HTTP 未就绪时下一 tick 重试）。
                void this.reconcileReviewApprovals(pipeline.drama_id);
                void this.reconcileExternalBudget(pipeline.drama_id);
                const last = this.leases.get(pipeline.drama_id) || 0;
                if (now - last < LEASE_TTL_MS) continue;
                // 跨实例互斥：拿不到行级租约说明另一进程正在推进同一剧目，本轮跳过。
                const leaseToken = this.store.tryAcquireLease(pipeline.drama_id, this.leaseOwner, LEASE_TTL_MS);
                if (!leaseToken) continue;
                this.leases.set(pipeline.drama_id, now);
                // 长 tick（多子任务对账/建集/拆镜）期间续租，避免 TTL 在推进中被别的实例抢走。
                this.store.renewLease(pipeline.drama_id, this.leaseOwner, leaseToken, LEASE_TTL_MS);
                try {
                    // 旧实现首次接管用 TTL=0 把「所有」running 作业无条件退回 queued，
                    // 紧接着才做 reconcileRunningJobs。dev 热重载/进程重启时本进程刚派发的
                    // 正常作业也会被回收，attempt 每次 +1、无任何失败记录，攀到硬上限后
                    // 再被重试捞起 → 实测 script 阶段空转两天（attempt 1→7）。
                    // 正确做法：running 作业一律先由 reconcileRunningJobs 按持久化 task_id
                    // 的真实终态收敛（已完成→重跑、仍 running→保留等待）；只有连 task_id
                    // 都没有、且确实超过 TTL 的僵尸才由 recoverStaleRunning 回收。
                    await this.reconcileRunningJobs(pipeline.drama_id);
                    const recovered = this.store.recoverStaleRunning(pipeline.drama_id, STALE_JOB_TTL_MS);
                    if (recovered) this.store.log(pipeline.drama_id, `回收 ${recovered} 个超时僵尸作业重新排队`, "warn");
                    this.startupRecovered.add(pipeline.drama_id);
                    await this.plan(pipeline.drama_id, pipeline);
                    this.dispatch(pipeline);
                    this.store.renewLease(pipeline.drama_id, this.leaseOwner, leaseToken, LEASE_TTL_MS);
                    this.store.touch(pipeline.drama_id);
                } catch (error) {
                    this.store.log(pipeline.drama_id, `tick 失败：${errText(error)}`, "error");
                } finally {
                    this.store.releaseLease(pipeline.drama_id, this.leaseOwner, leaseToken);
                }
            }
        } finally {
            this.ticking = false;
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
        if (!row || row.status !== "running") return;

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
            this.store.enqueue({
                id: key, dramaId, kind, stage: stageName,
                priority: 100 + (DRAMA_LEVEL_JOBS.length - DRAMA_LEVEL_JOBS.findIndex(item => item.stage === stageName)),
                dedupeKey: key, label: STAGE_LABEL[stageName] || stageName, payload: {},
            });
        }
        if (!dramaStages.has("plan")) return;
        for (const ep of episodes) {
            const currentEpisodeId = String(ep?.id || "");
            if (!currentEpisodeId) continue;
            if (episodeId && currentEpisodeId !== episodeId) continue;
            // 老集不纳入：已有制作稿（有镜头）或已发布过的集，全剧自动编排一律跳过。
            // 迁移剧目本来就没有 script 作业记录，不设这道闸就会被误判成「未改编」整集重跑。
            // 需要重做时走按集入口（plan 带 episodeId）或制作台「重新改编本集」，不在这里自动发生。
            if (!episodeId) {
                const own = existingProductions[currentEpisodeId];
                // 归档 = 用户认定这集做完，无论怎样都不碰。
                // 其余老集默认也不自动编排（迁移剧目重跑会毁掉已完成的活）；
                // 只有本次 start 显式点名过的集才放行 —— 那是用户亲手点了「开始生成」。
                const forced = this.forcedPlanEpisodes.get(dramaId)?.has(String(currentEpisodeId));
                if (own && (own.archived || (!forced && (Number(own.shots || 0) > 0 || Number(own.publishedVersion || 0) > 0)))) continue;
            }
            const succeeded = succeededByEpisode.get(currentEpisodeId) || new Set<string>();
            for (const { stage: stageName, kind } of STAGE_JOBS) {
                const dedupeKey = `${dramaId}:${currentEpisodeId}:${stageName}`;
                if (queuedKeys.has(dedupeKey)) continue;
                // 只有上游阶段已成功才入队本阶段（影策 stage 推进），没到就不制造排队作业。
                if (!(STAGE_REQUIRES[stageName] || []).every((required) => succeeded.has(required))) continue;
                this.store.enqueue({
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
    }

    /**
     * 手动逐段生成服务端入口（影策 RequestDramaSegmentVideos，drama_actions.go:865-941）：
     * 前端直连画布会绕过 sample/every 审阅闸门与模型门禁，这里在入队前统一校验，只放行明确请求的段。
     */
    async generateSegments(dramaId: string, episodeId: string, segmentIds: readonly string[]): Promise<Record<string, unknown>> {
        const production = (await this.getProduction(episodeId)).production as any;
        const source = (production?.draft?.director?.source || production?.source || {}) as Record<string, any>;
        const segments = Array.isArray(source.segments) ? source.segments : [];
        const episodeNumber = Number((production?.draft?.director?.source as any)?.episodeNumber
            || this.store.listJobs(dramaId).find(job => job.episode_id === episodeId)
            && Number(this.store.jobPayload(this.store.listJobs(dramaId).find(job => job.episode_id === episodeId)!).episodeNumber || 0) || 0);
        if (!segments.length) throw new Error("GENERATE_SEGMENTS_NO_SEGMENTS: 本集还没有拆镜段");

        // 影策 sample 闸门：样片未批准时非第1集不得生成；every 模式逐集需 approve。
        const approvals = new Set(this.store.approvalTargets(dramaId, "approve"));
        const sampleMode = Boolean(this.optionsOf(dramaId).sampleMode);
        const sampleApproved = this.isSampleApproved(dramaId, approvals);
        if (needsReview(String(this.store.get(dramaId)?.review_mode || "auto"), episodeNumber, approvals, episodeId, sampleMode, sampleApproved)) {
            throw new Error("GENERATE_SEGMENTS_NEEDS_REVIEW: 本集尚未审阅放行，不能生成视频");
        }
        // 模型能力门禁与预算闸门与自动链路同源。
        this.assertModelsReady(dramaId, ["video"]);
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
        if (!wanted.size) throw new Error("GENERATE_SEGMENTS_NO_INDEX: 没有找到匹配的段");
        let created = 0, reused = 0, manualSkippedRunning = 0;
        for (const index of [...wanted].sort((a, b) => a - b)) {
            const segment = segments[index];
            const key = this.segmentJobKey(dramaId, episodeId, "segment_video", index);
            const existing = this.store.job(key);
            // 真·在队列中（queued/running）才复用，防重复提交给调度器加料；已 succeeded 的成片段
            // 提示词/参考变更后被标需重新生成时，再点「重新生成」必须走 requeue 重排队（执行时
            // canReuseSegmentVideo 再兜底：仍最新才不真重拍）。failed/canceled 同样走 requeue。
            // 卡上「需重新生成」可能只来自 segment.state 的 stale 派生、画布段 inputOutdated 仍非 true，
            // 故执行层以 canReuseSegmentVideo 兜底会把手动重拍静默复用掉。本次手动请求给每段打
            // manualForceRegenerate（payload）：runSegmentVideo 见标记跳过复用分支硬重拍，
            // 成功收口清标记（失败保留意图，自动重试仍按用户意图重拍）。running 无法改，
            // 维持 reused 并单列计数与日志，与 queued 补标记可区分。
            if (existing && existing.status === "running") {
                reused += 1; manualSkippedRunning += 1;
                this.store.log(dramaId, `手动逐段生成：段 ${index + 1} 作业已在运行（${key}），无法改强制标记，维持复用等待其完成`, "info", episodeId, key);
                continue;
            }
            if (existing && existing.status === "queued") {
                // queued 尚未执行：不能简单跳过——补强制标记让其执行时跳过复用、真正重拍。
                this.store.setJobRecovery(key, { manualForceRegenerate: true });
                reused += 1;
                continue;
            }
            // 正式 Prompt 按设计不回写制作稿段（segments[].prompt 为空），唯一真值是画布段 clip.prompt，
            // 故入队预检必须先 resolve 出与 runSegmentVideo 同一行的画布段、再对其预检（不在制作稿段上预检，
            // 否则已 succeeded 段「重新生成」必被 SEGMENT_PROMPT_EMPTY 误杀）；预检失败不 requeue/enqueue。
            // 找不到画布段不静默放行、也不回退制作稿段：本集未绑画布报 GENERATE_SEGMENTS_NO_CANVAS，
            // 画布无对应段报 GENERATE_SEGMENTS_CANVAS_SEGMENT_NOT_FOUND，均与画布段提示词真空的
            // GENERATE_SEGMENTS_SEGMENT_PROMPT_EMPTY 区分。
            // payload.canvasSegmentId 已有时直接用它定位画布段；为空时（扇出时无画布段/上行未回填）
            // 用 productionClipProjection.targetId 反查并在下方写回 payload（enqueue 是 dedupe 守卫而非
            // INSERT OR REPLACE，已有行再 enqueue 只会空转，必须先写回再 requeue）。
            let canvasSegId = existing ? String(this.store.jobPayload(existing).canvasSegmentId || "") : "";
            let canvasSegment: Record<string, any> | null = null;
            {
                const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
                const canvasId = String(episodeRes?.canvas?.id || "");
                if (!canvasId) {
                    throw new Error(`GENERATE_SEGMENTS_NO_CANVAS: 第 ${index + 1} 段本集未绑画布，找不到画布段（制作段 ${String((segment as Record<string, any>).id || "")}）`);
                }
                const project = await this.getCanvasProject(canvasId);
                // 始终按制作段 id(targetId)精确命中画布段，禁止信任作业行旧 payload.canvasSegmentId：
                // 段重拆/重排后同一 index 键的旧行 canvasSegmentId 仍指向相邻旧段，点段1会生成段2。
                const productionSegId = String((segment as Record<string, any>).id || "");
                for (const node of rowsOf((project as Record<string, any>)?.nodes)) {
                    for (const seg of rowsOf((node.metadata as Record<string, any>)?.segments)) {
                        const matches = String((seg.productionClipProjection as Record<string, any> | undefined)?.targetId || "") === productionSegId;
                        if (matches) { canvasSegment = seg; canvasSegId = String(seg.id || ""); break; }
                    }
                    if (canvasSegment) break;
                }
            }
            if (!canvasSegment) {
                throw new Error(`GENERATE_SEGMENTS_CANVAS_SEGMENT_NOT_FOUND: 第 ${index + 1} 段画布找不到对应段（制作段 ${String((segment as Record<string, any>).id || "")}）`);
            }
            const issue = segmentVideoPreflight(canvasSegment as Record<string, any>);
            if (issue) throw new Error(`GENERATE_SEGMENTS_${issue.code}: 第 ${index + 1} 段 ${issue.message}`);
            if (existing) {
                // 复活前先把 payload 映射同步到当前制作稿段：段重拆/重排后旧 segmentId 已不在段集，
                // 只 requeue 会被 reconcileOrphanQueuedJobs 立刻按孤儿作废。canvasSegmentId 沿用本次
                // resolve 到的画布段（已有时保留、不清空），只改映射字段，不动状态机。
                const patch: Record<string, unknown> = {
                    segmentId: String((segment as Record<string, any>).id || ""),
                    segmentIndex: index,
                    episodeNumber,
                    manualForceRegenerate: true,
                };
                if (canvasSegId) patch.canvasSegmentId = canvasSegId;
                this.store.setJobRecovery(key, patch);
                this.store.requeueForRetry(key);
            } else {
                this.store.enqueue({ id: key, dramaId, episodeId, kind: "segment_video", stage: "segment_video", priority: 0, dedupeKey: key,
                    label: `第${episodeNumber || "?"}集 · 段 ${index + 1} · 视频`,
                    payload: { episodeId, episodeNumber, segmentIndex: index, segmentId: String((segment as Record<string, any>).id || ""), canvasSegmentId: canvasSegId, manualForceRegenerate: true } });
            }
            created += 1;
        }
        this.store.log(dramaId, `手动逐段生成：请求 ${wanted.size} 段，新建/复活 ${created}、复用 ${reused}${manualSkippedRunning ? `（其中 running 跳过 ${manualSkippedRunning}）` : ""}`, "info", episodeId);
        this.wake(dramaId);
        return { requested: wanted.size, created, reused, ...(manualSkippedRunning ? { skippedRunning: manualSkippedRunning } : {}) };
    }

    /** 按 4 池并发上限领取并执行 job；严格保序 + 闸门 + 退避。 */
    private dispatch(pipeline: PipelineRow): void {
        const dramaId = pipeline.drama_id;
        // 排空检查（对齐影策 IsDraining）：在途作业照常收敛，但不再派发新作业。
        if (this.optionsOf(dramaId).acceptingWork === false) return;
        // 暂停即停止派发：pause() 先落内存哨兵，再落 DB；两者任一为 paused 都不再领取新作业。
        if (this.isPaused(dramaId) || this.store.get(dramaId)?.status !== "running") return;
        // 闸门真值从持久化表读回（而非仅内存），确保重启后 / 多实例写回都能被调度器看到。
        const approvals = new Set(this.store.approvalTargets(dramaId, "approve"));
        const released = new Set(this.store.approvalTargets(dramaId, "release"));
        // 影策并行窗口：已在制（有 running 作业）的集集合。窗口只挡「新集开跑」，
        // 不打断已在制的集；满窗时其它集的 queued 作业继续排队、下一轮再判。
        const activeEpisodes = new Set(this.store.listJobs(dramaId, ["running"])
            .map(job => String(this.store.jobPayload(job).episodeId || job.episode_id || "")).filter(Boolean));
        const episodeWindow = this.episodeWindowOf(dramaId);

        for (let loops = 0; loops < MAX_JOBS_PER_TICK; loops += 1) {
            if (this.effectiveActive() >= this.globalLimit) break;
            const queued = this.store.listJobs(dramaId, ["queued"]);
            // 直写链 segment_prompt 行（payload.directWrite）由制作台直调的 canvas-text 任务真实驱动，
            // 不是调度器作业：dispatch 永不领取，避免与直写任务双跑/双扣费。流水线扇出的同 kind 行无此标记，照常派发。
            const next = queued.find(item => !this.store.jobPayload(item).directWrite && this.jobAllowed(pipeline, item, approvals, released)
                && Boolean(POOL_OF_KIND[item.kind as JobKind])
                && this.poolRunning[POOL_OF_KIND[item.kind as JobKind]] < this.poolLimitOf(dramaId, POOL_OF_KIND[item.kind as JobKind])
                && this.episodeWindowAllows(item, activeEpisodes, episodeWindow));
            if (!next) break;

            const pool = POOL_OF_KIND[next.kind as JobKind] || "text";

            // 派发前预留预算（影策 committed=charged+held），预留失败则暂停本轮等待调额。
            // 只对真正计费的产出作业预留；render（成片合成）与扇出器不单独计费，不预留。
            const costKind = costKindOf(next.kind);
            const estimate = costKind ? DEFAULT_STEP_COST_MICROCREDITS[costKind] : 0;
            if (estimate > 0 && !this.reserveBudget(dramaId, estimate)) {
                void this.pause(dramaId, `budget_exceeded:reserve:${estimate}`).catch(() => undefined);
                break;
            }
            const job = this.store.claimById(next.id);
            if (!job) { if (estimate > 0) this.releaseBudgetHold(dramaId, estimate); break; }
            // 立即把集标记为在制，避免同一 tick 内后续作业绕过窗口判定。
            const claimedEpisode = String(this.store.jobPayload(job).episodeId || job.episode_id || "");
            if (claimedEpisode) activeEpisodes.add(claimedEpisode);
            this.launchJob(pipeline, job);
        }
    }

    private jobAllowed(pipeline: PipelineRow, job: JobRow, approvals: Set<string>, released: Set<string>): boolean {
        // 预算闸门：达限后不再放行任何新作业（与 sampleMode 审批闸门同层）。
        if (this.budgetHeld(pipeline.drama_id)) return false;
        const retryAt = this.retryAt.get(job.id) || 0;
        if (Date.now() < retryAt) return false;

        const payload = this.store.jobPayload(job);
        const episodeId = String(payload.episodeId || job.episode_id || "");
        const episodeNumber = Number(payload.episodeNumber || 0);

        // 前置阶段必须全部 succeeded（auto 只跳过审批闸门，不跳过真实作业）。
        // 剧目级作业（bible/plan）的 episode_id 是 NULL，status() 的 succeededByEpisode
        // 已用 String(episode_id || "") 把它们折进空串桶；派发闸门必须同桶比较，
        // 否则 plan 的上游检查拿 null === "" 永远匹配不到 bible，整条剧目级链死锁在 queued。
        const succeededJobs = this.store.listJobs(pipeline.drama_id, ["succeeded"]);
        for (const required of STAGE_REQUIRES[job.stage] || []) {
            const upstream = succeededJobs.find(item => String(item.episode_id || "") === episodeId && item.stage === required);
            if (!upstream) return false;
        }
        // P4 段级依赖：逐段视频必须等「同段提示词」成功 + 「同集上一段视频」成功（尾帧/续接靠上一段成片）；
        // 逐段提示词必须等集级 assets 成功。段级作业按 segmentIndex 顺序串行，保证连续性。
        if (job.stage === "segment_video" || job.stage === "segment_prompt") {
            const index = Number(payload.segmentIndex ?? -1);
            if (job.stage === "segment_prompt") {
                const upstream = succeededJobs.find(item => item.episode_id === episodeId && item.stage === "assets");
                if (!upstream) return false;
            } else {
                const sameSegmentPrompt = succeededJobs.find(item => item.episode_id === episodeId && item.stage === "segment_prompt"
                    && Number(this.store.jobPayload(item).segmentIndex ?? -1) === index);
                if (!sameSegmentPrompt) return false;
                // 上一段视频（0 段除外）：未成功时本段不能提交，否则尾帧参考拿不到上一段成片。
                if (index > 0) {
                    const priorVideo = succeededJobs.find(item => item.episode_id === episodeId && item.stage === "segment_video"
                        && Number(this.store.jobPayload(item).segmentIndex ?? -1) === index - 1);
                    if (!priorVideo) return false;
                }
            }
        }

        // P4 render 依赖：段级 video 全部成功才能合成（集级 video 只是扇出器，不能当完成信号）。
        if (job.stage === "render") {
            const segmentVideos = this.store.listJobs(pipeline.drama_id, ["queued", "running", "succeeded", "failed"])
                .filter(item => item.episode_id === episodeId && item.stage === "segment_video");
            if (segmentVideos.length && !segmentVideos.every(item => item.status === "succeeded")) return false;
        }

        // 审批闸门：video/segment_video 需要 approve；assets 受 media 闸门；render 受 media 闸门。
        const sampleMode = Boolean(this.optionsOf(pipeline.drama_id).sampleMode);
        const sampleApproved = this.isSampleApproved(pipeline.drama_id, approvals);
        if ((job.stage === "video" || job.stage === "segment_video") && needsReview(pipeline.review_mode, episodeNumber, approvals, episodeId, sampleMode, sampleApproved)) return false;
        if (job.stage === "assets" && mediaHeld(pipeline.media_mode, released, "assets")) return false;
        if (job.stage === "render" && mediaHeld(pipeline.media_mode, released, "all")) return false;
        return true;
    }

    /** 执行一条 job（异步），统一计数 / succeed / log / fail + 退避重试。 */
    private launchJob(pipeline: PipelineRow, job: JobRow): void {
        const pool = POOL_OF_KIND[job.kind as JobKind] || "text";
        this.poolRunning[pool] += 1;
        this.active += 1;
        // 分集在重规划后被删除，但作业行还在（queued/running）：继续派发只会得到 404「分集不存在」，
        // 并在队列里堆出「第 6/7/8 集」这类幽灵记录。这里直接取消，不再执行也不再重试。
        const liveEpisodes = this.store.liveEpisodeIdsOrNull(pipeline.drama_id);
        if (job.episode_id && liveEpisodes && liveEpisodes.size && !liveEpisodes.has(job.episode_id)) {
            this.store.cancelById(job.id);
            this.store.log(pipeline.drama_id, `取消已删除分集的作业 ${job.stage}/${job.kind} (${job.id})：分集已不存在`, "warn", job.episode_id, job.id);
            this.poolRunning[pool] = Math.max(0, this.poolRunning[pool] - 1);
            this.active = Math.max(0, this.active - 1);
            this.wake(pipeline.drama_id);
            return;
        }
        // 绝对硬上限兜底：无论 retryFailed/rescript/外部 requeue 怎么把作业重新激活，
        // 只要 attempt 已到红线就不再执行，直接置终态 failed，杜绝「越界重试死循环」
        // （曾出现 video attempt 跑到 11、assets 跑到 13，卡住流水线 15 小时）。
        if (job.attempt > MAX_ATTEMPTS_HARD) {
            const ck = job.kind === "segment_video" ? "video" : job.kind === "assets" ? "image" : job.kind === "script" || job.kind === "segment_prompt" ? "text" : null;
            if (ck) this.releaseBudgetHold(pipeline.drama_id, DEFAULT_STEP_COST_MICROCREDITS[ck]);
            this.store.fail(job.id, `ATTEMPT_LIMIT_EXCEEDED: ${job.stage}/${job.kind} attempt=${job.attempt} 超过硬上限 ${MAX_ATTEMPTS_HARD}`);
            this.store.log(pipeline.drama_id, `作业超过硬上限，强制终态 ${job.stage}/${job.kind} (${job.id}) attempt=${job.attempt}`, "error", job.episode_id, job.id);
            this.poolRunning[pool] = Math.max(0, this.poolRunning[pool] - 1);
            this.active = Math.max(0, this.active - 1);
            this.wake(pipeline.drama_id);
            return;
        }
        this.store.log(pipeline.drama_id, `开始 ${job.stage}/${job.kind} (${job.id}) attempt=${job.attempt}`, "info", job.episode_id, job.id);
        // 本次执行令牌：暂停退回队列后 resume 可能重新领取同一 job，旧执行的迟到结果必须被识别为过期。
        const runToken = randomUUID();
        this.runTokens.set(job.id, runToken);
        const lookupJob = (this.store as Partial<PipelineStore>).job;
        const currentStatus = () => (typeof lookupJob === "function" ? lookupJob.call(this.store, job.id)?.status : "running");

        // 阶段卡死判定：Hermes/生成链一旦假死，内联 execute 的 Promise 永不 settle，
        // 作业就会永远停在「运行中」并长期占住池槽位与阶段闸门（实测整条流水线卡十几小时）。
        // 但「超时」不能由这里说了算：真正的失败判定在 comfyui2api（它知道 ComfyUI 掉线、
        // prompt 丢失、引擎任务终态）。所以墙钟到点先看作业挂的 canvas 任务：
        // 任务还在 queued/running/claimed → 引擎没判失败，延长一档继续等；
        // 任务已终态或消失、作业却还没收尾 → 才是真卡住，立即失败。
        const stallMs = STAGE_STALL_MS[job.stage] || DEFAULT_STAGE_STALL_MS;
        const execution = this.execute(job);
        const guarded = new Promise<Record<string, unknown>>((resolve, reject) => {
            let deadline = stallMs;
            let timer: ReturnType<typeof setTimeout> | null = null;
            const arm = (delayMs: number) => {
                timer = setTimeout(() => {
                    const lookup = (this.store as Partial<PipelineStore>).job;
                    const taskId = String((typeof lookup === "function" ? lookup.call(this.store, job.id)?.task_id : "") || "");
                    const taskState = taskId ? String(this.store.taskStatus(taskId) || "") : "";
                    const decision = stallWatchdogDecision({ taskState, deadlineMs: deadline, stallMs });
                    if (decision.action === "extend") {
                        deadline += stallMs;
                        this.store.log(pipeline.drama_id,
                            `${job.stage}/${job.kind} 已等待 ${Math.round(deadline / 60_000)} 分钟：任务 ${taskId.slice(0, 8)} 仍是 ${taskState}，引擎未判失败，继续等`,
                            "info", job.episode_id, job.id);
                        arm(stallMs);
                        return;
                    }
                    reject(new Error(`JOB_STALLED: ${job.stage}/${job.kind} ${decision.reason}`));
                }, delayMs);
                timer.unref?.();
            };
            arm(stallMs);
            execution.then(
                (value) => { if (timer) clearTimeout(timer); resolve(value); },
                (error) => { if (timer) clearTimeout(timer); reject(error); },
            );
        });
        void guarded.then(
            (result) => {
                if (this.runTokens.get(job.id) !== runToken) {
                    this.store.log(pipeline.drama_id, `忽略已被新执行替代的旧结果 ${job.stage}/${job.kind} (${job.id})`, "warn", job.episode_id, job.id);
                    return;
                }
                // 影策：暂停不打断已派发作业，正常写回终态；只有作业已被重置/取消时才丢弃迟到结果。
                if (currentStatus() !== "running") {
                    this.store.log(pipeline.drama_id, `忽略已重置作业的迟到结果 ${job.stage}/${job.kind} (${job.id})`, "warn", job.episode_id, job.id);
                    this.wake(pipeline.drama_id);
                    return;
                }
                this.store.succeed(job.id, result || {});
                this.store.log(pipeline.drama_id, `完成 ${job.stage}/${job.kind} (${job.id})`, "info", job.episode_id, job.id);
                this.retryAt.delete(job.id);
                this.wake(pipeline.drama_id);
            },
            (error) => {
                if (this.runTokens.get(job.id) !== runToken) {
                    this.store.log(pipeline.drama_id, `忽略已被新执行替代的旧失败 ${job.stage}/${job.kind} (${job.id})：${errText(error)}`, "warn", job.episode_id, job.id);
                    return;
                }
                const message = errText(error);
                const code = message.split(":")[0].trim();
                // 只有显式重置留下的旧执行令牌会带 PAUSED_BY_USER；暂停本身不再中断已派发作业。
                if (message === PAUSED_BY_USER) {
                    this.store.markPaused(job.id, PAUSED_BY_USER);
                    this.retryAt.delete(job.id);
                    this.store.log(pipeline.drama_id, `旧执行被重置：${job.stage}/${job.kind} (${job.id}) 退回排队`, "warn", job.episode_id, job.id);
                    this.wake(pipeline.drama_id);
                    return;
                }
                if ((DEPENDENCY_NOT_READY_CODES as readonly string[]).includes(code)) {
                    // C6：上游依赖未就绪（本体参考图/素材/前置产物还没好），不是作业真失败。
                    // 退回 queued 且回退 attempt，延长退避等下一轮（对齐影策「本体未 ready 不排队」）。
                    this.store.deferDependency(job.id);
                    this.deferRetry(job.id, Date.now() + DEPENDENCY_RETRY_MS);
                    this.store.log(pipeline.drama_id, `等待上游依赖就绪 ${job.stage}/${job.kind} (${job.id})：${message}`, "warn", job.episode_id, job.id);
                } else if (RESOURCE_BUSY_PATTERN.test(message)) {
                    // 资源占用（同一 clip 被别的任务占着）：重排无意义——占用任务还在跑/卡住，
                    // 秒失败后 2 分钟重排只会无限循环（实测 EP1 video attempt 1→4 空转）。
                    // 直接熔断终态，顶到硬上限让 retryFailed 也跳过，等占用任务结束或人工介入。
                    this.store.failCircuit(job.id, `RESOURCE_BUSY_CIRCUIT: ${message}`, MAX_ATTEMPTS_HARD);
                    this.retryAt.delete(job.id);
                    this.store.log(pipeline.drama_id, `资源占用熔断 ${job.stage}/${job.kind} (${job.id})：${message}；已停整集，等占用任务结束或人工介入`, "error", job.episode_id, job.id);
                } else {
                    this.store.fail(job.id, message);
                    this.store.log(pipeline.drama_id, `失败 ${job.stage}/${job.kind} (${job.id})：${message}`, "error", job.episode_id, job.id);
                    if (job.attempt < MAX_ATTEMPTS) {
                        this.store.requeue(job.id);
                        this.deferRetry(job.id, Date.now() + this.backoffMs(job.attempt));
                    }
                }
                this.wake(pipeline.drama_id);
            },
        ).finally(() => {
            // 释放派发时的预算预留：成功时 chargeGeneration 已释放（max(0) 保证不重复扣减），
            // 失败/取消时在这里兜底释放，避免预留永久占用导致后续作业全被预算挡住。
            const costKind = costKindOf(job.kind);
            if (costKind) this.releaseBudgetHold(String(job.drama_id || ""), DEFAULT_STEP_COST_MICROCREDITS[costKind]);
            if (this.runTokens.get(job.id) === runToken) this.runTokens.delete(job.id);
            this.poolRunning[pool] = Math.max(0, this.poolRunning[pool] - 1);
            this.active = Math.max(0, this.active - 1);
        });
    }

    /**
     * 对账没有本地执行 Promise 的 running 作业（进程重载、旧执行被替代、取消后残留）。
     * 终态从持久化的 task_id 读取，作业立即收敛并走既有退避重试，不再等 90 分钟陈旧回收。
     */
    private async reconcileRunningJobs(dramaId: string): Promise<void> {
        const terminal = ["succeeded", "success", "completed", "done", "failed", "error", "canceled", "cancelled", "interrupted"];
        // 孤儿 queued 收敛（与重拆/重排同源）：段级行 payload.segmentId 已不在当前制作稿段集内，
        // 且其真实任务已终态、或从未派发（task_id 与 recoveryTaskId 皆缺）、或任务已消失 →
        // 作业自愈重排（recoverStaleBlockers/retryFailed）会把它在「新段」上复活并反复烧真实生成，
        // 底部计数又长期占 queued+1、进行中却无对应行（2026-12-12 第4集实证）。tick 对账统一作废：
        // canceled + 原因留痕（attempts_json + events），GROUP BY 计数自然排除，不删行、不直写库。
        // 任务仍 queued/running 的孤儿不收敛（保留可查在途）；段仍在集内的 queued 不误伤；
        // 同 segmentId 已有更新行接管（改派复活到当前 index 键）时旧行须先等待新行终态收敛——
        // 新行 queued/running 时本轮跳过，终态（succeeded/failed）后下一轮作废旧行；直写 segment_prompt
        // 仍走下方既有直写对账分支（孤儿作废仅补充，不替代回填 task_id）。
        try { await this.reconcileOrphanQueuedJobs(dramaId, terminal); } catch { /* 对账失败不阻断主 tick，下一轮重试 */ }
        // 直写 queued 僵尸收敛：直写 segment_prompt 行由 canvas-text 任务驱动，终态完成时
        // db.createTask 曾把行置 queued 但未把新 task_id 写回行（task_id=NULL），updateTask 按
        // task_id 反查不到该行，行永远停在 queued 且 dispatch 按 directWrite 跳过派发——
        // 底部计数 queued+1、进行中列表却没有对应任务。tick 时按 payload.recoveryTaskId
        // （创建时落的恢复凭证）查真实任务终态：已终态则同步行状态（成功→succeeded 让
        // segmentQueue/status 计数与列表一致；失败→failed），任务仍 queued/running 则
        // 回填 task_id 让后续 updateTask 同步能命中。绝不重跑、不扣费。
        for (const job of this.store.listJobs(dramaId, ["queued"])) {
            const payload0 = this.store.jobPayload(job);
            if (!payload0.directWrite || job.kind !== "segment_prompt") continue;
            const recId = String(payload0.recoveryTaskId || "");
            if (!recId) continue;
            let task0: Record<string, any> | undefined;
            try {
                const res = await this.request("GET", `/tasks/${encodeURIComponent(recId)}`);
                task0 = (res?.task || {}) as Record<string, any>;
            } catch { continue; }
            const st = String(task0?.status || "");
            if (!st) continue;
            if (["succeeded", "success", "completed", "done"].includes(st)) {
                this.store.succeed(job.id, { recoveredFromTask: recId, directWriteReconciled: true });
                this.store.log(dramaId, `直写队列对账：${job.id} 的撰写任务 ${recId} 已成功，作业行收敛为 succeeded（不重复调用）`, "info", job.episode_id, job.id);
            } else if (terminal.includes(st)) {
                this.store.fail(job.id, `TASK_${st.toUpperCase()}: ${String(task0?.error || st)}`);
                this.store.log(dramaId, `直写队列对账：${job.id} 的撰写任务 ${recId} 已终态 ${st}，作业行收敛为 failed`, "warn", job.episode_id, job.id);
            } else if ((this.store.job(job.id)?.task_id || "") !== recId) {
                // 任务还在跑：回填 task_id，之后 db.updateTask 的 syncSegmentPromptJobRow 按 task_id 命中本行收敛。
                this.store.backfillTaskId(job.id, recId);
            }
        }
        for (const job of this.store.listJobs(dramaId, ["running"])) {
            // 直写行终态由 db.updateTask 同步（syncSegmentPromptJobRow），不进调度对账，避免误判 JOB_RESULT_LOST 后重跑扣费。
            if (this.store.jobPayload(job).directWrite) continue;
            const taskId = String(job.task_id || "");
            // 本地还在跑本作业，交给 launchJob 的 Promise 写终态，避免双重写回。
            if (!taskId || this.runTokens.has(job.id)) continue;
            let task: Record<string, any> | undefined;
            try {
                const res = await this.request("GET", `/tasks/${encodeURIComponent(taskId)}`);
                task = (res?.task || {}) as Record<string, any>;
            } catch { continue; }
            const status = String(task?.status || "");
            if (!terminal.includes(status)) continue;
            const succeededTask = ["succeeded", "success", "completed", "done"].includes(status);
            const payload = this.store.jobPayload(job);
            // 影策式付费结果回收：task 已 succeeded 说明模型产物已经拿到，不能重跑再扣费。
            // - segment_video：产物由 h3-run 独立写回画布（writeBackH3Task），无凭证也按历史行为收敛；
            // - segment_prompt：文本任务成功只代表拿到 prompt，画布写回发生在任务返回之后；
            //   进程在两者之间重载时写回会丢，必须用回收文本补写画布后再收敛（不得再调 LLM）；
            // - 其它阶段：必须 payload 里有 markRunning 落下的 recoveryTaskId 凭证才收敛，避免误判老数据。
            const hasRecoveryCredential = String(payload.recoveryTaskId || "") === taskId;
            if (succeededTask && (job.kind === "segment_video" || hasRecoveryCredential)) {
                if (job.kind === "segment_prompt") {
                    try {
                        await this.repairSegmentPromptFromTask(job.id, task);
                    } catch (error) {
                        const message = `PROMPT_RECOVERY_WRITEBACK_FAILED: ${errText(error)}`;
                        this.store.markRunning(job.id, null);
                        this.store.fail(job.id, message);
                        this.store.log(dramaId, `段提示词回收补写失败 ${job.id}：${message}`, "error", job.episode_id, job.id);
                        this.wake(dramaId);
                        continue;
                    }
                }
                this.store.markRunning(job.id, taskId); // 保留 task_id 作为产物凭证
                this.store.succeed(job.id, {
                    recoveredFromTask: taskId,
                    recoveryFingerprint: String(payload.recoveryFingerprint || ""),
                    segmentId: String(payload.segmentId || ""),
                });
                if (job.kind === "segment_video") {
                    this.upsertSegmentJob({ dramaId, episodeId: String(payload.episodeId || job.episode_id || ""),
                        episodeNumber: Number(payload.episodeNumber || 0), index: Number(payload.segmentIndex || 0),
                        segmentId: String(payload.segmentId || ""), kind: "segment_video", status: "succeeded", runtimeTaskId: taskId });
                }
                const costKind = costKindOf(job.kind);
                if (costKind) this.releaseBudgetHold(dramaId, DEFAULT_STEP_COST_MICROCREDITS[costKind]);
                this.store.log(dramaId, `付费结果回收：${job.stage}/${job.kind} (${job.id}) 的任务 ${taskId} 已成功、产物已写回，直接收敛为成功（不重复调用、不重复扣费）`,
                    "info", job.episode_id, job.id);
                this.wake(dramaId);
                continue;
            }
            const message = succeededTask
                ? `JOB_RESULT_LOST_AFTER_RELOAD: 任务 ${taskId} 已完成，但本轮写回上下文丢失；重跑以落产物`
                : `TASK_${status.toUpperCase()}: ${String(task?.error || status)}`;
            // 旧 task_id 必须清掉，否则重试后详情仍指向已终态的任务，下一次对账会再次误判。
            // 必须在 fail() 之前清（fail 后状态已不是 running，markRunning 会按条件跳过）。
            this.store.markRunning(job.id, null);
            this.store.fail(job.id, message);
            this.store.log(dramaId, `任务终态对账：${job.stage}/${job.kind} (${job.id}) ${message}`, "warn", job.episode_id, job.id);
            if (Number(job.attempt || 0) < MAX_ATTEMPTS) {
                this.store.requeue(job.id);
                this.deferRetry(job.id, Date.now() + this.backoffMs(Number(job.attempt || 0)));
            }
            this.wake(dramaId);
        }
    }

    /**
     * 孤儿 queued 段作业收敛（见 reconcileRunningJobs 头注释）：按集拉当前制作稿段集，
     * payload.segmentId 不在集内、且真实任务非在途（无任务/任务终态/任务查不到）的 queued 段行作废。
     * 同 segmentId 已有更新 queued/running 行接管时跳过（活段排队不误作废，待新行终态后下一轮收敛）。
     * 直写行的回填仍走既有分支；此处仅补「段已不存在」的作废语义，任务终态时附终态错误留痕。
     */
    private async reconcileOrphanQueuedJobs(dramaId: string, terminal: string[]): Promise<void> {
        const queued = this.store.listJobs(dramaId, ["queued"])
            .filter(job => job.kind === "segment_prompt" || job.kind === "segment_video");
        if (!queued.length) return;
        let listing: Record<string, any>;
        try { listing = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}/episodes`); } catch { return; }
        const byEpisode = new Map<string, Set<string>>();
        for (const ep of rowsOf(listing?.episodes)) {
            const episodeId = String(ep?.id || "");
            if (!episodeId) continue;
            let production: Record<string, any>;
            try { production = (await this.getProduction(episodeId)).production; } catch { continue; }
            const source = (production?.draft?.director?.source || production?.source || {}) as Record<string, any>;
            byEpisode.set(episodeId, new Set(rowsOf(source.segments).map(seg => String((seg as Record<string, any>)?.id || "")).filter(Boolean)));
        }
        for (const job of queued) {
            const payload = this.store.jobPayload(job);
            const sid = String(payload.segmentId || "");
            const episodeId = String(job.episode_id || payload.episodeId || "");
            if (!sid || !episodeId || !byEpisode.has(episodeId)) continue;
            if (byEpisode.get(episodeId)!.has(sid)) continue;
            // 已被当前 index 键的新行接管（同 segmentId 更新行在途）→ 活段排队，不作废。
            if ((this.store as any).hasNewerSegmentPeer?.(dramaId, episodeId, job.kind, sid, job.id, String(job.updated_at || ""))) continue;
            const taskId = String(job.task_id || payload.recoveryTaskId || "");
            let taskStatus = "", taskError = "";
            if (taskId) {
                try {
                    const res = await this.request("GET", `/tasks/${encodeURIComponent(taskId)}`);
                    const task = (res?.task || {}) as Record<string, any>;
                    taskStatus = String(task?.status || "");
                    taskError = String(task?.error || "");
                } catch { taskStatus = ""; }
                if (taskStatus && !terminal.includes(taskStatus)) continue; // 真实在跑/排队：保留可查，不作废
            }
            const tail = taskStatus ? `；原任务 ${taskId} 已终态 ${taskStatus}${taskError ? `：${taskError.slice(0, 120)}` : ""}` : (taskId ? `；原任务 ${taskId} 已不可查` : "；从未派发真实任务");
            const reason = `ORPHAN_SEGMENT_CANCELED: 该段已不在当前制作稿（已重拆/重排），作业行作废不再计入排队${tail}`;
            this.store.appendAttemptRecord?.(job.id, { at: new Date().toISOString(), attempt: Number(job.attempt || 0), error: reason });
            this.store.cancelQueuedById(job.id);
            this.store.log(dramaId, `孤儿作业对账作废：${job.id} ${reason}`, "warn", job.episode_id, job.id);
        }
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
    async repairSegmentPromptFromTask(jobId: string, taskOverride?: Record<string, any>): Promise<Record<string, unknown>> {
        const job = this.store.job(jobId);
        if (!job || job.kind !== "segment_prompt") throw new Error("PROMPT_RECOVERY_NO_JOB: 找不到段提示词作业");
        const payload = this.store.jobPayload(job);
        const index = Number(payload.segmentIndex ?? -1);
        const episodeId = String(payload.episodeId || job.episode_id || "");
        const dramaId = String(job.drama_id || "");
        if (!Number.isInteger(index) || index < 0 || !episodeId) throw new Error("PROMPT_RECOVERY_NO_INDEX: 段提示词作业缺少 segmentIndex/episodeId");
        const taskId = String(payload.recoveryTaskId || job.task_id || "");
        if (!taskId && !taskOverride) throw new Error("PROMPT_RECOVERY_NO_TASK: 段提示词作业缺少任务凭证");
        const task = taskOverride || ((await this.request("GET", `/tasks/${encodeURIComponent(taskId)}`))?.task || {});
        const text = this.taskResultText(task);
        if (!text || !isH3Prompt(text)) throw new Error("PROMPT_RECOVERY_INVALID: 回收任务文本不是 H3 六段式，拒绝写回");
        const result = await this.runPrompts(episodeId, dramaId, {
            forceRewrite: true, onlyIndexes: [index], recoveredTexts: { [index]: text },
        });
        this.store.log(dramaId, `段提示词回收：段 ${index + 1} 用任务 ${taskId} 的原文本补写画布，未重复调用模型`, "info", episodeId, jobId);
        return result;
    }

    /**
     * 从 DB 真值重建进程内并发计数与退避（对齐影策 syncJobs 每 tick 按池累加 running）。
     * 重启/多实例下不再各自从 0 计导致超发，也不因内存丢失而跳过仍在退避期的作业。
     */
    private async rebuildRuntimeState(): Promise<void> {
        for (const key of Object.keys(this.poolRunning) as PoolName[]) this.poolRunning[key] = 0;
        this.active = 0;
        for (const row of this.store.runningCounts()) {
            const pool = POOL_OF_KIND[row.kind as JobKind] || "text";
            this.poolRunning[pool] += Number(row.count || 0);
            this.active += Number(row.count || 0);
        }
        this.retryAt.clear();
        for (const row of this.store.pendingRetries()) this.retryAt.set(row.id, row.at);
        // 账号级在途任务数来自真实任务中心（含画布任务），拿不到就按 0（回退到进程内 active）。
        if (this.countActiveTasks) {
            try { this.accountActive = Math.max(0, Number(await this.countActiveTasks()) || 0); }
            catch { this.accountActive = 0; }
        } else {
            this.accountActive = 0;
        }
    }

    /** 派发闸门用的在途数：取账号级真实值与本进程 active 的较大者，避免各自低估。 */
    private effectiveActive(): number { return Math.max(this.active, this.accountActive); }

    /** 统一写退避：内存 + DB 双写，避免重启后跳过等待期。 */
    private deferRetry(jobId: string, at: number): void {
        this.retryAt.set(jobId, at);
        this.store.setRetryAfter(jobId, at);
    }

    private backoffMs(attempt: number): number {
        if (attempt <= 1) return 5_000;
        if (attempt === 2) return 30_000;
        return 2 * 60 * 1000;
    }

    // ── job 分派 ────────────────────────────────────────────────────────

    private async execute(job: JobRow): Promise<Record<string, unknown>> {
        const payload = this.store.jobPayload(job);
        const episodeId = String(payload.episodeId || job.episode_id || "");
        // 暂停哨兵：被 pause 退回队列后又被领到的作业不得继续提交新的生成任务。
        await this.assertNotPaused(String(job.drama_id || ""));
        const dramaId = String(job.drama_id || "");
        // 剧目级作业没有 episodeId，不能受逐集硬门槛拦截。
        if (!episodeId && job.kind !== "bible" && job.kind !== "plan") throw new Error("JOB_EPISODE_MISSING: 作业缺少分集 ID");
        if (job.kind === "bible") return this.runBible(dramaId);
        if (job.kind === "plan") return this.runPlan(dramaId);

        switch (job.kind as JobKind) {
            // 阶段作业把 job.id 透传下去：真正派生出 provider task 的辅助方法会把它写回
            // job.task_id（runtimeTaskId），队列详情才能只关联「这个作业自己的结果/重试历史」。
            case "script": return this.runScript(episodeId, dramaId, this.store.jobPayload(job), job.id);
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
        const planning = (state?.planning || state?.plan || {}) as Record<string, any>;
        const detail = (planning.outlineDetail || {}) as Record<string, any>;
        const existingBible = (planning.bible || {}) as Record<string, any>;
        const baseHash = createHash("sha256").update(JSON.stringify({
            topic: planning.topic || {}, outlineDetail: detail, outline: String(state?.outline || ""),
        })).digest("hex");
        const _o = this.optionsOf(dramaId); const model = String(_o.bibleModel || _o.planModel || "").trim();
        if (!model && !this.resolveTextModel?.()) throw new Error("PIPELINE_MODEL_MISSING: 缺少 bible 槽位文本模型（bibleModel/planModel 均未配置且无全局文本模型兜底），请在设置里配置后重试");
        const lines = (text: string): string[] => text.split(/\r?\n/).map(line => line.trim().replace(/^[-•\d.、\s]+/, "")).filter(Boolean);
        const patch: Record<string, unknown> = {};
        if (state?.updatedAt) patch.expectedUpdatedAt = String(state.updatedAt);
        const outlineDetail: Record<string, unknown> = {};
        const bible: Record<string, unknown> = { baseHash, generatedAt: new Date().toISOString() };
        for (const step of ["worldContext", "characters", "threeActs", "ending"] as const) {
            if (detail[step] && (!Array.isArray(detail[step]) || detail[step].length)) continue; // 用户已填，不覆盖
            const result = await this.request("POST", `${base}/outline-proposal`, { step, ...(model ? { model } : {}) });
            const text = String(result?.text || "").trim();
            if (!text) continue;
            const value = step === "worldContext" || step === "ending" ? text : lines(text);
            outlineDetail[step] = value;
            bible[step] = value;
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
    private async extractLateAssets(episodeId: string, dramaId: string, jobId?: string): Promise<number> {
        const production = (await this.getProduction(episodeId)).production as any;
        const source = (production?.draft?.director?.source || {}) as Record<string, any>;
        const planRows = [
            ...(Array.isArray(source.asset_plan) ? source.asset_plan : []),
            ...(Array.isArray(source.asset_cards) ? source.asset_cards : []),
        ] as Array<Record<string, any>>;
        const known = new Set(planRows.flatMap(row => [row.asset_name, row.name, row.appearance ? row.asset_name : ""]
            .map(name => textOf(name).toLocaleLowerCase("zh-CN").replace(/[\s·•・._-]+/g, "")).filter(Boolean)));
        const speakers = [...new Set((Array.isArray(source.shots) ? source.shots : [])
            .map((shot: any) => textOf(shot?.speaker)).filter(Boolean))];
        const scenes = [...new Set((Array.isArray(source.shots) ? source.shots : [])
            .map((shot: any) => textOf(shot?.scene)).filter(Boolean))];
        const missing = [...speakers, ...scenes].filter(name => !known.has(name.toLocaleLowerCase("zh-CN").replace(/[\s·•・._-]+/g, "")));
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const synopsis = String(episodeRes?.episode?.synopsis || "");
        if (!missing.length || !synopsis) return 0;
        // 等待原因真值：补全期间给本集资产作业打标记，video/segment_video 的队列行据此显示
        // 「等待补全后出现角色、道具或场景的外貌」（影策 dramaVideoWaitReason 同源语义）。
        if (jobId) this.store.setJobRecovery(jobId, { lateAssetsPending: missing });
        const prompt = buildAssetExtractPrompt({
            chapterTitle: String(episodeRes?.episode?.title || ""),
            synopsis, speakers, scenes,
            existingNames: planRows.map(row => textOf(row.asset_name || row.name)).filter(Boolean),
        });
        const raw = await this.generateText([prompt.system, "", prompt.user].join("\n"), {
            model: this.optionsOf(dramaId).assetExtractModel,
            reasoningEffort: this.optionsOf(dramaId).textThinking?.extract,
        }, dramaId, jobId);
        const extracted = parseAssetExtract(raw).filter(asset => {
            const key = asset.name.toLocaleLowerCase("zh-CN").replace(/[\s·•・._-]+/g, "");
            // 只补新名字：已建档的（含别名归一）一律跳过，绝不覆盖用户已有外貌。
            return !known.has(key) && missing.some(name => name.toLocaleLowerCase("zh-CN").replace(/[\s·•・._-]+/g, "") === key);
        });
        if (!extracted.length) return 0;
        const ops = extracted.map((asset) => {
            const id = `asset-${asset.kind}-${this.shortHash(`${asset.kind}:${asset.name}`)}`;
            const entityId = asset.kind === "prop" ? "" : `entity-${asset.kind}-${this.shortHash(asset.name)}`;
            return {
                type: "create_manual_director_asset",
                assetPlan: { id, kind: asset.kind, asset_name: asset.name, ...(entityId ? { entity_id: entityId } : {}),
                    version: "v1", description: asset.appearance, purpose: asset.appearance, depends_on: [], status: "planned" },
                assetCard: { id, asset_id: id, asset_kind: asset.kind, target_skill: "im2-clean-image",
                    source_repository: "im2-image-skills", asset_version: "v1", prompt: asset.appearance, references: [] },
            };
        });
        await this.productionOps(episodeId, Number(production?.revision || 0), ops);
        if (jobId) this.store.setJobRecovery(jobId, { lateAssetsPending: [] }); // 补完即清，不让后续阶段一直显示等待
        this.store.log(dramaId, `cast_extract 补齐 ${ops.length} 项后出现设定（只填空，不覆盖已有）`, "info", episodeId, jobId || null);
        return ops.length;
    }

    /** 剧目级 plan 作业（影策 DramaJobPlan）：按章节分批建集，复用服务端 episode-grouping-auto。 */
    private async runPlan(dramaId: string): Promise<Record<string, unknown>> {
        const model = String(this.optionsOf(dramaId).planModel || "").trim();
        const result = await this.request("POST", `/drama/${encodeURIComponent(dramaId)}/planning/episode-grouping-auto`, model ? { model } : {});
        if (!result?.ok) throw new Error(`PLAN_FAILED: ${String(result?.error || "分集规划未成功")}`);
        return { episodes: Array.isArray(result.episodes) ? result.episodes.length : 0, planDone: Boolean(result.planDone) };
    }

    /** script 段：script-proposal → 写 synopsis/fullPlot → 文本 LLM 拆镜 → 清旧镜+整批重拆 → 编译链。
     *  payload.instruction 是按章编辑改编时前端算好的创作指令（写作技能/钩子悬念/分镜规则/思考深度），
     *  必须真透传到 script-proposal，保证手动改编与全自动同源。
     *  jobId：本作业 id，透传给拆镜文本任务写回 task_id（见 generateText）；script-proposal 是同步
     *  LLM 调用、路由不回传 taskId，因此 script 作业的 runtimeTaskId 指向拆镜文本任务，不是分场调用。 */
    private async runScript(episodeId: string, dramaId: string, payload?: Record<string, unknown>, jobId?: string): Promise<Record<string, unknown>> {
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const episode = episodeRes?.episode as Record<string, any> | undefined;
        if (!episode) throw new Error("EPISODE_NOT_FOUND");

        // 1) 单集分场剧本（后端路由已自动把生成出的 hook/cliffhanger 写回导演源稿）。
        //    梗概(自然语言) 与 分场脚本 分离：synopsis 存梗概(对齐影策)，fullPlot 存分场正文(供集间承接/原文对照兜底)。
        //    影策设置透传：planModel→model；textThinking.plan→reasoningEffort（真进 generateText params，
        //    对齐 storyboard/extract/prompt）；hook/cliffhanger→结构化字段 + instruction 创作方向（与手动改编同源）。
        // 五集分批改编时每集可带不同制作设置：本集 payload.options 覆盖剧目级默认，绝不写回全局。
        const scriptOpts = { ...this.optionsOf(dramaId), ...((payload?.options as Record<string, unknown>) || {}) };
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
        if (!effectivePlanModel && !this.resolveTextModel?.()) throw new Error("PIPELINE_MODEL_MISSING: 缺少 script 槽位文本模型（scriptModel/planModel 均未配置且无全局文本模型兜底），请在设置里配置后重试");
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
        const proposalOperationId = jobId
            ? createHash("sha256").update(`script-proposal:${jobId}:${requestFingerprint}`).digest("hex").slice(0, 40)
            : randomUUID();
        const proposalBody = { ...enrichedBody, operationId: proposalOperationId };
        let proposal: any;
        try {
            proposal = await this.request("POST", proposalUrl, proposalBody);
        } catch (error) {
            // 兼容尚未升级的 script-proposal 路由（strict schema 只收 model/instruction）：
            // 400 时回退到纯 instruction（钩子/悬念与思考深度全部并入软指令），不让整条流水线断在这里。
            const message = error instanceof Error ? error.message : String(error);
            if (!/\bHTTP 400\b/.test(message)) throw error;
            const fallback = [mergedInstruction, planEffort && planEffort !== "auto" ? `请以 ${planEffort} 的思考深度完成分场规划` : ""]
                .filter(Boolean).join("；").slice(0, 2000);
            proposal = await this.request("POST", proposalUrl, { operationId: proposalOperationId, ...(fallback ? { instruction: fallback } : {}) });
        }
        let text = String(proposal?.text || "").trim();
        if (!text) throw new Error("SCRIPT_PROPOSAL_EMPTY: 改编没有返回分场文本");
        const synopsis = String(proposal?.synopsis || "").trim();

        // 对白逐字核查：分场大纲按口径「不写对白」，拆镜 LLM 拿不到台词。
        // 影策拆镜输入只来自本集章节（loadChapters(e.ChapterIDsJSON)），所以这里也只读本集覆盖章节的正文：
        // 绝不能回退整份 sourceScript——那会让每一集都拿全书拆镜，产出跨集重复的镜头。
        // 无章映射/正文为空时不注入原文，拆镜仍可用本集分场文本 text 进行，不因缺原文而复制别集内容。
        let episodeSource = "";
        try {
            // 只读 GET 在 dev 重载窗口可能短暂 503。这里必须重试：一旦静默吞掉失败，
            // 拆镜就只剩几百字的分场梗概，产出镜头骤减且台词全变旁白（实测第 1 集 36→20 镜、0 条角色台词）。
            const chaptersRes = await this.requestReadWithRetry("GET", `/drama/episodes/${encodeURIComponent(episodeId)}/chapters`);
            const chapterTexts = (Array.isArray(chaptersRes?.chapters) ? chaptersRes.chapters : [])
                .map((chapter: Record<string, unknown>) => String(chapter?.body || "").trim())
                .filter(Boolean);
            if (chapterTexts.length) episodeSource = chapterTexts.join("\n\n");
        } catch (error) {
            // 明确失败不能写成“用梗概拆镜”这种低质结果；交给作业重试，等后台恢复后重跑。
            throw new Error(`EPISODE_CHAPTERS_UNAVAILABLE: 本集章节原文读取失败，不能用分场梗概代替原文拆镜：${error instanceof Error ? error.message : String(error)}`);
        }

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
        // 按章编辑改编（rescript）重跑 script 时必须重拆镜——这是「改了原文/剧本但分镜不变」的根因。
        // 影策 rescript 在事务内先 DELETE 本集 DramaShot+DramaSegment 再走 script 重拆；本地等价物在
        // 下面的写稿处：清空旧 shots/segments 与写入新分镜放进同一个 productionOps 批次整批原子提交，
        // 任一步校验失败整次回滚，不会出现「旧镜已清、新镜未写」的半写形变。
        const hadShots = (Array.isArray(source.shots) ? source.shots : []).length > 0;
        void hadShots; // 场次结构每次都整份替换，保留该值便于排查历史批次差异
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
        if (!characterRefsOf(source).length) {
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
            const known = knownCharactersFromSources([source, ...siblingSources]).filter(item =>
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
                        const assetId = textOf(meta.productionAssetId || meta.sharedLibraryAssetId || meta.characterAssetId || node.id);
                        const source = { dramaId, assetId, sourceProjectId: sharedId, sourceNodeId: String(node.id) };
                        for (const alias of [name, ...aliases]) {
                            const key = normalizeName(alias);
                            if (!key || !storyText.includes(key)) continue;
                            sharedSources = sharedSources || new Map();
                            if (!sharedSources.has(key)) sharedSources.set(key, source);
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
        const rules = opts.storyboardRules || {};
        // 分镜规则软约束：把单集时长/段时长/对白密度/转场/节奏并入拆镜 prompt 的 chapterBody
        // （canvas-agent 的 ChapterDemandPromptInput 无这些字段，用文本注入避免改契约/dist）。
        const ruleLines: string[] = [];
        if (rules.episodeSeconds) ruleLines.push(`本集时长约 ${rules.episodeSeconds} 秒。`);
        if (rules.segmentRange) ruleLines.push(`每个剧情段控制在 ${rules.segmentRange.min}-${rules.segmentRange.max} 秒。`);
        if (rules.dialogueDensity && rules.dialogueDensity !== "standard") {
            ruleLines.push(`对白密度：${{ dense: "密集，多场对话", restrained: "克制，少对白多动作", custom: "按剧情需要" }[rules.dialogueDensity] || rules.dialogueDensity}。`);
        }
        if (rules.transitionMode && rules.transitionMode !== "smart") {
            // 对齐影策 transition 规范值：hard=cut硬切 / fade=fadeblack黑场过渡 / flash=fadewhite闪白；
            // smart=auto 智能档不注入硬文本，交给拆镜按场景自行判断（影策 auto 语义）。
            ruleLines.push(`场景衔接：${{ hard: "硬切(cut)", fade: "黑场淡入淡出(fadeblack)", flash: "闪白(fadewhite)" }[rules.transitionMode] || rules.transitionMode}${rules.transitionMs ? `（约 ${rules.transitionMs}ms）` : ""}。`);
        } else if (rules.transitionMode === "smart") {
            ruleLines.push("场景衔接：智能(auto)，按场景切换自行选择硬切或过渡。");
        }
        if (rules.pacing && rules.pacing !== "标准") ruleLines.push(`整体节奏：${rules.pacing}。`);
        // 写作技能（分镜拆分）：用 resolveSlotSkill 而非 resolveTextSkill——
        // 槽位空时回退技能市场真实 slug drama-05-board。制作台 structured 用 silent 会话会跳过
        // Hermes 的 skills.auto_load，若这里也不拼 skill 正文，拆镜就没有方法约束、回包易非 JSON 走兜底。
        const storyboardSkill = await this.resolveSlotSkill(opts.textSkills?.storyboard, "storyboard", dramaId);
        if (storyboardSkill.skillContent) ruleLines.push(`【本轮基于 ${storyboardSkill.skillName || "默认"} 技能，按其镜头设计、机位、跨镜动作桥接与连续性方法拆解；技能讲的是方法，最终输出结构一律以本提示词给定的 JSON schema 为准，不要改用技能里的 shots / segments 字段名】${storyboardSkill.skillContent}。`);
        // 分镜类与连续性类长期规则进拆镜；提示词类规则不进这里。
        const storyboardRules = await learnedRulesCompact(["storyboard", "continuity"], 1600);
        if (storyboardRules) ruleLines.push(`用户长期规则：${storyboardRules}。`);
        const sourceBlock = episodeSource
            ? `\n\n【小说原文·台词必须逐字从这里提取到 beat 的 dialogue/speaker，不得改写或遗漏引号内的对白】\n${episodeSource}`
            : "";
        const chapterBody = `${text}${sourceBlock}` + (ruleLines.length ? `\n\n【制作设置·分镜要求】${ruleLines.join("")}` : "");
        const demandPrompt = buildChapterDemandPrompt({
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
            ...(String(source.hook || "").trim() ? { hook: String(source.hook).trim() } : {}),
            ...(String(source.cliffhanger || "").trim() ? { cliffhanger: String(source.cliffhanger).trim() } : {}),
            ...(scenes.length
                ? { sceneHints: scenes.map(scene => scene.title).filter(Boolean).join(" / ") } : {}),
        });
        const storyboardText = await this.generateText([demandPrompt.system, "", demandPrompt.user].join("\n"), {
            model: opts.storyboardModel,
            reasoningEffort: opts.textThinking?.storyboard,
        }, dramaId, jobId);
        let draft: { demand: string; scenes: ChapterScenePlan[] };
        try {
            draft = parseChapterDemand(storyboardText, {
                environments, allowedCharacterIds, allowedPropIds, allowedSceneIds,
                // 模型回显示名而非 ID 时按名字解析（根治 shot.characters 恒空）。
                characterRefs, propRefs,
                sceneRefs: environments.map(item => ({ id: item.id, name: item.name })),
            });
        } catch (parseError) {
            // 规则兜底把章节段落切成「节拍 N + 分场文本」，不是真分镜：写进正式制作稿后
            // 面板会把场次当镜头展示，且后续编译/发布都基于这份假分镜。宁可作业明确失败，
            // 也不让低质兜底冒充拆镜结果；用户调整模型/提示词后可直接重拆。
            const reason = parseError instanceof Error ? parseError.message : String(parseError);
            throw new Error(`STORYBOARD_DEMAND_INVALID: 拆镜回包不符合结构化合同，已拒绝写入（不会用「节拍 N + 分场文本」代替真分镜）：${reason.slice(0, 200)}。请检查拆镜模型回包或换用可输出 JSON 的模型后重试`);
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
            const title = String(scene.sceneName || "").trim() || `场次 ${index + 1}`;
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
        const pacingMap: Record<string, string> = {
            "极快": "rapid", "快": "fast", "标准": "standard", "舒缓": "relaxed", "慢": "slow",
            rapid: "rapid", fast: "fast", standard: "standard", relaxed: "relaxed", slow: "slow",
        };
        const pacing = pacingMap[String(rules.pacing || "").trim()] || "relaxed";
        const plan = planChapterStoryboard({
            chapterId: episodeId,
            scenes: planScenes,
            fps: this.fpsOf(source),
            // 对齐影策：剧情段目标 8–15 秒（影策真实段多为 10–11 秒），不再用旧的 5 秒。
            clipSeconds: 10,
            pacing,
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
            // 续接边界：auto pipeline 拆镜不经过 compile/apply，原本没人写 boundaries，
            // 导致尾帧参考（tailFrameContinuation）永远默认关、所有段各自为首帧。
            // 这里按新段顺序成对生成边界；目标段无明确首帧图时尾帧默认开（对齐影策 defaultDirectorBoundary）。
            cleared.boundaries = (plan.segments || []).slice(0, -1).map((segment: any, index: number) => ({
                from: String(segment.id),
                to: String(plan.segments[index + 1].id),
                tailFrame: true,
                motionContext: false,
                videoContinuation: false,
                reason: "默认引用前段尾帧承接下一 Clip 的动作与场景状态；Motion Context 保持关闭。",
            }));
            // 场次结构必须一起替换：只清镜头会让 script_scenes 停在一条章节场次上，
            // 制作台就只显示「场 1」。正文沿用同名旧场次（没有同名就把章节正文给首场），不丢改编剧本。
            const previousScenes = Array.isArray(cleared.source.script_scenes) ? cleared.source.script_scenes as Array<Record<string, any>> : [];
            const chapterText = String(previousScenes[0]?.text || "");
            cleared.source.script_scenes = nextScenes.map((scene, index) => {
                const same = previousScenes.find(row => String(row.scene_name ?? row.heading ?? "").trim() === scene.title);
                const text = String(same?.text || (index === 0 ? chapterText : "") || "");
                return { id: scene.id, scene_name: scene.title, ...(text ? { text } : {}) };
            });
            if (addedEnvironments.length) cleared.source.scene_registry = [...(Array.isArray(cleared.source.scene_registry) ? cleared.source.scene_registry : []), ...addedEnvironments];
            // 影策口径：拆镜时登记 subject 并写 shot.subject_usages，按集核查才能从结构化引用解析资产。
            // 严格 provenance（成功任务 + 归档结果）之外的兜底：造型图真值也在画布实体节点上，
            // 而 compile/apply 会把 draft.assets 清空，只认严格 provenance 会让 pictureBindings 全空，
            // 段 references 也就全空（实测 10 个 subject 0 绑定、14 个段 0 引用）。
            // 绑定只要求 nodeId，所以缺 nodeId 时按 asset_plan 去画布实体节点补齐。
            const canvasId = String(episode?.canvasId || "");
            const lookAssets = await provenLookAssets(canvasId, (production?.draft?.director?.assets || {}) as Record<string, unknown>, (method, path) => this.request(method, path));
            if (canvasId) {
                const entityNodes = ((await this.getCanvasProject(canvasId))?.nodes as Array<Record<string, any>> | undefined) || [];
                for (const plan of rowsOf(source.asset_plan)) {
                    const planId = String(plan.id || plan.asset_id || "");
                    const current = lookAssets[planId] as Record<string, unknown> | undefined;
                    if (!planId || String(current?.nodeId || "").trim()) continue;
                    const node = findPipelineAssetEntityNode(entityNodes, {
                        kind: String(plan.kind || plan.asset_kind || ""),
                        name: String(plan.asset_name ?? plan.name ?? ""),
                        entityId: String(plan.entity_id || ""),
                    });
                    if (node) lookAssets[planId] = { ...(current || {}), nodeId: node.id };
                }
            }
            cleared.source.subject_registry = registerStoryboardSubjects(source, ops, episodeId, canvasId, lookAssets);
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
            if (final?.storageKey) await this.writeFinalColumns(episodeId, { stale: true });
            ops.unshift({ type: "set_director_production", director: cleared });
        }
        production = (await this.productionOps(episodeId, production.revision, ops)).production;

        // 4) 发布 → 编译 → 应用 → 再发布 → 准备节点 → 同步 Clip（缺一步画布都不出 H3 节点）。
        // 新制作台不走编译门禁：拆镜结果直接发布 + 同步段结构到画布。
        // 段提示词/参考图由后续 prompts 阶段与段编辑直接写 H3，不再要求 compile/apply 产物。
        await this.syncCanvasDirect(episodeId);
        // 台词逐句核对回显（对齐影策 dialogue_check）：拆镜产出与本集原文引号台词逐句比对，
        // 缺失只记作业日志/结果，不阻断——分场口径不写对白、拆镜按原文标点拆句时可能整段缺失，但必须让用户看到丢了哪些台词。
        const dialogueCheck = (() => {
            const expected = quotedSourceLines(episodeSource);
            if (!expected.length) return { expected: 0, missing: [] as string[] };
            const produced = planScenes.flatMap((scene) => (scene.beats || []).map((beat: any) => String(beat?.dialogue || "")));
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
        return { shots: plan.shots.length, segments: plan.segments.length, diagnostics: plan.diagnostics.slice(0, 20), dialogueCheck };
    }

    /**
     * 共享资产画布里已归档的真实参考图索引：kind + 规范化名称/别名 → storageKey。
     * 剧目共享资产（角色定妆图、场景空镜、道具设定图）本来就是给全剧各集复用的；
     * 旧实现只看分集画布实体节点 + draft.assets，导致共享画布已有图时每集仍重复出图、重复计费。
     * 这里只读画布已公开的 metadata 与真实 storageKey，不生成也不猜；读不到时退回原逻辑。
     */
    private async sharedAssetImageIndex(dramaId: string): Promise<Map<string, { storageKey: string; name: string }>> {
        const index = new Map<string, { storageKey: string; name: string }>();
        try {
            const dramaRes = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}`);
            const sharedId = String(dramaRes?.drama?.sharedAssetCanvasId || "").trim();
            if (!sharedId) return index;
            const shared = await this.getCanvasProject(sharedId);
            const nodes = Array.isArray(shared?.nodes) ? shared.nodes as Array<Record<string, any>> : [];
            for (const node of nodes) {
                const kind = String(node?.type || "").trim();
                if (!["character", "scene", "prop"].includes(kind)) continue;
                const meta = (node?.metadata || {}) as Record<string, any>;
                const rawImages = kind === "character"
                    ? (Array.isArray(meta.characterImages) ? meta.characterImages : [])
                    : [kind === "scene" ? meta.sceneImage : meta.propImage].filter(Boolean);
                const image = rawImages[Number(meta.characterPrimaryIndex || 0)] || rawImages[0];
                // 共享资产节点的真图在 metadata.storageKey（见 sharedAssetStorageMap）；
                // 只读 characterImages/sceneImage 会漏掉全部 canonical 共享卡 → 复用恒为 0。
                const storageKey = String(meta.storageKey || image?.storageKey || image?.content || "").trim();
                if (!/^image:/.test(storageKey)) continue; // 只要真实归档媒体，不认裸 URL/占位串
                const names = [node.title, meta.characterName, meta.sceneName, meta.propName,
                    ...(Array.isArray(meta.aliases) ? meta.aliases : []), ...(Array.isArray(meta.aliasNames) ? meta.aliasNames : [])]
                    .map((value: unknown) => cleanName(value)).filter(Boolean) as string[];
                for (const name of names) {
                    const key = `${kind}:${name}`;
                    if (!index.has(key)) index.set(key, { storageKey, name });
                }
            }
        } catch (error) {
            this.store.log(dramaId, `共享资产参考图索引读取失败（不阻断，本集按原逻辑出图）：${errText(error)}`, "warn");
        }
        return index;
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

        // 已建好资产计划的分集（script 阶段建档 / 老剧目），直接以 asset_plan 为准生成参考图，
        // 保证「所有已规划资产都出图」且 id 稳定；只有完全没有资产计划时才走 LLM 提取兜底。
        // 老问题：每次重跑都重新 LLM 提取，列表不稳定 → 部分角色永远漏图、且算出的 id 与老卡漂移。
        const initialProduction = (await this.getProduction(episodeId)).production as any;
        const initialSource = initialProduction?.draft?.director?.source || {};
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
                if (!kind || !name || seen.has(`${kind}:${name}`)) continue;
                seen.add(`${kind}:${name}`);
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
                    ...(kind === "character" && String(row?.entity_id || "") ? { entityId: String(row.entity_id) } : {}),
                });
            }
            // 本集计划只有场景/道具时，过去会跳过整段跨集复用，导致角色 registry 空、
            // 镜头 characters 空、参考图无角色可绑（实测第3集 10 个设定全是场景/道具，
            // 但原文写明崇良/巨蟒，兄弟集已有这两张真卡）。只复用全剧真实登记中出现在本集梗概里的角色，
            // 且沿用兄弟集的 asset id / entity id，避免重复建卡与身份漂移。
            if (!assets.some(item => item.kind === "character")) {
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
                } catch { /* 兄弟集读不到时退化为仅本集计划，不阻断 */ }
                const synopsisKey = normalizeName(synopsis);
                const known = knownCharactersFromSources([initialSource, ...siblingSources]).filter(item =>
                    [item.name, ...item.aliases].some(alias => normalizeName(alias) && synopsisKey.includes(normalizeName(alias))));
                for (const item of known) {
                    if (assets.some(asset => asset.kind === "character" && normalizeName(asset.name) === normalizeName(item.name))) continue;
                    assets.push({
                        kind: "character", name: item.name,
                        appearance: `「${item.name}」的参考图，复用本剧已建档设定。`,
                        aliases: item.aliases,
                        ...(item.id ? { forcedId: item.id } : {}),
                        ...(item.entityId ? { entityId: item.entityId } : {}),
                    });
                }
            }
        }
        if (!assets.length) {
            // 跨集角色身份登记：别名由各集各自提取，只看本集注册表认不出
            // 「女子」=「蟒妻」这类伪装态/身份称呼。按全剧已建档角色的 name+aliases
            // 建索引，提取时复用已有 name/id 并合并新别名，避免同一人被建成多张卡。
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
            } catch { /* 其它集读不到时退化为仅本集身份，不阻断提取 */ }
            const knownCharacters = knownCharactersFromSources([initialSource, ...siblingSources]);

            const assetPrompt = buildAssetExtractPrompt({
                chapterTitle: String(episode.title || ""),
                synopsis,
                existingNames: knownCharacters.flatMap(k => [k.name, ...k.aliases]),
            });
            // 资产类长期规则进设定提取，不进分镜或提示词链路。
            const assetRules = await learnedRulesCompact(["asset"], 1000);
            const identityHint = knownCharacters.length
                ? `\n\n全剧已建档角色（本集若出现其伪装名、身份称呼，必须用已有 name 输出并把新称呼写进 aliases，不得另建角色）：${knownCharacters.map(k => `${k.name}（别名：${k.aliases.join("、") || "无"}）`).join("；")}。`
                : "";
            const assetUser = `${assetPrompt.user}${identityHint}${assetRules ? `\n\n用户长期规则：${assetRules}。` : ""}`;
            const assetOpts0 = this.optionsOf(dramaId);
            const raw = await this.generateText([assetPrompt.system, "", assetUser].join("\n"), {
                model: assetOpts0.assetExtractModel,
                reasoningEffort: assetOpts0.textThinking?.extract,
            }, dramaId, jobId);
            try { assets = parseAssetExtract(raw); }
            catch { assets = fallbackAssetExtract({ chapterTitle: String(episode.title || ""), synopsis }); }
            // 模型回包不可控：即使没听提示，也按已建档别名把角色归一到已有身份与 ID。
            const normCharName = (value: unknown) => textOf(value).toLocaleLowerCase("zh-CN")
                .replace(/^角色[：:]\s*/, "").replace(/[\s·•・._-]+/g, "").trim();
            for (const asset of assets) {
                if (asset.kind !== "character") continue;
                const keys = [asset.name, ...(asset.aliases || [])].map(normCharName).filter(Boolean);
                const known = knownCharacters.find(k => [k.name, ...k.aliases].some(v => keys.includes(normCharName(v))));
                if (!known) continue;
                asset.name = known.name;
                asset.aliases = Array.from(new Set([...known.aliases, ...(asset.aliases || [])]));
                if (known.id) asset.forcedId = known.id;
            }
        }
        if (!assets.length) throw new Error("ASSETS_EMPTY: 没有可建档的设定");

        // D5 对齐影策 cast_image：为每个设定建一条逐图作业记录（队列能看到每张参考图的进度）。
        // 实际出图仍由本集级 assets 作业统一执行（复用复杂的 ID/建卡/复用逻辑），逐图行只记录状态与产物。
        const episodeNo = Number((episode as Record<string, any> | undefined)?.episodeNumber || 0);
        const castJobIds = new Map<number, string>();
        assets.forEach((asset, index) => {
            const key = `${dramaId}:${episodeId}:cast_image:${index}`;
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
            shared?: boolean };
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
        const sharedImages = await this.sharedAssetImageIndex(dramaId);

        const voiceByName = new Map<string, string>();
        for (const [assetIndex, asset] of assets.entries()) {
            if (asset.kind === "character" && asset.voice) voiceByName.set(asset.name, asset.voice);
            // 每条重取 revision（乐观锁）；同名同类型跳过（只填空不覆盖）。
            const production = (await this.getProduction(episodeId)).production as any;
            const source = production?.draft?.director?.source || {};
            const director = production?.draft?.director || {};
            const planRows = [...(Array.isArray(source.asset_plan) ? source.asset_plan : []), ...(Array.isArray(source.asset_cards) ? source.asset_cards : [])];
            // 老剧目的 asset_plan.id 早期是随机 hash，不是 asset-{kind}-{hash(name)} 规则；
            // 若只按新规则算 id，会给同一设定建新卡、图写到新 id，前端按老 asset_plan.id 查不到 → 显示「未生成」。
            // 修复：按「同名同类型」复用已有条目 id（精确同名优先，其次互相包含兼容「会试墨卷」vs「柳文卿会试墨卷」）。
            const kindOfRow = (row: any) => String(row?.kind || row?.asset_kind || "").trim();
            const nameOfRow = (row: any) => String(row?.asset_name || row?.name || "").trim();
            const exactRow = planRows.find((row: any) => kindOfRow(row) === asset.kind && nameOfRow(row) === asset.name) as Record<string, any> | undefined;
            const partialRow = exactRow ? undefined : planRows.find((row: any) => {
                const rn = nameOfRow(row);
                return kindOfRow(row) === asset.kind && rn && (rn.includes(asset.name) || asset.name.includes(rn));
            }) as Record<string, any> | undefined;
            const reuseRow = exactRow || partialRow;
            // forcedId：资产来自现有 asset_plan 时直接用它的 id（最稳，零漂移）；LLM 兜底提取时按名字复用/新算。
            const id = String(asset.forcedId || "")
                || (reuseRow
                    ? String(reuseRow.id || reuseRow.asset_id || `asset-${asset.kind}-${this.shortHash(`${asset.kind}:${asset.name}`)}`)
                    : `asset-${asset.kind}-${this.shortHash(`${asset.kind}:${asset.name}`)}`);
            const existingRow = (planRows.find((row: any) => String(row?.id || row?.asset_id || "") === id) || reuseRow) as Record<string, any> | undefined;
            const entityId = asset.kind === "prop" ? "" : textOf(asset.entityId) || `entity-${asset.kind}-${this.shortHash(asset.name)}`;

            if (!existingRow) {
                const op: Record<string, unknown> = {
                    type: "create_manual_director_asset",
                    assetPlan: {
                        id,
                        kind: asset.kind,
                        asset_name: asset.name,
                        ...(entityId ? { entity_id: entityId } : {}),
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
                await this.productionOps(episodeId, production.revision, [op]);
                created += 1;
            }

            // 参考图提示词由「内置方案模板」真实拼装（对齐影策 buildDramaCastImagePrompt）：
            // 角色默认定妆照、场景空镜、道具设定图；资产卡上若存了 view_layout（用户选的方案）则用它。
            // 用户手写的卡 prompt 作为补充描述并入，不会被模板吞掉。
            // 幂等：制作稿已写回 storageKey，或画布实体节点上已有参考图（compile/apply 会把 draft.assets 清空，
            // 只看 draft 会把现成图当成没生成）。两种真值任一存在就跳过重出，计入 skipped 而不是失败。
            const skipEntity = findPipelineAssetEntityNode(skipNodes, { kind: asset.kind, name: asset.name, entityId });
            const skipEntityNode = skipEntity ? skipNodes.find(node => String(node.id || "") === skipEntity.id) : null;
            if (assetHasReference({ draftStorageKey: String((director.assets as Record<string, any> | undefined)?.[id]?.storageKey || ""), node: skipEntityNode })) {
                skipped += 1;
                const castJobId = castJobIds.get(assetIndex);
                if (castJobId) this.store.setSegmentJobState(castJobId, "succeeded", null, null, new Date().toISOString());
                continue;
            }
            // 共享资产画布已归档的同类参考图直接采用：bind-image 会核验媒体真实存在并算 sha256，
            // 同时写回制作稿与实体节点，下游 H3 段拿到的是同一张图，不再重复下单生成。
            const sharedHit = sharedImages.get(`${asset.kind}:${cleanName(asset.name)}`)
                || (asset.aliases || []).map((alias) => sharedImages.get(`${asset.kind}:${cleanName(alias)}`)).find(Boolean);
            if (sharedHit && skipEntityNode) {
                try {
                    await this.request("POST", "/drama/pipeline/assets/bind-image", {
                        episodeId, assetId: id, nodeId: skipEntityNode.id, storageKey: sharedHit.storageKey,
                    });
                    this.store.log(dramaId, `资产 ${id} 复用共享画布参考图（${sharedHit.name}）：${sharedHit.storageKey}`);
                    reused += 1;
                    const castJobId = castJobIds.get(assetIndex);
                    if (castJobId) this.store.setSegmentJobState(castJobId, "succeeded", null, null, new Date().toISOString());
                    continue;
                } catch (error) {
                    this.store.log(dramaId, `资产 ${id} 复用共享参考图失败，改走生成：${errText(error)}`, "warn");
                }
            }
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
                ...(existingRow?.sharedSource ? { shared: true } : {}) });
        }

        // 声线描述是共享资产字段：资产库卡片和视频提示词都读共享节点的 characterVoiceDescription。
        // 提取阶段只把它写进分集 character_registry，这里补写到共享画布，避免"生成了却看不到、也进不了提示词"。
        if (voiceByName.size) {
            try {
                const dramaRes = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}`);
                const sharedId = String(dramaRes?.drama?.sharedAssetCanvasId || "");
                if (sharedId) {
                    const sharedProject = await this.getCanvasProject(sharedId);
                    const nodes = (Array.isArray(sharedProject?.nodes) ? sharedProject.nodes : []) as Array<Record<string, any>>;
                    const operations: Array<Record<string, unknown>> = [];
                    for (const node of nodes) {
                        if (String(node?.type || "") !== "character") continue;
                        const name = String(node?.metadata?.characterName || node?.title || "");
                        const voice = voiceByName.get(name);
                        if (!voice || String(node?.metadata?.characterVoiceDescription || "") === voice) continue;
                        operations.push({ type: "update_node", id: String(node.id), metadata: { characterVoiceDescription: voice } });
                    }
                    if (operations.length) {
                        await this.request("POST", `/canvas/projects/${encodeURIComponent(sharedId)}/ops`, {
                            operationId: randomUUID(),
                            expectedRevision: Number(sharedProject?.revision || 0),
                            operations,
                        });
                        this.store.log(dramaId, `角色声线描述已同步到共享画布 ${operations.length} 项`);
                    }
                }
            } catch (error) {
                this.store.log(dramaId, `角色声线同步共享画布失败（不阻断）：${errText(error)}`, "warn");
            }
        }

        const assetOpts = this.optionsOf(dramaId);
        let generated = 0;
        let imageFailed = 0;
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
                        if (castJobId) this.store.setSegmentJobState(castJobId, "running", null, null, new Date().toISOString());
                        const key = await this.generateAssetReference(episodeId, canvasId, canvasNodes, item,
                            String(kindModel[item.kind as "character" | "scene" | "prop"] || "").trim() || defaultModel,
                            assetOpts.imageResolution, dramaId, jobId);
                        generated += 1;
                        this.store.log(dramaId, `资产 ${item.assetId} 参考图已写回：${key}`);
                        if (castJobId) this.store.setSegmentJobState(castJobId, "succeeded", null, null, new Date().toISOString());
                    } catch (error) {
                        if (errText(error) === PAUSED_BY_USER) { pausedMidBatch = true; return; }
                        imageFailed += 1;
                        failedImageNames.push(`${item.kind}:${item.name}`);
                        this.store.log(dramaId, `资产 ${item.assetId} 参考图生成失败：${errText(error)}`, "warn");
                        if (castJobId) this.store.setSegmentJobState(castJobId, "failed", errText(error), null, new Date().toISOString());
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
                if (!row || !["queued", "running"].includes(String(row.status))) continue;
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
        // cast_extract：后出现且无外貌的说话人/场景只补空格，不覆盖已有设定（影策 late assets）。
        try {
            const late = await this.extractLateAssets(episodeId, dramaId, jobId);
            if (late) this.store.log(dramaId, `本集补提 ${late} 项后出现设定，等待其参考图生成`, "info", episodeId, jobId || null);
        } catch (error) {
            if (jobId) this.store.setJobRecovery(jobId, { lateAssetsPending: [] }); // 失败也清标记，避免永久等待
            this.store.log(dramaId, `cast_extract 失败（不阻断已建档资产）：${errText(error)}`, "warn", episodeId, jobId || null);
        }
        if (episode.canvasId) await this.promoteAssetsStage(episodeId, jobId);
        // 部分参考图失败时父作业不得假成功：抛错走通用失败臂自动退避重试，
        // 下游 prompts 继续被 assets 未 succeeded 挡住，不再带着缺图静默往下跑。
        // 已成功的图在重跑时经 assetHasReference 跳过，不重复出图、不重复计费。
        if (imageFailed > 0) {
            throw new Error(`ASSET_IMAGES_PARTIAL_FAILED: ${imageFailed} 张参考图失败 [${failedImageNames.join("、")}]`);
        }
        // 幂等成功：本轮没有需要新生成的资产（全部已有参考图）时，这是正常完成而不是失败——
        // 重试不会让已有图变好，只会重复计费；返回 skipped 让调用方/界面看到「无事可做」。
        return { total: assets.length, skipped, reused, created, images: generated, imageFailed };
    }

    /** 单资产真实出图 + 写回：定位实体节点 → 生图 → 轮询 → bind-image（真实 storageKey）。
     *  jobId：拿到 taskId 后写回该作业的 task_id（最新一张覆盖前一张，见 runAssets 注释）。 */
    private async generateAssetReference(episodeId: string, canvasId: string, canvasNodes: Array<Record<string, any>>,
        item: { assetId: string; kind: string; name: string; entityId: string; prompt: string; shared?: boolean }, model: string,
        imageResolution?: "1k" | "2k" | "4k", dramaId?: string, jobId?: string): Promise<string> {
        if (!model) throw new Error("ASSET_IMAGE_MODEL_MISSING: 请在设置里选择图片模型（ai.config.imageModel）");
        // 已接共享来源：走剧目资产重做接口（后端会落在共享画布 canonical 节点并 adopt 回源），
        // 不在分集引用节点上出图——那样会造出与共享源冲突的第二份真值。
        if (item.shared && dramaId) {
            const regenerated = await this.request("POST",
                `/drama/${encodeURIComponent(dramaId)}/assets/${encodeURIComponent(item.assetId)}/regenerate-reference`,
                { episodeId }) as Record<string, any> | undefined;
            const sharedKey = String(regenerated?.storageKey || "");
            if (!sharedKey) throw new Error("ASSET_IMAGE_NO_MEDIA: 共享资产生成没有返回 storageKey");
            if (jobId && regenerated?.taskId) this.store.markRunning(jobId, String(regenerated.taskId));
            return sharedKey;
        }
        const entity = findPipelineAssetEntityNode(canvasNodes, { kind: item.kind, name: item.name, entityId: item.entityId });
        if (!entity) throw new Error(`ASSET_IMAGE_ENTITY_MISSING: 找不到 ${item.kind}「${item.name}」的 production-entity 节点`);
        // 影策资产参考图统一横版 16:9（panels.tsx ASSET_IMAGE_RATIO），角色内置参考图方案也均为 16:9。
        // 显式传 size 覆盖实体节点上残留的 9:16 默认，避免场景/道具出成竖版。
        const ASSET_SIZE_PX: Record<"1k" | "2k" | "4k", string> = { "1k": "1536x864", "2k": "2048x1152", "4k": "3840x2160" };
        const size = ASSET_SIZE_PX[imageResolution || "1k"];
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
    private async runPrompts(episodeId: string, dramaId: string, options: RunPromptsOptions = {}, jobId?: string): Promise<Record<string, unknown>> {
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
        // 尾帧/潜空间续接开关的权威来源是源稿 boundaries：边界挂在「前段」上，由下一段运行时消费。
        // 编译砍掉后投影层不再写画布段，prompts 是唯一直接写画布段的环节，必须把 boundary 的
        // 续接开关一并写下去，否则制作台 h3-run 读画布段 tailFrameContinuation 永远为 false。
        const incomingBoundaryByTo = new Map<string, Record<string, any>>(
            (Array.isArray(source.boundaries) ? source.boundaries : [])
                .filter((edge: any) => Boolean(edge) && typeof edge === "object")
                .map((edge: Record<string, any>) => [String(edge.to || ""), edge]),
        );
        // 段参考绑定优先取共享画布资产节点真图（权威源），避免分集缓存漂移导致绑错图/空图。
        const sharedStorage = await this.sharedAssetStorageMap(dramaId, source);
        // 分集实体节点同样带真图：compile/apply 会清空 director.assets，prompts 必须回退到节点上的图，
        // 否则派生出的 referenceBindings 全空，段卡就没图（影策在提交时现场从资产实体取图，语义一致）。
        for (const [assetId, key] of this.episodeAssetStorageMap(canvas, source)) if (!sharedStorage.has(assetId)) sharedStorage.set(assetId, key);
        let utterances: Array<Record<string, any>> = Array.isArray(source.utterances) ? source.utterances : [];
        if (!segments.length) throw new Error("PROMPTS_NO_SEGMENTS: 制作稿还没有可写提示词的段");

        const promptOpts = this.optionsOf(dramaId);
        const promptRules = promptOpts.storyboardRules || {};
        // 分镜规则 → 段提示词的 style 软约束（与前端手动撰写同源，全自动流水线现在也读设置）。
        const ruleStyle: string[] = [];
        if (promptRules.dialogueDensity && promptRules.dialogueDensity !== "standard") {
            ruleStyle.push(`对白${{ dense: "密集", restrained: "克制", custom: "按需" }[promptRules.dialogueDensity] || promptRules.dialogueDensity}`);
        }
        if (promptRules.transitionMode && promptRules.transitionMode !== "smart") {
            ruleStyle.push(`转场${{ hard: "硬切(cut)", fade: "黑场淡入淡出(fadeblack)", flash: "闪白(fadewhite)" }[promptRules.transitionMode] || promptRules.transitionMode}${promptRules.transitionMs ? `约${promptRules.transitionMs}ms` : ""}`);
        } else if (promptRules.transitionMode === "smart") {
            ruleStyle.push("转场智能(auto)，按场景切换自行选择");
        }
        if (promptRules.pacing && promptRules.pacing !== "标准") ruleStyle.push(`节奏${promptRules.pacing}`);

        // 影策 PromptRules：表演强度/运镜动感 1-10 档 → 5 档硬文本（与手动路径同源）。
        // performanceIntensity 是前端设置项原名，作为兼容别名；两者都不配时按 5（自然档）注入。
        const perfValue = promptOpts.performance ?? promptOpts.performanceIntensity;
        const perfStyle = performanceStyleText(perfValue);
        const cameraMotion = cameraMotionStyleText(promptOpts.cameraDynamics);
        // 表演档位与分镜规则软约束合并成 style，二者不互相覆盖。
        const styleParts = [perfStyle, ...ruleStyle];
        // 写作技能（提示词撰写）真值：优先前端预解析 content，否则按 name 读 SKILL.md；循环外解析一次。
        // 用 resolveSlotSkill：槽位空时回退 drama-06-h3-prompt，保证提示词撰写有方法约束。
        const promptSkill = await this.resolveSlotSkill(promptOpts.textSkills?.prompt, "prompt", dramaId);
        // 提示词类、连续性类、视频生成类长期规则进提示词撰写；分镜/资产规则不进这里。
        const writerRules = await learnedRulesCompact(["prompt", "continuity", "video"], 1800);
        const writerRuleNote = writerRules ? `【用户长期规则·提示词与视频生成】${writerRules}。` : "";

        const shotById = new Map(shots.map(shot => [String(shot.id), shot]));
        const canvasNodes: Array<Record<string, any>> = Array.isArray(canvas.nodes) ? canvas.nodes : [];
        // 台词真值优先取拆镜逐字对白 shot.dialogues（原文字面，不改写）。
        // 新制作台拆镜只写 shot.dialogues、不写 source.utterances，重拆时还会清空 utterances；
        // 若这里直接走 LLM 按画面重编，会用编造台词覆盖原文逐字对白 → 用户投诉「台词乱念」。
        // 只有 shots 完全没有 dialogues（老剧目/真源无对白）时才让 LLM 派生，且仅内存、不写回制作稿。
        if (!utterances.length) {
            const fromDialogues: Array<Record<string, any>> = [];
            for (const shot of shots) {
                const rows = Array.isArray(shot.dialogues) ? shot.dialogues : [];
                for (const row of rows) {
                    const text = String((row as Record<string, any>)?.text || "").trim();
                    const speaker = String((row as Record<string, any>)?.speaker || "").trim();
                    if (!text || !speaker) continue;
                    fromDialogues.push({
                        id: `UTT:${String(shot.id)}:${fromDialogues.length + 1}`,
                        start: { shotId: String(shot.id) }, speakerName: speaker, speaker, text,
                    });
                }
            }
            if (fromDialogues.length) {
                utterances = fromDialogues;
                this.store.log(dramaId, `台词取自拆镜逐字对白 ${fromDialogues.length} 句（shot.dialogues→utterances，仅内存）`);
            } else {
                utterances = await this.deriveUtterancesForPrompts({ segments, shotById, source, promptOpts, dramaId, jobId });
            }
        }
        let written = 0;
        let skipped = 0;
        const only = options.onlyIndexes?.length ? new Set(options.onlyIndexes) : null;

        for (let index = 0; index < segments.length; index += 1) {
            if (only && !only.has(index)) continue;
            const segment = segments[index];
            const segmentId = String(segment.id || "");
            const target = this.findCanvasSegment(canvasNodes, segmentId);
            if (!target) continue;
            // 画布段已有 H3 六段式 prompt 就跳过，避免每段重复跑 LLM（26 段串行要十几分钟）。
            // 旧制作台遗留模板（第N段视频/【视觉与首帧】/9:16）虽非空，但不是 H3 格式，必须重写，
            // 否则会永久跳过、混进交付。forceRewrite 则忽略一切旧 prompt 全量重写。
            if (!options.forceRewrite && isH3Prompt(String(target.prompt || ""))) {
                skipped += 1;
                // 段已有可出片提示词：记为 succeeded（不重复跑 LLM，与集级 skipped 同口径）。
                this.upsertSegmentJob({ dramaId, episodeId, episodeNumber: Number(episode?.episodeNumber || 0), index, segmentId,
                    kind: "segment_prompt", status: "succeeded", runtimeTaskId: null });
                continue;
            }
            const shotIds: string[] = Array.isArray(segment.shot_ids) ? segment.shot_ids.map(String) : [];
            let cursor = 0;
            const writerShots: SegmentWriterShot[] = [];
            const writerShotIds: string[] = [];
            for (const shotId of shotIds) {
                const shot = shotById.get(shotId);
                if (!shot) continue;
                const durationFrames = Math.max(1, Number(shot.duration_frames || 0));
                const startSec = cursor / fps;
                cursor += durationFrames;
                // 一个镜头可能对应 2–3 句台词：全部收集，按 start.localFrame 排序（缺省时保持数组顺序）。
                // 旧代码用 utterances.find 只取第一句，后续台词全丢 → 用户投诉「台词乱念」。
                const shotUtterances = utterances
                    .map((item, order) => ({ item, order, frame: Number(item?.start?.localFrame) }))
                    .filter(entry => String(entry.item?.start?.shotId || entry.item?.shot_id || "") === shotId)
                    .sort((a, b) => {
                        const af = Number.isFinite(a.frame) ? a.frame : Number.POSITIVE_INFINITY;
                        const bf = Number.isFinite(b.frame) ? b.frame : Number.POSITIVE_INFINITY;
                        if (af < bf) return -1;
                        if (af > bf) return 1;
                        return a.order - b.order;
                    })
                    .map(entry => ({
                        text: String(entry.item?.text || entry.item?.dialogue || ""),
                        speaker: String(entry.item?.speaker || entry.item?.speakerName || ""),
                    }));
                const firstUtterance = shotUtterances[0];
                writerShots.push({
                    startSec,
                    endSec: cursor / fps,
                    // 画面描述为空（影策口径：画面写在 action）时用 action 兜底，写作模型始终能看到这一镜的画面。
                    visual: String(shot.visual || shot.action || "").trim(),
                    ...(shot.camera?.description ? { camera: String(shot.camera.description) } : {}),
                    // 分镜可拍性字段：不传下去的话，写作模型只能看到「画面」一句，
                    // 起幅构图/镜内运动/原文依据全丢——这正是分镜字段白生成的原因。
                    ...(String(shot.action || "").trim() ? { action: String(shot.action).trim() } : {}),
                    ...(String(shot.imagePrompt || "").trim() ? { imagePrompt: String(shot.imagePrompt).trim() } : {}),
                    ...(String(shot.videoPrompt || "").trim() ? { videoPrompt: String(shot.videoPrompt).trim() } : {}),
                    ...(String(shot.sourceQuote || "").trim() ? { sourceQuote: String(shot.sourceQuote).trim() } : {}),
                    ...(shotUtterances.length ? {
                        dialogues: shotUtterances,
                        // 单条字段保留兼容；buildSegmentDraft 优先读 dialogues，不会重复输出。
                        ...(firstUtterance ? { dialogue: firstUtterance.text, speaker: firstUtterance.speaker } : {}),
                    } : {}),
                });
                writerShotIds.push(shotId);
            }
            if (!writerShots.length) continue;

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
                const derivedKeys = new Set(bindings.map((derivedBinding: any) => String(derivedBinding.storageKey || "")).filter(Boolean));
                const keptKeys = new Set(keptBindings.map(binding => String(binding.storageKey || "")).filter(Boolean));
                const extras = keptBindings.filter(binding => String(binding.storageKey || "") && !derivedKeys.has(String(binding.storageKey || "")));
                const extraLegend = extras.map((binding, extraIndex) => ({
                    ordinal: keptBindings.length - extras.length + extraIndex + 1,
                    assetId: String(binding.assetId || binding.id || ""),
                    name: String(binding.label || binding.assetId || `参考图${extraIndex + 1}`),
                    kind: String(binding.role || "image"),
                    role: binding.role as (typeof legend)[number]["role"],
                }));
                bindings = keptBindings as typeof bindings;
                referenceOrder = keptBindings.map(binding => String(binding.id || "")).filter(Boolean);
                legend = [...legend.filter(entry => keptBindings.some(binding => String(binding.storageKey || "") && keptKeys.has(String(binding.storageKey || "")) && String(binding.assetId || "") === String(entry.assetId))), ...extraLegend]
                    .map((entry, entryIndex) => ({ ...entry, ordinal: entryIndex + 1 }));
            }
            const noRefs = bindings.length === 0;
            for (const warning of derived.warnings) {
                this.store.log(dramaId, `${segment.title || index}: ${warning}`, "warn");
            }
            // 出片门禁：资产计划里已有真实归档参考图，但本段一条都没派生到 → 这是数据/映射缺陷，
            // 不是「本段本来就无参考」。旧实现只 WARN 后照常写提示词+出片，问题被掩盖到成片才发现。
            // 这里显式抛错让 prompts 作业失败并暴露，修好后重试即可，不再批量产出无参考的 ref2va 视频。
            const usableAssetImages = (Array.isArray(source.asset_plan) ? source.asset_plan : [])
                .filter((row: Record<string, any>) => {
                    const key = String((director.assets as Record<string, any> | undefined)?.[String(row.id || row.asset_id || "")]?.storageKey
                        || sharedStorage.get(String(row.id || row.asset_id || "")) || "").trim();
                    return key.startsWith("image:");
                }).length;
            if (noRefs && (usableAssetImages > 0 || [...sharedStorage.values()].some(key => key.startsWith("image:")))) {
                throw new Error(`REFERENCE_BINDINGS_EMPTY: 段 ${segment.title || index} 没有派生到任何参考图，但本集已有 ${usableAssetImages} 张归档资产图；请检查镜头 name→资产映射后再出片`);
            }
            writerShots.forEach((writerShot, shotIndex) => {
                const references = referencesByShot[writerShotIds[shotIndex]] || [];
                if (references.length) writerShot.references = references;
            });

            const independent = Boolean(promptOpts.independent);
            const input: SegmentWriterInput = {
                index,
                count: segments.length,
                title: String(segment.title || `第${index + 1}段`),
                totalSec: cursor / fps,
                shots: writerShots,
                ...(index > 0 && !independent ? { previousEnding: String(segments[index - 1]?.ending || "") } : {}),
                style: styleParts.join("，"),
                cameraMotion,
                ...(promptSkill.skillContent || writerRuleNote ? { skillContent: [writerRuleNote, promptSkill.skillContent || ""].filter(Boolean).join("\n") } : {}),
                ...(promptSkill.skillName ? { skillName: promptSkill.skillName } : {}),
                ...(promptSkill.skillPath ? { skillPath: promptSkill.skillPath } : {}),
                // 交付统一走 H3 六段式（subject_definitions/summary/...）：不传 outputFormat 会退回旧
                // 「第N段视频《…》/【视觉与首帧】/9:16」模板，混入非 H3 提示词。
                outputFormat: "h3-six-section",
                firstFrame: index > 0 && !independent,
                independent,
                noReferenceBindings: noRefs,
                // 六段式模板用 <Picture N> token 定义主体；旧式「参考图N」写法会让 H3 prompt 缺 Picture。
                referenceLegend: legend.map((entry) => `<Picture ${entry.ordinal}>：${entry.name}（${entry.kind}）`),
                referenceCount: bindings.length,
            };
            const recovered = options.recoveredTexts?.[index];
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
                const videoModel = String(promptOpts.videoModel || "").trim();
                const maxChars = this.resolveVideoPromptMaxChars?.(videoModel);
                const condense = await this.condensePromptToLimit(cleaned, maxChars, (text, limit) =>
                    isH3Prompt(text)
                        ? this.generateText([H3_CONDENSE_SYSTEM_PROMPT, "", buildH3SixSectionCondensePrompt(text, limit)].join("\n"), {
                            model: promptOpts.videoPromptModel,
                            reasoningEffort: promptOpts.textThinking?.prompt,
                        }, dramaId, jobId).then(cleanWrittenPrompt)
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
                    const aligned = alignPromptPictures(cleaned, bindings.length);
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
            // 覆盖 recoveredTexts 分支的 isH3Prompt 已先行拦截；此处统一兜住精简回包二次变残的情况。
            const finalSixSection = validateH3SixSectionPrompt(cleaned);
            if (!finalSixSection.ok) throw new Error(`${finalSixSection.error}; 段 ${index + 1} 成稿不完整，拒绝写回画布`);

            // taskMode 固定 ref2va：这是剧目的出片模式，与单段是否恰好派生到参考图无关。
            // 旧逻辑 noRefs 时降级 t2v，会让「场景图还没绑上」的段悄悄走纯文生视频，
            // 参考图彻底不进片。参考图缺失应当暴露出来补绑，而不是用 t2v 掩盖。
            const taskMode = canonicalH3TaskMode("ref2va");
            const incomingBoundary = incomingBoundaryByTo.get(segmentId);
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
                // 尾帧/续接开关从源稿 boundary 落到画布段：h3-run 只读画布段字段，
                // 编译砍掉后这是让制作台真正走尾帧参考的唯一写入点。
                tailFrameContinuation: incomingBoundary?.tailFrame === true,
                motionContextEnabled: incomingBoundary?.motionContext === true,
                videoContinuation: incomingBoundary?.videoContinuation === true,
            };
            // expectedRevision 即时重读：并行/外部编辑后仍用当前 revision 做 CAS。
            const project = await this.getCanvasProject(canvas.id);
            await this.request("POST", `/canvas/projects/${encodeURIComponent(canvas.id)}/ops`, {
                operationId: randomUUID(),
                expectedRevision: Number(project?.revision || 0),
                operations: [{
                    type: "update_h3_segment",
                    nodeId: target.nodeId,
                    segmentId: target.segmentId,
                    patch,
                    // 清掉旧勾选态，避免 legacy refItems 与新派生的 referenceBindings 双源打架。
                    patchDelete: ["refItems"],
                }],
            });
            written += 1;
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
    async rewritePrompts(episodeId: string, onlyIndexes?: number[]): Promise<{ segments: number; written: number; skipped: number }> {
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const dramaId = String(episodeRes?.episode?.dramaId || "");
        if (!dramaId) throw new Error("EPISODE_DRAMA_MISSING: 分集缺少所属剧目 ID，无法强制重写提示词");
        // 影策 RequestDramaSegmentPrompts → requestDramaWork：段提示词撰写是产出类动作，
        // 暂停时先过模型/预算门禁恢复流水线，不再用内存豁免制造「界面暂停、后台出片」的分裂态。
        this.requestDramaWork(dramaId);
        // 手动「重写提示词」路由没有作业行，故不传 jobId；job.task_id 保持 null，不伪造作业归属。
        const result = await this.runPrompts(episodeId, dramaId, { forceRewrite: true, ...(onlyIndexes?.length ? { onlyIndexes } : {}) });
        return {
            segments: Number(result.segments || 0),
            written: Number(result.written || 0),
            skipped: Number(result.skipped || 0),
        };
    }

    /**
     * 按章编辑原文 →「确定(保存并重新改编)」的服务端入口（对齐影策 rescript）：
     * drama_routes → drama_actions CancelQueuedDramaJobs + ApplyDramaScript(stage:script) + requestDramaWork。
     * 本地做法：反查 dramaId → 重置本集全部阶段作业为 queued（清 task/attempt/error，透传 instruction）
     * → 清掉这些作业的退避计时 → 确保流水线 running → 幂等补齐作业 → wake 立即重跑。
     * script 作业会走 runScript：script-proposal → 写 synopsis/fullPlot → 清旧镜+整批重拆 → syncCanvasDirect。
     * instruction/model 透传进 script job payload，runScript 真消费，不经前端假修复。
     */
    async rescript(episodeId: string, opts?: { instruction?: string; model?: string; options?: DramaPipelineRuntimeOptions }): Promise<{ dramaId: string; episodeId: string; resetJobs: number; status: string }> {
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const dramaId = String(episodeRes?.episode?.dramaId || "");
        if (!dramaId) throw new Error("EPISODE_DRAMA_MISSING: 分集缺少所属剧目 ID，无法重新改编");
        // 重新改编携带的是「本集」制作设置：放进 script 作业 payload，绝不覆盖剧目 runOptions（五集会串集）。
        // runScript 用 payload.options 覆盖全局默认，其它集保持自己的拆镜规则。
        const scriptPatch: Record<string, unknown> = {};
        if (opts?.options) scriptPatch.options = opts.options;
        // 与 start/resume 同一道门禁：改编只需要文本模型，缺它在入口拒绝，
        // 不让 script 作业入队后反复 PIPELINE_TEXT_MODEL_MISSING 耗光尝试次数。
        this.assertModelsReady(dramaId, ["script"]);
        // 影策 requestDramaWork：显式产出动作在预算耗尽时拒绝并保留暂停，不能只清哨兵假装 running。
        if (this.budgetHeld(dramaId)) throw new Error("已达到预算上限（含画布精修花费），请先调整预算后再重新改编");
        if (String(opts?.instruction || "").trim()) scriptPatch.instruction = String(opts!.instruction).trim().slice(0, 2000);
        if (String(opts?.model || "").trim()) scriptPatch.model = String(opts!.model).trim();
        // P4：先删除旧段级作业（段数/段 ID 会随新剧本变化），再重置集级作业；新段级作业由 prompts/video 扇出时重建。
        const removedSegmentJobs = this.store.deleteSegmentJobsForEpisode(dramaId, episodeId);
        // 幂等：同一集重复改编只是再次把同一批 dedupe job 重置为 queued，不会堆重复作业。
        const resetJobs = this.store.resetJobsForEpisode(dramaId, episodeId, scriptPatch);
        // 重置后旧作业的退避计时不得继续挡住重跑。
        for (const job of this.store.listJobs(dramaId)) {
            if (job.episode_id === episodeId) this.retryAt.delete(job.id);
        }
        // 影策 requestDramaWork：显式改编从 paused/completed 恢复；用 setStatus 清掉 pause_reason，
        // 不能像 upsert 那样保留旧原因，否则 status=running 但横幅/诊断仍显示暂停原因。
        this.paused.delete(dramaId);
        this.pauseReports.delete(dramaId);
        // 没有流水线行时先建行再清原因：setStatus 只 UPDATE，不能凭空造 running 记录。
        if (!this.store.get(dramaId)) this.store.upsert({ dramaId, status: "running" });
        this.store.setStatus(dramaId, "running", null);
        // 只补本集缺失的阶段作业：plan() 默认会遍历全剧，单集改编不能让其它集一起入队。
        await this.plan(dramaId, undefined, episodeId);
        this.store.log(dramaId, `按章改编重拆镜：已重置本集 ${resetJobs} 个阶段作业并重新入队（script→assets→prompts→video→render）${removedSegmentJobs ? `，清理 ${removedSegmentJobs} 条旧段级作业` : ""}`, "info", episodeId);
        this.wake(dramaId);
        return { dramaId, episodeId, resetJobs, status: "running" };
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
        const segmentById = new Map<string, Record<string, any>>();
        for (const node of rowsOf((project as Record<string, any>)?.nodes)) {
            for (const segment of rowsOf((node.metadata as Record<string, any>)?.segments)) {
                const id = String(segment.id || "");
                if (id) segmentById.set(id, segment);
            }
        }
        const operations: Array<Record<string, unknown>> = [];
        let kept = 0;
        for (const target of targets) {
            for (const segmentId of target.segmentIds) {
                if (options.onlyWhenEmpty && keepsPinnedVideoModel(String(segmentById.get(segmentId)?.selectedVideoModel || ""), wanted)) { kept += 1; continue; }
                const patch = h3VideoModelPatch(wanted, referenceLimit, (target as any).segment?.h3ParameterOverrides);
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
        for (const node of h3Nodes) {
            const segments = Array.isArray(node?.metadata?.segments) ? node.metadata.segments as Array<Record<string, any>> : [];
            for (const segment of segments) {
                const id = String(segment?.id || "");
                if (!id) continue;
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
        const episodeNumber = Number(payload.episodeNumber || 0);
        // 段级 video 需要画布段 id（= h3-run 的 segmentId），通过 productionClipProjection.targetId 桥接。
        let canvasSegById = new Map<string, string>();
        if (kind === "segment_video") {
            const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
            const canvasId = String(episodeRes?.canvas?.id || "");
            if (canvasId) {
                const project = await this.getCanvasProject(canvasId);
                for (const node of rowsOf((project as Record<string, any>)?.nodes)) {
                    for (const seg of rowsOf((node.metadata as Record<string, any>)?.segments)) {
                        const targetId = String((seg.productionClipProjection as Record<string, any> | undefined)?.targetId || "");
                        if (targetId && seg.id) canvasSegById.set(targetId, String(seg.id));
                    }
                }
            }
        }
        let created = 0, skipped = 0, revived = 0;
        segments.forEach((segment, index) => {
            const productionSegId = String(segment.id || "");
            const key = this.segmentJobKey(dramaId, episodeId, kind, index);
            const existing = this.store.job(key);
            if (existing) {
                // 已失败/取消的段作业不能永久挡住扇出：否则这一段永远拿不到提示词与参考图，
                // 集级 prompts 早已 succeeded，前端就停在「待撰写提示词 + 只有一张图」。
                // 只有「重写提示词/重跑视频」这种显式动作走到这里才复活它们，正常轮询不会。
                if (["failed", "canceled"].includes(String(existing.status))) {
                    // 同 generateSegments 复活语义：key 已按当前 index 构建，payload 仍是旧段映射时
                    // requeue 会被孤儿对账立刻作废；先写回当前 segmentId/segmentIndex（视频再带画布段），
                    // 只改映射字段，不动状态判定。找不到画布段时视频行不复活（与新建路径同闸），避免带空 id 复活。
                    let canvasSegId = "";
                    if (kind === "segment_video") {
                        canvasSegId = canvasSegById.get(productionSegId) || "";
                        if (!canvasSegId) {
                            this.store.log(dramaId, `段 ${index + 1} 找不到画布段（productionClipProjection.targetId 缺失），未复活段视频作业`, "warn", episodeId);
                            skipped += 1;
                            return;
                        }
                    }
                    const patch: Record<string, unknown> = { segmentId: productionSegId, segmentIndex: index, episodeNumber };
                    // 自动扇出非手动重拍：复活时清掉 manualForceRegenerate（setJobRecovery 按字段合并，
                    // 必须显式写 false），否则上一轮手动标记残留会绕过复用保护、自动重试重复烧算力。
                    if (kind === "segment_video") patch.manualForceRegenerate = false;
                    if (canvasSegId) patch.canvasSegmentId = canvasSegId;
                    this.store.setJobRecovery(key, patch);
                    this.store.requeueForRetry(key);
                    revived += 1;
                    return;
                }
                skipped += 1;
                return;
            }
            const canvasSegId = kind === "segment_video" ? (canvasSegById.get(productionSegId) || "") : "";
            if (kind === "segment_video" && !canvasSegId) {
                this.store.log(dramaId, `段 ${index + 1} 找不到画布段（productionClipProjection.targetId 缺失），未建立段视频作业`, "warn", episodeId);
                return;
            }
            this.store.enqueue({
                id: key, dramaId, episodeId, kind, stage: kind, priority: 0, dedupeKey: key,
                label: `第${episodeNumber || "?"}集 · 段 ${index + 1} · ${kind === "segment_prompt" ? "视频提示词" : "视频"}`,
                payload: { episodeId, episodeNumber, segmentIndex: index, segmentId: productionSegId, canvasSegmentId: canvasSegId },
            });
            created += 1;
        });
        this.store.log(dramaId, `扇出 ${kind}: ${segments.length} 段，新建 ${created}、复活失败 ${revived}、已存在 ${skipped}`, "info", episodeId);
        return { segments: segments.length, created, revived, skipped };
    }

    /**
     * P4 段级提示词作业：只重写 payload.segmentIndex 指定的一段。
     * 复用 runPrompts(onlyIndexes) 的完整链路（画面/引用/尾帧/画布写回），
     * 但每次领取只处理一段，日志/taskId/失败都归属本段作业。
     */
    private async runSegmentPrompt(episodeId: string, dramaId: string, job: JobRow): Promise<Record<string, unknown>> {
        const payload = this.store.jobPayload(job);
        const index = Number(payload.segmentIndex ?? -1);
        if (!Number.isInteger(index) || index < 0) throw new Error("SEGMENT_PROMPT_NO_INDEX: 段级提示词作业缺少 segmentIndex");
        const result = await this.runPrompts(episodeId, dramaId, { forceRewrite: true, onlyIndexes: [index] }, job.id);
        this.upsertSegmentJob({ dramaId, episodeId, episodeNumber: Number(payload.episodeNumber || 0), index,
            segmentId: String(payload.segmentId || ""), kind: "segment_prompt", status: "succeeded", runtimeTaskId: null });
        return result;
    }

    /**
     * P4 段级视频作业：只提交 payload.segmentId 指定的一段到 h3-run（runFromCurrent 缺省=false → 单段）。
     * 连续性由「同段先出片、后段依赖前段」保证；这里不做节点级批量，避免一段失败拖累整节点。
     */
    private async runSegmentVideo(episodeId: string, job: JobRow): Promise<Record<string, unknown>> {
        const payload = this.store.jobPayload(job);
        const segmentId = String(payload.segmentId || "");
        let canvasSegmentId = String(payload.canvasSegmentId || "");
        if (!segmentId || !canvasSegmentId) throw new Error("SEGMENT_VIDEO_NO_ID: 段级视频作业缺少 segmentId/canvasSegmentId");
        const dramaId = String(job.drama_id || "");
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const canvas = (episodeRes?.canvas || null) as Record<string, any> | null;
        if (!canvas?.id) throw new Error("EPISODE_CANVAS_MISSING");
        // 用 targetId 桥接反查 H3 节点：canvasSegmentId 是画布段 id，段可能在任一 H3 节点。
        const h3Node = (canvas.nodes || []).find((n: Record<string, any>) =>
            Array.isArray(n?.metadata?.segments) && n.metadata.segments.some((s: Record<string, any>) => String(s.id || "") === canvasSegmentId));
        if (!h3Node) throw new Error(`SEGMENT_VIDEO_NOT_FOUND: 画布找不到段 ${canvasSegmentId} 所属 H3 节点`);
        // 失败作业重试 ≠ 这段视频失败：段已有真实成片且输入未变时只复用，
        // 不再 forceRegenerate 把已经成功的段重新提交一次。
        // 例外：手动「重新生成」带 payload.manualForceRegenerate → 跳过复用直接硬重拍
        // （本函数 h3-run 本就是 skipCompleted:false + forceRegenerate:true）。
        // 标记消费时点 = 成功收口（task 成功后、回写前清 false）：成功清掉防后续自动复活
        // 误当手动强制；失败保留意图，自动重试仍按用户意图重拍（不回头复用旧成片）。
        const manualForceRegenerate = payload.manualForceRegenerate === true;
        let canvasSegment = (h3Node.metadata.segments as Array<Record<string, unknown>>)
            .find((s) => String(s.id || "") === canvasSegmentId);
        // 旧作业行 payload.canvasSegmentId 可能已过期（段重拆/重排后同 index 行指向相邻段）：
        // 制作段 id 与画布段 productionClipProjection.targetId 不一致时按 targetId 精确重查，
        // 查不到就失败，禁止拿旧画布段去生成另一段（禁止错位一格生成）。
        const projectionTargetId = String(((canvasSegment as Record<string, any> | undefined)?.productionClipProjection as Record<string, any> | undefined)?.targetId || "");
        if (canvasSegment && projectionTargetId && projectionTargetId !== segmentId) {
            let corrected: Record<string, unknown> | null = null;
            let correctedNodeId = "";
            for (const node of rowsOf((canvas as Record<string, any>).nodes)) {
                const found = rowsOf((node.metadata as Record<string, any>)?.segments)
                    .find((s: Record<string, any>) => String(((s.productionClipProjection as Record<string, any> | undefined)?.targetId || "")) === segmentId);
                if (found) { corrected = found as Record<string, unknown>; correctedNodeId = String(node.id || ""); break; }
            }
            if (!corrected) throw new Error(`SEGMENT_VIDEO_TARGET_MISMATCH: 作业指向画布段 ${canvasSegmentId}（制作段 ${projectionTargetId}），与本次制作段 ${segmentId} 不一致且找不到正确画布段`);
            this.store.log(dramaId, `段级视频作业 ${job.id} 画布段过期（${canvasSegmentId}→${String(corrected.id || "")}），已按制作段 ${segmentId} 的 targetId 纠正`, "warn", episodeId, job.id);
            h3Node.id = correctedNodeId;
            canvasSegment = corrected;
            canvasSegmentId = String(corrected.id || "");
        }
        if (!manualForceRegenerate && canReuseSegmentVideo(canvasSegment)) {
            const storageKey = String(canvasSegment?.resultStorageKey || canvasSegment?.result || "");
            this.store.log(dramaId, `段级视频作业 ${job.id} 复用已成功段 ${canvasSegmentId} 的现有成片，不重复提交`, "info", episodeId, job.id);
            this.upsertSegmentJob({ dramaId, episodeId, episodeNumber: Number(payload.episodeNumber || 0),
                index: Number(payload.segmentIndex || 0), segmentId, kind: "segment_video", status: "succeeded", runtimeTaskId: null });
            return { segmentId, nodeId: String(h3Node.id), reused: true, storageKey };
        }

        // 出片前预检：提示词为空 / 有无法解析的参考绑定时退回 queued 等上游，不空跑一次付费生成。
        const issue = segmentVideoPreflight(canvasSegment);
        if (issue) throw Object.assign(new Error(`${issue.code}: ${issue.message}`), { code: issue.code });
        const videoOpts = this.optionsOf(dramaId);
        const params: Record<string, unknown> = {};
        const model = String(videoOpts.videoModel || "").trim();
        // 模型走 Clip 保存值（与画布同一数据源），不再作为请求覆盖参数下发。
        if (model) {
            const applied = await this.applyVideoModelToSegments(String(canvas.id),
                [{ nodeId: String(h3Node.id), segmentIds: [canvasSegmentId] }],
                model, videoOpts.referenceLimit || undefined, { onlyWhenEmpty: true });
            // 段上已有手选模型（如「爱屋导演台·转标准H3流」）时 applied=0：h3-run 会读该段自己的模型。
            if (!applied) this.store.log(dramaId, `段 ${canvasSegmentId} 已有手选视频模型，保留段级选择（剧目默认 ${model}）`);
        } else if (videoOpts.referenceLimit && videoOpts.referenceLimit > 0) {
            params.referenceLimit = videoOpts.referenceLimit;
        }
        await this.assertNotPaused(dramaId);
        const started = await this.request("POST", "/canvas/generation", {
            mode: "video", operation: "h3-run", projectId: canvas.id, nodeId: String(h3Node.id),
            segmentId: canvasSegmentId, skipCompleted: false, forceRegenerate: true,
            ...(Object.keys(params).length ? { params } : {}),
        });
        const taskId = String(started?.taskId || "");
        if (!taskId) throw new Error(`H3_RUN_NO_TASK: 段 ${segmentId}`);
        this.store.markRunning(job.id, taskId);
        this.upsertSegmentJob({ dramaId, episodeId, episodeNumber: Number(payload.episodeNumber || 0),
            index: Number(payload.segmentIndex || 0), segmentId, kind: "segment_video", status: "running", runtimeTaskId: taskId });
        await this.assertNotPaused(dramaId, taskId);
        const task = await this.waitTask(taskId, false, dramaId);
        // 成功收口清手动强制标记（见上方注释）：失败抛错在此之前已退出，标记保留给自动重试。
        if (manualForceRegenerate) this.store.setJobRecovery(job.id, { manualForceRegenerate: false });
        if (dramaId) this.chargeGeneration(dramaId, "video", task);
        // 时长校准（影策按实测回写）：只认 provider/媒体归档给出的真实毫秒值，不用请求秒数猜。
        const rawMs = task?.result?.media?.durationMs ?? task?.result?.durationMs ?? task?.result?.media?.duration_ms;
        const measuredMs = Number(rawMs);
        const durationMs = Number.isFinite(measuredMs) && measuredMs > 0 ? Math.round(measuredMs) : null;
        const requestedMs = Number(canvasSegment?.duration || 0) * 1000;
        if (durationMs && requestedMs > 0 && Math.abs(durationMs - requestedMs) > 1000) {
            this.store.log(dramaId, `段 ${segmentId} 实测时长 ${durationMs}ms 与请求 ${requestedMs}ms 不一致，成片拼接以实测为准`, "warn", episodeId, job.id);
        }
        await this.recordTakeVersion(episodeId, segmentId, "video",
            String(task?.result?.media?.storageKey || task?.result?.storageKey || ""), taskId, durationMs);
        this.upsertSegmentJob({ dramaId, episodeId, episodeNumber: Number(payload.episodeNumber || 0),
            index: Number(payload.segmentIndex || 0), segmentId, kind: "segment_video", status: "succeeded", runtimeTaskId: taskId });
        return { segmentId, nodeId: String(h3Node.id), taskId, status: task?.status, durationMs };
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
                selectedVideoModel, videoOpts.referenceLimit || undefined, { onlyWhenEmpty: true });
            // 全部段都已手选过模型时 applied=0 是正常情况：h3-run 会用各段自己的模型，
            // 不能因此判成「模型未写入」把整集视频挡死。
            if (!applied) this.store.log(String(job.drama_id || ""), `本集各段已有手选视频模型，保留段级选择（剧目默认 ${selectedVideoModel}）`);
            else this.store.log(String(job.drama_id || ""), `视频模型「${selectedVideoModel}」已补写到 ${applied} 段 Clip（已有手选模型的段不动）`);
        } else if (videoOpts.referenceLimit && videoOpts.referenceLimit > 0) {
            videoParams.referenceLimit = videoOpts.referenceLimit;
        }
        // 剧目级画幅是单一来源（对齐影策 production.Settings.AspectRatio）：无论有没有分辨率档位，
        // 都先把剧目画幅写进每个 H3 段的保存值，段级 aspectRatio 只能是它的派生值。
        // 档位存在时再联动 megapixels，得到真实出片尺寸。
        // 取值优先级：本次运行透传 > 制作稿 settings.videoAspectRatio（持久真值）。
        const resolutionTier = String(videoOpts.videoResolution || "").trim();
        const dramaAspect = String(videoOpts.videoAspectRatio || "").trim()
            || String(((await this.getProduction(episodeId)).production as any)?.draft?.settings?.videoAspectRatio || "").trim();
        let resolutionApplied: { segments: number; size: string; resolution: string; megapixels: number; aspectRatio: string } | null = null;
        if (resolutionTier || dramaAspect) {
            resolutionApplied = await this.applyVideoResolution(String(canvas.id), h3Nodes, resolutionTier, dramaAspect);
            if (resolutionApplied) {
                if (resolutionApplied.size) videoParams.size = resolutionApplied.size;
                if (resolutionApplied.resolution) videoParams.resolution = resolutionApplied.resolution;
                // 引擎「H3 展开流」暴露的是 width/height 直连像素字段，不认 aspectRatio/megapixels
                // （dry_run 实测 params_ignored=['aspectRatio','megapixels']）。画幅只有换算成宽高才真正生效。
                const dims = dramaVideoPixels(resolutionApplied.aspectRatio, resolutionApplied.megapixels);
                if (dims) {
                    videoParams.width = dims.width;
                    videoParams.height = dims.height;
                }
                this.store.log(String(job.drama_id || ""),
                    `剧目级画幅下发 ${resolutionApplied.aspectRatio}${resolutionTier ? `/${resolutionTier} megapixels=${resolutionApplied.megapixels}` : "（未设档位，像素量沿用各段）"}${dims ? ` → width=${dims.width} height=${dims.height}` : ""}，写入 ${resolutionApplied.segments} 段（真实出片参数）`);
            } else {
                this.store.log(String(job.drama_id || ""), `剧目级画幅/档位 ${dramaAspect || "-"}/${resolutionTier || "-"} 无法解析，已回退模型默认`, "warn");
            }
        } else {
            this.store.log(String(job.drama_id || ""), "剧目未设置交付画幅（settings.videoAspectRatio），各段沿用各自保存值，可能出现比例不一致", "warn");
        }
        const results: Array<Record<string, unknown>> = [];
        const dramaId = String(job.drama_id || "");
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

    /** take 版本库写入（失败只记日志，不阻断生成）；taskId 相同不新增版本。 */
    private async recordTakeVersion(episodeId: string, ownerId: string, kind: "video" | "final" | "cast", storageKey: string, taskId?: string, durationMs?: number | null): Promise<void> {
        try {
            await this.request("POST", "/drama/pipeline/takes/record", { episodeId, ownerId, kind, storageKey, taskId, durationMs });
        } catch (error) {
            this.store.log(episodeId, `take 版本记录失败（不阻断）：${errText(error)}`, "warn", episodeId);
        }
    }

    /** render 段：收集各段视频 storageKey → video-concat → finalResource 写回制作稿。 */
    private async runRender(episodeId: string, job: JobRow): Promise<Record<string, unknown>> {
        const episodeRes = await this.request("GET", `/drama/episodes/${encodeURIComponent(episodeId)}`);
        const canvas = (episodeRes?.canvas || null) as Record<string, any> | null;
        const canvasNodes: Array<Record<string, any>> = Array.isArray(canvas?.nodes) ? canvas!.nodes : [];
        // 剪辑与合成类规则没有可自动执行的 ffmpeg 参数：记入本段流水线事件，供合成与验收时核对。
        const renderRules = await learnedRulesCompact(["render"], 1200);
        if (renderRules) this.store.log(String(job.drama_id || ""), `剪辑与合成长期规则：${renderRules}`, "info");
        // 每段只取当前有效产物（复用 final-composer 的同一口径）；results[] 是审计历史，
        // 把全部历史 storageKey 送进 concat 会让重试过的段在成片里重复出现。
        const unique = collectFinalVideos(canvas);
        // 声明时长与 unique 一一对应：合成时按段裁齐，避免实际出片时长逐段累加把分镜时间码顶偏。
        const declaredDurations = collectFinalClips(canvas).map((clip) => clip.duration);
        const recoveredKey = String(this.store.jobPayload(job).renderRecoveryStorageKey || "");
        if (!unique.length && !recoveredKey) {
            throw new Error("RENDER_NO_VIDEO: 画布还没有可用的分镜视频 storageKey");
        }

        // 只挡「未出片」：段已过期(inputOutdated)仍可合成——成片过期由时间对账判定，
        // 手动合成正是更新它的手段，不能因过期反而挡住合成（与前端 composeReady 同口径）。
        // 锁定的段显式跳过。已合成过的恢复点允许直接重放写回，不再要求产物仍在画布上。
        const productionForRender = (await this.getProduction(episodeId)).production as any;
        const groups = Array.isArray(productionForRender?.published?.clipGroups) ? productionForRender.published.clipGroups
            : Array.isArray(productionForRender?.draft?.clipGroups) ? productionForRender.draft.clipGroups : [];
        const sources = Array.isArray(productionForRender?.published?.director?.source?.segments) ? productionForRender.published.director.source.segments
            : Array.isArray(productionForRender?.draft?.director?.source?.segments) ? productionForRender.draft.director.source.segments : [];
        const readiness = renderReadiness(canvas, groups as Array<Record<string, unknown>>, sources as Array<Record<string, unknown>>);
        if (readiness.missing && !recoveredKey) {
            throw Object.assign(new Error(`RENDER_SEGMENTS_NOT_READY: 本集 ${readiness.total} 段中 ${readiness.missing} 段未出片，暂不合成`), { code: "RENDER_SEGMENTS_NOT_READY" });
        }
        let storageKey = recoveredKey;
        let taskId = String(this.store.jobPayload(job).renderRecoveryTaskId || "");
        const dramaId = String(job.drama_id || "");
        if (!storageKey) {
            await this.assertNotPaused(dramaId);
            const started = await this.request("POST", "/agent/video-concat/tasks", {
                videos: unique,
                ...(declaredDurations.length === unique.length ? { durations: declaredDurations } : {}),
                layout: "sequence",
                longEdge: "auto",
            });
            taskId = String(started?.task?.id || started?.taskId || "");
            if (!taskId) throw new Error("VIDEO_CONCAT_NO_TASK");
            this.store.markRunning(job.id, taskId);
            await this.assertNotPaused(dramaId, taskId, true);
            const task = await this.waitTask(taskId, true, dramaId);
            storageKey = String(task?.result?.media?.storageKey || task?.result?.storageKey || task?.result?.media?.url || "");
            if (!storageKey) throw new Error("VIDEO_CONCAT_NO_RESULT: 合成任务没有产出 storageKey");
            // 合成成功即落恢复点；后续写回若失败，重放时跳过合成直接写回。
            this.store.setJobRecovery(job.id, { renderRecoveryStorageKey: storageKey, renderRecoveryTaskId: taskId });
        } else {
            this.store.log(String(job.drama_id || ""), `render 复用已合成成片 storageKey=${storageKey}（task=${taskId}），跳过二次合成`, "info", episodeId, job.id);
        }

        const production = productionForRender;
        // 字幕轨来自制作稿既有台词的帧窗投影（与剪映导出同源，不是语音识别）；
        // 自动成片只落 SRT 文件/字段，不烧录进 mp4（影策自动时间线同样只有视频轨）。
        const sourceForSubtitles = productionForRender?.draft?.director?.source || productionForRender?.published?.director?.source || {};
        const subtitleSrt = productionSubtitleTracks(sourceForSubtitles).map(track => String(track.srt || "")).filter(Boolean).join("\n");
        const finalAt = new Date().toISOString();
        await this.productionOps(episodeId, production.revision, [{
            type: "set_director_workflow",
            patch: { finalResource: { storageKey, at: finalAt, stale: false, subtitleSrt } },
        }]);
        await this.writeFinalColumns(episodeId, { storageKey, stale: false, subtitleSrt });
        await this.recordTakeVersion(episodeId, `final:${episodeId}`, "final", storageKey, taskId);
        // 收尾对账：compile/apply 会从空的 pictureBindings 重建 assets 把参考图清掉；
        // 全部阶段跑完后从画布实体节点把图重新贴回 draft.assets（此时不再有 compile）。
        let restoredAssets = 0;
        try {
            const restored = await this.request("POST", "/drama/pipeline/assets/restore", { episodeId });
            restoredAssets = Number(restored?.restored || 0);
        } catch (error) {
            this.store.log(job.drama_id, `资产参考图收尾对账失败（不阻断）：${errText(error)}`, "warn");
        }
        return { taskId, storageKey, videos: unique.length, restoredAssets };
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
    private async syncCanvasDirect(episodeId: string): Promise<void> {
        const base = `/drama/episodes/${encodeURIComponent(episodeId)}/production`;
        // 批量建集只写 canvas_id=null，画布是懒创建的；改编拆镜是第一条真正触碰画布的阶段。
        await this.request("POST", `/drama/episodes/${encodeURIComponent(episodeId)}/canvas/ensure`, { operationId: `pipeline-canvas-${episodeId}` });
        // 新版制作台不走编译门禁：重拆后段只有结构、提示词/参考图留给 prompts 阶段直接写 H3，
        // 不要求每段有 ready 的编译产物。旧的 compile/apply 会在段提示词尚未生成时以
        // COMPILE_BLOCKED(NOT_ACCEPTED / Picture 引用非媒体) 拦死整条改编链；发布源稿即可。
        let production = (await this.getProduction(episodeId)).production as any;
        await this.request("POST", `${base}/publish`, {
            operationId: randomUUID(), expectedRevision: Number(production?.revision || 0), stage: "director",
        });
        production = (await this.getProduction(episodeId)).production as any;
        const readiness = await this.request("GET", `${base}/readiness`);
        const targets = rowsOf(readiness?.targets)
            .filter(target => String(target?.kind || "") === "segment" && String(target?.status || "") !== "blocked")
            .map(target => String(target?.id || "")).filter(Boolean);
        if (targets.length) {
            await this.request("POST", `${base}/prepare-targets`, {
                expectedRevision: Number(production?.revision || 0), targets, operationId: `pipeline-prepare-${randomUUID()}`,
            });
        }
        // allowEmptySegment：重拆后段只有结构、prompt 留给 prompts 阶段，允许投影空段建 H3 节点。
        await this.request("POST", `${base}/sync-clips`, { allowBlocked: true, allowEmptySegment: true });
    }

    /**
     * 文本生成子任务。jobId 是所属流水线作业：拿到 taskId 后立刻写回 job.task_id，
     * 让队列详情能按本作业关联日志/结果（不再拿整集统计冒充）。
     * 注意：一个阶段作业可能派生多个文本任务（逐段 writer/精简），task_id 只有一列且
     * markRunning 是覆盖写 → runtimeTaskId 语义是「最近一次子任务」，追不到全部子任务。
     * markRunning 自身带 status='running' 条件，暂停/重排后的迟到写不会复活作业。
     */
    private async generateText(prompt: string, overrides?: { model?: string; reasoningEffort?: string }, dramaId?: string, jobId?: string): Promise<string> {
        // 导演引擎模型第一优先；resolveTextModel 也接受步骤模型作回退（导演引擎没配时用它）。
        const model = this.resolveTextModel?.(String(overrides?.model || "").trim()) || String(overrides?.model || "").trim();
        if (!model) throw new Error("PIPELINE_TEXT_MODEL_MISSING: 请在设置里选择文本模型");
        const effort = String(overrides?.reasoningEffort || "").trim();
        // 不传 task 级幂等键：曾按 (jobId,model,prompt) 派生 idempotencyKey，结果人工重试
        // 命中同一 key、generation-service 复用旧的 failed task，作业永远熔断在 attempt 上限。
        // 断连恢复改由会话消息（recoverOutput）承担，不依赖 task id 复用。
        const started = await this.request("POST", "/canvas/generation", {
            mode: "text",
            model,
            prompt,
            count: 1,
            ...(effort && effort !== "auto" ? { params: { reasoningEffort: effort } } : {}),
        });
        const taskId = String(started?.taskId || "");
        if (!taskId) throw new Error("TEXT_GENERATION_NO_TASK");
        if (jobId) this.store.markRunning(jobId, taskId);
        await this.assertNotPaused(dramaId || "", taskId);
        // 等待外部模型任务期间让出 text 池槽位：槽位按「请求」而非「长作业」占用，
        // 多个集的分场/拆镜可以同时等各自的 LLM，而不互相堵在作业池里。
        const task = await this.yieldTextPoolWhile(dramaId || "", () => this.waitTask(taskId, false, dramaId));
        if (dramaId) this.chargeGeneration(dramaId, "text", task);
        const text = (Array.isArray(task?.result?.texts) ? task.result.texts : [])
            .map((item: any) => String(item?.content || "")).join("\n").trim();
        if (!text) throw new Error("TEXT_GENERATION_EMPTY");
        return text;
    }

    /**
     * 等待外部 LLM 任务期间临时让出 text 池槽位，结束后重新排队取回。
     * 只有确实持有槽位（跑在作业里）时才让出，独立调用不等；重新取回前遵守本剧目并发上限。
     */
    private async yieldTextPoolWhile<T>(dramaId: string, during: () => Promise<T>): Promise<T> {
        if (this.poolRunning.text <= 0) return during();
        this.poolRunning.text -= 1;
        try {
            return await during();
        } finally {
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
        const names = knownCharacterNames(source, Array.from(shotById.values()));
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
            }, dramaId, jobId);
            const derived = parseDerivedUtterances(raw, shotRefs, names, source);
            this.store.log(dramaId, `运行期补对白：${derived.length}/${shotRefs.length} 个镜头（仅内存，不写回制作稿）`);
            return derived;
        } catch (error) {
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
            current = next;
            count += 1;
            check = checkPromptLength(current, maxChars);
        }
        return { text: current, count, check };
    }

    /** 轮询画布/agent 任务；agent=true 走 /agent/runtime/tasks/:id，否则走 /tasks/:id。 */
    private async waitTask(taskId: string, agent: boolean, dramaId?: string): Promise<Record<string, any>> {
        const path = agent ? `/agent/runtime/tasks/${encodeURIComponent(taskId)}` : `/tasks/${encodeURIComponent(taskId)}`;
        const deadline = Date.now() + TASK_TIMEOUT_MS;
        while (Date.now() < deadline) {
            // 暂停不再中断已派发作业的等待（影策：暂停后任务照常完成并回写）。
            const res = await this.request("GET", path);
            const task = (res?.task || {}) as Record<string, any>;
            const status = String(task?.status || "");
            if (["succeeded", "success", "completed", "done"].includes(status)) return task;
            if (["failed", "error", "canceled", "cancelled", "interrupted"].includes(status)) {
                throw new Error(`TASK_${status.toUpperCase()}: ${task?.error || status}`);
            }
            await this.sleep(TASK_POLL_MS);
        }
        throw new Error("TASK_TIMEOUT");
    }

    // ── 闸门操作 / 状态 ─────────────────────────────────────────────────

    /**
     * 把持久化的 episode reviewApproval（director.workflow.reviewApproval）双向对账成审批闸门：
     * - approvedAt / approved=true → 放行（兼容老数据与直接改稿，不被本地作业进度反卡）；
     * - approved=false / revokedAt → 撤销放行（含样片全局哨兵）；
     * - reviewApproval 对象缺失 → 不动（API 直接 approve 的老数据没有该字段，缺字段不等于撤销）。
     */
    private async reconcileReviewApprovals(dramaId: string): Promise<void> {
        const now = Date.now();
        const last = this.reviewReconcileAt.get(dramaId) || 0;
        if (now - last < REVIEW_RECONCILE_COOLDOWN_MS) return;

        try {
            const listing = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}/episodes`);
            const episodes: Array<Record<string, any>> = Array.isArray(listing?.episodes) ? listing.episodes : [];
            let synced = 0;
            let revoked = 0;
            for (const ep of episodes) {
                const episodeId = String(ep?.id || "");
                if (!episodeId) continue;
                try {
                    const prod = await this.getProduction(episodeId);
                    const approval = prod?.production?.draft?.director?.workflow?.reviewApproval as
                        | { approvedAt?: string; approved?: boolean; revokedAt?: string } | undefined;
                    if (!approval) continue; // 老数据/API 直接 approve 没有该字段，不能当作撤销
                    const had = this.store.hasApproval(dramaId, "approve", episodeId);
                    if (approval.approvedAt || approval.approved === true) {
                        if (!had) {
                            this.approve(dramaId, episodeId, { skipReadinessCheck: true }); // 真值是制作稿审批，不被本地作业进度反卡
                            synced += 1;
                        }
                    } else if ((approval.approved === false || approval.revokedAt) && had) {
                        this.revokeApproval(dramaId, episodeId);
                        revoked += 1;
                    }
                } catch { /* 单集读取失败不阻断其余集 */ }
            }
            // 只有 listing 成功才记时间戳；失败（含后端 HTTP 尚未就绪）不记，下一 tick 自动重试。
            this.reviewReconcileAt.set(dramaId, now);
            if (synced) this.store.log(dramaId, `持久化 reviewApproval 对账：恢复 ${synced} 条审批放行`);
            if (revoked) this.store.log(dramaId, `持久化 reviewApproval 对账：撤销 ${revoked} 条审批放行`);
        } catch {
            this.reviewReconcileAt.delete(dramaId);
        }
    }

    /**
     * 审批放行，带前置校验（对齐影策 drama_actions.go:210 ApproveDramaEpisode）：
     * - 样片（第1集）视频作业未 succeeded（=成片未合成写回）→ 拒绝「样片完成后才能确认样片」；
     * - every 模式的其它集，提示词作业未 succeeded（=段提示词未全部就绪）→ 拒绝
     *   「所有剧情段视频提示词就绪后才能确认」。
     * 作业成功记录就是影策 finalResource / dramaPromptReady 在本地的真值源，不另造数据。
     * skipReadinessCheck 仅供持久化 reviewApproval 的对账恢复：真值是制作稿里已批准的
     * approvedAt，而不是本地作业进度，老数据/直接改稿也可能没有对应作业记录。
     */
    approve(dramaId: string, episodeId: string, opts?: { skipReadinessCheck?: boolean }): void {
        if (!opts?.skipReadinessCheck) this.assertApproveReady(dramaId, episodeId);
        // 先落持久化表（重启不丢），再更新内存镜像与唤醒调度。
        this.store.addApproval(dramaId, "approve", episodeId);
        if (!this.approvals.has(dramaId)) this.approvals.set(dramaId, new Set());
        this.approvals.get(dramaId)!.add(episodeId);
        // 样片（第1集）批准 = 全局放行信号，其余集才能进入视频阶段（对齐影策 SampleApproved）。
        if (this.isSampleEpisode(dramaId, episodeId)) {
            this.store.addApproval(dramaId, "approve", SAMPLE_APPROVED_TARGET);
            this.approvals.get(dramaId)!.add(SAMPLE_APPROVED_TARGET);
        }
        this.store.log(dramaId, `审批放行 episode=${episodeId}（已持久化）`);
        // 用户显式审批 = 影策 requestDramaWork：暂停时自动恢复；内部对账（skipReadinessCheck）只唤醒。
        if (opts?.skipReadinessCheck) this.wake(dramaId); else this.requestDramaWork(dramaId);
    }

    /**
     * 撤销审批（对应制作稿 reviewApproval.approved=false / revokedAt）。
     * 与 approve 对称地同时清持久化表与内存镜像；撤销样片必须一并清全局哨兵，
     * 否则其余集仍会被 isSampleApproved 判定为已放行。
     */
    revokeApproval(dramaId: string, episodeId: string): void {
        this.store.removeApproval(dramaId, "approve", episodeId);
        this.approvals.get(dramaId)?.delete(episodeId);
        if (this.isSampleEpisode(dramaId, episodeId)) {
            this.store.removeApproval(dramaId, "approve", SAMPLE_APPROVED_TARGET);
            this.approvals.get(dramaId)?.delete(SAMPLE_APPROVED_TARGET);
        }
        this.store.log(dramaId, `撤销审批 episode=${episodeId}（已持久化）`);
        this.wake(dramaId);
    }

    /** 样片（第1集）是否已批准：哨兵优先，并兼容只写了 episodeId 的老数据。 */
    private isSampleApproved(dramaId: string, approvals: Set<string>): boolean {
        if (approvals.has(SAMPLE_APPROVED_TARGET)) return true;
        for (const job of this.store.listJobs(dramaId)) {
            if (Number(this.store.jobPayload(job).episodeNumber || 0) === 1
                && job.episode_id && approvals.has(job.episode_id)) return true;
        }
        return false;
    }

    /** 某集是否为第1集（样片）：真值取 job payload 的 episodeNumber。 */
    private isSampleEpisode(dramaId: string, episodeId: string): boolean {
        return this.store.listJobs(dramaId).some(job =>
            job.episode_id === episodeId && Number(this.store.jobPayload(job).episodeNumber || 0) === 1);
    }

    /** approve 前置校验：对应阶段的作业必须已 succeeded。 */
    private assertApproveReady(dramaId: string, episodeId: string): void {
        const reviewMode = this.store.get(dramaId)?.review_mode || "auto";
        const succeeded = this.store.listJobs(dramaId, ["succeeded"]);
        if (this.isSampleEpisode(dramaId, episodeId)) {
            if (!succeeded.some(job => job.episode_id === episodeId && job.stage === "render")) {
                throw new Error("样片完成后才能确认样片");
            }
            return;
        }
        if (reviewMode === "every") {
            // P4：段级提示词全部成功才算就绪（集级 prompts 只是扇出器）。旧数据没有段级 job 时回落集级。
            const segmentPrompts = this.store.listJobs(dramaId).filter(job => job.episode_id === episodeId && job.stage === "segment_prompt");
            const ready = segmentPrompts.length
                ? segmentPrompts.every(job => job.status === "succeeded")
                : succeeded.some(job => job.episode_id === episodeId && job.stage === "prompts");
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
        this.paused.set(dramaId, reason);
        const existing = this.store.get(dramaId);
        if (existing) this.store.setStatus(dramaId, "paused", reason);
        else this.store.upsert({ dramaId, status: "paused", pauseReason: reason });
        const running = this.store.listJobs(dramaId, ["running"]).length;
        this.store.log(dramaId, `流水线暂停：${reason}；停止派发新作业，${running} 个已派发作业继续执行并回写`);
        const report: DramaPipelinePauseReport = { reason, at: new Date().toISOString(), pausedJobs: 0, canceledTasks: 0, canceledQueuedTasks: 0, alreadyTerminal: 0, failedTasks: 0, failures: [], truncated: false };
        this.pauseReports.set(dramaId, report);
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
        const queuedByDrama = new Map<string, JobRow[]>();
        const queuedOf = (dramaId: string) => {
            if (!queuedByDrama.has(dramaId)) queuedByDrama.set(dramaId, this.store.listJobs(dramaId, ["queued"]));
            return queuedByDrama.get(dramaId)!;
        };
        let recovered = 0;
        for (const job of this.failedJobsSnapshot()) {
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
            const mine = Number(this.store.jobPayload(job).segmentIndex ?? -1);
            const blocks = queuedOf(job.drama_id).some((item) => {
                if (item.episode_id !== job.episode_id) return false;
                const theirs = Number(this.store.jobPayload(item).segmentIndex ?? -1);
                if (mine >= 0 && theirs > mine) return true;
                return stageRank(item.stage) > stageRank(job.stage);
            });
            if (!blocks) continue;
            this.store.requeueForRetry(job.id);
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

    resume(dramaId: string): void {
        if (!this.store.get(dramaId)) throw new Error("NO_PIPELINE_TO_RESUME: 还没有开始制作，请先点「开始制作」");
        if (this.budgetHeld(dramaId)) {
            // 影策：调高预算后可以继续；预算仍不足则报错保持暂停，绝不静默 ok:true。
            const limit = this.budgetLimitOf(dramaId);
            const spent = this.budgetState.get(dramaId)?.spent || 0;
            if (limit > 0 && spent >= limit) throw new Error("已达到预算上限（含画布精修花费），请先调整预算后再继续制作");
            this.budgetState.delete(dramaId);
        }
        this.assertModelsReady(dramaId); // C4：恢复=重新开工，同样拒绝缺模型能力
        // 暂停期间 tick 不跑，孤儿 running job（执行 Promise 已随重载/暂停消失）不会被回收。
        // 恢复前先按 TTL 回收这些卡死作业，否则它们永远占着 running，让整条链无法继续。
        const recovered = this.store.recoverStaleRunning(dramaId, STALE_JOB_TTL_MS);
        if (recovered) this.store.log(dramaId, `恢复时回收 ${recovered} 个卡死的 running 作业并重新排队`, "warn");
        // 先清内存哨兵再置 running：否则 dispatch 仍会把本剧判成暂停。
        this.paused.delete(dramaId);
        this.store.setStatus(dramaId, "running", null);
        this.store.log(dramaId, "流水线恢复");
        this.wake(dramaId);
    }

    /**
     * 影策 requestDramaWork 的本地等价：所有「要产出」的入口（审批、媒体放行、重试、
     * 重新改编、视频生成）共用。暂停时先过模型/预算门禁恢复，再唤醒调度；
     * 恢复失败直接抛错，保持暂停，不让调用方误报成功。
     */
    requestDramaWork(dramaId: string): void {
        // 影策 requestDramaWork 对 paused 与 completed 都会恢复（completed 从 produce 阶段继续）。
        if (this.isPaused(dramaId) || this.store.get(dramaId)?.status === "completed") this.resume(dramaId);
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
        // 显式重写提示词期间豁免：让重写提交的文本任务不受暂停闸门拦截。
        // dispatch 仍按 store.status !== running 拒绝派发新作业，所以不会触发出片。
        if (this.promptRewriteBypass.has(dramaId)) return false;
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

    retryFailed(dramaId: string): { requeued: number; skippedByLimit: number; skippedArchived: number; skippedOrphan: number; byKind: Record<string, number>; replayedRender: number } {
        const failed = this.store.listJobs(dramaId, ["failed"]);
        const archivedIds = this.archivedIdsOf(dramaId);
        const byKind: Record<string, number> = {};
        let replayedRender = 0;
        let skippedByLimit = 0;
        let skippedArchived = 0;
        let skippedOrphan = 0;
        // cast_image 是展示行（pool 为空，dispatch 永不领取）：失败时只重排同集 assets 父作业，
        // 由父作业重跑时经 castJobIds 回写子行状态。直接 requeue 子行只会把它永久留在 queued。
        const requeuedParents = new Set<string>();
        for (const job of failed) {
            // 归档集不参与重试：用户已按「这集做完」归档，重试会把它重新拉起来跑。
            if (job.episode_id && archivedIds.has(String(job.episode_id))) { skippedArchived += 1; continue; }
            // 已作废孤儿（ORPHAN_SEGMENT_CANCELED 留痕）永不重排：段已重拆消失，重试必然在错段烧生成；
            // 与孤儿 queued 对账同口径，此处以失败态同样拦截并单独计数，不静默吞。
            if (String(job.error || "").includes("ORPHAN_SEGMENT_CANCELED")) { skippedOrphan += 1; continue; }
            if (job.kind === "cast_image") {
                const parentId = `${dramaId}:${job.episode_id || ""}:assets`;
                const parent = parentId.endsWith(":assets") && job.episode_id ? this.store.job(parentId) : undefined;
                if (!parent) { skippedByLimit += 1; continue; }
                if (requeuedParents.has(parent.id)) continue;
                if (["queued", "running"].includes(String(parent.status))) { requeuedParents.add(parent.id); continue; }
                if (parent.attempt >= MAX_ATTEMPTS_HARD) { skippedByLimit += 1; continue; }
                this.store.requeueForRetry(parent.id);
                this.retryAt.delete(parent.id);
                requeuedParents.add(parent.id);
                byKind[parent.kind] = (byKind[parent.kind] || 0) + 1;
                continue;
            }
            byKind[job.kind] = (byKind[job.kind] || 0) + 1;
            if (job.kind === "render" && String(this.store.jobPayload(job).renderRecoveryStorageKey || "")) {
                replayedRender += 1;
            }
            // 熔断：历史 attempt 已远超硬上限的作业说明反复失败无望，不再 requeue，
            // 保持 failed 终态等人工介入，杜绝「超限fail→retryFailed再捞起」的死循环。
            if (job.attempt >= MAX_ATTEMPTS_HARD) {
                this.store.log(dramaId, `作业已达重试上限，保留失败终态需人工介入 ${job.stage}/${job.kind} (${job.id}) attempt=${job.attempt}`, "error", job.episode_id, job.id);
                skippedByLimit += 1;
                continue;
            }
            this.store.requeueForRetry(job.id);
            this.retryAt.delete(job.id);
        }
        const requeued = failed.length - skippedByLimit - skippedArchived - skippedOrphan - (failed.filter(j => j.kind === "cast_image").length - requeuedParents.size) + (failed.filter(j => j.kind === "cast_image").length ? 0 : 0);
        const parts = Object.entries(byKind).map(([kind, n]) => `${kind}:${n}`).join(" ");
        this.store.log(dramaId, `失败作业分级重试：${requeuedParents.size ? `${requeued} 条（${parts}）` : `${failed.length - skippedByLimit - skippedArchived - skippedOrphan} 条（${parts}）`}；熔断保留 ${skippedByLimit} 条；归档集跳过 ${skippedArchived} 条；孤儿作废跳过 ${skippedOrphan} 条；其中 render 复用已合成成片 ${replayedRender} 条`);
        this.requestDramaWork(dramaId);
        return { requeued: Math.max(0, failed.length - skippedByLimit - skippedArchived - skippedOrphan - failed.filter(j => j.kind === "cast_image" && !(j.episode_id && archivedIds.has(String(j.episode_id)))).length) + requeuedParents.size, skippedByLimit, skippedArchived, skippedOrphan, byKind, replayedRender };
    }

    /**
     * 人工从待处理卡片确认的单作业重试：显式重置 attempt 并重新入队，不受自动熔断上限限制。
     * 仅用户主动点击才调用；自动 retryFailed 仍跳过超限作业，避免「超限→自动再捞起」死循环。
     */
    retryJobManually(dramaId: string, jobId: string): { ok: boolean; jobId: string; stage: string; kind: string; retriedCastJobId?: string } {
        const job = this.store.job(jobId);
        if (!job || job.drama_id !== dramaId) throw new Error("作业不存在或不属于该剧本");
        if (job.status !== "failed") throw new Error("只有失败的作业可以手动重试");
        // 已作废孤儿不可单项重试：段已不在当前制作稿，复活只会错段生成；明确拒绝而非静默重排。
        if (String(job.error || "").includes("ORPHAN_SEGMENT_CANCELED")) throw new Error("该段已不在当前制作稿（作业已作废），不可重试；如需生成请在新段上重新发起");
        // 归档集整体冻结：单作业重试也不放行，先取消归档再重试。
        if (job.episode_id && this.archivedIdsOf(dramaId).has(String(job.episode_id))) throw new Error("该集已归档，按已完成对待；如需重试请先取消归档");
        // 展示行没有执行者：手动重试改为重排同集 assets 父作业，由父作业回写子行，子行本身不入队。
        if (job.kind === "cast_image") {
            const parent = job.episode_id ? this.store.job(`${dramaId}:${job.episode_id}:assets`) : undefined;
            if (!parent) throw new Error("CAST_IMAGE_PARENT_MISSING: 找不到同集 assets 父作业，无法重试该参考图");
            if (["queued", "running"].includes(String(parent.status))) {
                return { ok: true, jobId: parent.id, stage: parent.stage, kind: parent.kind, retriedCastJobId: job.id };
            }
            this.store.requeueForRetry(parent.id);
            this.retryAt.delete(parent.id);
            this.store.log(dramaId, `人工重试参考图 ${job.stage}/${job.kind} (${job.id})：改为重排 assets 父作业 (${parent.id})，由父作业回写子行状态`, "warn", job.episode_id, job.id);
            this.requestDramaWork(dramaId);
            return { ok: true, jobId: parent.id, stage: parent.stage, kind: parent.kind, retriedCastJobId: job.id };
        }
        this.store.requeueForRetry(job.id);
        this.retryAt.delete(job.id);
        this.store.log(dramaId, `人工重试 ${job.stage}/${job.kind} (${job.id})：重置 attempt 并重新入队，不受自动熔断上限约束`, "warn", job.episode_id, job.id);
        this.requestDramaWork(dramaId);
        return { ok: true, jobId: job.id, stage: job.stage, kind: job.kind };
    }

    /**
     * 人工取消单条作业（对齐影策 CancelQueuedDramaJobs）：
     * 排队作业立即 canceled；已派发任务不写假 canceled，交给任务中心按真实终态收尾，
     * 本轮执行令牌清掉后迟到结果会被 launchJob 丢弃。
     */
    cancelJobManually(dramaId: string, jobId: string): { ok: boolean; jobId: string; canceled: boolean; message: string } {
        const job = this.store.job(jobId);
        if (!job || job.drama_id !== dramaId) throw new Error("作业不存在或不属于该剧本");
        if (job.status === "running") {
            this.runTokens.delete(jobId);
            this.retryAt.delete(jobId);
            this.store.log(dramaId, `已派发作业 ${job.stage}/${job.kind} (${job.id}) 不接受流水线取消，由任务中心按真实终态收尾`, "warn", job.episode_id, job.id);
            return { ok: true, jobId: job.id, canceled: false, message: "作业已派发，由任务中心收尾；流水线不写假取消" };
        }
        this.runTokens.delete(jobId);
        this.retryAt.delete(jobId);
        const canceled = this.store.cancelQueuedById(jobId);
        this.store.log(dramaId, `人工取消排队作业 ${job.stage}/${job.kind} (${job.id})`, "warn", job.episode_id, job.id);
        this.wake(dramaId);
        return { ok: true, jobId: job.id, canceled, message: canceled ? "已取消排队作业" : "作业已不在排队状态" };
    }

    /**
     * 队列展示用：说明一条 queued 作业当前被什么挡住。与 jobAllowed 共用同一套闸门真值，
     * 只是把「不可派发」转成用户可读原因，避免下游作业一开始就入队却显示为可执行的排队中。
     */
    private waitReasonOf(job: JobRow, succeededByEpisode: Map<string, Set<string>>): string | undefined {
        const pipeline = this.store.get(job.drama_id);
        if (!pipeline) return undefined;
        const payload = this.store.jobPayload(job);
        const episodeId = String(payload.episodeId || job.episode_id || "");
        // 账号/作品空位（影策 dramaDispatchWaits 同源）：先说清是不是调度层满，再说业务前置。
        if (this.effectiveActive() >= this.globalLimit) return "等待账号空位：同时排队或运行的任务已达上限（含画布等其他任务），有任务完成后自动提交";
        const pool = POOL_OF_KIND[job.kind as JobKind];
        if (pool) {
            const limit = this.poolLimitOf(job.drama_id, pool);
            if (this.poolRunning[pool] >= limit) {
                const ahead = this.store.listJobs(job.drama_id, ["queued"])
                    .filter(item => item.id !== job.id && POOL_OF_KIND[item.kind as JobKind] === pool
                        && String(item.created_at || "") < String(job.created_at || "")).length;
                return `等待作品空位：${POOL_LABEL[pool]}同时生成 ${limit} 个已满，${ahead ? `前面还有 ${ahead} 项排队` : "完成一个后提交"}`;
            }
        }
        for (const required of STAGE_REQUIRES[job.stage] || []) {
            if (!succeededByEpisode.get(episodeId)?.has(required)) return `等待上游：${required}`;
        }
        // P4 段级等待原因：段视频等上一段出片（连续性），段提示词等本段提示词作业。
        const segmentIndex = Number(payload.segmentIndex ?? -1);
        if (job.stage === "segment_video" && segmentIndex > 0) {
            const prior = this.store.listJobs(job.drama_id, ["succeeded"]).find(item =>
                item.episode_id === episodeId && item.stage === "segment_video"
                && Number(this.store.jobPayload(item).segmentIndex ?? -1) === segmentIndex - 1);
            if (!prior) return `等待上一段（第 ${segmentIndex} 段）视频完成（尾帧/续接需要它）`;
        }
        // 影策「等待补全后出现角色、道具或场景的外貌」：本集资产作业正在补提后出现设定。
        const pendingAssets = this.store.listJobs(job.drama_id)
            .filter(item => item.episode_id === episodeId && item.status === "running")
            .flatMap(item => {
                const names = this.store.jobPayload(item).lateAssetsPending;
                return Array.isArray(names) ? names.map(String) : [];
            });
        if (pendingAssets.length) return `等待补全后出现角色、道具或场景的外貌：${pendingAssets.join("、")}`;
        if (Date.now() < (this.retryAt.get(job.id) || 0)) return "等待重试";
        const approvals = new Set(this.store.approvalTargets(job.drama_id, "approve"));
        const released = new Set(this.store.approvalTargets(job.drama_id, "release"));
        const sampleMode = Boolean(this.optionsOf(job.drama_id).sampleMode);
        const sampleApproved = this.isSampleApproved(job.drama_id, approvals);
        if ((job.stage === "video" || job.stage === "segment_video") && needsReview(pipeline.review_mode, Number(payload.episodeNumber || 0), approvals, episodeId, sampleMode, sampleApproved)) return "等待审阅";
        if (job.stage === "assets" && mediaHeld(pipeline.media_mode, released, "assets")) return "等待媒体放行";
        if (job.stage === "render" && mediaHeld(pipeline.media_mode, released, "all")) return "等待媒体放行";
        // 逐图参考图行（cast_image）是 assets 阶段派生的展示行，未全部成功时video/段视频在等它们。
        // 只对真的吃参考图的阶段生效，且必须排除作业自身：此前 render 会显示「等待参考图」，
        // 而它真正的依赖是段视频；cast_image 行还会列出自己，变成「等自己」。
        if (["video", "segment_video", "prompts", "assets"].includes(job.stage)) {
            const pendingImages = this.store.listJobs(job.drama_id)
                .filter(item => item.episode_id === episodeId && item.kind === "cast_image"
                    && item.id !== job.id
                    && (item.status === "queued" || item.status === "running"));
            if (pendingImages.length) return `等待参考图生成：${pendingImages.map(item => item.label || item.id).join("、")}`;
        }
        // render 的真实依赖是「本集段视频全部出片」，不是参考图：说清还差几段。
        if (job.stage === "render") {
            const pendingSegments = this.store.listJobs(job.drama_id)
                .filter(item => item.episode_id === episodeId && item.stage === "segment_video" && item.status !== "succeeded");
            if (pendingSegments.length) return `等待本集段视频全部出片（还有 ${pendingSegments.length} 段未完成）`;
        }
        // 手动媒体模式且本集未放行：任何阶段都可能挡住，不只 prompts/review/video。
        if (pipeline.media_mode !== "auto" && !released.has("all") && !released.has(episodeId)) return "本集尚未放行生图";
        return "排队中，等待调度提交";
    }

    status(dramaId: string, options: { excludeMissingEpisodes?: boolean; excludeEpisodeIds?: ReadonlySet<string> } = {}): Record<string, unknown> {
        const pipeline = this.store.get(dramaId) || null;
        let jobs = this.store.listJobs(dramaId);
        if (options.excludeMissingEpisodes) {
            // 已删除分集的作业不再是活动待办；历史行仍留在表里，可按 ID 单独查。
            const live = this.store.liveEpisodeIdsOrNull(dramaId);
            if (live && live.size) jobs = jobs.filter((job) => !job.episode_id || live.has(job.episode_id));
        }
        // 手动归档集：作业行仍留库供追溯，但不再计入待办、失败数、待重试与队列。
        if (options.excludeEpisodeIds?.size) {
            const excluded = options.excludeEpisodeIds;
            jobs = jobs.filter((job) => !job.episode_id || !excluded.has(String(job.episode_id)));
        }
        const succeededByEpisode = new Map<string, Set<string>>();
        for (const job of jobs) {
            if (job.status !== "succeeded") continue;
            const episodeId = String(this.store.jobPayload(job).episodeId || job.episode_id || "");
            const set = succeededByEpisode.get(episodeId) || new Set<string>();
            set.add(job.stage);
            succeededByEpisode.set(episodeId, set);
        }
        const inbox = this.inboxOf(dramaId, jobs) as Array<Record<string, unknown>>;
        // 阶段3：jobCounts 单源（GROUP BY drama_id+status）；旧 totals/byStage 保留一版兼容，前端不再求和。
        // 与 totals 同口径：jobCounts 按已过滤 jobs 聚合（排除已删/归档集），避免底部总数与队列列表口径不一致；store GROUP BY 为未过滤总量，仅作对账参考不下发。
        const jobCounts = (() => { const b: Record<string, number> = {}; for (const j of jobs) b[j.status] = (b[j.status]||0)+1; return { running: b.running||0, queued: b.queued||0, succeeded: b.succeeded||0, failed: b.failed||0, byStatus: b }; })();
        const legacyByStatus: Record<string, number> = {};
        for (const job of jobs) legacyByStatus[job.status] = (legacyByStatus[job.status] || 0) + 1;
        const byStage: Record<string, Record<string, number>> = {};
        for (const job of jobs) {
            byStage[job.stage] ||= {};
            byStage[job.stage][job.status] = (byStage[job.stage][job.status] || 0) + 1;
        }
        return {
            pipeline,
            // 影策四态的显式投影：没有流水线记录就是 draft（未开始），不让前端靠 null 猜。
            pipelineState: pipeline?.status ?? "draft",
            totals: legacyByStatus,
            jobCounts,
            stages: byStage,
            // 闸门真值从持久化表读回（重启后不丢）；内存镜像仅作调度热缓存，不作为唯一来源。
            approvals: this.store.approvalTargets(dramaId, "approve"),
            releasedMedia: this.store.approvalTargets(dramaId, "release"),
            sampleMode: Boolean(this.optionsOf(dramaId).sampleMode),
            draining: this.optionsOf(dramaId).acceptingWork === false,
            budget: this.budgetOf(dramaId),
            // 暂停真相：paused/reason 来自持久化（重启后仍在），lastResult 是最近一次暂停的取消摘要。
            pause: {
                paused: pipeline?.status === "paused",
                reason: pipeline?.pause_reason || null,
                lastResult: this.pauseReports.get(dramaId) || null,
            },
            // 每个 job 透出真实时间（snake_case DB 行 → camelCase 投影，不动 schema）：
            // durationMs 由 finishedAt-startedAt 计算，缺 finished_at 时为 null。状态本地化仍在前端。
            // runtimeTaskId = job.task_id：作业自己派生的 provider task 号；旧作业/纯本地计算保持 null
            // （不伪造）。脚本/资产/提示词作业在拿到 taskId 后由 markRunning 写回（多子任务时为最新一条）。
            // 集级作业行完整透出（含被上游挡住的排队行及其 waitReason）——展示层按 P1 决定是否折叠。
            // 段级作业由 segmentJobs 专属通道返回（带单段时间/模型/产物），这里排除避免 API 冗余与前端重复渲染。
            jobs: jobs.filter(job => !String(job.stage || "").startsWith("segment_")).map(job => ({
                    id: job.id, stage: job.stage, kind: job.kind, status: job.status,
                    // label 带集号：已删除集的历史作业不能靠 episodeId 反查集名，标题直接用它。
                    label: job.label ?? null,
                    attempt: job.attempt, episodeId: job.episode_id, error: job.error,
                    // 与 retryFailed 的熔断判定同源：前端据此区分「可重试失败」和「需人工介入的终态」。
                    retryExhausted: job.attempt >= MAX_ATTEMPTS_HARD,
                    createdAt: job.created_at ?? null,
                    startedAt: job.started_at ?? null,
                    finishedAt: job.finished_at ?? null,
                    durationMs: jobDurationMs(job.started_at, job.finished_at),
                    runtimeTaskId: job.task_id ?? null,
                    // 逐次尝试记录（成功/失败/熔断都追加）：排查「重试到上限，之前几次为什么失败」用。
                    attempts: jobAttempts(job.attempts_json),
                    waitReason: job.status === "queued" ? this.waitReasonOf(job, succeededByEpisode) ?? null : null,
                })),
            // P1：每集一个「等待汇总行」，替代一堆「等待上游：X」占位行。
            // 只有真的存在「上游未完成」的下游作业才出这一行；文案用中文阶段名，不用 stage 码。
            waitingSummary: this.waitingSummaryOf(dramaId, jobs, succeededByEpisode),
            // 待处理聚合（影策 DramaInboxItem 等价）：失败作业 / 待审阅集 / 暂停原因，只读投影，不落新表。
            inbox,
            inboxCount: inbox.length,
            // 段级真作业行与 jobCounts 同源同过滤（已排除归档/缺失集）：与 segmentQueue 派生行同集合同口径，
            // 前端队列失败/进行中列表直接读此通道，避免再与 generation_logs 派生行双源对不齐。
            segmentJobs: jobs.filter(job => job.kind === "segment_video" || job.kind === "segment_prompt").map(job => ({
                id: `seg:${job.episode_id || ""}:${String(this.store.jobPayload(job).segmentId || job.id)}:${job.kind === "segment_video" ? "video" : "prompts"}`,
                stage: job.kind === "segment_video" ? "video" : "prompts",
                kind: job.kind === "segment_video" ? "video" : "prompts",
                status: job.status, label: job.label ?? null, episodeId: job.episode_id,
                error: job.error, attempt: job.attempt,
                retryExhausted: job.attempt >= MAX_ATTEMPTS_HARD,
                createdAt: job.created_at ?? null, startedAt: job.started_at ?? null,
                finishedAt: job.finished_at ?? null, durationMs: jobDurationMs(job.started_at, job.finished_at),
                runtimeTaskId: job.task_id ?? null, attempts: jobAttempts(job.attempts_json),
                segmentId: String(this.store.jobPayload(job).segmentId || ""),
                waitReason: job.status === "queued" ? this.waitReasonOf(job, succeededByEpisode) ?? null : null,
            })),
            inboxFailureCount: inbox.filter(item => item.severity === "error").length,
            logs: this.store.logs(dramaId, 20),
        };
    }

    /**
     * 待处理聚合（对齐影策 DramaInboxItem）：失败作业、待审阅集、暂停原因各一条；
     * 与 jobs/waitingSummary 同源但不重复——只取当前活动作业，不落库、不新增业务真值。
     */
    private inboxOf(dramaId: string, jobs: JobRow[]): Array<Record<string, unknown>> {
        (this as any)._inboxSegSeen = new Set<string>();
        const items: Array<Record<string, unknown>> = [];
        for (const job of jobs) {
            if (job.status !== "failed") continue;
            // 影策 inbox 分类：cast_failed / segment_failed / episode_error，前端不再靠 platform+segment_id 猜。
            const payload = this.store.jobPayload(job);
            const no = Number(payload.episodeNumber || 0);
            const segmentIndex = payload.segmentIndex === undefined ? null : Number(payload.segmentIndex);
            const kind = job.kind === "cast_image" || job.stage === "assets" ? "cast_failed"
                : job.stage.startsWith("segment_") ? "segment_failed"
                    : "episode_error";
            // 阶段3去重：同一段失败只一条（段提示词统一作业行 + 集级 prompts 失败可能同段双报）
            if (kind === "segment_failed") { const dk = `${job.episode_id || ""}::${String(payload.segmentId || (payload.segmentIndex ?? ""))}`; if ((this as any)._inboxSegSeen?.has(dk)) continue; ((this as any)._inboxSegSeen ??= new Set()).add(dk); }
            items.push({
                id: `failed:${job.id}`, kind, severity: "error",
                title: kind === "cast_failed" ? `第${no || "?"}集 · 参考图生成失败`
                    : kind === "segment_failed" ? `第${no || "?"}集 · 第${segmentIndex === null ? "?" : segmentIndex + 1}段失败`
                        : `第${no || "?"}集 · ${STAGE_LABEL[job.stage] || job.stage}失败`,
                detail: job.error || "生成失败",
                episodeId: job.episode_id || null, jobId: job.id, stage: job.stage,
                episodeNumber: no || null, segmentIndex,
            });
        }
        // 段级失败已由上方主循环按 stage 前缀归类并同段去重（segment_video 优先靠 _inboxSegSeen）：
        // 不再另起一段重复 push——重复同一 jobId 会让 inboxFailureCount 与待重试双计。
        const pipeline = this.store.get(dramaId);
        const approvals = new Set(this.store.approvalTargets(dramaId, "approve"));
        const sampleMode = Boolean(this.optionsOf(dramaId).sampleMode);
        const sampleApproved = this.isSampleApproved(dramaId, approvals);
        const seen = new Set<string>();
        for (const job of jobs) {
            if (job.status !== "queued" || (job.stage !== "video" && job.stage !== "segment_video")) continue;
            const payload = this.store.jobPayload(job);
            const episodeId = String(payload.episodeId || job.episode_id || "");
            if (!episodeId || seen.has(episodeId)) continue;
            if (!needsReview(pipeline?.review_mode || "auto", Number(payload.episodeNumber || 0), approvals, episodeId, sampleMode, sampleApproved)) continue;
            seen.add(episodeId);
            const no = Number(payload.episodeNumber || 0);
            items.push({
                id: `review:${episodeId}`, kind: "review", severity: "info",
                title: no ? `第 ${no} 集待审阅` : "待审阅", detail: "确认后继续生成视频",
                episodeId, jobId: job.id, episodeNumber: no || null,
            });
        }
        // 样片模式：第1集已完成但全局样片未批准时，影策 inbox 会单列一条待确认样片。
        if ((sampleMode || pipeline?.review_mode === "sample") && !sampleApproved) {
            const sampleJob = jobs.find(job => Number(this.store.jobPayload(job).episodeNumber || 0) === 1 && job.stage === "render" && job.status === "succeeded");
            if (sampleJob) items.push({
                id: "sample", kind: "sample", severity: "info", title: "第 1 集样片待确认",
                detail: "确认样片后继续其余集视频", episodeId: sampleJob.episode_id || null, episodeNumber: 1,
            });
        }
        // 成片就绪但仍有失败项：影策 media_ready 提醒用户成片可预览/需返修。
        if (jobs.some(job => job.stage === "render" && job.status === "succeeded")) {
            const unresolved = jobs.filter(job => job.status === "failed").length;
            if (unresolved) items.push({
                id: "media_ready", kind: "media_ready", severity: "warn", title: "成片已合成，但仍有未完成项",
                detail: `还有 ${unresolved} 个失败作业，建议核查后再交付`,
            });
        }
        if (pipeline?.status === "paused") {
            items.push({
                id: "paused", kind: "paused", severity: "warn", title: "制作已暂停",
                detail: pipeline.pause_reason || "点继续制作后恢复",
            });
        }
        return items;
    }

    /** 每集「等待上游」的聚合行：一行说清还差什么、后面还剩几个阶段（对齐影策不逐阶段占位）。 */
    private waitingSummaryOf(dramaId: string, jobs: JobRow[], succeededByEpisode: Map<string, Set<string>>): Array<Record<string, unknown>> {
        const byEpisode = new Map<string, { stages: string[]; firstMissing: string; no: number }>();
        for (const job of jobs) {
            if (job.status !== "queued") continue;
            const payload = this.store.jobPayload(job);
            const episodeId = String(payload.episodeId || job.episode_id || "");
            if (!episodeId) continue; // 剧目级 bible/plan 不产生「第?集」等待汇总
            const missing = (STAGE_REQUIRES[job.stage] || []).filter(required => !succeededByEpisode.get(episodeId)?.has(required));
            if (!missing.length) continue;
            const entry = byEpisode.get(episodeId) || { stages: [], firstMissing: missing[0], no: Number(payload.episodeNumber || 0) || 0 };
            entry.stages.push(STAGE_SHORT_LABEL[job.stage] || job.stage);
            byEpisode.set(episodeId, entry);
        }
        return [...byEpisode.entries()].map(([episodeId, entry]) => ({
            id: `waiting:${episodeId}`,
            label: `第${entry.no || "?"}集 · 等待${STAGE_SHORT_LABEL[entry.firstMissing] || entry.firstMissing}完成（后续 ${entry.stages.length} 个阶段待跑）`,
            episodeId, status: "queued", kind: "等待汇总", stage: "waiting",
            error: null, waitReason: null, createdAt: null, startedAt: null, finishedAt: null, durationMs: null,
            runtimeTaskId: null, attempt: 0, retryExhausted: false, attempts: [],
        }));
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
    private upsertSegmentJob(input: {
        dramaId: string; episodeId: string; episodeNumber: number; index: number; segmentId: string;
        kind: "segment_prompt" | "segment_video"; status: "running" | "succeeded" | "failed";
        error?: string; runtimeTaskId?: string | null;
    }) {
        const key = this.segmentJobKey(input.dramaId, input.episodeId, input.kind, input.index);
        const id = key;
        const now = new Date().toISOString();
        const store = this.store as PipelineStore;
        const existing = store.job(id);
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
    private segmentQueueCache = new Map<string, { at: number; rows: Array<Record<string, unknown>> }>();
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
        const run = this.computeSegmentQueue(dramaId).finally(() => this.segmentQueueInflight.delete(dramaId));
        this.segmentQueueInflight.set(dramaId, run);
        return run;
    }

    private async computeSegmentQueue(dramaId: string): Promise<Array<Record<string, unknown>>> {
        // 影策 listDramaJobs(projectId, 120) 同量级，但它是「每段一条 job」，本地一集就有 ~20 段 × 2 行，
        // 按 120 截会把前面几集整段丢掉（实测 160 就把第 1 集前 11 段截没了）。给到 400 只做兜底保护。
        const MAX_ROWS = 400;
        const BUSY = new Set(["queued", "running", "loading", "pending", "generating", "compiling", "applying", "awaiting_confirmation"]);
        const DONE = new Set(["ready", "success", "succeeded", "completed"]);
        const rows: Array<Record<string, unknown>> = [];
        try {
            const listing = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}/episodes`);
            for (const ep of rowsOf(listing?.episodes)) {
                const episodeId = String(ep?.id || "");
                if (!episodeId) continue;
                const no = Number(ep?.episodeNumber || 0) || "?";
                let production: Record<string, any>;
                try { production = (await this.getProduction(episodeId)).production; } catch { continue; }
                const source = (production?.draft?.director?.source || production?.source || {}) as Record<string, any>;
                const segments = rowsOf(source.segments);
                // 段行的「加入队列/开始/结束/用时/模型/taskId」真值在 generation_logs（画布每次生成一条），
                // 段状态只告诉我们 ready/stale。缺了这些，详情弹窗点开全是「—」（影策那边有完整记录）。
                // 详情里的提示词正文与成片不回填到列表，只给 runtimeTaskId，由详情按它拉自己的请求记录。
                const canvasOfEpisode = String(ep.canvasId || production?.draft?.canvasId || "");
                const logBySegment = new Map<string, Record<string, any>>();
                if (canvasOfEpisode) {
                    try {
                        // 进程内直查（不走 HTTP 自调用）：自调用在重载/高负载下会被 terminated
                        // 整批打掉，整集段行的时间/模型/taskId 全空还会被 5s 缓存钉住；
                        // 直查同库只读、只取队列行需要的列（不碰 params/references/inputCounts）。
                        // 按 segment_id 取最近一次，与原 summary 口径一致（started_at 最新优先）。
                        const listed = this.store.latestGenerationLogsBySegment(canvasOfEpisode);
                        for (const log of listed) {
                            const key = String(log.segmentId || log.segment_id || "");
                            if (!key) continue;
                            const prior = logBySegment.get(key);
                            const at = String(log.startedAt || log.started_at || log.createdAt || "");
                            const priorAt = String(prior?.startedAt || prior?.started_at || prior?.createdAt || "");
                            if (!prior || at > priorAt) logBySegment.set(key, log);
                        }
                    } catch (error) {
                        this.store.log(dramaId, `段级队列读取生成日志失败（时间/模型留空）：${errText(error)}`, "warn");
                    }
                }
                // 制作稿段 id ≠ 生成日志的 segment_id：日志里存的是「画布段 id」。
                // 桥是画布段上的 productionClipProjection.targetId（= 制作稿段 id），
                // 实测 28/28 画布段都能与日志 segment_id 对上、28/28 都带 targetId。
                // 少了这一步，按段查记录永远 0 命中，详情弹窗就全是「—」。
                const canvasSegByProduction = new Map<string, string>();
                if (canvasOfEpisode) {
                    try {
                        const project = await this.getCanvasProject(canvasOfEpisode);
                        for (const node of rowsOf((project as Record<string, any>)?.nodes)) {
                            for (const seg of rowsOf((node.metadata as Record<string, any>)?.segments)) {
                                const targetId = String((seg.productionClipProjection as Record<string, any> | undefined)?.targetId || "");
                                const canvasSegId = String(seg.id || "");
                                if (targetId && canvasSegId) canvasSegByProduction.set(targetId, canvasSegId);
                            }
                        }
                    } catch (error) {
                        this.store.log(dramaId, `段级队列读取画布段映射失败（记录可能留空）：${errText(error)}`, "warn");
                    }
                }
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
                        let real = this.store.job(this.segmentJobKey(dramaId, episodeId, jobKind, index));
                        const keySegId = real ? String(this.store.jobPayload(real).segmentId || "") : "";
                        if (!real || keySegId !== segIdForJob) {
                            const bySegment = this.store.listJobs(dramaId)
                                .filter(item => item.episode_id === episodeId && item.kind === jobKind
                                    && String(this.store.jobPayload(item).segmentId || "") === segIdForJob)
                                .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")))[0];
                            if (bySegment) {
                                // 按 payload.segmentId 命中的才是本段真行，一律优先；键位行段已漂移时
                                // 留给后面的孤儿补出按真行单独成行，绝不冒充当前段（2026-12-12 实证：
                                // 键位行挂当前段 + 孤儿行再补一遍 = 同一真行双行，计数/列表再次对不齐）。
                                real = bySegment;
                            } else if (keySegId && !segments.some(seg => String((seg as Record<string, any>)?.id || "") === keySegId)) {
                                // 键位行属于已不在当前制作稿的段：不是当前段的作业，当前段回到 state 派生，
                                // 该真行由段迭代后的孤儿补出单独成行。
                                real = undefined;
                            }
                        }
                        const effectiveStatus = real ? String(real.status || "") : status;
                        const effectiveError = real ? String(real.error || "") : error;
                        // 从没提交过的段没有状态，不占队列；其余（含已完成）都列出来。
                        if (!effectiveStatus) return;
                        const mapped = ["failed", "error"].includes(effectiveStatus) ? "failed"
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
                        const exactTaskId = String(real?.task_id || "");
                        let exactLogs: Array<Record<string, any>> = [];
                        if (kind === "video" && exactTaskId) {
                            try { exactLogs = this.store.generationLogsForTask(exactTaskId) as Array<Record<string, any>>; } catch { exactLogs = []; }
                        }
                        const exactLog = exactLogs[0];
                        const log = exactLog || (exactTaskId ? undefined : (logKey ? logBySegment.get(logKey) : undefined));
                        const startedAt = log ? String(log.startedAt || log.started_at || "") || null : null;
                        const finishedAt = log ? String(log.finishedAt || log.finished_at || "") || null : null;
                        const tookMs = log ? (Number(log.durationMs ?? log.duration_ms) || null) : null;
                        // 终态为准：mapped=succeeded 时行级 error 必须为空（真行 error 已为 NULL 时
                        // 也不得回退日志 error）；失败尝试只保留在 attempts 里，不冒充当前错误。
                        const rowError = mapped === "succeeded" ? null
                            : (effectiveError || (log?.error ? String(log.error) : null));
                        rows.push({
                            id: `seg:${episodeId}:${String(segment.id || index)}:${kind}`,
                            stage: kind,
                            kind,
                            status: mapped,
                            label: `第${no}集 · 段 ${index + 1} · ${kindLabel}`,
                            episodeId,
                            error: rowError,
                            waitReason: waiting || staleNote || null,
                            segmentId: String(segment.id || ""),
                            attempt: Number(real?.attempt || 0),
                            retryExhausted: false,
                            createdAt: real?.created_at || startedAt,
                            startedAt: real?.started_at || startedAt,
                            finishedAt: real?.finished_at || finishedAt,
                            durationMs: real ? jobDurationMs(real.started_at, real.finished_at) : tookMs,
                            runtimeTaskId: real?.task_id || (log ? (String(log.runtimeTaskId || log.runtime_task_id || "") || null) : null),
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
                    add("prompts", "视频提示词", promptStatus, promptError, waitReason);
                    // 段视频排队时如果没有现成等待原因，至少说清「被哪一段挡住、那段为什么没成」。
                    // 之前这里只回落到 segment.state.waitReason，段级链被前一段失败卡住时队列行是空白的，
                    // 看起来就像「点了生成没反应」。
                    const chainWait = (() => {
                        const real = this.store.job(this.segmentJobKey(dramaId, episodeId, "segment_video", index));
                        if (!real || String(real.status || "") !== "queued") return "";
                        // 本段自己就被审阅闸门挡住时，真实原因是「等确认」而不是「等上一段」；
                        // 之前只有集级 video 行会给「等待审阅」，段级行一律套串行链文案，
                        // 于是第 1 段空白、其余全写「等待第 N 段出片」，用户看不到闸门在等人点确认。
                        const approvals = new Set(this.store.approvalTargets(dramaId, "approve"));
                        const sampleMode = Boolean(this.optionsOf(dramaId).sampleMode);
                        const pipelineRow = this.store.get(dramaId);
                        const episodeNumber = Number(this.store.jobPayload(real).episodeNumber || no || 0);
                        if (needsReview(pipelineRow?.review_mode || "auto", episodeNumber, approvals, episodeId, sampleMode, this.isSampleApproved(dramaId, approvals))) {
                            return "等待审阅：确认后继续生成视频";
                        }
                        for (let prior = index - 1; prior >= 0; prior -= 1) {
                            const job = this.store.job(this.segmentJobKey(dramaId, episodeId, "segment_video", prior));
                            if (!job) continue;
                            const status = String(job.status || "");
                            if (status === "succeeded") continue;
                            if (status === "failed") return `等待第 ${prior + 1} 段重试（该段失败：${String(job.error || "未知原因").slice(0, 60)}）`;
                            return `等待第 ${prior + 1} 段出片（前一段成功后才能继续）`;
                        }
                        return "";
                    })();
                    add("video", "视频", videoStatus, videoError, waitReason || chainWait);
                });
                // 孤儿真作业行补出：重拆/重排后，旧段作业行（payload.segmentId 不在当前制作稿段集内）
                // 仍是 drama_pipeline_jobs 真行且计入 status.jobCounts（按已过滤 jobs 聚合）。
                // 只按当前 segments 迭代会让这些真行（running/queued/failed）计数有、列表无。
                // 在每集段迭代后，把未被当前段集命中的段级真作业行按真状态补成队列行（标孤儿原因）。
                {
                    const liveSegIds = new Set(segments.map(seg => String((seg as Record<string, any>)?.id || "")));
                    const seenIds = new Set(rows.filter(r => String(r.episodeId || "") === episodeId).map(r => String(r.id || "")));
                    for (const job of this.store.listJobs(dramaId)) {
                        if (String(job.episode_id || "") !== episodeId) continue;
                        if (job.kind !== "segment_prompt" && job.kind !== "segment_video") continue;
                        const pl = this.store.jobPayload(job);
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
                            episodeId, error: job.error || null,
                            waitReason: orphanCanceled
                                ? "该段已不在当前制作稿（已重拆/重排），作业行已作废，不再计入排队"
                                : "该段已不在当前制作稿（已重拆/重排），作业行仍计入计数",
                            segmentId: sid, attempt: Number(job.attempt || 0),
                            retryExhausted: Number(job.attempt || 0) >= 6,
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
        this.segmentQueueCache.set(dramaId, { at: Date.now(), rows: trimmed });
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
    private async sharedAssetStorageMap(dramaId: string, source: Record<string, any>): Promise<Map<string, string>> {
        try {
            const dramaRes = await this.request("GET", `/drama/projects/${encodeURIComponent(dramaId)}`);
            const sharedId = String(dramaRes?.drama?.sharedAssetCanvasId || "");
            if (!sharedId) return new Map();
            const sharedProject = await this.getCanvasProject(sharedId);
            // 与读时占位、提交路径共用同一派生函数：道具按 assetId 桥接，实体图优先 characterImages/sceneImage/propImage。
            return entityStorageMap(sharedProject?.nodes, source);
        } catch (error) {
            this.store.log(dramaId, `读取共享资产节点真图失败，段绑定回退到分集缓存：${error instanceof Error ? error.message : String(error)}`, "warn");
            return new Map();
        }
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

    private findCanvasSegment(nodes: Array<Record<string, any>>, productionSegmentId: string): { nodeId: string; segmentId: string; prompt: string; referenceBindings: unknown[]; refItems: unknown[]; taskMode: string } | null {
        for (const node of nodes) {
            const segments = Array.isArray(node?.metadata?.segments) ? node.metadata.segments : [];
            for (const cs of segments) {
                const targetId = String(cs?.productionClipProjection?.targetId || "");
                if (targetId && targetId === productionSegmentId) {
                    return {
                        nodeId: String(node.id),
                        segmentId: String(cs.id),
                        prompt: String(cs?.prompt || ""),
                        referenceBindings: Array.isArray(cs?.referenceBindings) ? cs.referenceBindings : [],
                        refItems: Array.isArray(cs?.refItems) ? cs.refItems : [],
                        taskMode: String(cs?.taskMode || cs?.mode || ""),
                    };
                }
            }
        }
        return null;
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
     * 幂等恢复：GET 与带 operationId/preparedId 的写在短暂网络失败时用**同一份请求体**重试，
     * Backend 按 ID 返回原回执，不会重复执行；没带 ID 的写在结果未知时明确拒绝重放。
     */
    private async request(method: string, path: string, body?: unknown, timeoutMs = HTTP_TIMEOUT_MS): Promise<any> {
        const idempotent = method === "GET" || Boolean(body && typeof body === "object"
            && ((body as Record<string, unknown>).operationId || (body as Record<string, unknown>).preparedId));
        const attempts = idempotent ? 3 : 1;
        let last: unknown;
        for (let index = 0; index < attempts; index++) {
            try { return await this.requestOnce(method, path, body, timeoutMs); }
            catch (error) {
                last = error;
                const message = error instanceof Error ? error.message : String(error);
                if (!/HTTP 503|fetch failed|socket hang up|BACKEND_RELOADING|aborted|timeout/i.test(message) || index === attempts - 1) break;
                await this.sleep(1000 * (index + 1));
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
            if (!res.ok) throw new Error(`HTTP ${res.status} ${method} ${path}: ${data?.error || data?.message || raw.slice(0, 200)}`);
            if (data && data.ok === false) throw new Error(`${method} ${path}: ${data.error || data.message || "请求失败"}`);
            return data;
        } finally {
            clearTimeout(timer);
        }
    }
}

export default DramaPipeline;

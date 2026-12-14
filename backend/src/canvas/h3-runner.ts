import { effectiveTargetInput, inputHash } from "../drama/canvas-inputs.js";
import { applyStoryboardTracks, splitStoryboardTracks } from "../drama/storyboard-track.js";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { readFile } from "node:fs/promises";
import fs from "node:fs";
import { assertReferenceCompilation, compileReferenceSubmission } from "@basketikun/canvas-agent/reference-contract";
import { applyH3StyleTemplate, isH3StyleTemplateId, styleTemplateFromPrompt } from "@basketikun/canvas-agent/plugins/minimax-h3/style-templates";
import { h3MotionGroup } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";

import type { CanvasProject, RuntimeTask } from "../db.js";
import type { BackendEventBus } from "../events.js";
import type { CanvasVideoDispatcher } from "./video-dispatcher.js";
import { holdUnknownSubmission, submissionDecision } from "../engine-contract/submission-outcome.js";
import { capAudioReferences, effectiveAudioLimit, resolveModelMaxAudios } from "./model-audio-capability.js";
import { waitReasonHooks, withChannelSlot } from "./channel-slot.js";
import { assertVideoPromptWithinLimit } from "./model-video-capability.js";
import { voiceSkipNotesFromRefs, mergeVoiceReferenceNotes, normalizeVoiceOverrides, applyVoiceOverridesToRefs } from "../drama/auto-voice.js";
import type { Stores } from "../stores/types.js";
import { writeBackH3Task } from "./h3-task-writeback.js";
import { createLogger } from "../logger.js";
import { h3ClipCacheFingerprint, h3ClipCacheFingerprintV1, h3ConfirmationKind, h3ConfirmationFingerprintParams, h3ConfirmationPhaseParams, pickH3PostpassParams, stableH3Fingerprint } from "./h3-cache.js";
import { appendScenePalettePrompt, sceneNodesByIds } from "./scene-generation-context.js";
import { cleanupStoryboardCompositeDirectory, createStoryboardComposite, remapCompositePrompt, storyboardCompositeDirective, storyboardCompositePlan } from "./storyboard-composite.js";
import { H3_PARAM_KEYS, resolveH3Runtime, normalizeH3Params, randomH3Seed, estimateH3Dimensions, canonicalH3AspectRatio, h3StoryboardIssues } from "./h3-params.js";
import { diagnoseH3Clips } from "./h3-diagnose.js";
import type { CanvasOperation } from "./project-ops.js";
import { mediaToolPath } from "../engine-contract/media-tools.js";
import { archivedMediaDigest } from "./archived-media-digest.js";
import { buildMediaCheckpoint, readCheckpoint, canAutoRecover, markAutoAttempt, nextRecoveryDelay } from "../drama/media-recovery.js";
import { dramaVideoPixels, dramaVideoResolutionToH3 } from "@basketikun/canvas-agent/drama/video-resolution";

type H3RunInput = {
    projectId: string;
    nodeId?: string;
    nodeIds?: string[];
    segmentId?: string;
    /** 显式多段（同一节点的多个 Clip）：一个任务覆盖多段，避免逐段各写一次整张画布。 */
    segmentIds?: string[];
    endSegmentId?: string;
    segmentIndex?: number;
    runFromCurrent?: boolean;
    skipCompleted?: boolean;
    forceRegenerate?: boolean;
    expectedPlanHash?: string;
    params?: Record<string, unknown>;
    runPlan?: H3RunPlan;
};

type H3Ref = Record<string, unknown> & { url?: string; storageKey?: string; name?: string; label?: string; type?: string; mediaType?: string; role?: string; order?: number };
type H3Segment = Record<string, unknown> & { id?: string; prompt?: string; result?: string; resultStorageKey?: string; refItems?: H3Ref[]; refs?: Record<string, H3Ref | H3Ref[]>; referenceBindings?: Record<string, unknown>[]; continuationGroupId?: string; motionContextEnabled?: boolean; storyboardCompositeEnabled?: boolean; tailFrameAnchor?: { storageKey?: string; sourceSegmentId?: string; capturedAt?: number } };
/** 最后兜底：全局配置与段/节点都没有默认视频模型时才用，正常路径由全局 config.videoModel 决定。 */
const H3_DEFAULT_SELECTED_VIDEO_MODEL = "engine-local::H3 展开流";

type H3Plan = { nodeId: string; segmentId: string; segmentIndex: number; numbering?: import("@basketikun/canvas-agent/drama/production-contract").ProductionNumbering["clips"][number] | null; continuation?: { group: string; index: number } };
type H3ResumeSeed = { nodeId: string; sourceNodeId: string; group: string; previousIndex: number; sourceParentTaskId: string; sourceChildTaskId: string; sourceSegmentId: string; sourceStorageKey: string; contextParams: Record<string, unknown> };
type H3RunPlan = { referenceDigests?: Record<string, string>; version: 1; plans: H3Plan[]; project: { nodes: Array<Record<string, unknown>>; referenceCatalog: Array<Record<string, unknown>> }; defaults: Record<string, unknown>; requirements?: import('../stores/types.js').H3ProductionRequirements | null; resumeSeed?: H3ResumeSeed };
type PendingH3 = { nodeId: string; segmentId: string; firstPassFingerprint: string; firstPassResult: string; firstPassStorageKey?: string; firstPassChildTaskId: string; previousOutput: { result?: string; resultStorageKey?: string; cacheFingerprint?: string } };
type H3Confirmation = { cursor: number; pending: PendingH3[]; inFlight?: { nodeId: string; segmentId: string; action: "confirm"; attempt: number; childTaskId: string; postpassParams: Record<string, unknown> }; revision: number; prepared?: PendingH3["previousOutput"] };
export type H3ConfirmationAction = { action: "confirm" | "keep_first_pass" | "discard"; segmentId: string; expectedRevision: number; postpassParams?: Record<string, unknown> };

const H3_DEFAULTS_KEY = "plugin:minimax-h3:defaults:v1";
const logger = createLogger("h3-runner");

/**
 * 无进展判定权威在引擎侧（comfyui2api/src/comfyui/progress-watchdog.ts）：
 * 默认 30 分钟（DEFAULT_PROGRESS_STALL_MS），设置页 comfy.stallTimeoutMs 或
 * 环境变量 COMFY_STALL_TIMEOUT_MS 可调（1 分钟–4 小时，0 = 关闭），引擎只在
 * running 阶段判 watchdog_stalled 并停掉本次执行、写任务终态。画布 Backend
 * 不许用更短的墙钟先判死——否则引擎还认为「没超时、还在跑」，Backend 已把
 * 父任务收成失败，同一段会被误判失败/重复提交。
 *
 * Backend 只保留兜底收敛（见 waitForTerminal）：
 * - 引擎 effective 阈值 > 0：兜底 = effective + 宽限（引擎没在阈值+宽限内给终态
 *   时才收敛，防引擎进程死了永远没人收口）。
 * - 引擎 effective = 0（关闭）：Backend 也不许据「无进展」先判死，只留孤儿兜底
 *   （子任务行不存在 / 父任务脱离执行循环等与引擎执行无关的情形，见
 *   reconcileOrphanedRunning / reconcileNoChildStale，口径不变）。
 * Backend 读不到引擎设置的存储（引擎 runtime_settings 在 comfyui2api 进程内，
 * Backend 只有 HTTP 客户端且 /api/settings 不在该客户端上；子任务 params 也不
 * 透传有效阈值），故默认从引擎 effective 推导、拿不到时回退到与引擎一致的
 * 默认 30 分钟 + 宽限——不要再引入第三个独立数字。effective 的来源见
 * resolveEngineStallMs（子任务 params.stallTimeoutMs → 引擎侧常量镜像）。
 */
export const H3_PARENT_NO_CHILD_STALE_MS = 5 * 60_000;
/** 与引擎 comfyui2api/src/comfyui/progress-watchdog.ts 的 DEFAULT_PROGRESS_STALL_MS 同步。 */
export const ENGINE_DEFAULT_PROGRESS_STALL_MS = 30 * 60_000;
export const ENGINE_MIN_PROGRESS_STALL_MS = 60_000;
export const ENGINE_MAX_PROGRESS_STALL_MS = 4 * 60 * 60_000;
/** 引擎在阈值内没给终态时，Backend 兜底收敛前额外等待的宽限（覆盖轮询/回写延迟量级）。 */
export const H3_CHILD_NO_PROGRESS_GRACE_MS = 60_000;

/**
 * 从子任务 params 解析引擎 effective 无进展阈值（与引擎 resolveProgressStallMs 同口径）：
 * 未传/空串/null → 引擎默认；0/负数 → 0（引擎关闭）；其余钳制 1 分钟–4 小时。
 * Backend 目前拿不到引擎设置存储里的实时值（见上方常量块说明），子任务 params
 * 里若带显式 stallTimeoutMs 就是权威单任务覆盖；没带则按引擎默认值推导兜底。
 * 引擎侧将来若把 effective 透传进任务查询回执，优先读那个字段（见任务透传）。
 */
export function resolveEngineStallMs(raw: unknown): number {
    if (raw === undefined || raw === null) return ENGINE_DEFAULT_PROGRESS_STALL_MS;
    if (typeof raw === "string" && raw.trim() === "") return ENGINE_DEFAULT_PROGRESS_STALL_MS;
    const value = Number(raw);
    if (!Number.isFinite(value)) return ENGINE_DEFAULT_PROGRESS_STALL_MS;
    if (value <= 0) return 0;
    return Math.max(ENGINE_MIN_PROGRESS_STALL_MS, Math.min(ENGINE_MAX_PROGRESS_STALL_MS, Math.round(value)));
}

/**
 * Backend 无进展兜底收敛阈值：由引擎 effective 推导（effective + 宽限）。
 * effective = 0 表示引擎关了 → 返回 0 = Backend 不据无进展判死（只留孤儿收敛）。
 * 不要再硬编码独立数字：阈值变化只改引擎側 effective / 上面的镜像常量。
 */
export function h3ChildNoProgressFallbackMs(engineStallMs: number): number {
    if (!(engineStallMs > 0)) return 0;
    return engineStallMs + H3_CHILD_NO_PROGRESS_GRACE_MS;
}

/**
 * waitForTerminal 无进展兜底判定（纯函数，便于单测）：
 * - engineStallMs = 0（引擎关闭）→ 永不据无进展判死；
 * - 否则静止时长超过「effective + 宽限」才判死（引擎本应在 effective 内
 *   给 watchdog_stalled + 终态，Backend 只是引擎进程死亡时的最后收口）。
 */
export function isH3ChildNoProgressFallbackExceeded(
    now: number, lastProgressAt: number, lastUpdatedAt: number, engineStallMs: number,
): boolean {
    const fallbackMs = h3ChildNoProgressFallbackMs(engineStallMs);
    if (!(fallbackMs > 0)) return false;
    if (now - lastProgressAt > fallbackMs) return true;
    return Number.isFinite(lastUpdatedAt) && now - lastUpdatedAt > fallbackMs;
}

/** 旧导出别名（兼容既有引用）：值已改为引擎默认 + 宽限，不再是独立 10 分钟。 */
export const H3_CHILD_NO_PROGRESS_STALE_MS = h3ChildNoProgressFallbackMs(ENGINE_DEFAULT_PROGRESS_STALL_MS);

/**
 * 「这一段可以跳过吗」的唯一判定：有归档成片，且输入没有过期。
 *
 * 只看 `result/resultStorageKey` 会把制作台标着「需重新生成」（inputOutdated）的段当成已完成，
 * 批量生成就变成「都已有最新成片」的空跑，用户以为在重拍、实际拍的是旧参数。
 *
 * `inputChanged` 是权威输入指纹现算结果（有归档指纹且与当前输入不一致 → true）：手工保存提示词的
 * 编辑路径（applyCanvasProjectOperations 的 editorialBefore 对账）可能漏标 `inputOutdated`，
 * 只看标志位会把已改提示词的段误判成已完成而跳过。算不出指纹时回落标志位，不反转现有口径。
 */
export function h3SegmentCompleted(
    segment: Record<string, unknown> | undefined | null,
    inputChanged?: boolean,
): boolean {
    if (!segment) return false;
    if (!segment.result && !segment.resultStorageKey) return false;
    if (segment.inputOutdated === true) return false;
    return inputChanged !== true;
}

/** 只重放仍被画布节点或 Clip 绑定的父任务；已收口的历史任务不会再改变画布。 */
export function boundH3ParentTaskIds(projects: CanvasProject[]): Set<string> {
    const ids = new Set<string>();
    for (const project of projects) {
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
        for (const node of nodes) {
            const metadata = recordOf(node.metadata);
            const nodeTaskId = String(metadata.runtimeTaskId || "");
            if (nodeTaskId) ids.add(nodeTaskId);
            const segments = Array.isArray(metadata.segments) ? metadata.segments : [];
            for (const segment of segments) {
                const clip = recordOf(segment);
                const parentTaskId = String(clip.parentTaskId || "");
                const status = String(clip.status || "");
                if (parentTaskId && (clip.runtimeTaskId || ["queued", "loading", "awaiting_confirmation"].includes(status))) ids.add(parentTaskId);
            }
        }
    }
    return ids;
}


const H3_OUTGOING_CONTEXT_KEYS = ["contextLength", "audioContextLength", "continuationSeamNoiseEnabled", "continuationSeamNoiseMode", "continuationSeamNoise", "continuationSeamNoiseSeed", "continuationSeamNoiseRamp", "continuationAudioRefineEnabled", "continuationAudioDenoise", "continuationAudioSteps", "continuationAudioSampler", "continuationAudioScheduler"] as const;

function compileH3Submission(project: Record<string, unknown>, segment: H3Segment, taskMode: string) {
    const cleaned = withoutLegacyQuickStoryboard(segment);
    const original = compileReferenceSubmission(project, { ...cleaned, taskMode });
    const composite = storyboardCompositePlan({ ...cleaned, taskMode });
    if (!composite) return { compilation: original, composite: null, editableReferences: original.references };
    const effectiveSegment = { ...cleaned, taskMode, referenceBindings: composite.bindings };
    const collapsed = compileReferenceSubmission(project, effectiveSegment);
    const mappedPrompt = remapCompositePrompt(String(cleaned.prompt || ""), composite, original.references, collapsed.references);
    const prompt = mappedPrompt.includes("A single submitted image is a composite storyboard sheet")
        ? mappedPrompt
        : appendToSection(mappedPrompt, "detailed_description", storyboardCompositeDirective(composite));
    return { compilation: compileReferenceSubmission(project, { ...effectiveSegment, prompt }), composite, editableReferences: original.references };
}

function withoutLegacyQuickStoryboard(segment: H3Segment): H3Segment {
    const isLegacyCollage = (value: unknown) => {
        const reference = recordOf(value);
        const tags = Array.isArray(reference.tags) ? reference.tags.map(String) : [];
        const bindingId = String(reference.id || reference.bindingId || "");
        const label = String(reference.label || reference.name || "");
        return String(reference.role || "") === "other" && label === "快速分镜宫格"
            && (tags.includes("quick-storyboard") || bindingId.startsWith("quick-storyboard-"));
    };
    const prompt = String(segment.prompt || "").replace(/^Quick storyboard order: It contains exactly \d+ storyboard panels arranged .*?Do not reproduce the storyboard panels as a collage\.$/gim, "").trim();
    const referenceBindings = Array.isArray(segment.referenceBindings) ? segment.referenceBindings.filter((item) => !isLegacyCollage(item)) : segment.referenceBindings;
    const refItems = Array.isArray(segment.refItems) ? segment.refItems.filter((item) => !isLegacyCollage(item)) : segment.refItems;
    const refs = segment.refs ? Object.fromEntries(Object.entries(segment.refs).map(([key, value]) => [key, Array.isArray(value) ? value.filter((item) => !isLegacyCollage(item)) : value])) : segment.refs;
    return { ...segment, prompt, referenceBindings, refItems, refs };
}

export class H3IdempotencyConflictError extends Error {
    readonly code = "IDEMPOTENCY_CONFLICT";

    constructor(readonly taskId: string) {
        super(`H3 幂等键 ${taskId} 已用于其他任务或不同运行请求`);
        this.name = "H3IdempotencyConflictError";
    }
}

export class CanvasH3Runner {
    private readonly currentChildren = new Map<string, string>();
    private readonly cancelled = new Set<string>();
    private readonly executing = new Set<string>();
    /** 自动恢复调度去重：同一 task 在窗口内只挂一个定时器。 */
    private readonly recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();

    constructor(
        private readonly stores: Stores,
        private readonly events: BackendEventBus,
        // 原生 H3 本地链路已下线：H3 一律走「自选视频模型」，这两个依赖保留成可选只为兼容旧构造点。
        private readonly videoDispatcher?: CanvasVideoDispatcher,
    ) {}

    /**
     * H3 运行默认值：把全局默认视频模型放进 defaults 这一最低优先级层。
     * resolveH3Runtime 的层级为 request > clip > node > nodeParams > defaults > builtIn，
     * 段/节点/请求显式选过模型时不受影响；「跟随默认」才落到全局配置上。
     */
    private h3Defaults(fromPlan?: Record<string, unknown>): Record<string, unknown> {
        const base = recordOf(fromPlan || this.stores.settings.get(H3_DEFAULTS_KEY));
        if (String(base.selectedVideoModel || "").trim()) return base;
        const globalModel = String(recordOf(this.stores.settings.get("ai.config")).videoModel || "").trim();
        if (!globalModel) return base;
        return { ...base, selectedVideoModel: globalModel, selectedVideoModelEnabled: true };
    }

    /** Pure preview: no canonical ops, seed generation, task creation or media writes. */
    preview(input: H3RunInput, inspectedReferenceDigests?: Map<string, string>) {
        const normalized = normalizeInput(input);
        const { project, stale: staleStoryboard } = this.projectWithDerivedStoryboard(normalized.projectId);
        if (!project) throw new Error(`画布不存在: ${normalized.projectId}`);
        const defaults = this.h3Defaults();
        const requirements = this.stores.projects.getH3ProductionRequirements?.(normalized.projectId) || null;
        const diagnostics: Array<{ code: string; nodeId: string; segmentId: string; message: string }> = [];
        const plans = this.plansFor(normalized);
        for (const plan of plans) {
            if (!staleStoryboard.includes(plan.segmentId)) continue;
            diagnostics.push({ code: 'STORYBOARD_TRACK_STALE', nodeId: plan.nodeId, segmentId: plan.segmentId,
                message: '该 Clip 的分镜已按新镜头变化（新增/删除镜头格），Picture 编号会重排；新版制作台不再编译，请重写本段提示词后再生成' });
        }
        const firstPlan = plans[0];
        if (firstPlan?.continuation && firstPlan.continuation.index > 1) {
            try { this.resolveResumeSeed(normalized, firstPlan, project, defaults); }
            catch (error) { diagnostics.push({ code: 'H3_LATENT_RESUME_UNAVAILABLE', nodeId: firstPlan.nodeId, segmentId: firstPlan.segmentId, message: (error as Error).message }); }
        }
        const hashedReferences = new Map<string, string | null>();
        const clips = plans.map(plan => {
            const node = (project.nodes as Array<Record<string, unknown>>).find(item => item.id === plan.nodeId)!;
            const metadata = recordOf(node.metadata);
            const segment = (metadata.segments as H3Segment[]).find(item => item.id === plan.segmentId)!;
            const effective = effectiveH3Runtime(segment, normalized.params || {}, metadata, defaults, true);
            const issue = (code: string, message: string) => diagnostics.push({ code, nodeId: plan.nodeId, segmentId: plan.segmentId, message });
            // Every run must use the same saved values the Clip UI resolves. Execution
            // controls may travel in params, but settings cannot silently replace them:
            // a divergent params value used to be written back over the Clip, which let
            // an MCP call quietly change the panel and the produced footage.
            {
                // 老 Clip 没有自选模型时，基线也要按同一套默认值解析：否则「默认展开流」会被当成用户改了参数。
                const saved = effectiveH3Runtime(segment, {}, metadata, defaults, true).params;
                const changed = Object.keys(effective.params).filter(key => (H3_PARAM_KEYS as readonly string[]).includes(key)
                    && stableH3Fingerprint(effective.params[key]) !== stableH3Fingerprint(saved[key]));
                if (changed.length) issue('H3_UI_PARAMETER_MISMATCH', `H3 参数必须与 Clip 保存值一致：${changed.join('、')}；请先保存 Clip 参数，再重新预检提交`);
            }
            for (const message of effective.parameterIssues) issue('INVALID_H3_PARAMETERS', message);
            if (effective.params.selectedVideoModelEnabled === true && !String(effective.params.selectedVideoModel || "").trim()) issue("SELECTED_VIDEO_MODEL_REQUIRED", "已启用自选视频模型，请先选择一个已配置的视频模型");




            // Canvas runs consume the saved manual edit. Published prose and shot tracks
            // remain compilation baselines, not content locks on this generation entry.
            for (const message of h3StoryboardIssues(segment)) issue('STORYBOARD_MISMATCH', message);
            let compilation: ReturnType<typeof compileReferenceSubmission> | undefined;
            try { compilation = compileH3Submission(project, segment, String(effective.params.taskMode)).compilation; assertReferenceCompilation(compilation); }
            catch (error) { issue('REFERENCE_INVALID', (error as Error).message); }
            if (plan.continuation && effective.params.latentUpscaleEnabled === true) issue('INCOMPATIBLE_PARAMETERS', '潜空间续写不能与潜空间放大二采混用');
            const { params, sources, policy } = effective;
            return { nodeId: plan.nodeId, segmentId: plan.segmentId, savedRuntime: Object.fromEntries(H3_PARAM_KEYS.filter(key => segment[key] !== undefined).map(key => [key, segment[key]])), effectiveRuntime: params, parameterSources: sources, policy,
                expectedDimensions: { firstPass: estimateH3Dimensions(params), final: estimateH3Dimensions(params, params.latentUpscaleEnabled === true) },
                promptHash: stableH3Fingerprint(compilation?.compiledPrompt || segment.prompt || ''), referenceMap: compilation?.references.map(ref => ({ id: ref.id, token: ref.token, role: ref.role, subjectId: ref.subjectId, sourceNodeId: ref.sourceNodeId, storageKey: ref.storageKey })) || [] };
        });
        const planHash = stableH3Fingerprint({ projectId: normalized.projectId,
            selection: { nodeId: normalized.nodeId, nodeIds: normalized.nodeIds, segmentId: normalized.segmentId, segmentIndex: normalized.segmentIndex, endSegmentId: normalized.endSegmentId,
                runFromCurrent: normalized.runFromCurrent, skipCompleted: normalized.skipCompleted, forceRegenerate: normalized.forceRegenerate },
            clips: clips.map(clip => {
                const node = (project.nodes as any[]).find(node => node.id === clip.nodeId);
                const segment = node.metadata.segments.find((segment: any) => segment.id === clip.segmentId);
                return { nodeId: clip.nodeId, segmentId: clip.segmentId, promptHash: clip.promptHash,
                    params: Object.fromEntries(Object.entries(clip.effectiveRuntime).filter(([key]) => (H3_PARAM_KEYS as readonly string[]).includes(key))),
                    storyboard: segment.storyboardShots || [], composite: segment.storyboardCompositeEnabled === true,
                    references: clip.referenceMap.map(reference => {
                        const key = String(reference.storageKey || "");
                        if (!key) return { ...reference, sha256: null };
                        if (!hashedReferences.has(key)) {
                            const digest = archivedMediaDigest(this.stores.media.meta(key));
                            hashedReferences.set(key, digest);
                            if (digest) inspectedReferenceDigests?.set(key, digest);
                        }
                        return { ...reference, sha256: hashedReferences.get(key) || null };
                    }),
                };
            }),
        });
        const blockedKeys = new Set(diagnostics.map(issue => `${issue.nodeId}:${issue.segmentId}`));
        const readyTargets = clips.filter(clip => !blockedKeys.has(`${clip.nodeId}:${clip.segmentId}`)).map(clip => ({ nodeId: clip.nodeId, segmentId: clip.segmentId }));
        return { ready: readyTargets.length > 0, readyTargets, blockedTargets: diagnostics, warnings: [], revision: Number(project.revision || 0), planHash, requirements, clips, diagnostics };
    }

    /** Read-only diagnosis; delegates to the shared module so HTTP and MCP agree. */
    diagnoseClips(input: Parameters<typeof diagnoseH3Clips>[1]) { return diagnoseH3Clips(this.stores, input); }

    previewFrozen(input: H3RunInput, project: CanvasProject, defaults: Record<string, unknown>) {
        const stores = { ...this.stores, settings: { ...this.stores.settings, get: (key: string) => key === H3_DEFAULTS_KEY ? defaults : this.stores.settings.get(key) },
            projects: { ...this.stores.projects, get: (id: string) => id === project.id ? project : this.stores.projects.get(id) } } as Stores;
        return new CanvasH3Runner(stores, this.events, this.videoDispatcher).preview(input);
    }

    /** Backend-only frozen planning: canonicalization is confined to a private copy. */
    startFrozen(input: H3RunInput, clientTaskId: string | undefined, project: CanvasProject, defaults: Record<string, unknown>) {
        const snapshot = structuredClone(project);
        const stores = { ...this.stores, settings: { ...this.stores.settings, get: (key: string) => key === H3_DEFAULTS_KEY ? defaults : this.stores.settings.get(key) },
            projects: { ...this.stores.projects, get: (id: string) => id === project.id ? snapshot : this.stores.projects.get(id),
                applyOperations: (_id: string, _revision: unknown, ops: CanvasOperation[]) => {
                    for (const op of ops) if (op.type === "update_h3_segment") {
                        const node = (snapshot.nodes as any[]).find(node => node.id === op.nodeId);
                        const segment = node?.metadata?.segments?.find((segment: any) => segment.id === op.segmentId);
                        if (segment) Object.assign(segment, op.patch);
                    }
                    return {} as never;
                } } } as Stores;
        const planner = new CanvasH3Runner(stores, this.events, this.videoDispatcher);
        const normalized = normalizeInput(input);
        const inspectedReferenceDigests = new Map<string, string>();
        const checked = planner.preview(normalized, inspectedReferenceDigests);
        if (!checked.ready || checked.diagnostics.some(issue => issue.code === 'H3_UI_PARAMETER_MISMATCH')) throw new Error(checked.diagnostics.map(issue => issue.message).join("；"));
        if (normalized.expectedPlanHash && normalized.expectedPlanHash !== checked.planHash) throw new Error("所选生成输入已变化，请刷新预览");
        return this.start({ ...normalized, expectedPlanHash: undefined }, clientTaskId, planner.buildRunPlan(normalized, [], inspectedReferenceDigests));
    }

    start(input: H3RunInput, clientTaskId?: string, preparedPlan?: H3RunPlan) {
        const normalized = normalizeInput(input);
        // Replay immutable caller intent before consulting today's draft/defaults.
        // The persisted runPlan is execution history, not part of that intent.
        const existing = clientTaskId ? this.stores.tasks.get(clientTaskId) : null;
        if (existing) {
            if (existing.kind !== "canvas-h3-run" || h3RunIntentFingerprint(normalized) !== h3RunIntentFingerprint(existing.input as H3RunInput)) {
                throw new H3IdempotencyConflictError(existing.id);
            }
            return existing;
        }
        if (clientTaskId && this.stores.tasks.getTombstone?.(clientTaskId)) throw Object.assign(new Error(`TASK_HISTORY_PRUNED: ${clientTaskId}`), { code: "TASK_HISTORY_PRUNED", retryable: false });
        if (normalized.params?.confirmSecondPass === true) throw new Error("请通过 H3 确认接口继续原任务，不能另建二采任务");
        const project = this.stores.projects.get(normalized.projectId);
        if (!project) throw new Error(`画布不存在: ${normalized.projectId}`);
        // 同一请求的重放必须在参数校验之前认出原任务：随机种子模式会把解析后的种子
        // 写回 Clip，重放请求里记的还是提交时的种子，按当前保存值比较会误判成参数偏差。
        const duplicate = this.findActiveDuplicate(normalized);
        if (duplicate) {
            // 旧投影可能因同节点另一 Clip 占据顶层 taskId 而丢失；即使拒绝新提交，
            // 也恢复原任务的确认入口，不能让用户只看见重新生成按钮。
            if (duplicate.status === "awaiting_confirmation") this.projectAwaiting(duplicate);
            const pending = confirmationOf(duplicate).pending[0];
            const { runPlan: _frozen, ...originalInput } = duplicate.input as H3RunInput;
            const sameInput = stableH3Fingerprint(normalized) === stableH3Fingerprint(originalInput);
            const plan = pending && this.plansForTask(duplicate).find((item) => item.nodeId === pending.nodeId && item.segmentId === pending.segmentId);
            const sameClip = plan && this.clipCacheState(normalized, plan, normalized.params || {}, new Map()).fingerprint === pending.firstPassFingerprint;
            if (!sameInput || (duplicate.status === "awaiting_confirmation" && !sameClip)) {
                throw Object.assign(
                    new Error(`H3 Clip 正被任务 ${duplicate.id} 占用；请先完成或放弃该任务`),
                    { code: "H3_CLIP_OCCUPIED", taskId: duplicate.id },
                );
            }
            return duplicate;
        }
        const stages: Record<string, number> = {};
        let stageAt = performance.now();
        const mark = (name: string) => { const now = performance.now(); stages[name] = Math.round(now - stageAt); stageAt = now; };
        const preview = preparedPlan ? { diagnostics: [], planHash: "" } : this.preview(normalized);
        mark("preview");
        if (normalized.expectedPlanHash && normalized.expectedPlanHash !== preview.planHash) throw Object.assign(new Error('生成预检已过期，请重新读取参数与预检'), { code: 'STALE_H3_PREVIEW', preview });
        const blocking = preview.diagnostics.filter(issue => issue.code !== 'REFERENCE_INVALID');
        if (blocking.length && (blocking.some(issue => issue.code === 'H3_UI_PARAMETER_MISMATCH') || !("readyTargets" in preview && preview.readyTargets.length))) throw Object.assign(new Error(blocking.map(issue => `${issue.segmentId}: ${issue.message}`).join('；')), { code: 'H3_EXECUTION_CONTRACT_MISMATCH', diagnostics: blocking });
        // 单个 Clip 的参考素材不完整只跳过它自己；其余 Clip 必须照常入队，不能整批卡死。
        const blockedPlans = preparedPlan ? [] : this.validatePlannedReferences(project, normalized);
        mark("validate");
        for (const issue of blocking) if (!blockedPlans.some(plan => plan.nodeId === issue.nodeId && plan.segmentId === issue.segmentId)) blockedPlans.push({ nodeId: issue.nodeId, segmentId: issue.segmentId, clipNumber: 0, reason: issue.message });
        const allPlans = preparedPlan ? [] : this.plansFor(normalized);
        mark("plansFor");
        const failedGroups = new Set(allPlans.filter(plan => plan.continuation && blockedPlans.some(block => block.nodeId === plan.nodeId && block.segmentId === plan.segmentId)).map(plan => plan.continuation!.group));
        for (const plan of allPlans) if (plan.continuation && failedGroups.has(plan.continuation.group) && !blockedPlans.some(block => block.nodeId === plan.nodeId && block.segmentId === plan.segmentId)) blockedPlans.push({ nodeId: plan.nodeId, segmentId: plan.segmentId, clipNumber: plan.segmentIndex + 1, reason: "前置连续组不可执行" });
        const runPlan = preparedPlan || this.buildRunPlan(normalized, blockedPlans);
        mark("buildRunPlan");
        if (blockedPlans.length) logger.warn("H3 批量运行跳过参考素材不完整的 Clip", { projectId: normalized.projectId, blocked: blockedPlans.map((item) => `${item.segmentId}: ${item.reason}`) });
        const frozenInput = { ...normalized, runPlan };
        const created = clientTaskId
            ? this.stores.tasks.create(clientTaskId, "canvas-h3-run", frozenInput, {})
            : this.stores.tasks.create("canvas-h3-run", frozenInput, {});
        mark("taskCreate");
        const task = this.stores.tasks.update(created.id, { result: { plans: runPlan.plans } });
        this.publish(task, "task.created");
        mark("taskUpdatePublish");
        if (Object.values(stages).reduce((sum, ms) => sum + ms, 0) >= 200) logger.warn("h3-start-stages", { ...stages, plans: runPlan.plans.length });
        this.bindParent(task);
        void this.runWithSlot(task).catch((error) => this.fail(task.id, error));
        return task;
    }

    private validatePlannedReferences(project: Record<string, unknown>, input: H3RunInput) {
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
        const wanted = input.nodeIds?.length ? new Set(input.nodeIds) : input.nodeId ? new Set([input.nodeId]) : null;
        // 逐 Clip 收集：坏 Clip 只影响自己，不能因为一个 Clip 而否掉整批计划。
        const blocked: Array<{ nodeId: string; segmentId: string; clipNumber: number; reason: string }> = [];
        for (const node of nodes.filter((item) => String(item.type || "").includes("minimax") && (!wanted || wanted.has(String(item.id || ""))))) {
            const segments = Array.isArray(recordOf(node.metadata).segments) ? recordOf(node.metadata).segments as H3Segment[] : [];
            for (const plan of this.planNode(node, input)) {
                const segment = segments.find((item) => String(item.id || "") === plan.segmentId);
                if (!segment) continue;
                const taskMode = normalizeTaskMode(input.params?.taskMode || input.params?.mode || segment.taskMode || segment.mode);
                try {
                    assertReferenceCompilation(compileH3Submission(project, segment, taskMode).compilation);
                } catch (error) {
                    blocked.push({ nodeId: String(node.id || ""), segmentId: String(plan.segmentId || ""), clipNumber: plan.segmentIndex + 1, reason: (error as Error).message });
                }
            }
        }
        return blocked;
    }

    /**
     * 幂等边界必须落在 H3 编排器，而不是依赖每个调用方传来的随机 key。
     * 浏览器刷新、MCP 重试、SSE 重连都可能产生不同的 key；只按 key 去重
     * 会再次创建父任务，进而再次创建 ComfyUI 子任务。
     */
    private findActiveDuplicate(input: H3RunInput) {
        const project = this.stores.projects.get(input.projectId);
        if (!project) return null;
        const requested = new Set(this.targetKeys(project, input));
        if (!requested.size) for (const key of this.targetKeys(project, { ...input, skipCompleted: false })) requested.add(key);
        if (!requested.size) return null;
        const active: RuntimeTask[] = [];
        for (const status of ["queued", "running", "awaiting_confirmation"] as const) {
            for (let offset = 0; ; offset += 500) {
                const page = this.stores.tasks.list({ kind: "canvas-h3-run", projectId: input.projectId, status, limit: 500, offset });
                active.push(...page);
                if (page.length < 500) break;
            }
        }
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
        return active.find((task) => {
                const targets = task.result?.plans;
                const original = normalizeInput(task.input as H3RunInput);
                const keys = Array.isArray(targets) ? targets.map((plan) => `${String(recordOf(plan).nodeId || "")}:${String(recordOf(plan).segmentId || "")}`) : this.targetKeys(project, { ...original, skipCompleted: false });
                // 方案二：尾帧链一次规划整条链，但段是逐段绑定/释放的。已终态释放的段
                // （error/cancelled/success 且无 parentTaskId 与 runtimeTaskId）不再被该任务
                // 占用，允许单独重提；仍活动绑定的段继续拒绝，保障同段不被两个任务同时生成。
                // 段不存在或无法判定时保守算占用，保留刚创建未绑定段的并发保护。
                const occupied = keys.filter((key) => {
                    const split = key.indexOf(":");
                    const nodeId = key.slice(0, split), segmentId = key.slice(split + 1);
                    const node = nodes.find((item) => String(item.id || "") === nodeId);
                    const segments = Array.isArray(recordOf(node?.metadata).segments) ? recordOf(node?.metadata).segments as H3Segment[] : [];
                    const segment = segments.find((item) => String(item.id || "") === segmentId);
                    if (!segment) return true;
                    const released = ["error", "cancelled", "success", "succeeded", "ready"].includes(String(segment.status || "").toLowerCase())
                        && !String(segment.parentTaskId || "") && !String(segment.runtimeTaskId || "");
                    return !released;
                });
                return occupied.some((key) => requested.has(key));
            }) || null;
    }

    private targetKeys(project: Record<string, unknown>, input: H3RunInput) {
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
        const wanted = input.nodeIds?.length ? new Set(input.nodeIds) : input.nodeId ? new Set([input.nodeId]) : null;
        return nodes
            .filter((node) => String(node.type || "").includes("minimax") && (!wanted || wanted.has(String(node.id || ""))))
            .flatMap((node) => this.planNode(node, input).map((plan) => `${plan.nodeId}:${plan.segmentId}`));
    }

    resume(task: RuntimeTask) {
        if (task.kind === "canvas-h3-run" && task.status === "awaiting_confirmation") {
            this.projectAwaiting(task);
            return task;
        }
        if (task.kind !== "canvas-h3-run" || !["queued", "running"].includes(task.status)) return task;
        void this.runWithSlot(task).catch((error) => this.fail(task.id, error));
        return task;
    }

    /** 用户决议只允许当前待确认的单段；持久 CAS 成功后才唤醒驱动器。 */
    resolveConfirmation(id: string, request: H3ConfirmationAction): RuntimeTask {
        const current = this.stores.tasks.get(id);
        if (!current || current.kind !== "canvas-h3-run") throw new Error("找不到 H3 父任务");
        const confirmation = confirmationOf(current);
        const pending = confirmation.pending[0];
        const previousDecision = [...this.stores.tasks.events(id)].reverse().find((item) => item.type === "h3_decision" && String(item.payload.segmentId) === request.segmentId && Number(item.payload.expectedRevision) === request.expectedRevision);
        if (previousDecision) {
            if (previousDecision.payload.action === request.action) return current;
            throw new Error("H3 决议冲突，请刷新任务");
        }
        if (current.status !== "awaiting_confirmation" || !pending) {
            throw new Error("H3 任务不是待确认状态或决议冲突");
        }
        if (request.segmentId !== pending.segmentId || request.expectedRevision !== confirmation.revision) throw new Error("H3 确认快照已变化，请刷新后重试");
        const input = normalizeInput(current.input as H3RunInput);
        const project = this.stores.projects.get(input.projectId);
        const node = project && (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === pending.nodeId);
        const segment = Array.isArray(recordOf(node?.metadata).segments) ? (recordOf(node?.metadata).segments as H3Segment[]).find((item) => item.id === pending.segmentId) : undefined;
        if (!segment || segment.firstPassReady !== true || String(segment.firstPassFingerprint || "") !== pending.firstPassFingerprint || String(segment.firstPassResult || "") !== pending.firstPassResult || String(segment.runtimeTaskId || "") !== id || (segment.parentTaskId && segment.parentTaskId !== id)) throw new Error("H3 一采或节点绑定已变化，请刷新后重试");
        const plans = this.plansForTask(current);
        const plan = plans.find((item) => item.nodeId === pending.nodeId && item.segmentId === pending.segmentId);
        if (!plan) throw new Error("H3 目标 Clip 已从执行计划中移除");
        const frozenProject = this.projectFor(input);
        const frozenNodes = Array.isArray(frozenProject.nodes) ? frozenProject.nodes as Array<Record<string, unknown>> : [];
        const frozenNode = frozenNodes.find((item) => String(item.id) === pending.nodeId);
        const frozenMetadata = recordOf(frozenNode?.metadata);
        const frozenSegment = (Array.isArray(frozenMetadata.segments) ? frozenMetadata.segments as H3Segment[] : []).find((item) => item.id === pending.segmentId);
        if (!frozenSegment) throw new Error("H3 运行快照缺少目标 Clip");
        let inFlight: H3Confirmation["inFlight"];
        if (request.action === "confirm") {
            const defaults = this.h3Defaults(input.runPlan?.defaults);
            const frozenOverride = this.withPlannedSeed(input, plan, input.params || {});
            const frozenParams = extractParams(frozenSegment, frozenOverride, frozenMetadata, defaults);
            const kind = h3ConfirmationKind(frozenSegment, frozenParams);
            const firstChild = this.stores.tasks.get(pending.firstPassChildTaskId);
            if (!kind || (kind === "latent") !== (firstChild?.params.latentConfirmationPhase === "first")) throw new Error("待确认一采与生成模式不匹配，不能转为另一种二采；请保留一采或放弃后重新生成");
            const completedFingerprints = new Map(this.stores.tasks.events(id)
                .filter((event) => (event.type === "clip_completed" || event.type === "clip_reused") && event.payload.fingerprint)
                .map((event) => [`${event.payload.nodeId}:${event.payload.segmentId}`, String(event.payload.fingerprint)]));
            const cache = this.clipCacheState(input, plan, { ...input.params, confirmSecondPass: true }, completedFingerprints);
            if (![cache.fingerprint, cache.legacyFingerprint, cache.loggedLegacyFingerprint].includes(pending.firstPassFingerprint)) throw new Error("H3 参数或上游已变化，请重新生成一采");
            const attempt = this.stores.tasks.events(id).filter((item) => item.type === "h3_decision" && item.payload.action === "confirm" && item.payload.segmentId === pending.segmentId).length + 1;
            inFlight = { nodeId: pending.nodeId, segmentId: pending.segmentId, action: "confirm", attempt, childTaskId: h3ChildId(id, pending.nodeId, pending.segmentId, "second_pass", attempt), postpassParams: extractParams(frozenSegment, { ...frozenOverride, ...pickH3PostpassParams(recordOf(request.postpassParams), frozenParams.latentUpscaleEnabled === true), confirmSecondPass: true }, frozenMetadata, defaults) };
        }
        const nextConfirmation: H3Confirmation = { ...confirmation, revision: confirmation.revision + 1, ...(inFlight ? { inFlight } : {}) };
        if (!inFlight) delete nextConfirmation.inFlight;
        const status = request.action === "discard" ? "cancelled" : "running";
        const result = { ...recordOf(current.result), phase: request.action === "discard" ? "complete" : inFlight ? "second_pass" : "remaining", confirmation: nextConfirmation };
        const updated = this.stores.tasks.transitionH3(id, "awaiting_confirmation", confirmation.revision, { status, result, error: null }, { type: "h3_decision", payload: { action: request.action, nodeId: pending.nodeId, segmentId: pending.segmentId, firstPassFingerprint: pending.firstPassFingerprint, expectedRevision: request.expectedRevision, ...(inFlight ? { childTaskId: inFlight.childTaskId } : {}) } });
        if (!updated) throw new Error("H3 决议已被其他请求处理，请刷新任务");
        this.publish(updated, "task.updated");
        if (request.action === "discard") {
            this.restorePrevious(input.projectId, pending, true);
            this.finishParentNode(updated, "cancelled");
        } else {
            void this.runWithSlot(updated).catch((error) => this.fail(id, error));
        }
        return this.stores.tasks.get(id)!;
    }

    private plansForTask(task: RuntimeTask): H3Plan[] {
        const frozen = (task.input as H3RunInput).runPlan;
        if (frozen?.version === 1) return frozen.plans;
        const plans = task.result?.plans;
        if (Array.isArray(plans)) return plans as H3Plan[];
        return this.plansFor(normalizeInput(task.input as H3RunInput));
    }

    private plansFor(input: H3RunInput) {
        const project = this.stores.projects.get(input.projectId);
        if (!project) throw new Error("H3 画布不存在");
        const nodes = project.nodes as Array<Record<string, unknown>>;
        const wanted = input.nodeIds?.length ? new Set(input.nodeIds) : input.nodeId ? new Set([input.nodeId]) : null;
        const requirements = this.stores.projects.getH3DraftRequirements?.(input.projectId);
        const decorate = (node: Record<string, unknown>, plans: H3Plan[]) => {
            const segments = recordOf(node.metadata).segments as H3Segment[];
            return plans.map(plan => {
                const targetId = recordOf(segments[plan.segmentIndex]?.productionClipProjection).targetId;
                const numbering = requirements?.clips.find(clip => clip.nodeId === plan.nodeId && clip.segmentId === plan.segmentId)?.numbering;
                return { ...plan, ...(targetId ? { numbering: numbering || null } : {}) };
            });
        };
        return nodes.filter((node) => String(node.type || "").includes("minimax") && (!wanted || wanted.has(String(node.id || "")))).flatMap((node) => {
            // 显式多段：只取被点选的这些 Clip，每段各算一份计划（不按区间展开，也不连带未点选的段）。
            if (input.segmentIds?.length) {
                const nodeSegmentIds = new Set((recordOf(node.metadata).segments as H3Segment[] || []).map(segment => String(segment.id || "")));
                const requested = new Set(input.segmentIds.map(String));
                const collected = new Map<string, H3Plan>();
                // 跨节点的段列表：只处理确实属于这个节点的段，别把别的节点的段当成「找不到所选 Clip」。
                for (const requestId of requested) {
                    if (!nodeSegmentIds.has(requestId)) continue;
                    for (const plan of decorate(node, this.planNode(node, { ...input, segmentId: requestId, segmentIds: undefined, endSegmentId: undefined }))) {
                        if (!requested.has(String(plan.segmentId)) || collected.has(String(plan.segmentId))) continue;
                        collected.set(String(plan.segmentId), plan);
                    }
                }
                return [...collected.values()].sort((a, b) => a.segmentIndex - b.segmentIndex);
            }
            return decorate(node, this.planNode(node, input));
        });
    }

    /** Resolve only the task that produced the predecessor currently bound to this canvas Clip. */
    private resolveResumeSeed(input: H3RunInput, plan: H3Plan, project: Record<string, unknown>, defaults: Record<string, unknown>): H3ResumeSeed {
        const continuation = plan.continuation;
        if (!continuation || continuation.index < 2 || plan.segmentIndex < 1) throw new Error("H3 续跑缺少上一段身份");
        const node = (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId);
        const metadata = recordOf(node?.metadata);
        const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
        const previous = segments[plan.segmentIndex - 1];
        const selected = segments[plan.segmentIndex];
        const storageKey = String(previous?.resultStorageKey || "");
        if (!previous?.id) throw new Error(`H3_RESUME_PREVIOUS_CLIP_MISSING: Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 找不到上一段 Clip 身份`);
        if (!selected) throw new Error(`H3_RESUME_TARGET_CLIP_MISSING: Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 不在当前运行快照中`);
        if (!storageKey) throw new Error(`H3_RESUME_PREVIOUS_RESULT_MISSING: 上一段 Clip ${previous.id} 缺少已归档结果 storageKey；需从组首运行`);
        const selectedParams = extractParams(selected, input.params || {}, metadata, defaults);
        for (const status of ["succeeded", "cancelled"] as const) {
            for (let offset = 0; ; offset += 500) {
                const parents = this.stores.tasks.list({ kind: "canvas-h3-run", projectId: input.projectId, status, limit: 500, offset });
                for (const parent of parents) {
                    const completed = [...this.stores.tasks.events(parent.id)].reverse().find((event) => event.type === "clip_completed"
                        && event.payload.segmentId === previous.id
                        && String(recordOf(event.payload.output).storageKey || "") === storageKey);
                    if (!completed) continue;
                    const sourceNodeId = String(completed.payload.nodeId || "");
                    const sourcePlan = (parent.input as H3RunInput).runPlan?.plans.find((item) => item.nodeId === sourceNodeId && item.segmentId === previous.id);
                    if (sourcePlan?.continuation?.group !== continuation.group || sourcePlan?.continuation?.index !== continuation.index - 1) continue;
                    const child = this.stores.tasks.get(String(completed.payload.childTaskId || ""));
                    const binding = recordOf(child?.params.canvasBinding);
                    if (child?.status !== "succeeded" || child.parentTaskId !== parent.id || binding.projectId !== input.projectId
                        || binding.nodeId !== sourceNodeId || binding.segmentId !== previous.id) continue;
                    let descriptor: Record<string, unknown>;
                    try { descriptor = JSON.parse(String(child.params.continuationTask || "")) as Record<string, unknown>; } catch { continue; }
                    if (descriptor.workflow !== input.projectId || descriptor.node !== "nf_v15" || descriptor.group !== continuation.group
                        || descriptor.run !== parent.id || descriptor.index !== continuation.index - 1) continue;
                    for (const key of ["aspectRatio", "megapixels", "latentUpscaleAlign", "modelName", "videoVae", "audioVae"] as const) {
                        if (JSON.stringify(child.params[key]) !== JSON.stringify(selectedParams[key])) {
                            throw new Error(`Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 的 ${key} 与上一段潜变量不匹配，请恢复参数或从组首运行`);
                        }
                    }
                    return {
                        nodeId: plan.nodeId, sourceNodeId, group: continuation.group, previousIndex: continuation.index - 1,
                        sourceParentTaskId: parent.id, sourceChildTaskId: child.id, sourceSegmentId: String(previous.id), sourceStorageKey: storageKey,
                        contextParams: Object.fromEntries(H3_OUTGOING_CONTEXT_KEYS.filter((key) => child.params[key] !== undefined).map((key) => [key, child.params[key]])),
                    };
                }
                if (parents.length < 500) break;
            }
        }
        throw new Error(`Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 找不到与上一段当前成片匹配的潜空间续写任务，请从组首运行`);
    }

    /**
     * skipCompleted=true 且目标段的成片都已存在时，这是一次「全部已完成」的成功空跑：
     * 返回合法的空计划，让 start() 照常建任务并由 execute() 收口为 succeeded。
     * 只有目标确实存在（wanted 节点齐全且有段）、没有显式 segmentId 找不到、且没有
     * blockedPlans 时才成立；其余情况返回 null，交还原路径按原逻辑报错。
     */
    private completedSkipRunPlan(input: H3RunInput, blockedPlans: Array<{ nodeId: string; segmentId: string; clipNumber: number; reason: string }>): H3RunPlan | null {
        if (!input.skipCompleted || blockedPlans.length) return null;
        const project = this.stores.projects.get(input.projectId);
        const nodes = Array.isArray(project?.nodes) ? project!.nodes as Array<Record<string, unknown>> : [];
        const wanted = input.nodeIds?.length ? new Set(input.nodeIds.map(String)) : input.nodeId ? new Set([String(input.nodeId)]) : null;
        if (wanted?.size) {
            const matched = nodes.filter((node) => String(node.type || "").includes("minimax") && wanted.has(String(node.id || "")));
            if (matched.length !== wanted.size) return null;
            if (matched.some((node) => !(recordOf(node.metadata).segments as unknown[] | undefined)?.length)) return null;
        }
        let targets: H3Plan[];
        try {
            // 去掉 skipCompleted 重算目标：段已被过滤掉不等于「没有目标」。
            // 显式 segmentId 找不到等契约错误会在这里按原逻辑抛出，交回调用方继续抛出。
            targets = this.plansFor({ ...input, skipCompleted: false });
        } catch {
            return null;
        }
        if (!targets.length) return null;
        for (const plan of targets) {
            const node = nodes.find((item) => String(item.id || "") === plan.nodeId);
            const segments = Array.isArray(recordOf(node?.metadata).segments) ? recordOf(node!.metadata).segments as H3Segment[] : [];
            const segment = segments.find((item) => String(item.id || "") === plan.segmentId);
            // 过期段（inputOutdated）不算「全完成」：它必须真重拍，不能收口成空跑。
            if (!h3SegmentCompleted(segment)) return null;
        }
        const noOpPlan: H3RunPlan = {
            version: 1,
            plans: [],
            referenceDigests: {},
            project: { nodes: [], referenceCatalog: [] },
            defaults: this.h3Defaults(),
            requirements: this.stores.projects.getH3ProductionRequirements?.(input.projectId) || null,
        };
        return structuredClone(noOpPlan);
    }

    private buildRunPlan(input: H3RunInput, blockedPlans: Array<{ nodeId: string; segmentId: string; clipNumber: number; reason: string }> = [], inspectedReferenceDigests?: Map<string, string>): H3RunPlan {
        const blockedKeys = new Set(blockedPlans.map((item) => `${item.nodeId}:${item.segmentId}`));
        const allPlans = this.plansFor(input);
        const plans = allPlans.filter((plan) => !blockedKeys.has(`${plan.nodeId}:${plan.segmentId}`));
        if (!plans.length) {
            const completedNoOp = this.completedSkipRunPlan(input, blockedPlans);
            if (completedNoOp) return completedNoOp;
            throw new Error(blockedPlans.length
                ? `没有可运行的 H3 Clip：${blockedPlans.slice(0, 3).map((item) => `Clip ${item.clipNumber}：${item.reason}`).join("；")}`
                : "没有符合条件的 H3 Clip");
        }
        const derivedProject = this.projectWithDerivedStoryboard(input.projectId);
        const before = derivedProject.project!;
        const stalePlan = plans.find(plan => derivedProject.stale.includes(plan.segmentId));
        if (stalePlan) throw new Error(`Clip ${stalePlan.numbering?.clipNumber ?? stalePlan.segmentIndex + 1} 的分镜已按新镜头变化（新增/删除镜头格），Picture 编号会重排；新版制作台不再编译，请重写本段提示词后再生成`);
        const defaults = this.h3Defaults();
        if (plans[0].continuation?.index && plans[0].continuation.index > 1 && new Set(plans.map((plan) => plan.nodeId)).size !== 1) {
            throw new Error("从组中间接入潜变量时只能选择一个 H3 节点");
        }
        const resumeSeed = plans[0].continuation && plans[0].continuation.index > 1
            ? this.resolveResumeSeed(input, plans[0], before, defaults)
            : undefined;
        const sizeOps = (before.nodes as Array<Record<string, unknown>>).flatMap((node) => {
            const groups = new Map<string, H3Plan[]>();
            for (const plan of plans.filter((item) => item.nodeId === node.id && item.continuation)) {
                const group = plan.continuation!.group;
                groups.set(group, [...(groups.get(group) || []), plan]);
            }
            if (!groups.size) return [];
            // A latent chain cannot skip its head or any middle clip, even if that clip's references are invalid.
            const metadata = recordOf(node.metadata);
            const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
            return [...groups.values()].flatMap((nodePlans) => {
                const firstIndex = resumeSeed && nodePlans[0].nodeId === resumeSeed.nodeId && nodePlans[0].continuation?.group === resumeSeed.group ? resumeSeed.previousIndex + 1 : 1;
                if (nodePlans[0].continuation?.index !== firstIndex || nodePlans.some((plan, index) => plan.continuation?.index !== firstIndex + index)) {
                    throw new Error("潜空间续写不能跳过连续组中的 Clip；请修复参考素材后从组首重新运行");
                }
                const head = segments.find((segment) => segment.id === nodePlans[0].segmentId);
                if (!head) throw new Error("潜空间续写组首 Clip 已不存在");
                const headParams = extractParams(head, input.params || {}, metadata, defaults);
                const aspectRatio = String(headParams.aspectRatio || "");
                const megapixels = Number(headParams.megapixels);
                const latentUpscaleAlign = Number(headParams.latentUpscaleAlign || 2);
                if (!aspectRatio || aspectRatio === "原图比例" || !Number.isFinite(megapixels) || megapixels <= 0 || !Number.isFinite(latentUpscaleAlign) || latentUpscaleAlign <= 0) {
                    throw new Error("潜空间续写需要组首 Clip 使用固定画幅和有效分辨率，才能让后续 Clip 继承同一潜变量尺寸");
                }
                if (nodePlans.some((plan) => {
                    const segment = segments.find((item) => item.id === plan.segmentId);
                    return segment && extractParams(segment, input.params || {}, metadata, defaults).latentUpscaleEnabled === true;
                })) throw new Error("潜空间续写当前不能与 H3 潜空间放大二采混用；二采会改变保存的潜变量尺寸");
                const inherited = { aspectRatio, megapixels, latentUpscaleAlign };
                return nodePlans.slice(1).flatMap((plan) => {
                    const segment = segments.find((item) => item.id === plan.segmentId);
                    if (!segment) throw new Error(`潜空间续写 Clip ${plan.segmentId} 已不存在`);
                    const patch = Object.fromEntries(Object.entries(inherited).filter(([key, value]) => segment[key] !== value));
                    return Object.keys(patch).length ? [{ type: "update_h3_segment", nodeId: plan.nodeId, segmentId: plan.segmentId, patch }] : [];
                });
            });
        });
        const canonicalOps = plans.flatMap((plan) => {
            const patch = this.canonicalSegmentPatch(before, plan, input.params || {}, true);
            return Object.keys(patch).length ? [{ type: "update_h3_segment", nodeId: plan.nodeId, segmentId: plan.segmentId, patch }] : [];
        });
        if (canonicalOps.length || sizeOps.length) this.stores.projects.applyOperations(input.projectId, Number(before.revision || 0), [...canonicalOps, ...sizeOps], { runtimeWrite: true, source: { clientId: "task:h3", kind: "task", label: "H3 参数规范化" } });
        const project = this.projectWithDerivedStoryboard(input.projectId).project!;
        const nodes = project.nodes as Array<Record<string, unknown>>;
        const selectedNodeIds = new Set(plans.map((plan) => plan.nodeId));
        const sourceNodeIds = new Set<string>();
        const assetIds = new Set<string>();
        for (const node of nodes.filter((item) => selectedNodeIds.has(String(item.id)))) {
            const segments = recordOf(node.metadata).segments as H3Segment[];
            for (const plan of plans.filter((item) => item.nodeId === node.id)) {
                const segment = segments.find((item) => item.id === plan.segmentId);
                for (const binding of segment?.referenceBindings || []) {
                    if (binding.sourceNodeId) sourceNodeIds.add(String(binding.sourceNodeId));
                    if (binding.assetId) assetIds.add(String(binding.assetId));
                }
                for (const group of Object.values(recordOf(segment?.h3CharacterGroups))) {
                    const characterNodeId = recordOf(group).characterNodeId;
                    if (characterNodeId) sourceNodeIds.add(String(characterNodeId));
                }
            }
        }
        const catalog = Array.isArray(project.referenceCatalog) ? project.referenceCatalog as Array<Record<string, unknown>> : [];
        for (const asset of catalog) if (assetIds.has(String(asset.id)) && asset.sourceNodeId) sourceNodeIds.add(String(asset.sourceNodeId));
        const referenceKeys = [...new Set([...assetIds].map(id => String(catalog.find(asset => asset.id === id)?.storageKey || "")).filter(Boolean))];
        const referenceDigests = Object.fromEntries(referenceKeys.flatMap(key => {
            const inspected = inspectedReferenceDigests?.get(key);
            if (inspected) return [[key, inspected]];
            const digest = archivedMediaDigest(this.stores.media.meta(key));
            return digest ? [[key, digest]] : [];
        }));
        Object.assign(referenceDigests, recordOf((before as any).canvasReferenceDigests));
        return structuredClone({
            version: 1, plans,
            referenceDigests,
            project: {
                nodes: nodes.filter((node) => selectedNodeIds.has(String(node.id)) || sourceNodeIds.has(String(node.id))),
                referenceCatalog: catalog.filter((asset) => assetIds.has(String(asset.id))),
            },
            defaults,
            requirements: this.stores.projects.getH3ProductionRequirements?.(input.projectId) || null,
            ...(resumeSeed ? { resumeSeed } : {}),
        });
    }

    private projectFor(input: H3RunInput) {
        return input.runPlan?.version === 1 ? input.runPlan.project : this.stores.projects.get(input.projectId)!;
    }

    /**
     * 分镜格是制作稿 `shot.keyframes` 的派生视图：生成准备（预检 / 计划 / 快照）按 owner 现算。
     * 只吸收「同槽位换图」——槽位或绑定身份变了会重排 `<Picture N>`，必须重新编译后才行；
     * 这类 Clip 进 `stale`，由调用方给诊断而不是拿旧提示词配新参考出片。
     */
    private projectWithDerivedStoryboard(projectId: string): { project: CanvasProject | undefined; stale: string[] } {
        const project = this.stores.projects.get(projectId);
        if (!project) return { project: undefined, stale: [] as string[] };
        const tracks = this.stores.projects.getStoryboardTracks?.(projectId);
        if (!tracks || !Object.keys(tracks).length) return { project, stale: [] as string[] };
        const segments = (project.nodes as Array<Record<string, any>>).flatMap(node => Array.isArray(recordOf(node.metadata).segments) ? recordOf(node.metadata).segments as Array<Record<string, any>> : []);
        const { applicable, stale } = splitStoryboardTracks(segments, tracks);
        if (!Object.keys(applicable).length) return { project, stale };
        const copy = structuredClone(project) as Record<string, any>;
        applyStoryboardTracks(copy, applicable);
        return { project: copy as typeof project, stale };
    }

    private restorePrevious(projectId: string, pending: PendingH3, discard: boolean) {
        const previous = pending.previousOutput;
        this.patchSegment(projectId, pending.nodeId, pending.segmentId, {
            result: previous.result || "", resultStorageKey: previous.resultStorageKey || "", cacheFingerprint: previous.cacheFingerprint || "",
            firstPassReady: false, firstPassResult: "", firstPassStorageKey: "", firstPassFingerprint: "", runtimeTaskId: "", parentTaskId: "", status: discard ? "cancelled" : "awaiting_confirmation",
        });
    }

    /**
     * 启动恢复：后端在写回窗口内重启会杀掉父任务的执行循环，遗留 status=running
     * 的父任务和 loading 段，而其当前子任务可能已终态（如查询 ComfyUI 失败）。
     * 这类僵尸父任务不会再有人收敛，画布段永远 loading、界面永远「生成中」。
     * 仅当父任务仍 running 且其当前子任务已 failed/cancelled 时收敛；
     * 子任务仍在跑/排队时不得触碰，避免误杀真在执行的任务。
     */
    reconcileOrphanedRunning(task: RuntimeTask) {
        if (task.kind !== "canvas-h3-run" || task.status !== "running") return false;
        const childId = String(task.result?.currentChildTaskId || "");
        if (!childId) return false;
        const child = this.stores.tasks.get(childId);
        if (!child || !["failed", "cancelled"].includes(child.status)) return false;
        // 子任务已终态失败而父任务仍 running —— 执行循环已随进程重启消失，收敛它。
        this.fail(task.id, child.error || "H3 子任务已失败，但父任务执行循环因后端重启丢失，收敛僵尸父任务");
        return true;
    }

    /**
     * 启动时收敛「running 但没有当前子任务」的父任务：执行循环只存在于内存，进程重启后这类任务
     * 不可能再被推进；旧实现只在子任务已终态时收敛，于是 currentChildTaskId 为空（从未派发或已清空）
     * 的僵尸任务会永远 running —— 画布段永远 loading，且开发热重载会一直判定「有任务在跑」而拒绝重载。
     * 只在启动阶段调用；运行期巡检不能据此误杀两帧之间尚未派发子任务的正常任务。
     */
    reconcileOrphanedOnStartup(task: RuntimeTask) {
        if (task.kind !== "canvas-h3-run" || task.status !== "running") return false;
        if (String(task.result?.currentChildTaskId || "")) return false;
        this.fail(task.id, "后端重启后该生成任务已没有执行循环，也没有在跑的子任务；已收敛为失败，可重新生成这一段");
        return true;
    }

    /**
     * 运行期收敛「父 running + currentChildTaskId 为空 + updated_at 长期不动」的僵尸父任务。
     * 根因：execute 的内存 executing 互斥在 startChild 之前断掉（热重载关停等）时，父任务
     * 永久 running 且从未派发子任务；reconcileOrphanedRunning 要求 childId 非空、
     * reconcileOrphanedOnStartup 只在启动阶段调用（运行期刚创建正派发的任务会被误杀）。
     * 正常派发在秒级内写 currentChildTaskId，阈值（见 H3_PARENT_NO_CHILD_STALE_MS）只针对
     * 「长时间完全不动」，故运行期调用不会误杀正在派发的任务；executing 中的活任务也不收；
     * 确认僵尸后走既有 fail 路径，经 finishParentNode 写回画布段 errorDetails。
     */
    reconcileNoChildStale(task: RuntimeTask, now = Date.now()) {
        if (task.kind !== "canvas-h3-run" || task.status !== "running") return false;
        if (String(task.result?.currentChildTaskId || "")) return false;
        if (this.executing.has(task.id)) return false;
        const updatedAt = Date.parse(task.updatedAt || "");
        if (!Number.isFinite(updatedAt) || now - updatedAt <= H3_PARENT_NO_CHILD_STALE_MS) return false;
        this.fail(task.id, "父任务长时间无子任务派发，已收敛为失败，可重新生成");
        return true;
    }

    /**
     * 运行期僵尸父任务巡检。启动时的 reconcileOrphanedRunning 只跑一次：若子任务在
     * 巡检之后才超时失败（如本进程重启时子任务还在跑，1 小时后 waitVideo 超时），
     * 父任务与画布段会永远停在 running/loading。定时扫描补上这个窗口，只收敛
     * 「父 running + 当前子任务已 failed/cancelled」的僵尸，不碰仍在执行的任务。
     * 同时收敛「父 running + 无当前子任务 + updated_at 长期不动」的僵尸（见 reconcileNoChildStale）。
     */
    startOrphanSweep(intervalMs = 30_000): () => void {
        const timer = setInterval(() => {
            try {
                for (const task of this.stores.tasks.list({ kind: "canvas-h3-run", limit: 200 })) {
                    if (task.status === "running") {
                        this.reconcileOrphanedRunning(task);
                        this.reconcileNoChildStale(task);
                    }
                }
            } catch { /* 巡检失败不影响下一次 */ }
        }, intervalMs);
        timer.unref?.();
        return () => clearInterval(timer);
    }

    /**
     * 修复已落库的终态父任务：任务事件是权威结果，节点 metadata 只是投影。
     * 后端在写回窗口内重启，或旧版本静默吞掉回写失败时，节点可能长期停在 loading；
     * 启动时重放缺失的 Clip 回写，再按父任务终态收口节点状态。
     */
    async reconcileTerminal(task: RuntimeTask) {
        if (task.kind !== "canvas-h3-run" || !["succeeded", "failed", "cancelled", "awaiting_confirmation"].includes(task.status)) return;
        if (task.status === "awaiting_confirmation") { this.projectAwaiting(task); return; }
        const projectId = String((task.input as H3RunInput)?.projectId || "");
        if (!projectId) return;
        const abandoned = task.status === "cancelled" && this.stores.tasks.events(task.id).some((event) => event.type === "h3_decision" && event.payload.action === "discard") ? confirmationOf(task).pending[0] : null;
        if (abandoned) this.restorePrevious(projectId, abandoned, true);
        const completed = this.stores.tasks.events(task.id).filter((event) => event.type === "clip_completed");
        for (const event of completed) {
            const childId = String(event.payload.childTaskId || "");
            const child = childId ? this.stores.tasks.get(childId) : null;
            if (!child || !["succeeded", "failed", "cancelled"].includes(child.status)) continue;
            const nodeId = String(event.payload.nodeId || "");
            const segmentId = String(event.payload.segmentId || "");
            const project = this.stores.projects.get(projectId);
            const node = project && (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === nodeId);
            const segments = node ? recordOf(node.metadata).segments : undefined;
            const segment = Array.isArray(segments) ? segments.find((item) => String(recordOf(item).id || "") === segmentId) as Record<string, unknown> | undefined : undefined;
            const output = resultVideo(child);
            const expectedStatus = child.status === "succeeded" ? "success" : child.status === "cancelled" ? "cancelled" : "error";
            const alreadyWritten = segment && String(segment.status || "") === expectedStatus && !String(segment.runtimeTaskId || "")
                && (!output || String(segment.resultStorageKey || "") === String(output.storageKey || ""));
            if (alreadyWritten) continue;
            await writeBackH3Task(this.stores, this.events, child);
        }
        this.finishParentNode(task, task.status === "succeeded" ? "success" : task.status === "cancelled" ? "cancelled" : "error", task.error || "");
    }

    cancel(id: string) {
        const current = this.stores.tasks.get(id);
        if (!current || !["queued", "running"].includes(current.status)) throw new Error(`任务状态 ${current?.status || "missing"} 不可取消`);
        const task = this.stores.tasks.cancel(id);
        this.cancelled.add(id);
        const childId = this.currentChildren.get(id);
        if (childId) {
            this.cancelChild(childId);
            const child = this.stores.tasks.get(childId);
            if (child) void writeBackH3Task(this.stores, this.events, child);
        }
        this.finishParentNode(task, "cancelled", "任务已取消");
        return task;
    }

    /**
     * H3 父任务的统一执行入口：和图片/文字/音频一样经过渠道并发闸门。
     * 未配置全局渠道并发上限（0）时完全沿用原路径；超限时任务保持 queued，
     * 拿到槽位才真正执行，父任务进入等待确认或终态后 execute 返回并释放槽位。
     * start/resume/确认决议/竞态重跑全部走这里，避免某条入口绕过配额。
     */
    private runWithSlot(task: RuntimeTask): Promise<void> {
        return withChannelSlot(this.stores, "video", undefined, () => this.execute(task), waitReasonHooks(this.stores, task.id, null));
    }

    private async execute(initial: RuntimeTask) {
        if (this.executing.has(initial.id)) return;
        this.executing.add(initial.id);
        try {
            const input = normalizeInput(initial.input as H3RunInput);
            let task = this.stores.tasks.get(initial.id)!;
            if (!task || !["queued", "running"].includes(task.status)) return;
            if (task.status === "queued") task = this.update(task.id, { status: "running" });
            const plans = this.plansForTask(task);
            // skipCompleted 全部完成时计划为空：这是成功空跑，交给下方终态收口
            // （task.completed + finishParentNode success），不生成任何 Clip。
            // 非 skipCompleted 的空计划仍是契约错误，保持原报错。
            if (!plans.length && input.skipCompleted !== true) throw new Error("没有符合条件的 H3 Clip");
            const effectiveFingerprints = new Map<string, string>();
            const parentEvents = this.stores.tasks.events(task.id);
            const completedByKey = new Map(parentEvents
                .filter((event) => event.type === "clip_completed" || event.type === "clip_reused" || event.type === "specification_mismatch")
                .map((event) => [`${event.payload.nodeId}:${event.payload.segmentId}`, event.payload]));
            const specificationMismatches = new Map(parentEvents
                .filter((event) => event.type === "specification_mismatch")
                .map((event) => [`${event.payload.nodeId}:${event.payload.segmentId}`, event.payload]));
            const completedOutput = () => plans.flatMap((item) => {
                const output = recordOf(completedByKey.get(`${item.nodeId}:${item.segmentId}`)?.output);
                return output.url ? [output] : [];
            });
            const resumeSeed = input.runPlan?.resumeSeed;
            if (resumeSeed) {
                const first = plans[0];
                if (first.nodeId !== resumeSeed.nodeId || first.continuation?.group !== resumeSeed.group
                    || first.continuation.index !== resumeSeed.previousIndex + 1) throw new Error("H3 续跑计划与潜变量种子不匹配");
                const live = this.stores.projects.get(input.projectId);
                const liveNode = (live?.nodes as Array<Record<string, unknown>> | undefined)?.find((node) => String(node.id || "") === first.nodeId);
                const liveSegments = recordOf(liveNode?.metadata).segments as H3Segment[] | undefined;
                const predecessor = liveSegments?.[first.segmentIndex - 1];
                if (predecessor?.id !== resumeSeed.sourceSegmentId || predecessor.resultStorageKey !== resumeSeed.sourceStorageKey) {
                    throw new Error("Clip 续跑前上一段活动成片已改变，请重新提交本次任务");
                }
            }
            const clipFailures: Array<{ nodeId: string; segmentId: string; message: string }> = [];
            for (let planIndex = 0; planIndex < plans.length; planIndex++) {
                // 每段之间让出事件循环：Clip 投影是整画布同步写入（实测单次 ops 约 430ms），
                // 连续多段不让出会把 Backend 单线程占满，健康检查与其他接口一起卡住。
                if (planIndex > 0) await new Promise<void>((resolve) => setImmediate(resolve));
                this.assertActive(task.id);
                const plan = plans[planIndex];
                const key = `${plan.nodeId}:${plan.segmentId}`;
                const completed = completedByKey.get(key);
                if (completed) {
                    const segment = this.segmentFor(input.projectId, plan);
                    const fingerprint = String(completed.fingerprint || segment.cacheFingerprint || "");
                    if (fingerprint) effectiveFingerprints.set(key, fingerprint);
                    continue;
                }
                let confirmation = confirmationOf(task);
                const pending = confirmation.pending.find((item) => item.nodeId === plan.nodeId && item.segmentId === plan.segmentId);
                const inFlight = confirmation.inFlight;
                const secondPass = Boolean(pending && inFlight?.nodeId === plan.nodeId && inFlight?.segmentId === plan.segmentId);
                if (pending && !secondPass) {
                    // keep_first_pass 决议已持久化，节点投影与 completed 事件可安全重放。
                    this.patchSegment(input.projectId, plan.nodeId, plan.segmentId, { result: pending.firstPassResult, resultStorageKey: pending.firstPassStorageKey || "", cacheFingerprint: pending.firstPassFingerprint, firstPassReady: false, status: "success", runtimeTaskId: "", parentTaskId: "" });
                    const output = { url: pending.firstPassResult, storageKey: pending.firstPassStorageKey, mimeType: "video/mp4" };
                    task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "running", progress: Math.min(0.99, (planIndex + 1) / plans.length), result: { ...recordOf(task.result), phase: "remaining", confirmation: { ...confirmation, cursor: planIndex + 1, pending: [], revision: confirmation.revision + 1 }, media: [...completedOutput(), output] } }, { type: "clip_completed", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: pending.firstPassChildTaskId, output, fingerprint: pending.firstPassFingerprint } })!;
                    if (!task) throw new Error("H3 保留一采决议冲突");
                    completedByKey.set(key, { output, fingerprint: pending.firstPassFingerprint, childTaskId: pending.firstPassChildTaskId });
                    this.publish(task, "task.updated");
                    continue;
                }
                const override = secondPass ? inFlight!.postpassParams : this.withPlannedSeed(input, plan, this.continuationOverride(input, plan, input.params || {}));
                if (!secondPass && !input.runPlan) this.ensureCanonicalSegmentSubmission(input.projectId, plan, override);
                const cache = this.clipCacheState(input, plan, override, effectiveFingerprints, completedByKey);
                effectiveFingerprints.set(key, cache.fingerprint);
                // Cached MP4 files do not carry the latent context saved under this new run id.
                if (!plan.continuation && !input.forceRegenerate && !secondPass && !confirmation.prepared && !confirmation.pending.length && cache.output) {
                    const output = cache.output;
                    task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "running", progress: Math.min(0.99, (planIndex + 1) / plans.length), result: { ...recordOf(task.result), confirmation: { ...confirmation, cursor: planIndex + 1, revision: confirmation.revision + 1 }, media: [...completedOutput(), output] } }, { type: "clip_reused", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, output, fingerprint: cache.fingerprint } })!;
                    if (!task) throw new Error("H3 缓存复用冲突");
                    completedByKey.set(key, { output, fingerprint: cache.fingerprint });
                    continue;
                }
                if (!secondPass && h3ConfirmationKind(cache.segment, cache.params) && !confirmation.prepared) {
                    const previousOutput = { result: cache.segment.result, resultStorageKey: cache.segment.resultStorageKey, cacheFingerprint: String(cache.segment.cacheFingerprint || "") };
                    task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "running", result: { ...recordOf(task.result), phase: "first_pass", confirmation: { ...confirmation, cursor: planIndex, prepared: previousOutput, revision: confirmation.revision + 1 } } }, { type: "h3_first_pass_prepared", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId } })!;
                    if (!task) throw new Error("H3 一采快照持久化冲突");
                    confirmation = confirmationOf(task);
                }
                const childId = secondPass ? inFlight!.childTaskId : h3ChildId(task.id, plan.nodeId, plan.segmentId, "first_pass", 1);
                let child = this.stores.tasks.get(childId);
                if (!child) {
                    this.stores.tasks.addEvent(task.id, "child_intent", { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: childId, phase: secondPass ? "second_pass" : "first_pass" });
                    // Routing and input preparation can fail before a child exists.
                    // Own this exact Clip first so parent failure reaches its UI,
                    // while previous output and later, unstarted Clips stay intact.
                    this.patchSegment(input.projectId, plan.nodeId, plan.segmentId, {
                        status: "loading", parentTaskId: task.id, runtimeTaskId: task.id,
                        progress: 0, errorDetails: "",
                    });
                    child = await this.startChild(task, plan, override, childId, completedByKey);
                } else if (["queued", "running"].includes(child.status)) {
                    const decision = submissionDecision(child, this.stores.tasks.events(child.id));
                    if (decision === "fail") child = this.stores.tasks.update(child.id, { status: "failed", error: "子任务既无远端提交回执，也无可安全重放的排队意图，拒绝重复提交" });
                    else if (decision === "reconcile") holdUnknownSubmission(this.stores.tasks, child.id, "子任务提交状态未确认，请核对远端任务后按原身份恢复");
                    else this.videoDispatcher?.resume(child);
                }
                this.currentChildren.set(task.id, child.id);
                task = this.update(task.id, { result: { ...recordOf(task.result), currentChildTaskId: child.id, currentChildKind: child.kind } });
                // Equal Clip weights; only confirmation workflows split a Clip
                // into two orchestration phases (generation / confirmed postpass).
                // A native automatic two-pass workflow remains one child: its own
                // reported progress already covers both passes.
                const phaseWeight = h3ConfirmationKind(cache.segment, cache.params) ? 0.5 : 1;
                child = await this.waitForTerminal(task.id, child.id,
                    (planIndex + (secondPass ? 0.5 : 0)) / plans.length,
                    phaseWeight / plans.length);
                // Polling persists progress; never overwrite it with the pre-wait
                // snapshot on pause, failure, retry or Clip completion.
                task = this.stores.tasks.get(task.id)!;
                this.currentChildren.delete(task.id);
                await cleanupStoryboardCompositeDirectory(recordOf(child.params).storyboardCompositeTempDir);
                if (secondPass && child.status !== "succeeded") {
                    const restored = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "awaiting_confirmation", error: child.error || "二采失败，可以重试或保留一采", result: { ...recordOf(task.result), phase: "awaiting_confirmation", confirmation: { ...confirmation, inFlight: undefined, revision: confirmation.revision + 1 } } }, { type: "h3_second_pass_failed", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: child.id, error: child.error || "" } });
                    if (!restored) throw new Error("H3 二采失败状态冲突");
                    this.projectAwaiting(restored);
                    this.publish(restored, "task.updated");
                    return;
                }
                const output = resultVideo(child);
                if (recordOf(child.result?.specification).status === 'mismatch') {
                    const mismatch = {
                        nodeId: plan.nodeId,
                        segmentId: plan.segmentId,
                        segmentIndex: plan.segmentIndex,
                        childTaskId: child.id,
                        fingerprint: cache.fingerprint,
                        specification: child.result?.specification,
                        error: child.error || '',
                        ...(output ? { output } : {}),
                    };
                    await writeBackH3Task(this.stores, this.events, child);
                    this.stores.tasks.addEvent(task.id, 'specification_mismatch', mismatch);
                    specificationMismatches.set(key, mismatch);
                    completedByKey.set(key, mismatch);
                    effectiveFingerprints.set(key, cache.fingerprint);
                    task = this.update(task.id, {
                        progress: Math.min(0.99, (planIndex + 1) / plans.length),
                        result: { ...recordOf(task.result), phase: 'remaining', specificationMismatches: [...specificationMismatches.values()], media: completedOutput() },
                    });
                    continue;
                }
                if (child.status !== "succeeded" || !output) {
                    const message = String(child.error || `Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 生成失败或缺少视频`);
                    clipFailures.push({ nodeId: plan.nodeId, segmentId: plan.segmentId, message });
                    this.patchSegment(input.projectId, plan.nodeId, plan.segmentId, { status: "failed", errorDetails: message, runtimeTaskId: "", parentTaskId: "" });
                    continue;
                }
                const segment = this.segmentFor(input.projectId, plan);
                const alreadyWritten = String(segment.resultStorageKey || "") === String(output.storageKey || "") && segment.status === "success";
                if (!alreadyWritten && !await writeBackH3Task(this.stores, this.events, child, { cacheFingerprint: cache.fingerprint, firstPassReady: false })) {
                    clipFailures.push({ nodeId: plan.nodeId, segmentId: plan.segmentId, message: `Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 终态回写失败` });
                    continue;
                }
                if (alreadyWritten && (segment.cacheFingerprint !== cache.fingerprint || segment.firstPassReady !== false)) {
                    this.patchSegment(input.projectId, plan.nodeId, plan.segmentId, { cacheFingerprint: cache.fingerprint, firstPassReady: false });
                }
                const media = [...completedOutput(), output];
                if (h3ConfirmationKind(cache.segment, cache.params) && !secondPass) {
                    const snapshot = confirmation.prepared || {};
                    const waiting: PendingH3 = { nodeId: plan.nodeId, segmentId: plan.segmentId, firstPassFingerprint: cache.fingerprint, firstPassResult: String(output.url || ""), firstPassStorageKey: String(output.storageKey || ""), firstPassChildTaskId: child.id, previousOutput: snapshot };
                    if (cache.params.autoAcceptConfirmation === true) {
                        const autoInFlight: NonNullable<H3Confirmation["inFlight"]> = { nodeId: plan.nodeId, segmentId: plan.segmentId, action: "confirm", attempt: 1, childTaskId: h3ChildId(task.id, plan.nodeId, plan.segmentId, "second_pass", 1), postpassParams: { ...cache.params, confirmSecondPass: true } };
                        task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "running", progress: Math.min(0.99, (planIndex + 0.5) / plans.length), result: { ...recordOf(task.result), phase: "second_pass", confirmation: { ...confirmation, pending: [waiting], inFlight: autoInFlight, cursor: planIndex, prepared: undefined, revision: confirmation.revision + 1 }, media: completedOutput() } }, { type: "h3_auto_accepted", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: autoInFlight.childTaskId, fingerprint: cache.fingerprint } })!;
                        if (!task) throw new Error("H3 自动验收状态冲突");
                        planIndex--;
                        continue;
                    }
                    task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "awaiting_confirmation", progress: Math.min(0.99, (planIndex + 0.5) / plans.length), result: { ...recordOf(task.result), phase: "awaiting_confirmation", confirmation: { ...confirmation, pending: [waiting], cursor: planIndex, prepared: undefined, revision: confirmation.revision + 1 }, media: completedOutput() } }, { type: "first_pass_ready", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: child.id, fingerprint: cache.fingerprint, output } })!;
                    if (!task) throw new Error("H3 一采暂停状态冲突");
                    this.projectAwaiting(task);
                    this.publish(task, "task.updated");
                    return;
                }
                task = this.stores.tasks.transitionH3(task.id, "running", confirmation.revision, { status: "running", progress: Math.min(0.99, (planIndex + 1) / plans.length), result: { ...recordOf(task.result), phase: "remaining", confirmation: { ...confirmation, pending: [], inFlight: undefined, cursor: planIndex + 1, revision: confirmation.revision + 1 }, media, ...output } }, { type: "clip_completed", payload: { nodeId: plan.nodeId, segmentId: plan.segmentId, childTaskId: child.id, output, fingerprint: cache.fingerprint } })!;
                if (!task) throw new Error("H3 Clip 收口状态冲突");
                completedByKey.set(key, { output, fingerprint: cache.fingerprint, childTaskId: child.id });
            }
            const finished = this.stores.tasks.get(initial.id)!;
            if (finished.status !== "running" || confirmationOf(finished).pending.length) return;
            const result = recordOf(finished.result);
            // 一次任务覆盖多段时，单段失败不能让后面的段不再执行：失败逐段记录，跑完再统一收口。
            if (clipFailures.length) {
                const failureSummary = clipFailures.map((item, index) => `Clip ${index + 1} ${item.message}`).join('；');
                const completedCount = Math.max(0, plans.length - clipFailures.length - specificationMismatches.size);
                const error = completedCount
                    ? `${failureSummary}；其余 ${completedCount} 个 Clip 已继续完成。`
                    : `${failureSummary}。`;
                task = this.stores.tasks.transitionH3(finished.id, "running", confirmationOf(finished).revision, {
                    status: "failed",
                    progress: 1,
                    error,
                    result: { ...result, phase: "complete_with_clip_failures", clipFailures, media: completedOutput() },
                }, { type: "h3_completed_with_clip_failures", payload: { taskId: finished.id, clipFailures } })!;
                if (!task) throw new Error("H3 分段失败收口状态冲突");
                this.publish(task, "task.failed");
                this.finishParentNode(task, "error", error, "clip");
                this.cancelled.delete(task.id);
                return;
            }
            // 空计划的成功空跑没有本轮 Clip，历史事件里的规格不符不能把它误判成失败。
            if (specificationMismatches.size && plans.length) {
                const mismatches = [...specificationMismatches.values()];
                const mismatchSummary = mismatches.map((item) => `Clip ${Number(item.segmentIndex || 0) + 1} ${String(item.error || '媒体规格不符')}`).join('；');
                const completedCount = Math.max(0, plans.length - mismatches.length);
                const error = completedCount
                    ? `${mismatchSummary}；其余 ${completedCount} 个 Clip 已继续完成。`
                    : `${mismatchSummary}。`;
                task = this.stores.tasks.transitionH3(finished.id, "running", confirmationOf(finished).revision, {
                    status: "failed",
                    progress: 1,
                    error,
                    result: { ...result, phase: "complete_with_specification_mismatches", specificationMismatches: mismatches, media: completedOutput() },
                }, { type: "h3_completed_with_specification_mismatches", payload: { taskId: finished.id, specificationMismatches: mismatches.map(({ output: _output, ...item }) => item) } })!;
                if (!task) throw new Error("H3 规格不符收口状态冲突");
                this.publish(task, "task.failed");
                this.finishParentNode(task, "error", error, "specification");
                this.cancelled.delete(task.id);
                return;
            }
            task = this.stores.tasks.transitionH3(finished.id, "running", confirmationOf(finished).revision, { status: "succeeded", progress: 1, result: { ...result, phase: "complete" } }, { type: "h3_completed", payload: { taskId: finished.id } })!;
            if (!task) throw new Error("H3 终态决议冲突");
            this.publish(task, "task.completed");
            this.finishParentNode(task, "success");
            this.cancelled.delete(task.id);
        } finally {
            this.currentChildren.delete(initial.id);
            this.executing.delete(initial.id);
            const latest = this.stores.tasks.get(initial.id);
            if (latest?.status === "running" && ["second_pass", "remaining"].includes(String(latest.result?.phase || "")) && latest.updatedAt !== initial.updatedAt && confirmationOf(latest).pending.length) {
                // 决议与上一轮执行退出竞态：上一轮释放互斥后再次唤醒。
                queueMicrotask(() => void this.runWithSlot(latest).catch((error) => this.fail(latest.id, error)));
            }
        }
    }

    private clipCacheState(
        input: H3RunInput,
        plan: H3Plan,
        override: Record<string, unknown>,
        fingerprints: Map<string, string>,
        completedByKey: Map<string, Record<string, unknown>> = new Map(),
    ) {
        override = this.withPlannedSeed(input, plan, override);
        const projectId = input.projectId;
        const project = this.projectFor(input);
        const node = (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId)!;
        const metadata = recordOf(node.metadata);
        const segments = metadata.segments as H3Segment[];
        const segment = segments.find((item) => String(item.id || "") === plan.segmentId)!;
        const defaults = this.h3Defaults(input.runPlan?.defaults);
        const params = extractParams(segment, override, metadata, defaults);
        // A Clip's authored taskMode is its execution contract. Node-level mode
        // is only a default and can differ when one H3 node contains mixed modes.
        const taskMode = normalizeTaskMode(segment.taskMode || segment.mode || params.taskMode || params.mode);
        const { compilation } = compileH3Submission(project, segment, taskMode);
        const scenePromptBase = segment.directorEngine ? compilation.compiledPrompt : appendScenePalettePrompt(compilation.compiledPrompt, sceneNodesByIds(project as { nodes?: unknown }, compilation.references.map((reference) => String(reference.sourceNodeId || ""))));
        const scenePrompt = scenePromptBase;
        const previous = plan.segmentIndex > 0 ? segments[plan.segmentIndex - 1] : undefined;
        let previousFingerprint = previous ? fingerprints.get(`${plan.nodeId}:${String(previous.id || "")}`) || String(previous.cacheFingerprint || "") : "";
        if (previous?.tailFrameContinuation === true) {
            // The previous clip's prompt/settings fingerprint can stay the same
            // when a fresh random generation replaces its video. Tail-frame
            // consumers depend on that concrete media, so include its identity
            // in the cache key (prefer this run's completed output over the
            // frozen canvas snapshot).
            const completedOutput = recordOf(completedByKey.get(`${plan.nodeId}:${String(previous.id || "")}`)?.output);
            const previousMediaIdentity = String(completedOutput.storageKey || completedOutput.url || previous.resultStorageKey || previous.result || "");
            previousFingerprint = stableH3Fingerprint({ fingerprint: previousFingerprint, tailFrameMedia: previousMediaIdentity });
        }
        const confirming = override.confirmSecondPass === true;
        const firstPassReferences = confirming
            ? firstPassReferencesFromLog(this.stores.logs.list({ projectId, nodeId: plan.nodeId, segmentId: plan.segmentId, limit: 500 }), segment)
            : null;
        const useFirstPassReferences = firstPassReferences
            && stableH3Fingerprint(stableReferenceInputs(firstPassReferences)) === stableH3Fingerprint(stableReferenceInputs(compilation.references));
        const segmentFingerprintInput = { ...segment, previousTailFrameContinuation: previous?.tailFrameContinuation === true, previousVideoContinuation: previous?.videoContinuation === true };
        const fingerprintInput = { segment: segmentFingerprintInput, params: h3ConfirmationFingerprintParams(segment, params), compiledPrompt: scenePrompt, previousFingerprint };
        const fingerprint = h3ClipCacheFingerprint({ ...fingerprintInput, styleTemplates: defaults.styleTemplates, references: referenceFingerprintInputs(compilation.references) });
        // v1 first-pass caches were fingerprinted from the raw params and complete
        // CompiledReference objects. Keep both exact historical inputs and the
        // log-backed reference snapshot so settings/timestamp normalization updates
        // do not invalidate an otherwise unchanged first pass.
        const legacyFingerprint = confirming ? h3ClipCacheFingerprintV1({ segment: segmentFingerprintInput, params, references: compilation.references, compiledPrompt: scenePrompt, previousFingerprint }) : undefined;
        const loggedLegacyFingerprint = confirming && useFirstPassReferences ? h3ClipCacheFingerprintV1({ segment: segmentFingerprintInput, params, references: firstPassReferences, compiledPrompt: scenePrompt, previousFingerprint }) : undefined;
        const output = !confirming && segment.result && segment.cacheFingerprint === fingerprint ? {
            url: String(segment.result),
            ...(segment.resultStorageKey ? { storageKey: String(segment.resultStorageKey) } : {}),
            mimeType: "video/mp4",
            cacheFingerprint: fingerprint,
        } : null;
        return { fingerprint, legacyFingerprint, loggedLegacyFingerprint, output, segment, params };
    }

    /** The switch and its context controls live on the source clip; the next clip consumes them. */
    private continuationOverride(input: H3RunInput, plan: H3Plan, override: Record<string, unknown>): Record<string, unknown> {
        if (!plan.continuation || plan.continuation.index === 1) return override;
        const resumeSeed = input.runPlan?.resumeSeed;
        if (resumeSeed && plan.nodeId === resumeSeed.nodeId && plan.continuation.group === resumeSeed.group
            && plan.continuation.index === resumeSeed.previousIndex + 1) return { ...override, ...resumeSeed.contextParams };
        const project = this.projectFor(input);
        const node = (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId);
        const metadata = recordOf(node?.metadata);
        const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
        const source = segments[plan.segmentIndex - 1];
        if (!source) throw new Error(`Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 缺少上一段的潜空间续写开关`);
        const defaults = this.h3Defaults(input.runPlan?.defaults);
        const sourceParams = extractParams(source, override, metadata, defaults);
        if (sourceParams.motionContextEnabled !== true) throw new Error(`Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 缺少上一段的潜空间续写开关`);
        return { ...override, ...Object.fromEntries(H3_OUTGOING_CONTEXT_KEYS.filter((key) => sourceParams[key] !== undefined).map((key) => [key, sourceParams[key]])) };
    }

    private withPlannedSeed(input: H3RunInput, plan: H3Plan, override: Record<string, unknown>) {
        if (!input.runPlan) return override;
        // New runs resolve seeds per Clip. Preserve those exact values through
        // shared request overrides, second-pass confirmation and recovery.
        const node = input.runPlan.project.nodes.find((item) => item.id === plan.nodeId);
        const segments = recordOf(node?.metadata).segments as H3Segment[] | undefined;
        const segment = segments?.find((item) => item.id === plan.segmentId);
        if (!segment) throw new Error("H3 运行快照缺少目标 Clip");
        return { ...override, seed: segment.seed, noiseSeed: segment.noiseSeed, noiseSeedMode: segment.noiseSeedMode };
    }

    private patchSegment(projectId: string, nodeId: string, segmentId: string, patch: Record<string, unknown>) {
        const project = this.stores.projects.get(projectId)!;
        this.stores.projects.applyOperations(projectId, Number(project.revision || 0), [
            { type: "update_h3_segment", nodeId, segmentId, patch },
        ], { runtimeWrite: true, source: { clientId: "task:h3-cache", kind: "task", label: "H3 Clip 缓存" } });
    }

    private planNode(node: Record<string, unknown>, input: H3RunInput) {
        const metadata = recordOf(node.metadata);
        const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
        if (!segments.length) return [];
        const selected = input.segmentId
            ? segments.findIndex((segment) => String(segment.id || "") === input.segmentId)
            : input.segmentIndex ?? Math.max(0, segments.findIndex((segment) => !segment.result));
        if (selected < 0) throw new Error("找不到所选 Clip，请刷新画布后重试");
        let end = input.endSegmentId ? segments.findIndex(segment => segment.id === input.endSegmentId) : segments.length - 1;
        if (end < selected) throw new Error("连续组结束 Clip 不存在或早于起点");
        const defaults = this.h3Defaults(input.runPlan?.defaults);
        // Group boundaries must match the effective settings shown by the UI,
        // including inherited defaults. Never conceal conflicting saved switches.
        const isSelectedVideoClip = (index: number) => Boolean(segments[index])
            && extractParams(segments[index], input.params || {}, metadata, defaults).selectedVideoModelEnabled === true;
        const motionContext = (index: number) => {
            const segment = segments[index];
            const params = extractParams(segment, input.params || {}, metadata, defaults);
            if (params.tailFrameContinuation === true && params.motionContextEnabled === true) throw new Error(`Clip ${String(segment.id)} 尾帧参考与潜空间续写的保存值同时开启，请先选择一种衔接方式并保存`);
            // 自选视频模型不执行潜空间续写，既不接收也不产出连续组上下文。
            if (isSelectedVideoClip(index) || isSelectedVideoClip(index + 1)) return false;
            return params.motionContextEnabled === true;
        };
        const resumesGroup = selected > 0 && motionContext(selected - 1);
        // Running the group head authorizes the whole connected group, bounded by
        // the first disabled outgoing edge. Explicit run-from-current keeps its range.
        const group = !input.runFromCurrent && !resumesGroup ? h3MotionGroup(segments.length, selected, motionContext) : null;
        const runGroup = Boolean(group && group.head === selected);
        if (runGroup) end = Math.min(end, group!.tail);
        const runSequence = input.runFromCurrent === true || runGroup;
        const indices = runSequence ? segments.map((_, index) => index).filter((index) => index >= selected && index <= end) : [selected];
        if (runSequence && input.skipCompleted && indices.some((index) => index < end && motionContext(index))) {
            throw new Error("V15 潜空间续写不能跳过已完成 Clip，请从连续组首段重新运行。");
        }
        let groupHead = -1;
        let continuationIndex = 0;
        if (resumesGroup) {
            groupHead = selected;
            while (groupHead > 0 && motionContext(groupHead - 1)) groupHead--;
            continuationIndex = selected - groupHead;
        }
        // 成片身份以 resultStorageKey 为准（result 只是旧读路径的媒体 URL）；
        // v4/v5 迁移后可能只剩 storageKey，不能因此把已成功的段再次提交。
        // 但「有结果」不等于「最新」：输入改过（inputOutdated）或权威输入指纹已变
        // （手工保存提示词漏标 inputOutdated 时以指纹现算为准）的段在制作台显示「需重新生成」，
        // 批量生成若照样按已完成跳过，用户会收到「都已有最新成片」而实际拍的是旧参数。
        // 指纹与生成时冻结的 cacheFingerprint 对比（回写时写入段上，与 cache.output 的复用判定同源）：
        // 手工保存提示词漏标 inputOutdated 时，现算指纹与归档指纹不一致即「输入已变」，必须重拍；
        // 无归档指纹（老段）回落标志位，不反转口径。
        const inputChangedBySegment = new Map<string, boolean>();
        if (input.skipCompleted) {
            for (const index of indices) {
                const segment = segments[index];
                if (!segment?.id || !segment.resultStorageKey) continue;
                const stored = String(segment.cacheFingerprint || "");
                if (!stored) continue;
                try {
                    const plan = { nodeId: String(node.id || ""), segmentId: String(segment.id), segmentIndex: index } as H3Plan;
                    const { fingerprint } = this.clipCacheState(input, plan, input.params || {}, new Map());
                    inputChangedBySegment.set(String(segment.id), fingerprint !== stored);
                } catch { /* 算不出指纹回落标志位 */ }
            }
        }
        const inputChangedOf = (segment: H3Segment) => inputChangedBySegment.get(String(segment.id || ""));
        return indices.filter((index) => segments[index]).filter((index) => !input.skipCompleted || !h3SegmentCompleted(segments[index], inputChangedOf(segments[index]))).map((segmentIndex) => {
            const segment = segments[segmentIndex];
            if (!segment.id) throw new Error(`H3 Clip ${segmentIndex + 1} 缺少身份标识`);
            const incoming = (segmentIndex === selected && resumesGroup) || (runSequence && segmentIndex > selected && motionContext(segmentIndex - 1));
            const outgoing = runSequence && segmentIndex < end && motionContext(segmentIndex);
            if (!incoming && !outgoing) {
                groupHead = -1;
                continuationIndex = 0;
                return { nodeId: String(node.id || ""), segmentId: String(segment.id), segmentIndex };
            }
            if (!incoming) {
                groupHead = segmentIndex;
                continuationIndex = 0;
            }
            if (groupHead < 0) throw new Error("潜空间续写缺少连续组首段，请从组首重新运行");
            const head = segments[groupHead];
            const group = `${String(head.continuationGroupId || "h3-chain")}:${String(head.id)}`;
            return { nodeId: String(node.id || ""), segmentId: String(segment.id), segmentIndex, continuation: { group, index: ++continuationIndex } };
        });
    }

    /**
     * Persist the values that the UI actually means before fingerprinting or
     * submitting a clip. This migrates legacy seed/LoRA aliases in-place so
     * the canvas, task snapshot and Comfy prompt cannot disagree.
     */
    private ensureCanonicalSegmentSubmission(projectId: string, plan: H3Plan, override: Record<string, unknown>) {
        const project = this.stores.projects.get(projectId);
        if (!project) return;
        const patch = this.canonicalSegmentPatch(project, plan, override);
        if (Object.keys(patch).length) this.patchSegment(projectId, plan.nodeId, plan.segmentId, patch);
    }

    private canonicalSegmentPatch(project: Record<string, unknown>, plan: H3Plan, override: Record<string, unknown>, newRun = false) {
        const node = project && (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId);
        const metadata = node ? recordOf(node.metadata) : {};
        const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
        const segment = segments.find((item) => String(item.id || "") === plan.segmentId);
        if (!segment) return {};
        const defaults = this.h3Defaults();
        const normalized = normalizeH3Params(extractParams(segment, override, metadata, defaults), true);
        if (newRun && normalized.noiseSeedMode === "random") {
            normalized.seed = randomH3Seed();
            normalized.noiseSeed = normalized.seed;
        }
        const patch: Record<string, unknown> = {};
        for (const key of ["mode", "taskMode", "noiseSeedMode", "seed", "noiseSeed", "loraSlots"] as const) {
            if (JSON.stringify(segment[key]) !== JSON.stringify(normalized[key])) patch[key] = normalized[key];
        }
        return patch;
    }

    private async startChild(parent: RuntimeTask, plan: H3Plan, override: Record<string, unknown>, childId: string, completedByKey: Map<string, Record<string, unknown>>) {
        let compositeTempDir: string | undefined;
        try {
        const input = parent.input as H3RunInput;
        const project = this.projectFor(input);
        const node = (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId)!;
        const metadata = recordOf(node.metadata);
        const segments = metadata.segments as H3Segment[];
        const segment = segments.find((item) => String(item.id || "") === plan.segmentId)!;
        const defaults = this.h3Defaults(input.runPlan?.defaults);
        let params = extractParams(segment, override, metadata, defaults);
        const confirmingSecondPass = override.confirmSecondPass === true;
        let cachedFirstPassPath = "";
        if (confirmingSecondPass) {
            const pending = confirmationOf(parent).pending.find((item) => item.nodeId === plan.nodeId && item.segmentId === plan.segmentId);
            if (!h3ConfirmationKind(segment, params) || !pending?.firstPassResult) throw new Error("当前 Clip 没有匹配生成模式的待确认一采缓存");
            cachedFirstPassPath = await this.resolveRef({ url: pending.firstPassResult, storageKey: pending.firstPassStorageKey, name: `first-pass-${plan.segmentId}.mp4`, type: "video" });
        }
        params = h3ConfirmationPhaseParams(segment, params, confirmingSecondPass);
        if (params.latentConfirmationPhase) {
            params.latentCheckpointId = createHash("sha256").update(JSON.stringify([parent.id, plan.nodeId, plan.segmentId])).digest("hex");
        }
        const taskMode = normalizeTaskMode(params.taskMode || params.mode || segment.taskMode || segment.mode);
        // 影策 profile.MaxAudios 真值链：按本段实际选用的视频模型读 maxAudios，
        // 节点 selectedVideoModel 已由 extractParams 解析（含制作设置/默认值回落）；
        // 非 reference_to_video 模式上限 0。整个执行链不再写死 3/0。
        const aiConfigForAudioLimit = this.stores.settings.get("ai.config");
        const selectedVideoModelForLimit = String(params.selectedVideoModel || "").trim()
            || String(recordOf(aiConfigForAudioLimit).videoModel || "").trim()
            || H3_DEFAULT_SELECTED_VIDEO_MODEL;
        const audioLimit = effectiveAudioLimit(
            (model) => resolveModelMaxAudios(aiConfigForAudioLimit, model),
            selectedVideoModelForLimit,
            taskMode,
        );
        const { compilation, composite, editableReferences } = compileH3Submission(project, segment, taskMode);
        assertReferenceCompilation(compilation);
        const submittedCompilationReferences = compilation.references;
        const scenePromptBase = segment.directorEngine ? compilation.compiledPrompt : appendScenePalettePrompt(compilation.compiledPrompt, sceneNodesByIds(project as { nodes?: unknown }, compilation.references.map((reference) => String(reference.sourceNodeId || ""))));
        const scenePrompt = scenePromptBase;
        // 模型 promptMaxChars 真值：登记了上限才按码点硬拦（超限抛 PROMPT_TOO_LONG），
        // 缺省/非法上限保持原行为。对齐影策 RuneCount 口径，不静默截断（截断会毁台词/时间码）。
        assertVideoPromptWithinLimit(aiConfigForAudioLimit, selectedVideoModelForLimit, scenePrompt);
        const styleTemplates = defaults.styleTemplates;
        const styleTemplateId = params.styleTemplateId === undefined ? styleTemplateFromPrompt(scenePrompt, taskMode, styleTemplates) : params.styleTemplateId;
        if (styleTemplateId && !isH3StyleTemplateId(styleTemplateId, styleTemplates)) throw new Error(`无效的 H3 视觉风格模板：${styleTemplateId}`);
        params.styleTemplateId = styleTemplateId || null;
        // 实时预览节点靠 target_node_id 把帧推回画布上的 H3 节点；不传就是空串，
        // 帧无处可去，预览功能等于没开。节点 id 在这里才确定，必须在提交前注入。
        params.targetNodeId = plan.nodeId;
        const refs = submittedCompilationReferences.map((reference) => ({ ...reference, type: reference.mediaType, name: reference.label } as H3Ref));
        // The segment switch controls its outgoing edge. A group head saves latent at index 1;
        // only index > 1 consumes the previous clip's latent. Standalone runs have no cross-task context.
        // 画布不再认识 ComfyUI / RunningHub：H3 一律走「自选视频模型」，
        // 具体跑本地引擎还是云端由引擎侧工作流的「运行位置」决定。
        const useSelectedVideoModel = true;
        params.selectedVideoModelEnabled = true;
        params.motionContextEnabled = !useSelectedVideoModel && Boolean(plan.continuation);
        if (plan.continuation?.index === 1) params.continuationAudioRefineEnabled = false;
        if (plan.continuation && !useSelectedVideoModel) {
            params.motionContextEnabled = true;
            params.continuationTask = buildH3ContinuationTask(String(parent.input.projectId), plan.continuation.group, parent.id, plan.continuation.index);
        }
        const isT2v = taskMode === "t2v";
        const isI2v = taskMode === "i2v";
        const isFl2v = taskMode === "fl2v";
        const imageRefs = isT2v ? [] : refs.filter((ref) => ref.type === "image");
        // 「按对白自动音色」真消费点：auto 只发送编译期从台词派生的 autoVoiceGroupIds，
        // custom 只发送用户逐组打开的 voiceEnabled 组。无法归组的历史/独立音频引用原样保留。
        const voiceMode = String((segment as any).audioReferenceMode || "auto");
        const autoVoiceGroupIds = new Set((Array.isArray((segment as any).autoVoiceGroupIds) ? (segment as any).autoVoiceGroupIds : []).map(String));
        const characterGroups = recordOf((segment as any).h3CharacterGroups);
        const customVoiceGroupIds = new Set(Object.values(characterGroups)
            .map(recordOf)
            .filter(group => group.voiceEnabled === true)
            .map(group => String(group.id || "")));
        const allowedVoiceGroupIds = voiceMode === "custom" ? customVoiceGroupIds : autoVoiceGroupIds;
        // 段级音色覆写（用户真值）：指定音色的角色即使自动派生未命中（未重编译的历史 Clip /
        // 本体无声线但手指派了样本）也纳入候选，仍受下方 profile.MaxAudios 上限截断。
        const voiceOverrides = normalizeVoiceOverrides((segment as any).voiceOverrides);
        for (const groupId of Object.keys(voiceOverrides)) allowedVoiceGroupIds.add(groupId);
        let audioRefs = isT2v || isI2v || isFl2v ? [] : refs.filter((ref) => {
            if (ref.type !== "audio") return false;
            const groupId = String(ref.groupId || "");
            return !groupId || allowedVoiceGroupIds.has(groupId);
        });
        // 真消费点：有覆写用指定 voiceStorageKey，无覆写沿用编译期本体音色（自动）。
        audioRefs = applyVoiceOverridesToRefs(audioRefs, voiceOverrides);
        // 影策 dramaSegmentAudioReferences 的做法：超出 profile.MaxAudios 的参考音频
        // 写 Note 后跳过，不发送也不抛错。按当前模型上限截断，保留开口顺序在前的引用。
        let audioLimitNote = "";
        const capped = capAudioReferences(audioRefs, audioLimit);
        if (capped.skipped.length) {
            const skipped = capped.skipped.map(ref => String(ref.label || ref.name || ref.id || "参考音频"));
            audioRefs = capped.kept;
            audioLimitNote = `所选视频模型「${selectedVideoModelForLimit}」每段最多 ${audioLimit} 段参考音频，已跳过 ${skipped.length} 条超出上限的音色（${skipped.join("、")}），未随请求发送`;
            logger.warn(`[h3-runner] ${audioLimitNote}`);
        }
        // 影策式段级持久 Note：本次运行实际跳过的音色写进 metadata.segments[].voiceReferenceNotes，
        // 随段详情可查；生成日志 warnings（上方 audioLimitNote）照旧保留，两者互补而非替代。
        // runtimeWrite 与结果回写同一通道；合并保留编译期写入的无样本/模式不支持原因，
        // 只以本次实际超限覆盖旧的 audio_reference_limit，避免"旧数据/派生变化"留下过期 Note。
        const runtimeVoiceNotes = voiceSkipNotesFromRefs({ skipped: capped.skipped, characterGroups, maxAudios: audioLimit });
        const previousVoiceNotes = (segment as any).voiceReferenceNotes;
        const persistedVoiceNotes = mergeVoiceReferenceNotes(previousVoiceNotes, runtimeVoiceNotes);
        if (JSON.stringify(persistedVoiceNotes) !== JSON.stringify(previousVoiceNotes ?? [])) {
            this.patchSegment(input.projectId, plan.nodeId, plan.segmentId, { voiceReferenceNotes: persistedVoiceNotes });
        }
        const videoRefs = isT2v || isI2v || isFl2v ? [] : refs.filter((ref) => ref.type === "video");
        if (params.audioDrive === true) {
            const driverIndex = audioRefs.findIndex((ref) => String(ref.id || ref.bindingId || "") === String(params.audioDriveFile || ""));
            if (driverIndex < 0) {
                // 被上限截断的驱动参考同样按 Note 跳过；本来就没选中的才视为错误。
                if (audioLimitNote) {
                    params.audioDrive = false;
                    audioLimitNote += "；音频驱动参考一并跳过";
                } else throw new Error("音频驱动文件必须从当前 Clip 的参考音频中选择");
            } else params.audioDriveFile = await this.resolveRef(audioRefs[driverIndex]);
        }
        if (isI2v && imageRefs.length !== 1) throw new Error("I2V 必须且只能使用 1 张图片作为首帧");
        if (isFl2v && imageRefs.length !== 2) throw new Error("FL2V 必须使用 2 张图片作为首尾帧");
        if (imageRefs.length > 9) throw new Error("MiniMax H3 最多支持 9 张参考图片");
        if (videoRefs.length > 3) throw new Error("MiniMax H3 最多支持 3 段参考视频");
        let compositeImagePath = "";
        if (composite) {
            const originalCompilation = compileReferenceSubmission(project, { ...segment, taskMode });
            const sourcePaths = await Promise.all(composite.panels.map(async (panel) => {
                const reference = originalCompilation.references.find((item) => item.id === panel.bindingId);
                if (!reference) throw new Error(`合成分镜图缺少绑定图片: ${panel.bindingId}`);
                return this.resolveRef({ ...reference, type: reference.mediaType, name: reference.label } as H3Ref);
            }));
            const created = await createStoryboardComposite(composite, sourcePaths);
            compositeTempDir = created.directory;
            compositeImagePath = created.filePath;
        }
        const compositeMedia = compositeImagePath
            ? this.stores.media.store(await readFile(compositeImagePath), { name: "storyboard-composite.png", mimeType: "image/png", category: "input" })
            : null;
        const isCompositeRef = (ref: H3Ref) => composite && String(ref.id || ref.bindingId || "") === composite.representativeBindingId;
        const images = await Promise.all(imageRefs.map((ref) => isCompositeRef(ref) && compositeMedia
            ? compositeMedia.filePath
            : this.resolveRef(ref)));
        const audios = await Promise.all(audioRefs.map((ref) => this.resolveRef(ref)));
        const videos = await Promise.all(videoRefs.map((ref) => this.resolveRef(ref)));
        const previousSnapshot = plan.segmentIndex > 0 ? segments[plan.segmentIndex - 1] : undefined;
        const previousCurrent = previousSnapshot?.tailFrameContinuation === true
            ? await this.waitForTailFrameSource(parent.id, input.projectId, plan.nodeId, previousSnapshot)
            : previousSnapshot;
        const previousOutput = previousSnapshot && recordOf(completedByKey.get(`${plan.nodeId}:${String(previousSnapshot.id || "")}`)?.output);
        const previous = previousSnapshot && previousOutput?.url
            ? { ...previousCurrent, result: String(previousOutput.url), resultStorageKey: String(previousOutput.storageKey || "") }
            : previousCurrent;
        // Previous output is read only for tail extraction or post-processing; AV latent carries Motion Context.
        const chained = parent.input.runFromCurrent === true && plan.segmentIndex > 0;
        const { usePreviousAsReference, useTailFrame, useVideoContinuation, needsPreviousVideo } = resolveClipContinuation(segment, previous, chained, params);
        const seamNeedsPrevious = params.faceRefineEnabled === true && (Number(params.seamFaceFadeFrames || 0) > 0 || Number(params.seamColourMatch || 0) > 0 || Number(params.seamAudioCrossfadeMs || 0) > 0);
        if (useTailFrame && !previous?.result) throw new Error(`Clip ${plan.segmentIndex} 已开启尾帧参考，但上一段没有可用成品视频`);
        if (useVideoContinuation && !previous?.result) throw new Error(`上一段（Clip ${plan.segmentIndex - 1}）已开启视频续写、对本段生效，但上一段没有可用成品视频，请先生成上一段`);
        const previousPath = (needsPreviousVideo || seamNeedsPrevious) && previous?.result
            ? await this.resolveRef({ url: previous.result, storageKey: previous.resultStorageKey, name: `clip-${plan.segmentIndex}.mp4`, type: "video" })
            : "";
        // 视频续写：把上一段成片当作工作流的“上一段视频”输入，并让工作流按续段分支执行。
        // 逻辑完全走工作流原生路径（像素尾帧 → AddGuide → 裁头），这里只补输入与段号。
        // 潜空间续写同边界语义：本段开关 → 本次运行导出 latent（latent_save）；上一段开关 →
        // 本次运行携带上一段运行 ID（latent_prev_task），执行器探测到 H3 AV 结构时优先无损续写，
        // 探测不到或种子缺失才回落到这里的 mp4 输入。批内来源取 completedByKey 的 childTaskId
        // （runPlan 冻结快照看不到本批回写），跨批/缓存复用取 results 末条的 taskId。
        const latentSave = segment.videoContinuation === true;
        const previousResults = Array.isArray(recordOf(previousSnapshot).results) ? recordOf(previousSnapshot).results as Array<Record<string, unknown>> : [];
        const latentPrevTask = String(completedByKey.get(`${plan.nodeId}:${String(previousSnapshot?.id || "")}`)?.childTaskId || previousResults.at(-1)?.taskId || "");
        if (useSelectedVideoModel && ((useVideoContinuation && previous?.result) || latentSave)) {
            const clipNumber = plan.numbering?.clipNumber ?? plan.segmentIndex + 1;
            const configured = recordOf(params.selectedVideoModelFieldValues);
            const keys = Object.keys(configured).length ? Object.keys(configured) : [String(params.selectedVideoModel || "")];
            const nextValues: Record<string, unknown> = {};
            for (const key of keys) {
                if (!key) continue;
                nextValues[key] = {
                    ...recordOf(configured[key]),
                    ...(latentSave ? { latent_save: true } : {}),
                    ...(useVideoContinuation && previous?.result ? {
                        prev_video: String(previous.result),
                        resume_prev: true,
                        start_segment: clipNumber,
                        end_segment: clipNumber,
                        ...(latentPrevTask ? { latent_prev_task: latentPrevTask } : {}),
                    } : {}),
                };
            }
            if (Object.keys(nextValues).length) params.selectedVideoModelFieldValues = nextValues;
        }
        let prompt = scenePrompt;
        const submittedImageReferences = imageRefs.map((ref) => isCompositeRef(ref) && compositeMedia
            ? { ...ref, url: this.stores.media.url(compositeMedia), storageKey: compositeMedia.storageKey }
            : ref);
        let actualReferences: Array<Record<string, unknown>> = [
            ...submittedImageReferences,
            ...videoRefs,
            ...audioRefs,
        ];
        // 制作设置「每段最多参考图」：在尾帧路由之前按人物优先收窄图片参考，
        // 超出的设定仍留在 compiledPrompt 文字描述里（不丢信息）。0 或不传=按模型上限。
        // 尾帧续写场景（previousPath）依赖参考图编号对齐潜变量，跳过截断避免破坏一致性。
        const referenceLimit = Number(params.referenceLimit || 0);
        if (referenceLimit > 0 && !previousPath) {
            const roleRank = (ref: Record<string, unknown>) => {
                const role = String(ref.role || "");
                if (/identity|character|人物|角色/.test(role)) return 0;
                if (/prop|道具/.test(role)) return 1;
                if (/scene|environment|场景|环境/.test(role)) return 2;
                return 3;
            };
            const imageRefsAll = actualReferences.filter(ref => String(ref.type || "image") === "image");
            if (imageRefsAll.length > referenceLimit) {
                const kept = new Set([...imageRefsAll].sort((a, b) => roleRank(a) - roleRank(b)).slice(0, referenceLimit));
                actualReferences = actualReferences.filter(ref => kept.has(ref) || String(ref.type || "image") !== "image");
            }
        }
        let runtimeTaskMode = taskMode;
        // 尾帧锚点写在「上一段」（previous），不是当前段：影策 TailFrameResourceID 口径——
        // 视频就绪时尾帧已抽出并持久化，下一段直接消费；没有才现场从成片截帧（兼容存量画布）。
        // CAS 保护：锚点必须绑定上一段「当前」视频（sourceStorageKey），视频换过则旧尾帧作废重抽，
        // 对齐影策 WHERE video_resource_id=? AND tail_frame_resource_id='' 的迟到旧尾帧防护。
        const anchor = previous?.tailFrameAnchor as { storageKey?: string; sourceStorageKey?: string } | undefined;
        const anchorMatchesVideo = Boolean(anchor?.sourceStorageKey)
            && String(anchor?.sourceStorageKey || "") === String(previous?.resultStorageKey || "");
        const persistedTailKey = anchorMatchesVideo ? String(anchor?.storageKey || "") : "";
        if (useTailFrame && (persistedTailKey || previousPath)) {
            let tailStorageKey = persistedTailKey;
            let tailUrl = persistedTailKey ? `/media/${encodeURIComponent(persistedTailKey)}` : "";
            let tailResolved = "";
            if (persistedTailKey) {
                tailResolved = await this.resolveRef({ url: tailUrl, storageKey: persistedTailKey, name: `clip-${plan.segmentIndex - 1}-tail.png`, type: "image" });
            } else {
                // 存量兼容：上一段还没抽出尾帧，现场截帧并写回持久槽。
                const tail = await this.captureTailFrame(previousPath, `h3-tail-${parent.id}-${plan.segmentIndex}.png`);
                if (previous?.id) this.patchSegment(input.projectId, plan.nodeId, String(previous.id), {
                    tailFrameAnchor: { storageKey: tail.storageKey, sourceStorageKey: String(previous.resultStorageKey || ""), capturedAt: Date.now() },
                });
                tailStorageKey = tail.storageKey;
                tailUrl = this.stores.media.url(tail);
                tailResolved = tail.filePath;
            }
            if (tailResolved) {
                const routed = routeTailFrameInput(taskMode, images, actualReferences, {
                    id: `runtime-tail-${plan.segmentId}`, name: `Clip ${plan.segmentIndex} 尾帧参考`, type: "image", role: "motion_reference", usage: "continuity_reference",
                    runtime: true, sourceSegmentId: previous?.id, resolved: tailResolved, url: tailUrl, storageKey: tailStorageKey,
                });
                images.splice(0, images.length, ...routed.images);
                actualReferences = routed.actualReferences;
                runtimeTaskMode = routed.taskMode;
                prompt = appendTailFramePrompt(prompt, `Clip ${plan.segmentIndex}`, routed.tailImageOrdinal);
            }
        }
        prompt = applyH3StyleTemplate(prompt, taskMode, styleTemplateId as string | null, styleTemplates);
        // Only explicitly bound video references enter model conditioning.
        const referenceVideos = [...videos];
        const selectedVideoModel = String(params.selectedVideoModel || "").trim();
        if (useSelectedVideoModel) {
            if (!selectedVideoModel) throw new Error("已启用自选视频模型，请先在参数设置标题旁选择一个模型");
            if (!this.videoDispatcher) throw new Error("自选视频模型执行器未初始化");
        }
        // 段时长优先级：显式 params > segment.duration > storyboardShots 求和 > 兜底 5。
        // v2 段本身常不带 duration（画布段 duration=0），但 storyboardShots[].duration 是
        // 由 shot.duration_frames/fps 派生的权威值；不从这里取就会一律落 5 秒。
        const storyboardSeconds = Array.isArray(segment.storyboardShots)
            ? (segment.storyboardShots as Array<Record<string, unknown>>)
                .reduce((sum: number, shot) => sum + Number(shot?.duration || 0), 0) : 0;
        const selectedVideoDuration = Number(params.duration)
            || Number(segment.duration)
            || (storyboardSeconds > 0 ? Number(storyboardSeconds.toFixed(3)) : 5);
        const requestedEngine = String(params.minimaxEngine || params.engine || metadata.minimaxEngine || "auto");
        // 本次运行的分辨率档位（标准 resolution）优先于 Clip 保存值：
        // 只往顶层发 size 会被引擎 fields 里的显式 width/height 覆盖（custom 通道最后写），
        // 所以在这里按共享换算得到 H3 对齐尺寸，直接决定真正写入工作流字段的 width/height。
        const requestedResolution = String(params.resolution ?? "").trim();
        const resolutionTier = requestedResolution ? dramaVideoResolutionToH3(requestedResolution, params.aspectRatio) : null;
        const resolutionDims = resolutionTier ? dramaVideoPixels(resolutionTier.aspectRatio, resolutionTier.megapixels) : null;
        const sizeDims = resolutionDims || estimateH3Dimensions(params);
        const selectedVideoParams = {
            mode: runtimeTaskMode, taskMode: runtimeTaskMode, duration: selectedVideoDuration,
            selectedVideoModelFieldValues: params.selectedVideoModelFieldValues,
            // 自选视频模型工作流只认 width/height（不认 aspectRatio/megapixels），缺了就
            // 回落引擎默认 9:16，段上写 16:9 也不生效。
            ...(sizeDims ? { width: sizeDims.width, height: sizeDims.height } : {}),
            // size/resolution 非 H3_PARAM_KEYS，随请求下发到自选模型工作流
            // （video-dispatcher 的 workflowValues → engine.createVideo）供日志与标准字段映射使用。
            ...(resolutionTier ? { size: resolutionTier.size, resolution: requestedResolution }
                : {
                    ...(params.size !== undefined ? { size: String(params.size) } : {}),
                    ...(params.resolution !== undefined ? { resolution: String(params.resolution) } : {}),
                }),
        };
        const selectedVideoRunTarget = requestedEngine === "auto" ? "hybrid" : requestedEngine === "runninghub" ? "cloud" : "local";
        Object.assign(params, {
            taskMode: runtimeTaskMode,
            mode: runtimeTaskMode,
            // V15 Motion Context 由 motionContextEnabled + continuationTask 驱动；
            // 不再通过旧字段携带前段成片作为参考。
            motionContext: false,
            motionContextNoise: false,
            runninghubMode: metadata.minimaxRunningHubMode,
            runninghubWorkflowId: metadata.minimaxRunningHubWorkflowId,
            runninghubAppId: metadata.minimaxRunningHubAppId,
            runninghubFields: metadata.minimaxRunningHubFields,
            runninghubParams: metadata.minimaxRunningHubParams,
            runninghubWorkflowJson: metadata.minimaxRunningHubWorkflowJson,
            useWallet: metadata.minimaxRunningHubUseWallet,
        });
        // 具体跑 ComfyUI 还是 RunningHub 由引擎侧的工作流「运行位置」决定，画布只负责发起。
        params.requestedEngine = requestedEngine;
        params.resolvedEngine = "selected-video-model";
        for (const reference of submittedCompilationReferences) {
            const key = String(reference.storageKey || ""), digest = input.runPlan?.referenceDigests?.[key];
            const media = key && this.stores.media.meta(key);
            if (digest && (!media || !fs.existsSync(media.filePath) || await sha256File(media.filePath) !== digest)) throw new Error(`参考文件在提交前已变化：${key}`);
        }
        const submission = {
            ...(plan.numbering ? { numbering: plan.numbering } : {}),
            authoredPrompt: String(segment.prompt || ""),
            editableReferences,
            semanticPrompt: compilation.semanticPrompt,
            compiledPrompt: prompt,
            bindingMap: submittedCompilationReferences.map((reference) => ({ id: reference.id, assetId: reference.assetId, label: reference.label, role: reference.role, mediaType: reference.mediaType, ordinal: reference.ordinal, token: reference.token, usage: reference.usage, ...("runtime" in reference && reference.runtime ? { runtime: true } : {}) })),
            actualReferences,
            ...(composite ? { storyboardComposite: { rows: composite.rows, columns: composite.columns, sourceBindingIds: composite.sourceBindingIds, panels: composite.panels } } : {}),
            sourceHash: String(segment.directorSourceHash || ""), authoredPromptHash: stableH3Fingerprint(segment.prompt || ""), compiledPromptHash: stableH3Fingerprint(prompt),
            warnings: [
                ...compilation.issues.filter((issue) => issue.severity === "warning"),
                ...(audioLimitNote ? [{ severity: "warning" as const, code: "audio_reference_limit", message: audioLimitNote }] : []),
            ],
            continuation: { tailFrame: useTailFrame, previousVideo: usePreviousAsReference, motionContext: Boolean(plan.continuation), requestedMode: taskMode, runtimeMode: runtimeTaskMode },
        };
        const generationSettings = this.videoDispatcher!.generationSettings({ model: selectedVideoModel, prompt, seconds: String(selectedVideoDuration), workflowReferenceCount: actualReferences.length, params: selectedVideoParams });
        const loggedParams = { submission, generationSettings };
        const log = this.stores.logs.create({
            projectId: String(parent.input.projectId), nodeId: plan.nodeId, segmentId: plan.segmentId,
            status: "queued", platform: "selected-video-model", source: "pipeline", workflow: selectedVideoModel, model: selectedVideoModel, taskMode: String(params.taskMode || segment.taskMode || "r2v"),
            prompt, references: actualReferences, inputCounts: { image: images.length, video: referenceVideos.length, audio: audios.length }, startedAt: new Date().toISOString(), durationMs: 0, outputs: [],
            params: loggedParams,
        });
        this.events.publish({ type: "generation-log.created", entityId: log.id, payload: log });
        const childParams = { ...params, canvasInputHash: inputHash(effectiveTargetInput(project as CanvasProject, plan.nodeId, plan.segmentId, input.runPlan?.defaults || {})), canvasInputDefaults: input.runPlan?.defaults || {}, h3ExecutionContract: { version: 1, expectedRuntime: { ...params }, production: input.runPlan?.requirements || null }, ...(compositeTempDir ? { storyboardCompositeTempDir: compositeTempDir } : {}), parentTaskId: parent.id, canvasBinding: { projectId: parent.input.projectId, nodeId: plan.nodeId, segmentId: plan.segmentId, generationLogId: log.id, bindOnStart: false } };
        const childInput = confirmingSecondPass && !params.latentConfirmationPhase ? {
            prompt,
            video: cachedFirstPassPath,
            ...(images.length ? { references: images } : {}),
        } : {
            prompt, references: images, audios,
            // video（单数）保留给 RunningHub / 旧分拆图读取；videos（复数）给南风 V10 原生构造器，
            // 后者优先读数组——这样第 2/3 段参考视频不会被静默丢弃。
            video: referenceVideos[0],
            ...(referenceVideos.length ? { videos: referenceVideos } : {}),
            ...(previousPath && (usePreviousAsReference || seamNeedsPrevious) ? { previousVideo: previousPath } : {}),
        };
        const bind = (created: RuntimeTask) => this.bindChild(parent.id, plan, created.id, log.id);
        const started = this.videoDispatcher!.start({
            model: selectedVideoModel,
            prompt,
            references: actualReferences.filter((reference) => String(reference.mediaType || reference.type || "image").startsWith("image")).map(videoModelReference),
            videoReferences: actualReferences.filter((reference) => String(reference.mediaType || reference.type || "").startsWith("video")).map(videoModelReference),
            audioReferences: actualReferences.filter((reference) => String(reference.mediaType || reference.type || "").startsWith("audio")).map(videoModelReference),
            workflowReferenceCount: actualReferences.length,
            seconds: String(selectedVideoDuration),
            runTarget: selectedVideoRunTarget,
            params: {
                ...selectedVideoParams,
                parentTaskId: parent.id,
                canvasBinding: { projectId: parent.input.projectId, nodeId: plan.nodeId, segmentId: plan.segmentId, generationLogId: log.id },
            },
            clientTaskId: childId,
        }, bind);
        const created = this.stores.tasks.get(started.taskId);
        if (!created) throw new Error("自选视频模型执行器创建任务后未返回任务记录");
        const child: RuntimeTask = created;
        if (compositeTempDir) {
            void this.cleanupStoryboardCompositeWhenTerminal(child.id, compositeTempDir);
            compositeTempDir = undefined;
        }
        this.stores.tasks.addEvent(parent.id, "child_started", { nodeId: plan.nodeId, segmentId: plan.segmentId, segmentIndex: plan.segmentIndex, childTaskId: child.id, generationLogId: log.id });
        return child;
        } finally {
            if (compositeTempDir) await cleanupStoryboardCompositeDirectory(compositeTempDir);
        }
    }

    private async cleanupStoryboardCompositeWhenTerminal(taskId: string, directory: string) {
        while (true) {
            const task = this.stores.tasks.get(taskId);
            if (!task || ["succeeded", "failed", "cancelled"].includes(task.status)) {
                await cleanupStoryboardCompositeDirectory(directory);
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
    }

    private bindParent(task: RuntimeTask) {
        const input = normalizeInput(task.input as H3RunInput);
        const project = this.stores.projects.get(input.projectId);
        if (!project) throw new Error(`画布不存在: ${input.projectId}`);
        const ids = new Set(input.nodeIds?.length ? input.nodeIds : input.nodeId ? [input.nodeId] : []);
        for (const node of project.nodes as Array<Record<string, unknown>>) {
            if (ids.size && !ids.has(String(node.id || ""))) continue;
            if (!String(node.type || "").includes("minimax")) continue;
            this.updateNode(input.projectId, String(node.id), { runtimeTaskId: task.id, status: "loading", runProgress: 0, errorDetails: "", cancelRequested: false });
        }
    }

    private bindChild(parentId: string, plan: { nodeId: string; segmentId: string }, childId: string, generationLogId: string) {
        const parent = this.stores.tasks.get(parentId)!;
        const projectId = String(parent.input.projectId);
        const project = this.stores.projects.get(projectId)!;
        const node = (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId)!;
        if (!node) throw new Error(`找不到 H3 节点: ${plan.nodeId}`);
        this.stores.projects.applyOperations(projectId, Number(project.revision || 0), [
            { type: "update_node", id: plan.nodeId, metadata: { runtimeTaskId: parentId, status: "loading" } },
            { type: "update_h3_segment", nodeId: plan.nodeId, segmentId: plan.segmentId, patch: { parentTaskId: parentId, runtimeTaskId: childId, status: "loading", progress: 0 }, patchDelete: ["errorDetails"] },
        ], { runtimeWrite: true, source: { clientId: `task:${childId}`, kind: "task", label: "H3 任务" } });
        const log = this.stores.logs.update(generationLogId, { status: "running", runtimeTaskId: childId });
        this.events.publish({ type: "generation-log.updated", entityId: log.id, payload: log });
    }

    private segmentFor(projectId: string, plan: H3Plan): H3Segment {
        const project = this.stores.projects.get(projectId);
        const node = project && (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId);
        const segment = Array.isArray(recordOf(node?.metadata).segments)
            ? (recordOf(node?.metadata).segments as H3Segment[]).find((item) => item.id === plan.segmentId) : undefined;
        if (!segment) throw new Error(`Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 已不存在，请刷新画布后重试`);
        return segment;
    }

    private projectAwaiting(task: RuntimeTask) {
        const input = normalizeInput(task.input as H3RunInput);
        const pending = confirmationOf(task).pending[0];
        if (!pending) return;
        const node = (this.stores.projects.get(input.projectId)?.nodes as Array<Record<string, unknown>> | undefined)?.find((item) => item.id === pending.nodeId);
        const segment = this.segmentFor(input.projectId, { ...pending, segmentIndex: 0 });
        if (segment.parentTaskId && segment.parentTaskId !== task.id) return;
        const boundTaskId = String(segment.runtimeTaskId || "");
        const boundTask = boundTaskId ? this.stores.tasks.get(boundTaskId) : null;
        const binding = recordOf(boundTask?.params?.canvasBinding);
        const ownedChild = String(boundTask?.params?.parentTaskId || "") === task.id
            && String(binding.projectId || "") === input.projectId
            && String(binding.nodeId || "") === pending.nodeId
            && String(binding.segmentId || "") === pending.segmentId;
        if (boundTaskId && ![task.id, pending.firstPassChildTaskId, confirmationOf(task).inFlight?.childTaskId].includes(boundTaskId) && !ownedChild) return;
        const operations: CanvasOperation[] = [{
            type: "update_h3_segment",
            nodeId: pending.nodeId,
            segmentId: pending.segmentId,
            patch: {
                status: "awaiting_confirmation", parentTaskId: task.id, runtimeTaskId: task.id, firstPassReady: true,
                firstPassResult: pending.firstPassResult, firstPassStorageKey: pending.firstPassStorageKey || "", firstPassFingerprint: pending.firstPassFingerprint,
                result: pending.firstPassResult, resultStorageKey: pending.firstPassStorageKey || "",
            },
        }];
        // 顶层由 Clip 状态聚合，不能作为单段确认归属；另一任务占据顶层时，
        // 只恢复本段投影，不额外写入该任务的进度与错误。
        const nodeTaskId = String(recordOf(node?.metadata).runtimeTaskId || "");
        if (!nodeTaskId || nodeTaskId === task.id) operations.push({
            type: "update_node",
            id: pending.nodeId,
            metadata: { runtimeTaskId: task.id, status: "awaiting_confirmation", runProgress: Math.min(0.99, task.progress), errorDetails: task.error || "" },
        });
        const current = this.stores.projects.get(input.projectId);
        if (!current) return;
        this.stores.projects.applyOperations(input.projectId, Number(current.revision || 0), operations, {
            runtimeWrite: true,
            source: { clientId: `task:${task.id}`, kind: "task", label: "H3 待确认" },
        });
    }

    private finishParentNode(task: RuntimeTask, status: string, error = "", failureLayer = "") {
        const input = normalizeInput(task.input as H3RunInput);
        const project = this.stores.projects.get(input.projectId);
        if (!project) return;
        const ids = new Set(input.nodeIds?.length ? input.nodeIds : input.nodeId ? [input.nodeId] : []);
        for (const node of project.nodes as Array<Record<string, unknown>>) {
            if (ids.size && !ids.has(String(node.id || ""))) continue;
            const metadata = recordOf(node.metadata);
            const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
            const owned = status === "error" || status === "cancelled"
                ? segments.filter((segment) => segment.id && String(segment.parentTaskId || "") === task.id && ["queued", "loading"].includes(String(segment.status || "")))
                : [];
            const otherActive = segments.find((segment) => String(segment.parentTaskId || "") !== task.id
                && ["queued", "loading", "awaiting_confirmation"].includes(String(segment.status || ""))
                && (segment.parentTaskId || segment.status === "awaiting_confirmation" && segment.runtimeTaskId));
            const operations: CanvasOperation[] = owned.map((segment) => ({
                type: "update_h3_segment", nodeId: String(node.id), segmentId: String(segment.id),
                patch: { status, progress: task.progress, runtimeTaskId: "", parentTaskId: "", ...(status === "error" ? { errorDetails: error, failureLayer } : {}) },
                ...(status === "cancelled" ? { patchDelete: ["errorDetails"] } : {}),
                expectedFields: { parentTaskId: task.id },
            }));
            if (String(metadata.runtimeTaskId || "") === task.id) operations.push({
                type: "update_node", id: String(node.id), metadata: {
                    runtimeTaskId: String(otherActive?.parentTaskId || (otherActive?.status === "awaiting_confirmation" ? otherActive.runtimeTaskId : "") || ""),
                    runtimeRunId: "", runRequestId: "", runRequestConsumedId: "",
                    status: String(otherActive?.status || status), runProgress: Number(otherActive?.progress ?? task.progress),
                    errorDetails: otherActive ? "" : error, cancelRequested: false,
                },
            });
            if (!operations.length) continue;
            const current = this.stores.projects.get(input.projectId)!;
            this.stores.projects.applyOperations(input.projectId, Number(current.revision || 0), operations, { runtimeWrite: true, source: { clientId: `task:${task.id}`, kind: "task", label: "H3 任务收口" } });
        }
    }

    private updateNode(projectId: string, nodeId: string, metadata: Record<string, unknown>) {
        const project = this.stores.projects.get(projectId)!;
        this.stores.projects.applyOperations(projectId, Number(project.revision || 0), [{ type: "update_node", id: nodeId, metadata }], { runtimeWrite: true, source: { clientId: "task:h3", kind: "task", label: "H3 任务" } });
    }

    private async waitForTerminal(parentId: string, childId: string, base: number, weight: number) {
        // 无进展兜底（权威在引擎，见常量块）：引擎在 effective 阈值内判
        // watchdog_stalled 并写终态，Backend 本轮只在「远超 effective + 宽限
        // 仍无终态」或子任务行不存在（孤儿）时收敛；引擎关闭（effective=0）
        // 时永不据无进展判死。子任务行不存在仍立即抛错（孤儿情形，与
        // 引擎执行无关，保留原口径）。
        let lastProgress = Number.NaN;
        let lastUpdatedAt = Number.NaN;
        let lastProgressAt = Date.now();
        // 引擎 effective 阈值：子任务 params 的单任务覆盖优先，未带时按
        // 引擎默认值推导（Backend 读不到引擎设置存储，见常量块说明）。
        // 每轮重读：params 若被后续写回修正，兜底口径随之更新。
        let engineStallMs = ENGINE_DEFAULT_PROGRESS_STALL_MS;
        while (true) {
            this.assertActive(parentId);
            const child = this.stores.tasks.get(childId);
            if (!child) throw new Error(`H3 子任务不存在: ${childId}`);
            const parent = this.stores.tasks.get(parentId);
            // Read only this execution's selected child, never sum historical
            // children/retry attempts. Failure/cancellation is not completion.
            if (parent?.status === "running" && parent.result?.currentChildTaskId === childId) {
                const raw = Number(child.progress);
                const fraction = child.status === "succeeded" ? 1 : Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
                const progress = Math.max(parent.progress, Math.min(0.99, base + weight * fraction));
                if (progress > parent.progress) this.update(parentId, { progress });
            }
            if (["succeeded", "failed", "cancelled"].includes(child.status)) return child;
            if (child.params && "stallTimeoutMs" in child.params) engineStallMs = resolveEngineStallMs(child.params.stallTimeoutMs);
            const childProgress = Number(child.progress);
            const childUpdatedAt = Date.parse(child.updatedAt || "");
            // updated_at 解析失败时用墙钟兜底：仍按「本轮进度基线时刻」判断无进展时长。
            // 若 DB 里的 updated_at 自本轮首读起就从未变化（基线未刷新），
            // 已静止的时长比「本轮已等待时长」更长，直接据此判超时——这样能立即收口
            // 已在等待前冻住的子任务，而不是再等一个完整的阈值窗口。
            const effectiveUpdatedAt = Number.isFinite(childUpdatedAt) ? childUpdatedAt : lastProgressAt;
            if (childProgress !== lastProgress || effectiveUpdatedAt !== lastUpdatedAt) {
                lastProgress = childProgress;
                lastUpdatedAt = effectiveUpdatedAt;
                lastProgressAt = Date.now();
            }
            if (isH3ChildNoProgressFallbackExceeded(Date.now(), lastProgressAt, lastUpdatedAt, engineStallMs)) {
                throw new Error(`H3 子任务长时间无进展且引擎侧已超过无进展阈值仍无终态（${childId}），已停止等待并收敛为失败，不重复提交生成`);
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
    }

    private assertActive(id: string) {
        if (this.cancelled.has(id) || this.stores.tasks.get(id)?.status === "cancelled") throw Object.assign(new Error("任务已取消"), { name: "AbortError" });
    }

    private cancelChild(id: string) {
        const child = this.stores.tasks.get(id);
        if (!child || ["succeeded", "failed", "cancelled"].includes(child.status)) return;
        if (child.kind === "canvas-video") this.videoDispatcher?.cancel(id);
    }

    private update(id: string, patch: Parameters<Stores["tasks"]["update"]>[1]) {
        const task = this.stores.tasks.update(id, patch);
        this.publish(task, task.status === "succeeded" ? "task.completed" : task.status === "failed" ? "task.failed" : "task.updated");
        return task;
    }

    private publish(task: RuntimeTask, type: string) { this.events.publish({ type, entityId: task.id, payload: task }); }

    /**
     * 影策自动 requeue：结果已落凭证但回写失败的 task，按 4 档退避延时自动重放保存（不新建/不调模型/不扣费）。
     * 递增 attempts 写回 checkpoint（防无限循环），超预算/超窗则停止、留给用户手动「重试保存」。
     */
    private scheduleAutoRecovery(id: string): void {
        if (this.recoveryTimers.has(id)) return;
        const current = this.stores.tasks.get(id);
        if (!current || current.status !== "failed") return;
        const cp = readCheckpoint(current.params);
        if (!canAutoRecover(cp, current.status)) return;
        const attempts = cp!.attempts;
        // 先把本次尝试计数写回，进程重启后启动时扫描据此判断剩余预算。
        this.stores.tasks.update(id, { params: { mediaRecovery: markAutoAttempt(cp!) } });
        const delay = nextRecoveryDelay(attempts);
        const timer = setTimeout(() => {
            this.recoveryTimers.delete(id);
            void this.recoverTaskMedia(id).then((ok) => {
                if (!ok) return; // 恢复失败（如绑定已变），不再自动重试，交由用户判断
                const done = this.stores.tasks.get(id);
                if (done?.status === "failed") this.scheduleAutoRecovery(id);
            }).catch(() => undefined);
        }, delay);
        // 定时器不阻塞进程退出（dev 热重载/关停）。
        if (typeof timer.unref === "function") timer.unref();
        this.recoveryTimers.set(id, timer);
    }

    /** 启动扫描：进程重启后内存定时器丢失，对仍 failed 且可恢复的 task 重新挂调度。 */
    reconcileRecovery(): number {
        let scheduled = 0;
        for (const task of this.stores.tasks.list({ status: "failed" })) {
            if (!readCheckpoint(task.params)) continue;
            const before = this.recoveryTimers.size;
            this.scheduleAutoRecovery(task.id);
            if (this.recoveryTimers.size > before) scheduled += 1;
        }
        return scheduled;
    }

    /**
     * 影策媒体恢复的本地等价：结果凭证已在 params.mediaRecovery，只重放「保存/回写」这一动作。
     * 不新建 task、不重新调用模型、不重复扣费——同一 task 从 failed 直接收敛。
     * 返回是否确已恢复；无凭证/无画布绑定时返回 false（交给调用方走常规重试）。
     */
    async recoverTaskMedia(id: string): Promise<boolean> {
        const current = this.stores.tasks.get(id);
        if (!current || current.status !== "failed") return false;
        const cp = readCheckpoint(current.params);
        if (!cp) return false;
        // 用 checkpoint 里已落盘的本地凭证重建 result.media（结果身份不变），再走统一写回。
        const media = cp.items.map(item => ({
            storageKey: item.storageKey, mimeType: item.mimeType, name: item.name,
            bytes: item.size, url: `/media/${encodeURIComponent(item.storageKey)}`, status: "success",
        }));
        const restored: RuntimeTask = { ...current, status: "succeeded", result: { ...recordOf(current.result), media }, error: null };
        const written = await writeBackH3Task(this.stores, this.events, restored, { firstPassReady: false });
        if (!written) return false;
        const succeeded = this.update(id, { status: "succeeded", error: null,
            result: { ...recordOf(restored.result), failureLayer: "", recoveredFromCheckpoint: cp.fingerprint },
            params: { mediaRecovery: { ...cp, stage: "completed" } } });
        this.finishParentNode(succeeded, "success");
        return true;
    }

    private fail(id: string, error: unknown) {
        if (this.stores.tasks.get(id)?.status === "cancelled") return;
        const message = describeFailure(error);
        const failureLayer = classifyH3Failure(message);
        const current = this.stores.tasks.get(id);
        // 影策媒体恢复：结果已拿到但保存/回写失败（archive 层）时，先把结果凭证落 checkpoint，
        // 使后续「重试保存」能只重放回写、不重新生成/扣费。checkpoint 只存本地 storageKey（脱敏）。
        let recoveryParams: Record<string, unknown> | undefined;
        if (failureLayer === "archive") {
            const existing = readCheckpoint(current?.params);
            const cp = existing || buildMediaCheckpoint(current?.result, "archive");
            if (cp) recoveryParams = { mediaRecovery: cp };
        }
        const task = this.update(id, { status: "failed", error: message, result: { ...recordOf(current?.result), failureLayer },
            ...(recoveryParams ? { params: recoveryParams } : {}) });
        this.finishParentNode(task, "error", message, failureLayer);
        this.currentChildren.delete(id);
        // 影策自动 requeue：可恢复的归档失败按退避延时自动重放保存。
        if (recoveryParams) this.scheduleAutoRecovery(id);
    }

    private async resolveRef(ref: H3Ref) {
        const storageKey = String(ref.storageKey || mediaStorageKey(String(ref.url || "")) || "");
        if (storageKey) {
            const media = this.stores.media.meta(storageKey);
            if (!media) throw new Error(`媒体不存在: ${storageKey}`);
            return media.filePath;
        }
        const url = String(ref.url || "");
        if (!url) throw new Error(`参考条目缺少地址: ${String(ref.name || "ref")}`);
        if (url.startsWith("data:")) return this.stores.media.storeDataUrl(url, String(ref.name || "ref")).filePath;
        if (/^https?:\/\//i.test(url)) {
            const response = await fetch(url);
            if (!response.ok) throw new Error(`读取参考失败 HTTP ${response.status}: ${String(ref.name || url)}`);
            if (!response.body) throw new Error(`读取参考失败：响应没有媒体数据 ${String(ref.name || url)}`);
            return (await this.stores.media.storeStream(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream), { name: String(ref.name || "ref"), mimeType: response.headers.get("content-type") || undefined, category: "input" })).filePath;
        }
        return url;
    }

    /** Do not let a separately started next Clip race its predecessor's canvas writeback. */
    private async waitForTailFrameSource(parentId: string, projectId: string, nodeId: string, snapshot: H3Segment) {
        const segmentId = String(snapshot.id || "");
        const plan = { nodeId, segmentId, segmentIndex: 0 };
        let current = this.segmentFor(projectId, plan);
        const sourceParentId = String(current.parentTaskId || "");
        if (sourceParentId && sourceParentId !== parentId && ["queued", "loading"].includes(String(current.status || ""))) {
            while (true) {
                this.assertActive(parentId);
                const sourceTask = this.stores.tasks.get(sourceParentId);
                if (!sourceTask) throw new Error(`Clip ${segmentId} 的上一段任务状态丢失，无法确认最新尾帧`);
                if (["succeeded", "failed", "cancelled", "awaiting_confirmation"].includes(sourceTask.status)) {
                    if (sourceTask.status !== "succeeded" && sourceTask.status !== "awaiting_confirmation") {
                        throw new Error(`Clip ${segmentId} 的上一段尚未成功收片，无法截取最新尾帧`);
                    }
                    break;
                }
                await new Promise((resolve) => setTimeout(resolve, 250));
            }
            current = this.segmentFor(projectId, plan);
        }
        return {
            ...snapshot,
            result: String(current.result || ""),
            resultStorageKey: String(current.resultStorageKey || ""),
        };
    }

    private captureTailFrame(videoPath: string, name: string) {
        return new Promise<ReturnType<Stores["media"]["store"]>>((resolve, reject) => {
            const chunks: Buffer[] = [];
            const errors: Buffer[] = [];
            const child = spawn(mediaToolPath("ffmpeg"), ["-hide_banner", "-loglevel", "error", "-sseof", "-0.05", "-i", videoPath, "-frames:v", "1", "-vf", "scale='if(gt(iw,ih),min(768,iw),-2)':'if(gt(iw,ih),-2,min(768,ih))'", "-f", "image2pipe", "-vcodec", "png", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
            child.stdout.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
            child.stderr.on("data", (chunk) => errors.push(Buffer.from(chunk)));
            child.once("error", reject);
            child.once("exit", (code) => {
                if (code !== 0 || !chunks.length) return reject(new Error(`截取上一段尾帧失败: ${Buffer.concat(errors).toString("utf8").trim()}`));
                resolve(this.stores.media.store(Buffer.concat(chunks), { name, mimeType: "image/png", category: "input" }));
            });
        });
    }
}

/** Append a soft continuity reference without replacing saved keyframes or renumbering images. */
export function routeTailFrameInput(
    taskMode: string,
    images: readonly string[],
    actualReferences: readonly Record<string, unknown>[],
    tailReference: Record<string, unknown>,
) {
    const tailPath = String(tailReference.resolved || "");
    if (!tailPath) throw new Error("尾帧参考缺少截取后的图片路径");
    const routedImages = [...images, tailPath];
    if (routedImages.length > 9) throw new Error("追加尾帧参考后图片超过 MiniMax H3 的 9 张上限，请减少下一段的其他图片参考");
    const routedTail: Record<string, unknown> = {
        ...tailReference,
        role: "motion_reference", usage: "continuity_reference",
    };
    return {
        images: routedImages,
        actualReferences: [...actualReferences.slice(0, images.length), routedTail, ...actualReferences.slice(images.length)],
        // A reference image is not a forced first/last keyframe. Persisted mode
        // remains unchanged; the effective runtime mode is logged by the caller.
        taskMode: "ref2va",
        tailImageOrdinal: routedImages.length,
    };
}

/** Tail-frame extraction is independent of latent continuation; legacy video flags are inert. */
export function resolveClipContinuation(
    segment: Record<string, unknown>,
    previous: Record<string, unknown> | undefined,
    chained: boolean,
    override: Record<string, unknown>,
) {
    const usePreviousAsReference = false; // Legacy flags are preserved in history but never consumed.
    // 尾帧是上一段到下一段的首状态锚点，单独运行当前 Clip 时仍可生效。
    const useTailFrame = previous?.tailFrameContinuation === true;
    // 视频续写走工作流原生续段分支：上一段成片作为“上一段视频”输入，像素帧 + 音频都做引导。
    // 与尾帧参考同为边界语义：开关挂在源段上，由下一段运行时消费（2026-11-08 修复，
    // 此前误读当前段自己的开关，导致第一段挂开关后运行报“上一段没有可用成品视频”）。
    const useVideoContinuation = previous?.videoContinuation === true;
    return {
        usePreviousAsReference,
        useTailFrame,
        useVideoContinuation,
        needsPreviousVideo: (usePreviousAsReference || useTailFrame || useVideoContinuation) && Boolean(previous?.result),
    };
}

/** 把上一段成品追加到参考视频列表尾部；不注入时原样返回。超过 3 段上限直接报错，不静默丢弃。 */
/** Historical helper retained for callers; automatic previous-video input is disabled. */
export function appendPreviousReference(videos: readonly string[], _previousPath: string): string[] {
    return [...videos];
}

/** V15 会用 ComfyUI unique_id 校验 node；原生提交图中的主节点 ID 固定为 nf_v15。 */
export function buildH3ContinuationTask(workflow: string, group: string, run: string, index: number): string {
    return JSON.stringify({ workflow, node: "nf_v15", group, run, index });
}

function h3RunIntentFingerprint(input: H3RunInput): string {
    const { runPlan: _frozen, ...intent } = normalizeInput(input);
    return stableH3Fingerprint(intent);
}

function normalizeInput(input: H3RunInput): H3RunInput {
    const projectId = String(input.projectId || "");
    if (!projectId) throw new Error("projectId 必填");
    if (!input.nodeId && !input.nodeIds?.length) throw new Error("nodeId 或 nodeIds 必填");
    const rawParams = recordOf(input.params);
    // Normalize after merging each Clip's settings. Resolving defaults here
    // would give the whole batch one seed and override unrelated fixed seeds.
    return { projectId, nodeId: input.nodeId ? String(input.nodeId) : undefined, nodeIds: input.nodeIds?.map(String), segmentId: input.segmentId ? String(input.segmentId) : undefined, segmentIds: input.segmentIds?.map(String).filter(Boolean),
        endSegmentId: input.endSegmentId, segmentIndex: input.segmentIndex, runFromCurrent: input.runFromCurrent === true, skipCompleted: input.skipCompleted === true, forceRegenerate: input.forceRegenerate === true,
        ...(input.expectedPlanHash ? { expectedPlanHash: input.expectedPlanHash } : {}), ...(input.runPlan ? { runPlan: input.runPlan } : {}), params: rawParams };
}

function recordOf(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }

/**
 * 失败原因转可诊断文本。
 * 引擎/工作流的 error 常是 {code, message, ...} 或 {error: {...}} 对象；直接 String() 会写成
 * "[object Object]"，任务历史里只剩这一串，无法定位（真实发生过：整段生成失败只留一行 [object Object]）。
 * 顺序：Error.message > message > error 字段 > code > JSON 序列化 > 兜底文案。
 */
export function describeFailure(error: unknown, depth = 0): string {
    if (error instanceof Error) return error.message || error.name || "未知错误";
    if (typeof error === "string") {
        const s = error.trim();
        if (s === "[object Object]") return "引擎错误对象未能解析（[object Object]）；请查引擎 :8300 / ComfyUI :8188 日志确认真实失败原因";
        return s || "未知错误";
    }
    if (error && typeof error === "object") {
        // 嵌套过深直接收口：自引用/环形结构不能让失败路径自己栈溢出。
        if (depth >= 3) {
            try {
                const shallow = JSON.stringify(error);
                return shallow && shallow !== "{}" ? shallow : "未知错误";
            } catch { return "未知错误"; }
        }
        const item = error as { message?: unknown; error?: unknown; code?: unknown; detail?: unknown; reason?: unknown };
        for (const key of ["message", "error", "detail", "reason"] as const) {
            const value = item[key];
            if (typeof value === "string" && value.trim()) return value;
            if (value && typeof value === "object") {
                const nested = describeFailure(value, depth + 1);
                if (nested !== "未知错误" && nested !== "[object Object]") return nested;
            }
        }
        if (typeof item.code === "string" && item.code.trim()) return item.code;
        try {
            const json = JSON.stringify(error, (key, value) => (value && typeof value === "object" && Object.keys(value).includes("self") ? undefined : value));
            if (json && json !== "{}") return json;
        } catch { /* 循环引用等：落到兜底 */ }
    }
    if (error === null || error === undefined) return "未知错误";
    if (typeof error === "object") {
        // 走到这里说明前面所有取值都落空：给可读类型名，绝不返回 "[object Object]"。
        const name = (error as { constructor?: { name?: string } }).constructor?.name;
        return name && name !== "Object" ? `未知错误（${name}）` : "未知错误";
    }
    return String(error);
}

function videoModelReference(reference: Record<string, unknown>) {
    const stringValue = (key: string) => typeof reference[key] === "string" && reference[key] ? String(reference[key]) : undefined;
    return {
        ...(stringValue("id") ? { id: stringValue("id") } : {}),
        name: String(reference.name || reference.label || reference.id || "H3 reference"),
        ...(stringValue("url") ? { url: stringValue("url") } : {}),
        ...(stringValue("storageKey") ? { storageKey: stringValue("storageKey") } : {}),
        ...(stringValue("mimeType") ? { mimeType: stringValue("mimeType") } : {}),
    };
}

function confirmationOf(task: RuntimeTask): H3Confirmation {
    const value = recordOf(task.result?.confirmation);
    return { cursor: Number(value.cursor || 0), revision: Number(value.revision || 0), pending: Array.isArray(value.pending) ? value.pending as PendingH3[] : [], ...(value.inFlight ? { inFlight: value.inFlight as H3Confirmation["inFlight"] } : {}), ...(value.prepared ? { prepared: value.prepared as H3Confirmation["prepared"] } : {}) };
}

function classifyH3Failure(message: string): string {
    if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up|连接.*失败|ComfyUI.*不可达|网络/i.test(message)) return "connection";
    if (/媒体不存在|回写失败|归档|storage|storeStream|filePath/i.test(message)) return "archive";
    if (/规格不符|specification|分辨率.*不匹配|尺寸.*不符/i.test(message)) return "specification";
    if (/验证|validation|参考.*缺少|编译|参数.*不匹配|不匹配.*模式|prompt_outputs|invalid/i.test(message)) return "validation";
    if (/生成失败|execution|采样|sampling|OOM|CUDA|out of memory/i.test(message)) return "generation";
    return "unknown";
}

function h3ChildId(parentId: string, nodeId: string, segmentId: string, phase: string, attempt: number): string {
    return `h3-${createHash("sha256").update(JSON.stringify([parentId, nodeId, segmentId, phase, attempt])).digest("hex").slice(0, 32)}`;
}

/**
 * refItems is the canonical order produced by the canvas ref slots.
 * Do not sort by the legacy optional `order` field: older entries may have
 * stale values or no value at all, while the array position is what the UI
 * and prompt's Image N numbering represent.
 */
export function collectH3Refs(segment: H3Segment, project: Record<string, unknown> = {}) {
    return compileReferenceSubmission(project, segment).references.map((reference) => ({ ...reference, type: reference.mediaType, name: reference.label } as H3Ref));
}

function normalizeTaskMode(value: unknown) {
    const mode = String(value || "").toLowerCase();
    if (["t2v", "i2v", "fl2v", "ref2va"].includes(mode)) return mode;
    // Legacy canvas values all mean the native H3 reference-to-video/audio path.
    return "ref2va";
}

function extractParams(segment: H3Segment, override: Record<string, unknown>, metadata: Record<string, unknown>, defaults: Record<string, unknown>, selectedModelOnly = true): Record<string, unknown> {
    return effectiveH3Runtime(segment, override, metadata, defaults, selectedModelOnly).params;
}

/**
 * 自选视频模型执行的是它自己的工作流，H3 原生的潜空间续写与分阶段二采在上面不会执行。
 * 这里只关闭本次运行的有效参数，不写回 Clip；切回原生 H3 时仍按原保存值运行。
 */
function effectiveH3Runtime(segment: H3Segment, override: Record<string, unknown>, metadata: Record<string, unknown>, defaults: Record<string, unknown>, selectedModelOnly = false) {
    const runtime = resolveH3Runtime(segment, override, metadata, defaults);
    // 只剩自选模型时：段/节点/请求都没选模型时 defaults 已注入全局默认；这里只兜底全局也为空的情况。
    if (selectedModelOnly && !String(runtime.params.selectedVideoModel || "").trim()) {
        runtime.params.selectedVideoModelEnabled = true;
        runtime.params.selectedVideoModel = H3_DEFAULT_SELECTED_VIDEO_MODEL;
    }
    if (runtime.params.selectedVideoModelEnabled !== true) return runtime;
    const params: Record<string, unknown> = {
        ...runtime.params,
        motionContextEnabled: false,
        latentUpscaleEnabled: false,
        latentUpscaleConfirmationMode: false,
        faceRefineEnabled: false,
        confirmationMode: false,
    };
    for (const key of ["continuationTask", "latentConfirmationPhase", "latentCheckpointId", "confirmSecondPass"]) delete params[key];
    return { ...runtime, params };
}

function resultVideo(task: RuntimeTask) {
    const media = task.result && Array.isArray(task.result.media) ? task.result.media as Record<string, unknown>[] : [];
    return media.find((item) => String(item.mimeType || "").startsWith("video/")) || media[0];
}

function mediaStorageKey(url: string) {
    try {
        const parsed = new URL(url, "http://local");
        return parsed.pathname.startsWith("/media/") ? decodeURIComponent(parsed.pathname.slice(7)).split("/")[0] : "";
    } catch { return ""; }
}

async function sha256File(filePath: string) {
    const hash = createHash("sha256");
    for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
    return hash.digest("hex");
}

function stableReferenceInputs(references: unknown[]) {
    return references.map((value) => Object.fromEntries(Object.entries(recordOf(value)).filter(([key]) => !["createdAt", "updatedAt", "analysis", "type", "name", "resolved"].includes(key))));
}

function referenceFingerprintInputs(references: unknown[]) {
    return references.map((value) => Object.fromEntries(Object.entries(recordOf(value)).filter(([key]) => !["createdAt", "updatedAt", "analysis"].includes(key))));
}

function firstPassReferencesFromLog(logs: ReturnType<Stores["logs"]["list"]>, segment: H3Segment) {
    const storageKey = String(segment.firstPassStorageKey || mediaStorageKey(String(segment.firstPassResult || "")));
    if (!storageKey) return null;
    const log = logs.find((item) => item.outputs.some((output) => String(output.storageKey || "") === storageKey));
    if (!log) return null;
    const submission = recordOf(recordOf(log.params).submission);
    const bindingMap = Array.isArray(submission.bindingMap) ? submission.bindingMap as Array<Record<string, unknown>> : [];
    const actualReferences = Array.isArray(submission.actualReferences) ? submission.actualReferences as Array<Record<string, unknown>> : [];
    if (!bindingMap.length || !actualReferences.length) return null;
    const byId = new Map(actualReferences.map((reference) => [String(reference.id || ""), reference]));
    const references = bindingMap.map((binding) => {
        const reference = byId.get(String(binding.id || ""));
        if (!reference) return null;
        const compiledReference = { ...reference };
        for (const key of ["type", "name", "resolved", "runtime", "sourceSegmentId"]) delete compiledReference[key];
        return compiledReference;
    });
    return references.every(Boolean) ? references as Array<Record<string, unknown>> : null;
}

export function appendTailFramePrompt(prompt: string, fromClip: string, tailImageOrdinal = 1) {
    if (!Number.isInteger(tailImageOrdinal) || tailImageOrdinal < 1 || tailImageOrdinal > 9) throw new Error("无效的尾帧参考图片编号");
    const picture = `<Picture ${tailImageOrdinal}>`;
    const definition = `${picture} is the ending frame from ${fromClip} and defines the required opening state of this segment.`;
    const retention = `${picture}: partially_preserved - the first frame must inherit the character pose, movement direction, scene layout, lighting and ongoing action state, including who holds each prop and the stage of any ongoing interaction. The next shot may change camera position or framing while preserving this physical state.`;
    const cue = `Start this segment from the physical state shown in ${picture} from ${fromClip}, then continue the planned action. If the current storyboard shows a conflicting opening pose, prop ownership or action phase, the tail frame takes priority for the first-frame state; adapt the planned camera and composition to that state. Do not reset or repeat an action already completed in the preceding segment.`;
    const withDefinition = appendToSection(prompt, "subject_definitions", definition);
    const withRetention = appendToSection(withDefinition, "retention_analysis", retention);
    return appendToSection(withRetention, "detailed_description", cue);
}

function appendToSection(prompt: string, section: string, line: string) {
    const sections = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];
    const match = prompt.match(new RegExp(`^${section}\\s*[:：]`, "m"));
    if (!match) return `${prompt.trim()}\n\n${section}:\n${line}\n`;
    const start = (match.index || 0) + match[0].length;
    const after = prompt.slice(start);
    const next = after.match(new RegExp(`\\n(${sections.filter((item) => item !== section).join("|")})\\s*[:：]`));
    const at = next ? start + (next.index || 0) : prompt.length;
    return `${prompt.slice(0, at).trimEnd()}\n${line}\n${prompt.slice(at).trimStart()}`;
}

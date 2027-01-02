import { H3_EXPLICIT_WORKFLOW_SIZE, savedH3ResolutionTier } from "@basketikun/canvas-agent/drama/video-resolution";
import { modelOptionName } from "./model-workflow.js";
import type { RuntimeTask } from "../db.js";
import type { H3ProductionRequirements, Stores } from "../stores/types.js";
import { resolveH3Runtime } from "./h3-params.js";
import { stableH3Fingerprint } from "./h3-cache.js";
import type { WorkflowRevisionPins } from "./workflow-revision-pin.js";

export type H3RunInput = {
    projectId: string;
    executionOnly?: boolean;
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
    /** Explicit batch selection requires proof of input identity before skipping. */
    requireMatchingOutput?: boolean;
    expectedPlanHash?: string;
    /** Immutable scheduler evidence, separate from editable and cache-fingerprinted params. */
    expectedWorkflowRevisions?: WorkflowRevisionPins;
    params?: Record<string, unknown>;
    runPlan?: H3RunPlan;
};

export type H3Ref = Record<string, unknown> & { url?: string; storageKey?: string; name?: string; label?: string; type?: string; mediaType?: string; role?: string; order?: number };
export type H3Segment = Record<string, unknown> & { id?: string; prompt?: string; result?: string; resultStorageKey?: string; refItems?: H3Ref[]; refs?: Record<string, H3Ref | H3Ref[]>; referenceBindings?: Record<string, unknown>[]; continuationGroupId?: string; motionContextEnabled?: boolean; storyboardCompositeEnabled?: boolean; tailFrameAnchor?: { storageKey?: string; sourceSegmentId?: string; sourceStorageKey?: string; captureMethod?: string; capturedAt?: number; visualEvidence?: "black" | "visible" } };
/** 最后兜底：全局配置与段/节点都没有默认视频模型时才用，正常路径由全局 config.videoModel 决定。 */
export const H3_DEFAULT_SELECTED_VIDEO_MODEL = "engine-local::H3展开流tela";

export type H3Plan = {
    /** New plans keep distinct formal/pinned scene slots; old queued plans retain legacy ordinals. */
    sceneIdentityVersion?: 2 | 3;
    /** New plans accept typed reference remapping before submission. */
    auxiliaryReferenceVersion?: 1;
    audioCacheVersion?: 1;
    /** Exact indexed content of the effective archived reference slots. */
    referenceArchiveVersion?: 1;
    referenceArchiveHash?: string;
    /** Only these scene keys had an indexed digest during preview. Absent on old queued plans. */
    sceneDigestKeys?: string[];
    /** Effective ordered audio inputs at acceptance. Older receipts have no evidence to compare. */
    audioSelectionHash?: string;
    nodeId: string; segmentId: string; segmentIndex: number; canvasInputHash?: string; ordinaryH3ControlHash?: string;
    numbering?: import("@basketikun/canvas-agent/drama/production-contract").ProductionNumbering["clips"][number] | null;
    shotSnapshot?: import("../drama/history-clip-inputs.js").ArchivedClipShots;
    continuation?: { group: string; index: number };
};
export type H3ResumeSeed = { nodeId: string; sourceNodeId: string; group: string; previousIndex: number; sourceParentTaskId: string; sourceChildTaskId: string; sourceSegmentId: string; sourceStorageKey: string; contextParams: Record<string, unknown> };
export type { CanvasGenerationBatchOutcome as H3DispatchOutcome } from "@basketikun/canvas-agent/generation-contract";
import type { CanvasGenerationBatchOutcome as H3DispatchOutcome } from "@basketikun/canvas-agent/generation-contract";
export type H3RunPlan = { dispatchOutcomes?: H3DispatchOutcome[]; referenceDigests?: Record<string, string>; version: 1; plans: H3Plan[]; project: { nodes: Array<Record<string, unknown>>; referenceCatalog: Array<Record<string, unknown>>; h3BoundaryIndex?: import("./h3-boundary-source.js").H3BoundaryIndex }; defaults: Record<string, unknown>; requirements?: H3ProductionRequirements | null; resumeSeed?: H3ResumeSeed };
export type PendingH3 = { nodeId: string; segmentId: string; firstPassFingerprint: string; outputFingerprint?: string; firstPassResult: string; firstPassStorageKey?: string; firstPassChildTaskId: string; previousOutput: { result?: string; resultStorageKey?: string; cacheFingerprint?: string } };
export type H3Confirmation = { cursor: number; pending: PendingH3[]; inFlight?: { nodeId: string; segmentId: string; action: "confirm"; attempt: number; childTaskId: string; postpassParams: Record<string, unknown> }; revision: number; prepared?: PendingH3["previousOutput"] };
const H3_DEFAULTS_KEY = "plugin:minimax-h3:defaults:v1";
export const H3_OUTGOING_CONTEXT_KEYS = ["contextLength", "audioContextLength", "continuationSeamNoiseEnabled", "continuationSeamNoiseMode", "continuationSeamNoise", "continuationSeamNoiseSeed", "continuationSeamNoiseRamp", "continuationAudioRefineEnabled", "continuationAudioDenoise", "continuationAudioSteps", "continuationAudioSampler", "continuationAudioScheduler"] as const;

/**
 * H3 运行默认值：把全局默认视频模型放进 defaults 这一最低优先级层。
 * resolveH3Runtime 的层级为 request > clip > node > nodeParams > defaults > builtIn，
 * 段/节点/请求显式选过模型时不受影响；「跟随默认」才落到全局配置上。
 */
export function h3Defaults(settings: Pick<Stores["settings"], "get">, fromPlan?: Record<string, unknown>): Record<string, unknown> {
    // An empty saved defaults object means the built-in fallback, not today's system model.
    if (fromPlan !== undefined) return fromPlan;
    const base = recordOf(settings.get(H3_DEFAULTS_KEY));
    if (String(base.selectedVideoModel || "").trim()) return base;
    const configured = recordOf(settings.get("ai.config")).videoModel;
    const globalModel = typeof configured === "string" ? configured.trim() : "";
    if (!globalModel) return base;
    return { ...base, selectedVideoModel: globalModel, selectedVideoModelEnabled: true };
}

export function h3RunIntentFingerprint(input: H3RunInput): string {
    const { runPlan: _frozen, ...intent } = normalizeInput(input);
    return stableH3Fingerprint(intent);
}

export function normalizeInput(input: H3RunInput): H3RunInput {
    const projectId = String(input.projectId || "");
    if (!projectId) throw new Error("projectId 必填");
    if (!input.nodeId && !input.nodeIds?.length) throw new Error("nodeId 或 nodeIds 必填");
    let rawParams = recordOf(input.params);
    // The public params record is intentionally flexible. These reserved
    // transport controls must not become workflow fields or cache parameters.
    const reserved = ["expectedWorkflowRevisions", "workflowRevisionPin", "expectedWorkflowRevision"];
    if (reserved.some(key => Object.hasOwn(rawParams, key))) {
        rawParams = Object.fromEntries(Object.entries(rawParams).filter(([key]) => !reserved.includes(key)));
    }
    const forceRegenerate = input.forceRegenerate === true || Boolean(input.expectedWorkflowRevisions);
    // Normalize after merging each Clip's settings. Resolving defaults here
    // would give the whole batch one seed and override unrelated fixed seeds.
    return { projectId, ...(input.executionOnly === true ? {executionOnly: true} : {}), nodeId: input.nodeId ? String(input.nodeId) : undefined, nodeIds: input.nodeIds?.map(String), segmentId: input.segmentId ? String(input.segmentId) : undefined, segmentIds: input.segmentIds?.map(String).filter(Boolean),
        endSegmentId: input.endSegmentId, segmentIndex: input.segmentIndex, runFromCurrent: input.runFromCurrent === true, skipCompleted: !forceRegenerate && input.skipCompleted === true, forceRegenerate,
        ...(input.expectedWorkflowRevisions ? { expectedWorkflowRevisions: input.expectedWorkflowRevisions } : {}),
        ...(input.requireMatchingOutput === true ? { requireMatchingOutput: true } : {}), ...(input.expectedPlanHash ? { expectedPlanHash: input.expectedPlanHash } : {}), ...(input.runPlan ? { runPlan: input.runPlan } : {}), params: rawParams };
}

export function recordOf(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }

export function confirmationOf(task: RuntimeTask): H3Confirmation {
    const value = recordOf(task.result?.confirmation);
    return { cursor: Number(value.cursor || 0), revision: Number(value.revision || 0), pending: Array.isArray(value.pending) ? value.pending as PendingH3[] : [], ...(value.inFlight ? { inFlight: value.inFlight as H3Confirmation["inFlight"] } : {}), ...(value.prepared ? { prepared: value.prepared as H3Confirmation["prepared"] } : {}) };
}

export function normalizeTaskMode(value: unknown) {
    const mode = String(value || "").toLowerCase();
    if (["t2v", "i2v", "fl2v", "ref2va"].includes(mode)) return mode;
    // Legacy canvas values all mean the native H3 reference-to-video/audio path.
    return "ref2va";
}

export function extractParams(segment: H3Segment, override: Record<string, unknown>, metadata: Record<string, unknown>, defaults: Record<string, unknown>, selectedModelOnly = true): Record<string, unknown> {
    return effectiveH3Runtime(segment, override, metadata, defaults, selectedModelOnly).params;
}

/**
 * 自选视频模型执行的是它自己的工作流，H3 原生的潜空间续写与分阶段二采在上面不会执行。
 * 这里只关闭本次运行的有效参数，不写回 Clip；切回原生 H3 时仍按原保存值运行。
 */
export function effectiveH3Runtime(segment: H3Segment, override: Record<string, unknown>, metadata: Record<string, unknown>, defaults: Record<string, unknown>, selectedModelOnly = false) {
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

/** Native latent continuation is an outgoing edge; custom-model Clips
 * neither publish nor consume that edge. Both the planner and queue use it. */
export function h3MotionContextEdge(source: H3Segment, next: H3Segment | undefined, override: Record<string, unknown>,
    metadata: Record<string, unknown>, defaults: Record<string, unknown>) {
    const params = extractParams(source, override, metadata, defaults);
    const conflict = params.tailFrameContinuation === true && params.motionContextEnabled === true;
    const enabled = params.motionContextEnabled === true && params.selectedVideoModelEnabled !== true
        && (!next || extractParams(next, override, metadata, defaults).selectedVideoModelEnabled !== true);
    return { enabled, conflict };
}

export function mediaStorageKey(url: string) {
    try {
        const parsed = new URL(url, "http://local");
        return parsed.pathname.startsWith("/media/") ? decodeURIComponent(parsed.pathname.slice(7)).split("/")[0] : "";
    } catch { return ""; }
}

export function withPlannedSeed(input: H3RunInput, plan: H3Plan, override: Record<string, unknown>) {
    if (!input.runPlan) return override;
    // New runs resolve seeds per Clip. Preserve those exact values through
    // shared request overrides, second-pass confirmation and recovery.
    const node = input.runPlan.project.nodes.find((item) => item.id === plan.nodeId);
    const segments = recordOf(node?.metadata).segments as H3Segment[] | undefined;
    const segment = segments?.find((item) => item.id === plan.segmentId);
    if (!segment) throw new Error("H3 运行快照缺少目标 Clip");
    return { ...override, seed: segment.seed, noiseSeed: segment.noiseSeed, noiseSeedMode: segment.noiseSeedMode };
}

/** The same per-workflow override written by the canvas output-size control. */
export function hasH3WorkflowOutputOverride(params: Record<string, unknown>) {
    const model = typeof params.selectedVideoModel === "string" ? params.selectedVideoModel : "";
    if (!model) return false;
    const workflow = modelOptionName(model);
    const values = recordOf(params.selectedVideoModelFieldValues);
    const tier = savedH3ResolutionTier(values, model);
    return typeof tier === "string" || (tier !== null
        && recordOf(values[`${model}::${workflow}`] ?? values[workflow] ?? values[model])[H3_EXPLICIT_WORKFLOW_SIZE] === true);
}

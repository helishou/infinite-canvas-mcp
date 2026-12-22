import { DRAMA_VIDEO_RESOLUTION_TIERS, H3_EXPLICIT_WORKFLOW_SIZE, dramaVideoResolutionToH3, parseVideoPixelSize,
    type DramaVideoAspectRatio, type DramaVideoResolutionTier } from "@basketikun/canvas-agent/drama/video-resolution";
import type { CanvasProject } from "../db.js";
import type { Stores } from "../stores/types.js";
import { effectiveTargetInput, inputHash } from "../drama/canvas-inputs.js";
import { CanvasEngineClient } from "./engine-client.js";
import type { CanvasGenerationService } from "./generation-service.js";
import { h3PreviousClip } from "./h3-boundary-source.js";
import { canonicalH3AspectRatio, estimateH3Dimensions, withH3ParameterEdits } from "./h3-params.js";
import { hostedReuseProof } from "./hosted-h3-reuse.js";
import { H3RunPlanner } from "./h3-run-planner.js";
import { effectiveH3Runtime, normalizeInput, recordOf, withPlannedSeed, type H3RunInput, type H3RunPlan, type H3Segment } from "./h3-run-input.js";
import { engineVideoFieldIds, selectedWorkflowFieldValues } from "./video-dispatcher.js";
import { resolveVideoEngineTarget, workflowRevisionChanged, type WorkflowRevisionPin } from "./workflow-revision-pin.js";

export type HostedH3VideoSettings = { model?: string; resolution?: DramaVideoResolutionTier; aspectRatio?: DramaVideoAspectRatio };
type Source = { nodeId: string; segmentId: string };
export type HostedPredecessor = Source & { taskId: string; storageKey: string; tailFrameStorageKey?: string };
export type HostedH3Target = { segmentId: string; model: string; width: number; height: number; size: string;
    megapixels: number; aspectRatio: string; finalWidth: number; finalHeight: number; workflowRevision: string; inputFingerprint: string };
export type FrozenHostedH3Clip = { version: 1; input: H3RunInput; plan: H3RunPlan; targetMetadata: HostedH3Target[]; predecessor?: Source; fingerprint: string };
type Context = { project: CanvasProject; defaults: Record<string, unknown>; nodeId: string; segmentIds: string[];
    forceRegenerate: boolean; predecessor?: Source; videoSettings?: HostedH3VideoSettings };

function clipsIn(project: Record<string, unknown>, nodeId: string) {
    const nodes = (Array.isArray(project.nodes) ? project.nodes : []).map(recordOf).filter(n => n.id === nodeId);
    if (nodes.length !== 1) throw new Error("HOSTED_TARGET_CHANGED: 找不到唯一 H3 节点");
    const metadata = recordOf(nodes[0].metadata);
    return { metadata, clips: (Array.isArray(metadata.segments) ? metadata.segments : []) as H3Segment[] };
}
function findClip(clips: H3Segment[], id: string) {
    const matches = clips.filter(c => c.id === id);
    if (matches.length !== 1) throw new Error("HOSTED_TARGET_CHANGED: 找不到唯一 H3 Clip");
    return matches[0];
}
function assertPredecessor(plan: H3RunPlan, source: Source) {
    const head = plan.plans[0];
    const { clips } = clipsIn(plan.project, head.nodeId);
    const edge = h3PreviousClip(plan.project, head.nodeId, head.segmentId, clips[head.segmentIndex - 1]);
    if (edge.nodeId !== source.nodeId || edge.previous?.id !== source.segmentId
        || !(edge.previous.tailFrameContinuation || edge.previous.videoContinuation))
        throw new Error("HOSTED_PREDECESSOR_RECEIPT_MISMATCH: 回执不是本段声明的前置 Clip");
}

/** Read-only planning. Canonicalize a private copy; capture exact presets/seeds/voices and workflow revision before any media POST. */
export async function freezeHostedH3Clip(stores: Stores, ctx: Context): Promise<FrozenHostedH3Clip> {
    const { nodeId, segmentIds, defaults, videoSettings: selected = {} } = ctx;
    if (!segmentIds.length || new Set(segmentIds).size !== segmentIds.length) throw new Error("HOSTED_TARGET_CHANGED: 目标范围为空或重复");
    const project = structuredClone(ctx.project);
    const { metadata, clips } = clipsIn(project, nodeId);
    const config = stores.settings.get("ai.config");
    const pins: Record<string, WorkflowRevisionPin> = Object.create(null);
    const targets = new Map<string, Omit<HostedH3Target, "inputFingerprint">>();
    const modelLookups = new Map<string, ReturnType<CanvasEngineClient["modelInfo"]>>();
    for (const segmentId of segmentIds) {
        const clip = findClip(clips, segmentId);
        const original = effectiveH3Runtime(clip, {}, metadata, defaults, true).params;
        const model = selected.model?.trim() || String(original.selectedVideoModel ?? "").trim();
        const target = resolveVideoEngineTarget(config, model);
        if (!target) throw workflowRevisionChanged("当前模型没有可固定版本的执行引擎");
        const lookupKey = JSON.stringify([target.baseUrl, target.model]);
        if (!modelLookups.has(lookupKey)) modelLookups.set(lookupKey, new CanvasEngineClient(target.baseUrl, target.token).modelInfo(target.model, { referenceCount: 0 }));
        const info = await modelLookups.get(lookupKey)!;
        if (!info.workflowRevision || info.id !== target.model) throw workflowRevisionChanged("执行引擎未确认本次模型及工作流版本");
        pins[segmentId] = { model, baseUrl: target.baseUrl, engineModel: target.model, revision: info.workflowRevision };
        const fields = selectedWorkflowFieldValues(recordOf(original.selectedVideoModelFieldValues), model, target.model);
        const widthKey = engineVideoFieldIds(info, "width")[0], heightKey = engineVideoFieldIds(info, "height")[0];
        const explicit = fields[H3_EXPLICIT_WORKFLOW_SIZE] === true && widthKey && heightKey
            ? parseVideoPixelSize(`${fields[widthKey]}x${fields[heightKey]}`) : null;
        let aspectRatio = selected.aspectRatio || canonicalH3AspectRatio(original.aspectRatio) || "";
        let megapixels = Number(original.megapixels);
        if (explicit) {
            const aligned = DRAMA_VIDEO_RESOLUTION_TIERS.map(t => dramaVideoResolutionToH3(t, explicit.width < explicit.height ? "9:16" : "16:9")).find(t => t?.size === `${explicit.width}x${explicit.height}`);
            aspectRatio = selected.aspectRatio || aligned?.aspectRatio || canonicalH3AspectRatio(`${explicit.width}:${explicit.height}`) || aspectRatio;
            if (!selected.resolution) megapixels = aligned?.megapixels || explicit.width * explicit.height / (1024 ** 2);
        }
        const tier = selected.resolution && dramaVideoResolutionToH3(selected.resolution, aspectRatio);
        if (tier) { aspectRatio = tier.aspectRatio; megapixels = tier.megapixels; }
        const dims = !selected.resolution && !selected.aspectRatio && explicit || estimateH3Dimensions({ aspectRatio, megapixels });
        if (!dims || !(megapixels > 0)) throw new Error("HOSTED_SIZE_UNKNOWN: 请为此次托管选择可验证的画幅和分辨率");
        const { width, height } = dims, size = `${width}x${height}`;
        const portrait = width < height;
        const label = tier || DRAMA_VIDEO_RESOLUTION_TIERS.map(t => dramaVideoResolutionToH3(t, portrait ? "9:16" : "16:9")).find(t => t?.size === size);
        const short = label?.shortSide;
        const long = short && 2 * Math.round(short * 16 / 9 / 2);
        targets.set(segmentId, { segmentId, model, size, width, height, megapixels, aspectRatio,
            workflowRevision: info.workflowRevision, finalWidth: (portrait ? short : long) || width, finalHeight: (portrait ? long : short) || height });
        // If no model override was requested, preserve native continuation policy.
        const patch = { ...(selected.model ? { selectedVideoModel: model, selectedVideoModelEnabled: true } : {}),
            ...(tier || selected.aspectRatio ? { aspectRatio, megapixels } : {}) };
        Object.assign(clip, withH3ParameterEdits(clip, patch));
    }
    const input = normalizeInput({ projectId: project.id, nodeId, segmentIds, forceRegenerate: true, requireMatchingOutput: true, expectedWorkflowRevisions: pins });
    const planner = new H3RunPlanner(stores, { project, defaults, hosted: true, deferredPredecessor: ctx.predecessor });
    const plan = planner.prepareFrozen(input);
    const runInput = { ...input, runPlan: plan };
    if (plan.plans.length !== targets.size || plan.plans.some(p => !targets.has(p.segmentId))) throw new Error("HOSTED_TARGET_BLOCKED: 部分 Clip 未通过本次预检");
    if (ctx.predecessor) assertPredecessor(plan, ctx.predecessor);
    const targetMetadata = plan.plans.map(p => {
        const target = targets.get(p.segmentId)!;
        p.hostedOutput = { size: target.size, megapixels: target.megapixels };
        p.canvasInputHash = inputHash(effectiveTargetInput(ctx.project, nodeId, p.segmentId, defaults));
        const cache = planner.clips.cacheState(runInput, p, withPlannedSeed(runInput, p, planner.clips.continuationOverride(runInput, p, {})), new Map());
        // Fingerprint effective input, never transient selection, prior outputs or project revision.
        const inputFingerprint = p.hostedInputFingerprint = inputHash({ version: 1, geometry: target, semantic: cache.outputFingerprint,
            control: p.canvasInputHash, audio: p.audioSelectionHash, references: p.hostedReferenceDigests, predecessor: ctx.predecessor, workflow: pins[p.segmentId] });
        if (!ctx.forceRegenerate && !ctx.predecessor && !p.continuation && cache.output)
            p.hostedReuse = hostedReuseProof(stores, project.id, p, cache.segment, cache.outputFingerprint);
        return { ...target, inputFingerprint };
    });
    const data = { version: 1 as const, input, plan, targetMetadata, ...(ctx.predecessor ? { predecessor: ctx.predecessor } : {}) };
    return { ...data, fingerprint: inputHash(data) };
}

/** Only the declared predecessor's exact successful event may satisfy the unbound tail slot. */
export async function launchFrozenHostedH3Clip(generation: CanvasGenerationService, frozen: FrozenHostedH3Clip, taskId: string,
    predecessor?: HostedPredecessor): Promise<{taskId: string}> {
    const { fingerprint, ...content } = frozen;
    if (!taskId || inputHash(content) !== fingerprint) throw new Error("HOSTED_PLAN_CHANGED: 原运行计划不匹配");
    if (Boolean(predecessor) !== Boolean(frozen.predecessor) || (predecessor &&
        (predecessor.nodeId !== frozen.predecessor!.nodeId || predecessor.segmentId !== frozen.predecessor!.segmentId)))
        throw new Error("HOSTED_PREDECESSOR_RECEIPT_MISMATCH: 缺少原计划的前置回执或归属有误");
    const plan = structuredClone(frozen.plan);
    if (predecessor) {
        assertPredecessor(plan, predecessor);
        const receipt = generation.hostedPredecessorReceipt(frozen.input.projectId, predecessor);
        const clip = findClip(clipsIn(plan.project, predecessor.nodeId).clips, predecessor.segmentId);
        // Do not accept an arbitrary tail still. Extract from the receipted video using the normal H3 capture path.
        delete clip.tailFrameAnchor;
        Object.assign(clip, { result: `/media/${encodeURIComponent(predecessor.storageKey)}`, resultStorageKey: predecessor.storageKey,
            status: "success", parentTaskId: "", runtimeTaskId: "", firstPassReady: false, inputOutdated: false,
            cacheFingerprint: receipt.fingerprint, results: [{ taskId: receipt.taskId, storageKey: predecessor.storageKey }] });
    }
    return generation.startHostedH3(taskId, { ...frozen.input, hostedPlanHash: inputHash({ fingerprint, predecessor:
        predecessor && [predecessor.taskId, predecessor.nodeId, predecessor.segmentId, predecessor.storageKey] }) }, plan);
}

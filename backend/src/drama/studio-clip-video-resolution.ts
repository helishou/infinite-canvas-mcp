import {
    DRAMA_VIDEO_RESOLUTION_TIERS, H3_EXPLICIT_WORKFLOW_SIZE, H3_WORKFLOW_RESOLUTION_TIER, dramaVideoResolutionToH3,
    savedH3ResolutionTier, type DramaVideoResolutionTier,
} from "@basketikun/canvas-agent/drama/video-resolution";
import { collaborationError } from "../canvas/collaboration.js";
import { resolveVideoEngineTarget } from "../canvas/workflow-revision-pin.js";
import { CanvasEngineClient } from "../canvas/engine-client.js";
import { canonicalH3AspectRatio, estimateH3Dimensions, withH3ParameterEdits } from "../canvas/h3-params.js";
import { effectiveH3Runtime, recordOf } from "../canvas/h3-run-input.js";
import { videoCapabilitiesOf } from "../canvas/model-video-capability.js";
import type { CanvasOperation } from "../canvas/project-ops.js";
import { selectedWorkflowFieldValues } from "../canvas/video-dispatcher.js";
import { engineDimensionFields, resolveEngineTierSize, type EngineTierSize } from "../canvas/engine-video-resolution.js";
import type { EpisodeProductionService } from "./production.js";
import { ownedClip, studioClipVideoContext } from "./studio-clip-video-models.js";

type Dimensions = { width: number; height: number };
type Option = { tier: DramaVideoResolutionTier; width: number | null; height: number | null; firstPassEstimate?: Dimensions };
type ResolutionView = {
    revision: number | null; model: string; aspectRatio: string; explicit: boolean; tier: DramaVideoResolutionTier | null;
    effective: Dimensions | null; firstPassEstimate?: Dimensions; options: Option[]; reason?: string; capability?: "verified" | "unverified" | "unsupported"; editable?: boolean;
};

function dimensions(width: unknown, height: unknown): Dimensions | null {
    const w = Number(width), h = Number(height);
    return Number.isSafeInteger(w) && Number.isSafeInteger(h) && w > 0 && h > 0 ? { width: w, height: h } : null;
}

type ResolutionDescription = { view: ResolutionView; canvasId?: string; clip?: ReturnType<typeof ownedClip>;
    params?: Record<string, unknown>; workflow?: string; fields?: ReturnType<typeof engineDimensionFields>; sizes?: Map<DramaVideoResolutionTier, EngineTierSize> };

async function describe(service: EpisodeProductionService, episodeId: string, targetId: string): Promise<ResolutionDescription> {
    const db = service.storageDatabase();
    const ctx = studioClipVideoContext(service, episodeId);
    const clip = ctx.targets.has(targetId) ? ownedClip(ctx.clips.get(targetId) ?? []) : undefined;
    const view: ResolutionView = { revision: ctx.project ? Number(ctx.project.revision || 0) : null, model: "", aspectRatio: "", explicit: false, tier: null, effective: null, options: [] };
    if (!clip || !ctx.project || !ctx.canvasId) return { view: { ...view, reason: "本段尚未绑定唯一的分集 H3 Clip" }, canvasId: ctx.canvasId ?? undefined };
    if (ctx.current.archivedAt) return { view: { ...view, reason: "分集已归档" }, canvasId: ctx.canvasId };
    const { params } = effectiveH3Runtime(clip.segment, {}, clip.metadata, db.canvasEditorDefaults(ctx.canvasId), true);
    const config = db.getSetting("ai.config");
    const episode = service.episodeInfo(episodeId);
    const drama = recordOf(db.getSetting(`drama.pipeline.options.${episode.dramaId ?? ""}`));
    view.model = String(params.selectedVideoModel ?? "");
    view.aspectRatio = canonicalH3AspectRatio(params.aspectRatio) ?? "";
    if (!clip.segment.selectedVideoModel && typeof drama.videoModel === "string"
        && drama.videoModel.trim() && drama.videoModel.trim() !== view.model) {
        return { view: { ...view, reason: "剧目和画布的默认模型不同，请先在此选择本段模型" }, canvasId: ctx.canvasId };
    }
    view.editable = true;
    const engine = params.selectedVideoModelEnabled === true ? resolveVideoEngineTarget(config, view.model) : null;
    const configured = recordOf(params.selectedVideoModelFieldValues);
    const intent = savedH3ResolutionTier(configured, view.model);
    view.explicit = typeof intent === "string";
    view.tier = intent ?? null;
    // Exactly the same model resolution path as preflight. Read-only, never starts a worker.
    const info = engine ? await new CanvasEngineClient(engine.baseUrl, engine.token, 3500).modelInfo(engine.model, { referenceCount: 0 }).catch(() => null) : null;
    const common = { view, clip, canvasId: ctx.canvasId, workflow: engine?.model, params };
    const registered = videoCapabilitiesOf(config, view.model).videoResolutions;
    const sizes = new Map<DramaVideoResolutionTier, EngineTierSize>();
    if (!info) {
        view.capability = "unverified";
        view.reason = intent ? "档位已保存，生成前核对实际尺寸" : "引擎尺寸能力待核对，可先保存档位";
        view.options = DRAMA_VIDEO_RESOLUTION_TIERS.map(tier => ({ tier, width: null, height: null }));
        return { ...common, sizes };
    }
    const fields = engineDimensionFields(info);
    const values = selectedWorkflowFieldValues(configured, view.model, engine!.model);
    const saved = fields ? dimensions(values[fields.width.id] ?? values.width, values[fields.height.id] ?? values.height) : null;
    const inherited = fields ? dimensions(fields.width.default, fields.height.default) : null;
    const dramaSize = drama.videoResolution ? dramaVideoResolutionToH3(drama.videoResolution,
        drama.videoAspectRatio || ctx.current.draft.settings?.videoAspectRatio) : null;
    const dramaDims = dramaSize ? estimateH3Dimensions(dramaSize) : null;
    for (const tier of DRAMA_VIDEO_RESOLUTION_TIERS) {
        const accepted = resolveEngineTierSize(info, tier, view.aspectRatio, registered);
        if (accepted) {
            sizes.set(tier, accepted);
            view.options.push({ tier, width: accepted.width, height: accepted.height,
                ...(accepted.nativeH3 ? { firstPassEstimate: accepted.nativeH3.firstPassEstimate } : {}) });
        }
    }
    view.capability = sizes.size ? "verified" : "unsupported";
    if (typeof intent === "string") {
        const selected = sizes.get(intent);
        view.effective = selected ? { width: selected.width, height: selected.height } : null;
        if (selected?.nativeH3) view.firstPassEstimate = selected.nativeH3.firstPassEstimate;
        if (!selected) {
            view.options.push({ tier: intent, width: null, height: null });
            view.reason = "当前工作流不支持已保存档位，生成前需修正";
        }
    } else {
        view.explicit = intent !== null && values[H3_EXPLICIT_WORKFLOW_SIZE] === true && saved !== null;
        view.effective = view.explicit ? saved : dramaDims ? dimensions(dramaDims.width, dramaDims.height) : intent === null ? inherited : saved ?? inherited;
        const inheritedTier = view.options.find(opt => opt.width === view.effective?.width && opt.height === view.effective?.height);
        view.tier = inheritedTier?.tier ?? null;
        if (dramaDims && inheritedTier?.firstPassEstimate) view.firstPassEstimate = inheritedTier.firstPassEstimate;
    }
    if (!sizes.size && !view.reason) {
        view.reason = "当前模型没有可核对的分辨率档位，可先保存意图";
        view.options = DRAMA_VIDEO_RESOLUTION_TIERS.map(tier => ({ tier, width: null, height: null }));
    }
    return { ...common, fields, sizes };
}

export async function readStudioClipVideoResolution(service: EpisodeProductionService, episodeId: string, targetId: string) {
    return (await describe(service, episodeId, targetId)).view;
}

/** Save one model-scoped intent in the existing H3 field values. Cached concrete
 * fields are for canvas compatibility, never authority over a saved tier. */
function resolutionPatch(result: Awaited<ReturnType<typeof describe>>, tier: DramaVideoResolutionTier | null) {
    const { view, clip, workflow, fields, params, sizes } = result;
    if (!clip || !params || !view.editable) throw new Error(view.reason || "本段不能设置分辨率");
    const configured = recordOf(params.selectedVideoModelFieldValues);
    const marker = { ...recordOf(configured[view.model]), [H3_WORKFLOW_RESOLUTION_TIER]: tier };
    const next = { ...configured, [view.model]: marker };
    if (workflow && fields) {
        const key = `${view.model}::${workflow}`;
        const cached = { ...selectedWorkflowFieldValues(configured, view.model, workflow) };
        delete cached[H3_WORKFLOW_RESOLUTION_TIER];
        const size = tier ? sizes?.get(tier) : null;
        if (size) {
            cached[fields.width.id] = size.width;
            cached[fields.height.id] = size.height;
            cached[H3_EXPLICIT_WORKFLOW_SIZE] = true;
        } else {
            for (const id of [fields.width.id, fields.height.id, H3_EXPLICIT_WORKFLOW_SIZE]) delete cached[id];
        }
        next[key] = cached;
    }
    return withH3ParameterEdits(clip.segment, { selectedVideoModelFieldValues: next });
}

export async function saveStudioClipVideoResolution(service: EpisodeProductionService, episodeId: string, input: {
    targetId: string; model: string; expectedCanvasRevision: number; tier: DramaVideoResolutionTier | null; operationId: string;
}) {
    const result = await describe(service, episodeId, input.targetId);
    const { view, clip, canvasId } = result;
    if (view.revision !== input.expectedCanvasRevision || view.model !== input.model
        || (canvasId && service.storageDatabase().getCanvasProject(canvasId)?.revision !== input.expectedCanvasRevision)) {
        throw collaborationError("CLIP_CANVAS_REVISION_CHANGED", "H3 设置已变化，请刷新本段后再选择分辨率");
    }
    if (!clip || !canvasId || !view.editable) throw new Error(view.reason || "本段不能设置分辨率");
    const fresh = studioClipVideoContext(service, episodeId);
    service.assertSingleSourceStorageReady(fresh.current);
    const target = fresh.targets.has(input.targetId) && ownedClip(fresh.clips.get(input.targetId) ?? []);
    if (fresh.current.archivedAt || !target || target.nodeId !== clip.nodeId || target.segmentId !== clip.segmentId) {
        throw collaborationError("CLIP_CANVAS_REVISION_CHANGED", "本段的归属或状态已变化，请刷新后再选择");
    }
    if (input.tier && view.capability === "verified" && !view.options.some(item => item.tier === input.tier))
        throw new Error("当前模型不支持该分辨率，请选择可用档位");
    const patch = resolutionPatch(result, input.tier);
    service.storageDatabase().applyCanvasProjectOperations(canvasId, input.expectedCanvasRevision, [{
        type: "update_h3_segment", nodeId: clip.nodeId, segmentId: clip.segmentId, patch,
    }], { operationId: `studio-resolution:${episodeId}:${input.operationId}`, strictRevision: true,
        source: { kind: "user", clientId: "production:studio-video-resolution", label: "设置本段视频分辨率" } });
    return { mediaSubmitted: false as const, ...(input.tier && !result.sizes?.has(input.tier) ? { pending: true } : {}) };
}

/** Persist one shared batch tier to each selected Clip in a single canvas transaction. */
export async function saveStudioClipVideoResolutions(service: EpisodeProductionService, episodeId: string, input: {
    targetIds: string[]; expectedCanvasRevision: number; tier: DramaVideoResolutionTier; operationId: string;
}) {
    const targetIds = [...new Set(input.targetIds)];
    if (!targetIds.length || targetIds.length !== input.targetIds.length) throw new Error("批量分辨率目标必须非空且唯一");
    const descriptions = await Promise.all(targetIds.map(targetId => describe(service, episodeId, targetId)));
    if (descriptions.some(({ view }) => view.revision !== input.expectedCanvasRevision)) {
        throw collaborationError("CLIP_CANVAS_REVISION_CHANGED", "H3 设置已变化，请刷新所选段后重试");
    }
    const { canvasId } = descriptions[0];
    if (!canvasId || descriptions.some(item => item.canvasId !== canvasId)) throw new Error("所选段没有绑定到同一分集画布");
    const db = service.storageDatabase();
    if (db.getCanvasProject(canvasId)?.revision !== input.expectedCanvasRevision) {
        throw collaborationError("CLIP_CANVAS_REVISION_CHANGED", "H3 设置已变化，请刷新所选段后重试");
    }
    const fresh = studioClipVideoContext(service, episodeId);
    service.assertSingleSourceStorageReady(fresh.current);
    if (fresh.current.archivedAt) throw new Error("分集已归档");
    const operations: CanvasOperation[] = [];
    const applied: string[] = [], pending: string[] = [];
    for (let i = 0; i < targetIds.length; i++) {
        const targetId = targetIds[i], described = descriptions[i];
        const { clip, view } = described;
        const current = ownedClip(fresh.clips.get(targetId) ?? []);
        if (!fresh.targets.has(targetId) || !clip || !view.editable) throw new Error(view.reason || "所选段尚未绑定唯一的分集 H3 Clip，请刷新后重试");
        if (!current || current.nodeId !== clip.nodeId || current.segmentId !== clip.segmentId) {
            throw collaborationError("CLIP_CANVAS_REVISION_CHANGED", "所选段的归属或状态已变化，请刷新后重试");
        }
        if (!described.sizes?.has(input.tier)) pending.push(targetId);
        const patch = resolutionPatch(described, input.tier);
        if (savedH3ResolutionTier(clip.segment.selectedVideoModelFieldValues, view.model) === input.tier) continue;
        if (JSON.stringify(patch.selectedVideoModelFieldValues) === JSON.stringify(clip.segment.selectedVideoModelFieldValues)) continue;
        operations.push({ type: "update_h3_segment", nodeId: clip.nodeId, segmentId: clip.segmentId, patch });
        applied.push(targetId);
    }
    if (operations.length) db.applyCanvasProjectOperations(canvasId, input.expectedCanvasRevision, operations, {
        operationId: `studio-resolution-batch:${episodeId}:${input.operationId}`, strictRevision: true,
        source: { kind: "user", clientId: "production:studio-video-resolution", label: "批量设置段视频分辨率" },
    });
    return { mediaSubmitted: false as const, applied, fallback: [], ...(pending.length ? { pending } : {}) };
}

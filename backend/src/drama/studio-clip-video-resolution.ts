import {
    DRAMA_VIDEO_RESOLUTION_TIERS, H3_EXPLICIT_WORKFLOW_SIZE, dramaVideoResolutionShortSide, dramaVideoResolutionToH3,
    type DramaVideoResolutionTier,
} from "@basketikun/canvas-agent/drama/video-resolution";
import { collaborationError } from "../canvas/collaboration.js";
import { findComfyuiEngineTarget, findEngineChannel } from "../canvas/engine-channel.js";
import { CanvasEngineClient } from "../canvas/engine-client.js";
import { canonicalH3AspectRatio, estimateH3Dimensions, withH3ParameterEdits } from "../canvas/h3-params.js";
import { effectiveH3Runtime, recordOf } from "../canvas/h3-run-input.js";
import { videoCapabilitiesOf } from "../canvas/model-video-capability.js";
import type { CanvasOperation } from "../canvas/project-ops.js";
import { engineVideoFieldIds, selectedWorkflowFieldValues } from "../canvas/video-dispatcher.js";
import type { WorkflowField } from "../db.js";
import type { EpisodeProductionService } from "./production.js";
import { ownedClip, studioClipVideoContext } from "./studio-clip-video-models.js";

type Dimensions = { width: number; height: number };
type Option = Dimensions & { tier: DramaVideoResolutionTier };
type ResolutionView = {
    revision: number | null; model: string; aspectRatio: string; explicit: boolean; tier: DramaVideoResolutionTier | null;
    effective: Dimensions | null; options: Option[]; reason?: string;
};

function fit(value: number, field: WorkflowField) {
    const origin = field.min ?? 0;
    const step = field.step ?? 1;
    const rounded = step > 1 ? origin + Math.round((value - origin) / step) * step : value;
    return Number.isSafeInteger(rounded) && rounded >= Math.max(1, origin) && rounded <= (field.max ?? Infinity)
        && Math.abs(rounded - value) <= 16 ? rounded : 0;
}
function dimensions(width: unknown, height: unknown): Dimensions | null {
    const w = Number(width), h = Number(height);
    return Number.isSafeInteger(w) && Number.isSafeInteger(h) && w > 0 && h > 0 ? { width: w, height: h } : null;
}

async function describe(service: EpisodeProductionService, episodeId: string, targetId: string) {
    const db = service.storageDatabase();
    const ctx = studioClipVideoContext(service, episodeId);
    const clip = ctx.targets.has(targetId) ? ownedClip(ctx.clips.get(targetId) ?? []) : undefined;
    const view: ResolutionView = { revision: ctx.project ? Number(ctx.project.revision || 0) : null, model: "", aspectRatio: "", explicit: false, tier: null, effective: null, options: [] };
    if (!clip || !ctx.project || !ctx.canvasId) return { view: { ...view, reason: "本段尚未绑定唯一的分集 H3 Clip" }, canvasId: ctx.canvasId ?? undefined };
    const { params } = effectiveH3Runtime(clip.segment, {}, clip.metadata, db.canvasEditorDefaults(ctx.canvasId), true);
    const config = db.getSetting("ai.config");
    const episode = service.episodeInfo(episodeId);
    const drama = recordOf(db.getSetting(`drama.pipeline.options.${episode.dramaId ?? ""}`));
    view.model = String(params.selectedVideoModel ?? "");
    view.aspectRatio = canonicalH3AspectRatio(params.aspectRatio) ?? "";
    // Studio's queued single-segment path fills a missing saved model from the
    // drama. If Canvas would choose another workflow, never write the wrong one.
    if (!clip.segment.selectedVideoModel && typeof drama.videoModel === "string"
        && drama.videoModel.trim() && drama.videoModel.trim() !== view.model) {
        return { view: { ...view, reason: "剧目和画布的默认模型不同，请先在此选择本段模型" }, canvasId: ctx.canvasId };
    }
    const engine = params.selectedVideoModelEnabled === true
        ? findEngineChannel(config, view.model) ?? findComfyuiEngineTarget(config, view.model)
        : null;
    if (!engine) return { view: { ...view, reason: "当前模型未声明可验证的输出尺寸，请在 H3 中检查模型设置" }, canvasId: ctx.canvasId };
    const info = await new CanvasEngineClient(engine.baseUrl, engine.token, 3500).modelInfo(engine.model).catch(() => null);
    if (!info) return { view: { ...view, reason: "未能读取当前模型的尺寸能力，请检查执行引擎连接" }, canvasId: ctx.canvasId };
    const [widthId] = engineVideoFieldIds(info, "width"), [heightId] = engineVideoFieldIds(info, "height");
    const width = info.fields.find(field => field.id === widthId && (field.type === "number" || field.type === "slider"));
    const height = info.fields.find(field => field.id === heightId && (field.type === "number" || field.type === "slider"));
    if (!width || !height || width.id === height.id) return { view: { ...view, reason: "当前模型未声明可验证的宽高字段" }, canvasId: ctx.canvasId };
    const values = selectedWorkflowFieldValues(recordOf(params.selectedVideoModelFieldValues), view.model, engine.model);
    const saved = dimensions(values[width.id] ?? values.width, values[height.id] ?? values.height);
    const inherited = dimensions(width.default, height.default);
    const dramaSize = drama.videoResolution ? dramaVideoResolutionToH3(drama.videoResolution,
        drama.videoAspectRatio || ctx.current.draft.settings?.videoAspectRatio) : null;
    const dramaDims = dramaSize ? estimateH3Dimensions(dramaSize) : null;
    view.explicit = values[H3_EXPLICIT_WORKFLOW_SIZE] === true && saved !== null;
    view.effective = view.explicit ? saved : dramaDims ? dimensions(dramaDims.width, dramaDims.height) : saved ?? inherited;
    const registered = videoCapabilitiesOf(config, view.model).videoResolutions;
    const [rw, rh] = view.aspectRatio.split(":").map(Number);
    for (const tier of DRAMA_VIDEO_RESOLUTION_TIERS) {
        const edge = dramaVideoResolutionShortSide(tier)!;
        if (registered && !registered.some(item => dramaVideoResolutionShortSide(item) === edge)) continue;
        if (!rw || !rh) continue;
        const wanted = estimateH3Dimensions({ aspectRatio: view.aspectRatio, megapixels: edge * edge * Math.max(rw, rh) / Math.min(rw, rh) / (1024 ** 2) });
        if (!wanted) continue;
        const accepted = dimensions(fit(wanted.width, width), fit(wanted.height, height));
        if (accepted) view.options.push({ tier, ...accepted });
    }
    view.tier = view.options.find(opt => opt.width === view.effective?.width && opt.height === view.effective?.height)?.tier ?? null;
    if (ctx.current.archivedAt) return { view: { ...view, options: [], reason: "分集已归档" } };
    if (!view.options.length) view.reason = "当前模型没有支持的分辨率档位";
    return { view, clip, canvasId: ctx.canvasId, width, height, workflow: engine.model, params };
}

export async function readStudioClipVideoResolution(service: EpisodeProductionService, episodeId: string, targetId: string) {
    return (await describe(service, episodeId, targetId)).view;
}

/** Write the same workflow fields as the H3 panel. Do not set a second Studio preference. */
export async function saveStudioClipVideoResolution(service: EpisodeProductionService, episodeId: string, input: {
    targetId: string; model: string; expectedCanvasRevision: number; tier: DramaVideoResolutionTier | null; operationId: string;
}) {
    const result = await describe(service, episodeId, input.targetId);
    const { view, clip, canvasId, width, height, workflow, params } = result;
    if (view.revision !== input.expectedCanvasRevision || view.model !== input.model
        || (canvasId && service.storageDatabase().getCanvasProject(canvasId)?.revision !== input.expectedCanvasRevision)) {
        throw collaborationError("CLIP_CANVAS_REVISION_CHANGED", "H3 设置已变化，请刷新本段后再选择分辨率");
    }
    if (!clip || !canvasId || !width || !height || !workflow || !params) throw new Error(view.reason || "本段不能设置分辨率");
    const option = input.tier ? view.options.find(item => item.tier === input.tier) : null;
    if (input.tier && !option) throw new Error("当前模型不支持该分辨率，请选择可用档位");
    const fresh = studioClipVideoContext(service, episodeId);
    service.assertSingleSourceStorageReady(fresh.current);
    const target = fresh.targets.has(input.targetId) && ownedClip(fresh.clips.get(input.targetId) ?? []);
    if (fresh.current.archivedAt || !target || target.nodeId !== clip.nodeId || target.segmentId !== clip.segmentId) {
        throw collaborationError("CLIP_CANVAS_REVISION_CHANGED", "本段的归属或状态已变化，请刷新后再选择");
    }
    const configured = recordOf(params.selectedVideoModelFieldValues);
    const key = `${view.model}::${workflow}`;
    const fields = { ...selectedWorkflowFieldValues(configured, view.model, workflow) };
    if (option) {
        fields[width.id] = option.width;
        fields[height.id] = option.height;
        fields[H3_EXPLICIT_WORKFLOW_SIZE] = true;
    } else {
        for (const key of [width.id, height.id, H3_EXPLICIT_WORKFLOW_SIZE]) delete fields[key];
    }
    service.storageDatabase().applyCanvasProjectOperations(canvasId, input.expectedCanvasRevision, [{
        type: "update_h3_segment", nodeId: clip.nodeId, segmentId: clip.segmentId,
        patch: withH3ParameterEdits(clip.segment, { selectedVideoModelFieldValues: { ...configured, [key]: fields } }),
    }], { operationId: `studio-resolution:${episodeId}:${input.operationId}`, strictRevision: true,
        source: { kind: "user", clientId: "production:studio-video-resolution", label: "设置本段视频分辨率" } });
    return { mediaSubmitted: false as const };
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
    const first = descriptions[0];
    const { canvasId } = first;
    if (!canvasId || descriptions.some(item => item.canvasId !== canvasId)) throw new Error("所选段没有绑定到同一分集画布");
    const db = service.storageDatabase();
    if (db.getCanvasProject(canvasId)?.revision !== input.expectedCanvasRevision) {
        throw collaborationError("CLIP_CANVAS_REVISION_CHANGED", "H3 设置已变化，请刷新所选段后重试");
    }
    const fresh = studioClipVideoContext(service, episodeId);
    service.assertSingleSourceStorageReady(fresh.current);
    if (fresh.current.archivedAt) throw new Error("分集已归档");
    const operations: CanvasOperation[] = [];
    const applied: string[] = [];
    const fallback: string[] = [];
    for (let i = 0; i < targetIds.length; i++) {
        const targetId = targetIds[i];
        const described = descriptions[i];
        const { view, clip, width, height, workflow, params } = described;
        const current = ownedClip(fresh.clips.get(targetId) ?? []);
        if (!fresh.targets.has(targetId) || !clip) throw new Error(described.view.reason || "所选段尚未绑定唯一的分集 H3 Clip，请刷新后重试");
        if (!current || current.nodeId !== clip.nodeId || current.segmentId !== clip.segmentId
            || !width || !height || !workflow || !params) throw collaborationError("CLIP_CANVAS_REVISION_CHANGED", "所选段的归属或状态已变化，请刷新后重试");
        const option = view.options.find(item => item.tier === input.tier);
        if (!option) { fallback.push(targetId); continue; }
        const configured = recordOf(params.selectedVideoModelFieldValues);
        const key = `${view.model}::${workflow}`;
        const fields = { ...selectedWorkflowFieldValues(configured, view.model, workflow) };
        if (fields[width.id] === option.width && fields[height.id] === option.height && fields[H3_EXPLICIT_WORKFLOW_SIZE] === true) continue;
        fields[width.id] = option.width;
        fields[height.id] = option.height;
        fields[H3_EXPLICIT_WORKFLOW_SIZE] = true;
        operations.push({ type: "update_h3_segment", nodeId: clip.nodeId, segmentId: clip.segmentId,
            patch: withH3ParameterEdits(clip.segment, { selectedVideoModelFieldValues: { ...configured, [key]: fields } }) });
        applied.push(targetId);
    }
    if (operations.length) db.applyCanvasProjectOperations(canvasId, input.expectedCanvasRevision, operations, {
        operationId: `studio-resolution-batch:${episodeId}:${input.operationId}`, strictRevision: true,
        source: { kind: "user", clientId: "production:studio-video-resolution", label: "批量设置段视频分辨率" },
    });
    return { mediaSubmitted: false as const, applied, fallback };
}

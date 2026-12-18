import { storyboardTargetKey } from "./storyboard-track.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { assertStoryboardPanelsAvailable } from "../canvas/storyboard-composite.js";
import { projectH3Submission, resolveClipContinuation } from "../canvas/h3-child-submission.js";
import { extractParams, recordOf, type H3Segment } from "../canvas/h3-run-input.js";
import { limitH3Images } from "../canvas/h3-video-request.js";
import { createStores } from "../stores/index.js";
import type { EpisodeProductionService } from "./production.js";
import { segmentExecutionTargets } from "./segment-execution.js";

/** Resolve one editor draft against the same owned, derived Clip that a new H3 run would read.
 * Only the prompt is overlaid; the client cannot supply bindings, a catalog, or digests. */
export function previewStudioSubmission(service: EpisodeProductionService, episodeId: string, input: {
    canvasId: string; targetId: string; nodeId: string; segmentId: string; expectedCanvasRevision: number; prompt: string;
}) {
    const { canvasId, targetId, nodeId, segmentId } = input;
    const source = service.getForRead(episodeId).draft.director?.source;
    if (service.episodeInfo(episodeId).canvasId !== canvasId || !Array.isArray(source?.segments) || !source.segments.some(row => row?.id === targetId)) {
        throw new Error("找不到本集对应的剧情段");
    }
    const stores = createStores(service.storageDatabase());
    const planner = new H3RunPlanner(stores);
    const { project, stale, missingTiming } = planner.projectWithDerivedStoryboard(canvasId);
    if (!project || Number(project.revision || 0) !== input.expectedCanvasRevision || stale.includes(storyboardTargetKey(nodeId, segmentId))) {
        throw new Error("画布或分镜已变化，请刷新后核对参考图编号");
    }
    if (missingTiming.includes(storyboardTargetKey(nodeId, segmentId))) throw new Error("当前 Clip 的镜头时长无法解析，请核对镜头分组与帧率");
    const target = segmentExecutionTargets(project.nodes, service.ownerIdentity(episodeId), { targetIds: new Set([targetId]) }).get(targetId);
    if (target?.nodeId !== nodeId || target.segmentId !== segmentId) throw new Error("本集 Clip 绑定已变化，请刷新后重试");
    const node = (project.nodes as Record<string, unknown>[]).find(item => item.id === nodeId);
    const metadata = recordOf(node?.metadata);
    const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
    const index = segments.indexOf(target.clip);
    if (index < 0) throw new Error("找不到当前 Clip，请刷新后重试");
    const segment = { ...target.clip, prompt: input.prompt };
    const defaults = planner.clips.defaults();
    const params = extractParams(segment, {}, metadata, defaults);
    const { composite, selected, promptFor, editableReferences } = projectH3Submission({
        project, segment, defaults, sceneDigest: key => stores.media.meta(key)?.sha256 || undefined,
    }, params, stores.settings.get("ai.config"));

    if (composite) assertStoryboardPanelsAvailable(composite, editableReferences, stores.media);
    const previous = segments[index - 1];
    const { useTailFrame, useVideoContinuation, needsPreviousVideo } = resolveClipContinuation(segment, previous, false, params);
    if ((useTailFrame || useVideoContinuation) && !previous?.result) {
        throw new Error("上一段没有可用成品视频，请先完成上一段再复制提交全文");
    }
    // Dynamic images have no final storage key until the child prepares them. Never advertise a
    // storyboard panel as the composed sheet, or extract a frame while copying text.
    const refs = limitH3Images(selected.imageRefs, Number(params.referenceLimit || 0), needsPreviousVideo ? String(previous.result) : "");
    const images = refs.map((ref, i) => {
        const sheet = composite && ref.id === composite.representativeBindingId;
        const label = String(ref.label || ref.subjectId || ref.groupId || "").replace(/<Picture\s+\d+>/gi, "").trim();
        return { ordinal: i + 1, label: sheet ? "合成分镜图" : label, storageKey: sheet ? "" : String(ref.storageKey || "") };
    });
    if (useTailFrame) {
        const anchor = recordOf(previous.tailFrameAnchor);
        const current = anchor.sourceStorageKey && anchor.sourceStorageKey === previous.resultStorageKey;
        images.push({ ordinal: images.length + 1, label: `Clip ${index} 尾帧参考`, storageKey: current ? String(anchor.storageKey || "") : "" });
    }
    return { images, compiledPrompt: promptFor(index, useTailFrame ? images.length : undefined) };
}

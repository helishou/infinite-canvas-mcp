import i18n from "@/i18n";
import { Modal } from "antd";
import { retryStoryboardRevisionOnce } from "../storyboard-edit-conflict";
import { shotStoryboardSelectionKey, shotStoryboardState } from "../production-shot-storyboard";
import { sourceReferenceListEdit } from "./production-reference-policy";
import { canvasEntityNodeImage, canvasNodeImage, isEntityAssetNode } from "./canvas-image-renderability";
import type { CanvasNodeData } from "@/types/canvas";
import type { CanvasProductionEditing, CanvasProductionStoryboardEditor, CanvasStoryboardTracks } from "@/types/canvas-plugin";
import { clipReferenceEditFingerprint, clipReferencePolicyBaseline, clipStoryboardEditState, removesLegacyClipAnchor } from "@basketikun/canvas-agent/reference-contract";
import { isSubjectPromptAssembly, productionSceneEntries, shotStoryboardKeyframe, type DirectorProduction, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { nanoid } from "nanoid";
import { BackendApiError, editEpisodeProduction, fetchBackendProject, fetchCanvasStoryboardTracks, fetchEpisodeProduction, fetchProductionCanvasContext, prepareProductionTargets, type ProductionTarget } from "@/services/backend-api";

type Input = Parameters<CanvasProductionEditing["reverseSyncPrompt"]>[0];
type ContinuationBoundaryInput = Parameters<CanvasProductionEditing["setContinuationBoundary"]>[0];
type ContinuationBoundariesInput = Parameters<CanvasProductionEditing["setContinuationBoundaries"]>[0];

const rows = (value: unknown): Array<Record<string, any>> => Array.isArray(value) ? value : [];
const canonicalReferenceMedia = (ref?: Record<string, unknown>) => JSON.stringify([
    ref?.storageKey || ref?.url || "", ref?.sourceNodeId || "", ref?.assetId || "",
]);

/** A regenerated binding ID, label or URL does not change the selected image.
 * Keep the slot's source node and archived media identity; a missing slot is
 * different from an intentionally empty slot. */
const storyboardImageMedia = (reference?: Record<string, unknown>) => JSON.stringify([
    reference?.storageKey || reference?.url || "", reference?.sourceNodeId || "", reference?.enabled !== false,
]);
function storyboardSlotMedia(segment: Record<string, unknown>, shotId: string) {
    const slot = rows(segment.storyboardShots).find(row => String(row.id) === shotId);
    if (!slot) return undefined;
    if (!slot.referenceBindingId) return "empty";
    const reference = rows(segment.referenceBindings).find(row => row.id === slot.referenceBindingId);
    if (!reference) return `missing:${slot.referenceBindingId}`;
    return storyboardImageMedia(reference);
}

function storyboardKeyframeForSlot(frame: Record<string, any>, slotId: string) {
    return String(frame.id || "").startsWith(`KF:${slotId}:`);
}

function removeKeyframeSubjectReferences(shot: Record<string, any>, removedFrames: Array<Record<string, any>>, source: Record<string, any>) {
    const removedSubjects = new Set(removedFrames.flatMap(frame => Array.isArray(frame.subjectIds) ? frame.subjectIds.map(String) : []));
    const removedPictureBindings = new Map<string, Set<string>>();
    for (const frame of removedFrames) for (const [subjectId, bindings] of Object.entries(frame.subjectPictureBindingIds || {})) {
        const selected = removedPictureBindings.get(subjectId) || new Set<string>();
        for (const bindingId of Array.isArray(bindings) ? bindings : []) selected.add(String(bindingId));
        removedPictureBindings.set(subjectId, selected);
    }
    if (!removedSubjects.size && !removedPictureBindings.size) return;
    const stillKeyframed = new Set(rows(shot.keyframes).flatMap(frame => Array.isArray(frame.subjectIds) ? frame.subjectIds.map(String) : []));
    const remainingPictureBindings = new Map<string, Set<string>>();
    for (const frame of rows(shot.keyframes)) for (const [subjectId, bindings] of Object.entries(frame.subjectPictureBindingIds || {})) {
        const selected = remainingPictureBindings.get(subjectId) || new Set<string>();
        for (const bindingId of Array.isArray(bindings) ? bindings : []) selected.add(String(bindingId));
        remainingPictureBindings.set(subjectId, selected);
    }
    const attended = new Set(rows(shot.camera?.attention_subject_ids).map(value => String(value)));
    const utteranceIds = new Set(rows(shot.utterance_refs).map(ref => String(ref.utteranceId)));
    const speaking = new Set(rows(source.utterances).filter(line => utteranceIds.has(String(line.id))).map(line => String(line.speakerSubjectId || "")));
    shot.subject_usages = rows(shot.subject_usages).flatMap(usage => {
        const subjectId = String(usage.subjectId || "");
        const removed = removedPictureBindings.get(subjectId);
        const retained = remainingPictureBindings.get(subjectId) || new Set<string>();
        const pictureBindingIds = (Array.isArray(usage.pictureBindingIds) ? usage.pictureBindingIds : []).map(String)
            .filter(bindingId => !removed?.has(bindingId) || retained.has(bindingId));
        if (removedSubjects.has(subjectId) && !stillKeyframed.has(subjectId) && !attended.has(subjectId) && !speaking.has(subjectId)) return [];
        return [{ ...usage, pictureBindingIds }];
    });
}

export function sourceSegmentForCanvasClip(nodes: Array<{ id: string; metadata?: Record<string, any> }>, source: Record<string, any>, nodeId: string, segmentId: string) {
    const matches = nodes.flatMap(node => (Array.isArray(node.metadata?.segments) ? node.metadata!.segments : [])
        .filter((segment: Record<string, any>) => String(segment.id || "") === segmentId && String(segment.productionClipProjection?.targetId || "")
            && Array.isArray(source.segments) && source.segments.some((item: Record<string, any>) => String(item.id || "") === String(segment.productionClipProjection.targetId)))
        .map((segment: Record<string, any>) => ({ nodeId: node.id, segmentId: String(segment.id), targetId: String(segment.productionClipProjection.targetId) })));
    if (matches.length !== 1 || matches[0].nodeId !== nodeId) throw new Error("PROMPT_REVERSE_SYNC_TARGET_MISMATCH");
    return matches[0].targetId;
}

export function buildDirectorClipStoryboardOperation(director: DirectorProduction, groupId: string, input: Omit<CanvasProductionStoryboardEditor, "baselineSegment">, previousSegment?: Record<string, unknown>, projectId?: string): Extract<ProductionOperation, { type: "replace_director_clip_storyboard" }> {
    const source = director.source as Record<string, any>;
    const planned = (Array.isArray(source.segments) ? source.segments : []).find((segment: Record<string, any>) => segment.id === groupId);
    if (!planned) throw new Error("CLIP_NOT_FOUND: 制作台 Clip 不存在");
    const group = planned;
    const oldShots = (group.shot_ids || []).map((id: string) => (source.shots as Record<string, any>[]).find(shot => shot.id === id)).filter(Boolean) as Record<string, any>[];
    if (!oldShots.length || oldShots.length !== group.shot_ids.length) throw new Error("CLIP_SHOTS_MISSING: 制作台镜头映射不完整");
    const h3Segment = input.segment as Record<string, any>;
    const projection = h3Segment.productionClipProjection as Record<string, unknown> | undefined;
    if (h3Segment.id !== input.segmentId || projection?.targetId !== groupId) throw new Error("CLIP_PROJECTION_MISMATCH: H3 Clip 与制作台绑定不一致");
    const storyboard = Array.isArray(h3Segment.storyboardShots) ? h3Segment.storyboardShots as Array<Record<string, any>> : [];
    const previousRefs = rows(previousSegment?.referenceBindings);
    if (!storyboard.length) throw new Error("SHOT_LAST_IN_CLIP: Clip 至少保留一个镜头；删除整个 Clip 才能移除最后一镜");
    const originalById = new Map(oldShots.map(shot => [String(shot.id), shot]));
    const v2 = (source.prompt_assembly as Record<string, unknown> | undefined)?.version === 2;
    const preserveShotDurations = input.preserveShotDurations === true;
    if (preserveShotDurations && storyboard.length !== oldShots.length) {
        throw new Error("STORYBOARD_TIMING_PRESERVATION_MISMATCH: 分镜格数量与当前制作 Shot 数量不一致");
    }
    const fpsNum = Number(source.fps_num || 24), fpsDen = Number(source.fps_den || 1), fps = fpsNum / fpsDen;
    const startFrame = v2 ? 0 : Number(planned.start_frame), endFrame = v2 ? 0 : Number(planned.end_frame);
    const totalFrames = v2 ? oldShots.reduce((sum, shot) => sum + Number(shot.duration_frames || 0), 0) : endFrame - startFrame;
    if (!Number.isFinite(fps) || fps <= 0 || totalFrames <= 0 || !v2 && (!Number.isInteger(startFrame) || !Number.isInteger(endFrame))) throw new Error("CLIP_FRAME_WINDOW: Clip 缺少可验证的帧范围或帧率");
    const durations = storyboard.map((slot, index) => {
        if (preserveShotDurations) {
            const existing = oldShots[index];
            return v2
                ? Number(existing.duration_frames || 0) / fps
                : (Number(existing.end_frame) - Number(existing.start_frame)) / fps;
        }
        return Number(slot.duration);
    });
    if (!preserveShotDurations && durations.some(duration => !Number.isFinite(duration) || duration <= 0)) throw new Error("STORYBOARD_DURATION_INVALID: 每格都必须有正时长");
    const frameCounts = durations.map(duration => Math.round(duration * fps));
    if (!preserveShotDurations) {
        const frameDelta = totalFrames - frameCounts.reduce((sum, value) => sum + value, 0);
        if (Math.abs(frameDelta) > storyboard.length) throw new Error("STORYBOARD_DURATION_TOTAL_MISMATCH: 分镜总时长必须覆盖当前 Clip");
        frameCounts[frameCounts.length - 1] += frameDelta;
        if (frameCounts.some(value => value <= 0)) throw new Error("STORYBOARD_DURATION_INVALID: 分镜时长小于一帧");
    }
    const refs = Array.isArray(h3Segment.referenceBindings) ? h3Segment.referenceBindings as Array<Record<string, any>> : [];
    const shots: Record<string, any>[] = [];
    const shotInputs: Record<string, unknown> = {};
    const keyframeBindings: Array<{ shotId: string; assetId: string; bindingId: string; nodeId?: string; containerNodeId?: string; storageKey?: string; label?: string }> = [];
    const removedKeyframesByShot = new Map<string, Array<Record<string, any>>>();
    const firstOrder = Number(oldShots[0].story_order || 0);
    const mappedSceneIds = [...new Set(productionSceneEntries(source).filter(scene => oldShots.some(shot => scene.shotIds.includes(String(shot.id)))).map(scene => scene.id))];
    const explicitSceneId = String(oldShots[0].source_scene_id || "");
    if (mappedSceneIds.length > 1 || explicitSceneId && mappedSceneIds.some(id => id !== explicitSceneId)) throw new Error("CLIP_CROSS_SCENE: 无法唯一确认当前 Clip 的场次");
    const sceneId = explicitSceneId || mappedSceneIds[0];
    if (v2 && Array.isArray(source.script_scenes) && source.script_scenes.length && !sceneId) throw new Error("SCENE_ARCHIVE_OCCURRENCE_AMBIGUOUS: 无法唯一确认该 Clip 的场次");
    let cursor = startFrame;
    for (const [index, slot] of storyboard.entries()) {
        const existing = originalById.get(String(slot.id));
        if (preserveShotDurations && existing !== oldShots[index]) {
            throw new Error("STORYBOARD_TIMING_PRESERVATION_MISMATCH: 镜头身份或顺序已变化");
        }
        const shotId = preserveShotDurations ? String(existing!.id) : String(slot.id);
        let next: Record<string, any>;
        if (v2) {
            next = existing ? structuredClone(existing) : {
                id: String(slot.id), timeline_id: oldShots[0].timeline_id, story_order: firstOrder + index,
                ...(sceneId ? { source_scene_id: sceneId } : {}), subject_usages: [], keyframes: [], utterance_refs: [],
            };
            next.id = shotId;
            if (!preserveShotDurations) {
                next.timeline_id = oldShots[0].timeline_id;
                next.story_order = firstOrder + index;
                next.duration_frames = frameCounts[index];
            }
            delete next.start_frame; delete next.end_frame;
            // 重建改变了镜头时长时，按比例缩放 Subject 出现范围；否则克隆来的 localEndFrame 会超出
            // 新时长，触发「Subject 出现范围必须位于 Shot 时长内且起止递增」校验，整个 Clip 的
            // 分镜/参考回写被 400 拒绝（典型场景：画布上拆分镜头后时长减半）。
            const previousFrames = existing ? Number(existing.duration_frames || 0) : 0;
            if (previousFrames > 0 && frameCounts[index] > 0 && previousFrames !== frameCounts[index]) {
                const scale = frameCounts[index] / previousFrames;
                for (const usage of rows(next.subject_usages)) {
                    const start = usage.localStartFrame, end = usage.localEndFrame;
                    if (start === undefined && end === undefined) continue;
                    const nextStart = start === undefined ? undefined : Math.min(Math.round(Number(start) * scale), frameCounts[index] - 1);
                    let nextEnd = end === undefined ? undefined : Math.round(Number(end) * scale);
                    if (nextEnd !== undefined) {
                        nextEnd = Math.min(Math.max(nextEnd, (nextStart ?? 0) + 1), frameCounts[index]);
                        if (nextStart !== undefined && nextEnd <= nextStart) nextEnd = Math.min(frameCounts[index], nextStart + 1);
                    }
                    if (nextStart !== undefined) usage.localStartFrame = nextStart;
                    if (nextEnd !== undefined) usage.localEndFrame = nextEnd;
                }
                // 关键帧同样按比例缩放；校验要求 localFrame < duration_frames。
                for (const keyframe of rows(next.keyframes)) {
                    if (keyframe.localFrame === undefined) continue;
                    keyframe.localFrame = Math.min(Math.round(Number(keyframe.localFrame) * scale), frameCounts[index] - 1);
                }
                // 对白引用时窗同理；校验要求 start < end <= duration_frames。
                for (const ref of rows(next.utterance_refs)) {
                    if (ref.localStartFrame === undefined && ref.localEndFrame === undefined) continue;
                    const nextStart = ref.localStartFrame === undefined ? 0 : Math.min(Math.round(Number(ref.localStartFrame) * scale), frameCounts[index] - 1);
                    let nextEnd = ref.localEndFrame === undefined ? frameCounts[index] : Math.round(Number(ref.localEndFrame) * scale);
                    nextEnd = Math.min(Math.max(nextEnd, nextStart + 1), frameCounts[index]);
                    ref.localStartFrame = nextStart;
                    ref.localEndFrame = nextEnd;
                }
            }
        } else {
            const template = existing || oldShots[0];
            next = preserveShotDurations && existing
                ? structuredClone(existing)
                : { ...structuredClone(template), id: shotId, start_frame: cursor, end_frame: cursor + frameCounts[index],
                    ...(Number.isInteger(template.story_order) ? { story_order: firstOrder + index } : {}) };
        }
        const bindingId = String(slot.referenceBindingId || "");
        let keyframeAssetId: string | undefined;
        const slotFrames = oldShots.flatMap(ownerShot => rows(ownerShot.keyframes)
            .filter(frame => (String(ownerShot.id) === shotId && frame === shotStoryboardKeyframe(rows(ownerShot.keyframes)))
                || storyboardKeyframeForSlot(frame, String(slot.id)) || storyboardKeyframeForSlot(frame, shotId))
            .map(frame => ({ ownerShot, frame })));
        if (bindingId) {
            const binding = refs.find(ref => String(ref.id || ref.bindingId || "") === bindingId);
            if (!binding || binding.mediaType && binding.mediaType !== "image" || binding.role && binding.role !== "storyboard") throw new Error(`STORYBOARD_BINDING_INVALID: 分镜格 ${slot.id} 引用了无效图片`);
            const match = Object.entries(director.assets).find(([assetId, asset]) => {
                const assetPlan = (source.asset_plan as Array<Record<string, any>> || []).find(item => String(item.asset_id || item.id) === assetId);
                return asset.storageKey === binding.storageKey && (!binding.sourceNodeId || asset.nodeId === binding.sourceNodeId)
                    && ["keyframe", "storyboard", "frame"].includes(String(assetPlan?.kind || assetPlan?.asset_type || "").toLowerCase());
            });
            const priorFrame = slotFrames.find(item => String(item.ownerShot.id) === shotId)?.frame;
            const priorAssetId = String(priorFrame?.assetId || priorFrame?.id || "");
            const priorAsset = director.assets[priorAssetId];
            const currentSlot = rows(previousSegment?.storyboardShots).find(prior => String(prior.id) === shotId);
            const unchangedSelection = previousSegment && String(currentSlot?.referenceBindingId || "") === bindingId
                && priorAsset?.storageKey === binding.storageKey && String(priorAsset?.nodeId || "") === String(binding.sourceNodeId || "");
            keyframeAssetId = (v2 ? unchangedSelection ? priorAssetId : undefined : match?.[0]) || `storyboard:${encodeURIComponent(bindingId)}`;
            keyframeBindings.push({ shotId, assetId: keyframeAssetId, bindingId,
                ...(binding.sourceNodeId ? { nodeId: String(binding.sourceNodeId) } : { clearNodeId: true }),
                ...((binding.containerNodeId || input.nodeId) ? { containerNodeId: String(binding.containerNodeId || input.nodeId) } : {}),
                ...(binding.storageKey ? { storageKey: String(binding.storageKey) } : {}),
                ...(binding.label ? { label: String(binding.label) } : {}) });
            if (v2) {
                // A quick-storyboard reference may be stored directly on this H3 smart node rather than
                // on a separate image node. In that case the H3 node is the authoritative source for
                // the specific referenceBindingId/storageKey being promoted to a formal Shot keyframe.
                // Quick Storyboard references have no image-node owner. Keep the
                // archived result bound by storageKey instead of fabricating the
                // H3 container as the image's source node.
                const nodeId = String(binding.sourceNodeId || "");
                const previousFrame = slotFrames.find(item => String(item.ownerShot.id) === shotId)?.frame || slotFrames[0]?.frame || {};
                const frameId = previousFrame.id || `KF:${shotId}:storyboard`;
                // slotFrames 来自重建前的原镜头；时长已变时必须继承克隆帧上已缩放好的
                // localFrame，否则回写的关键帧停在旧时点（例如 96→72 帧后仍指 48）。
                const rescaledFrame = rows(next.keyframes).find(frame => String(frame.id || "") === String(frameId));
                const keyframe = { ...previousFrame,
                    ...(rescaledFrame && rescaledFrame.localFrame !== undefined ? { localFrame: rescaledFrame.localFrame } : {}),
                    id: String(frameId), assetId: keyframeAssetId,
                    ...(nodeId && projectId ? { sourceNode: { projectId, nodeId } } : { sourceNode: undefined }),
                    selection: nodeId ? { mode: "node_selection" } : { mode: "selected_result", resultId: String(binding.storageKey || bindingId) }, anchor: previousFrame.anchor && previousFrame.anchor !== "composition" ? previousFrame.anchor : "opening",
                    subjectIds: Array.isArray(previousFrame.subjectIds) ? previousFrame.subjectIds : [],
                    retain: Array.isArray(previousFrame.retain) ? previousFrame.retain : ["分镜图的画面构图"],
                    exclude: Array.isArray(previousFrame.exclude) ? previousFrame.exclude : [],
                    // A quick-storyboard image is already an archived production input.
                    // It remains valid without an image-node owner; compilation resolves
                    // the selected storageKey directly instead of requiring a fake node.
                    requiredForSubmission: Boolean(binding.storageKey) };
                const keptFrames = rows(next.keyframes);
                const replacedIds = new Set(slotFrames.filter(item => item.frame.anchor === "opening" && item.frame.requiredForSubmission === true).map(item => String(item.frame.id)));
                next.keyframes = keptFrames.some(frame => String(frame.id || "") === String(frameId))
                    ? keptFrames.filter(frame => !replacedIds.has(String(frame.id)) || String(frame.id) === String(frameId))
                        .map(frame => String(frame.id || "") === String(frameId) ? keyframe : frame)
                    : [...keptFrames.filter(frame => !storyboardKeyframeForSlot(frame, String(slot.id)) && !storyboardKeyframeForSlot(frame, shotId)), keyframe];
            }
        } else if (v2 && slotFrames.length && (!previousSegment || rows(previousSegment.storyboardShots)
            .some(prior => String(prior.id) === String(slot.id) && prior.referenceBindingId))) {
            for (const { ownerShot, frame } of slotFrames) {
                const removed = removedKeyframesByShot.get(String(ownerShot.id)) || [];
                removed.push(frame);
                removedKeyframesByShot.set(String(ownerShot.id), removed);
            }
        }
        if (v2 && slotFrames.length) {
            const removedFrameIds = new Set([...removedKeyframesByShot.values()].flat().map(frame => String(frame.id)));
            next.keyframes = rows(next.keyframes).filter(frame => !removedFrameIds.has(String(frame.id)));
        }
        shots.push(next);
        const previousInput = director.shotInputs[shotId];
        const previousKeyframeAssetId = previousInput?.keyframeAssetId;
        const retainedAssetIds = (previousInput?.assetIds || []).filter(assetId => assetId !== previousKeyframeAssetId);
        const boundReference = bindingId ? refs.find(ref => String(ref.id || ref.bindingId || "") === bindingId) : undefined;
        shotInputs[shotId] = keyframeAssetId
            ? { ...previousInput, keyframePolicy: boundReference?.storageKey ? "reuse" : "new", assetIds: [...new Set([...retainedAssetIds, keyframeAssetId])], keyframeAssetId }
            : { ...previousInput, keyframePolicy: "none", assetIds: retainedAssetIds };
        if (!keyframeAssetId) {
            const hiddenPriorFrame = v2 && slotFrames.length && !rows(previousSegment?.storyboardShots)
                .some(prior => String(prior.id) === String(slot.id) && prior.referenceBindingId);
            if (hiddenPriorFrame && previousInput) shotInputs[shotId] = previousInput;
            else delete (shotInputs[shotId] as Record<string, unknown>).keyframeAssetId;
        }
        cursor += frameCounts[index];
    }
    const removedKeyframeIds = new Set([...removedKeyframesByShot.values()].flat().map(frame => String(frame.id)));
    for (const shot of shots) {
        shot.keyframes = rows(shot.keyframes).filter(frame => !removedKeyframeIds.has(String(frame.id)));
        const removed = removedKeyframesByShot.get(String(shot.id));
        if (removed?.length) removeKeyframeSubjectReferences(shot, removed, source);
    }
    if (!preserveShotDurations && !v2 && cursor !== endFrame) throw new Error("STORYBOARD_COVERAGE: 分镜格未覆盖整个 Clip");
    const segment = structuredClone(planned);
    // GET production also projects live status and references. These are not edits.
    delete segment.state;
    segment.shot_ids = shots.map(shot => shot.id);
    const currentBindingIds = new Set(refs.map(ref => String(ref.id || ref.bindingId || "")));
    const previousTrackBindingIds = new Set(rows(previousSegment?.storyboardShots).map(shot => String(shot.referenceBindingId || "")).filter(Boolean));
    const currentTrackBindingIds = new Set(storyboard.map(shot => String(shot.referenceBindingId || "")).filter(Boolean));
    // Clearing a frame's image leaves its old binding in referenceBindings unless
    // this boundary removes it too. Track removals are authoritative when the
    // image is no longer used by another storyboard slot.
    const removedStoryboardBindingIds = [...new Set([
        ...previousRefs.filter(ref => ref.mediaType === "image" && String(ref.role || "").toLowerCase() === "storyboard")
            .map(ref => String(ref.id || ref.bindingId || "")).filter(id => id && !currentBindingIds.has(id)),
        ...[...previousTrackBindingIds].filter(id => !currentTrackBindingIds.has(id)
            && refs.some(ref => String(ref.id || ref.bindingId || "") === id
                && ref.mediaType === "image" && String(ref.role || "").toLowerCase() === "storyboard")),
    ])];
    return { type: "replace_director_clip_storyboard", segmentId: groupId, segment, shots, shotInputs,
        ...(keyframeBindings.length ? { keyframeBindings } : {}),
        ...(removedStoryboardBindingIds.length ? { removedStoryboardBindingIds: [...new Set(removedStoryboardBindingIds)] } : {}) };
}

type AtomicCanvasEdit = Extract<ProductionOperation, { type: "set_segment_reference_policy" | "replace_director_clip_storyboard" }>;

// A stale server can reject this required address before executing the operation.
// Match only known legacy validation failures; never retry with a weaker write.
function rejectsAtomicCanvasEdit(error: BackendApiError, op: AtomicCanvasEdit) {
    if (error.status !== 400) return false;
    let issues: unknown = error.details.issues ?? error.details.diagnostics;
    if (issues === undefined && typeof error.details.error === "string") {
        try { issues = JSON.parse(error.details.error); } catch { return false; }
    }
    if (!Array.isArray(issues) || issues.length !== 1) return false;
    const issue = rows(issues)[0];
    const path = issue?.path;
    const shotList = path === "ops.0.shots"
        || Array.isArray(path) && path.length === 3 && path[0] === "ops" && path[1] === 0 && path[2] === "shots";
    if (op.type === "replace_director_clip_storyboard" && op.patch && op.canvasEdit
        && !op.shots.length && op.removedStoryboardBindingIds?.length && shotList) {
        return issue.code === "too_small" && issue.type === "array" && issue.minimum === 1;
    }
    const firstOperation = path === "ops.0"
        || Array.isArray(path) && path.length === 2 && path[0] === "ops" && path[1] === 0;
    if (!firstOperation) return false;
    if (issue.code === "unrecognized_keys") {
        return Array.isArray(issue.keys) && issue.keys.length === 1 && issue.keys[0] === "canvasEdit";
    }
    // Some Backend versions flatten Zod issues into public diagnostics.
    return issue.code === "INVALID_SCHEMA" && issue.message === "Unrecognized key(s) in object: 'canvasEdit'";
}

async function editAtomicCanvasClip(owner: ProductionTarget, revision: number, op: AtomicCanvasEdit) {
    try {
        return await editEpisodeProduction(owner, revision, [op]);
    } catch (error) {
        if (error instanceof BackendApiError && rejectsAtomicCanvasEdit(error, op)) {
            throw new Error(i18n.t("canvasRecovery.h3ProductionVersionMismatch"), { cause: error });
        }
        throw error;
    }
}

export function createProductionEditing(projectId: string, getNode: (id: string) => CanvasNodeData | null, flush: () => Promise<void>, receiveConfirmedProject?: (project: Awaited<ReturnType<typeof fetchBackendProject>>["project"]) => void): CanvasProductionEditing {
    const ownerForCanvas = async (signal?: AbortSignal): Promise<ProductionTarget> => {
        const { context } = await fetchProductionCanvasContext(projectId, signal);
        if (context.canvasId !== projectId || !context.owner?.id) {
            throw new Error("PRODUCTION_CANVAS_OWNER_MISSING: 当前画布没有已绑定的正式制作稿；更改未保存。");
        }
        const { kind, id } = context.owner;
        if (kind === "episode") return id;
        if (kind === "scene") return { sceneId: id };
        if (kind === "canvas" && id === projectId) return { projectId: id };
        throw new Error("PRODUCTION_CANVAS_OWNER_MISMATCH: 当前画布的制作归属已变化；更改未保存。");
    };
    const readFormalOwner = async (targetId: string, signal?: AbortSignal) => {
        const owner = await ownerForCanvas(signal);
        const { production } = await fetchEpisodeProduction(owner, signal);
        const director = production.draft.director;
        if (!director || !rows(director.source.segments).some(item => item.id === targetId)) {
            throw new Error("STORYBOARD_PROJECTION_MISMATCH: 当前 Clip 不再对应正式制作稿；更改未保存。");
        }
        return { owner, production, director };
    };
    return { reverseSyncPrompt: async (input: Input) => {
        await flush();
        const node = getNode(input.nodeId), segments = node?.metadata?.segments;
        const clip = Array.isArray(segments) ? segments.find(clip => clip.id === input.segmentId) : undefined;
        const projection = clip?.productionClipProjection as Record<string, unknown> | undefined;
        if (!clip || projection?.promptAssemblyVersion !== 2 || projection.artifactId !== input.artifactId
            || projection.sourceHash !== input.sourceHash || projection.promptHash !== input.basePromptHash) throw new Error("PROMPT_REVERSE_SYNC_BASELINE_MISMATCH");
        const targetId = String(projection.targetId || "");
        if (!targetId) throw new Error("PROMPT_REVERSE_SYNC_BASELINE_MISMATCH");
        const { owner, production, director } = await readFormalOwner(targetId);
        const { project } = await fetchBackendProject(projectId);
        const segmentId = sourceSegmentForCanvasClip(rows(project.nodes) as any, director.source as Record<string, any>, input.nodeId, input.segmentId);
        await editEpisodeProduction(owner, production.revision, [{ type: "reverse_sync_director_prompt", segmentId, artifactId: input.artifactId,
            sourceHash: input.sourceHash, basePromptHash: input.basePromptHash, prompt: input.prompt, canvasRevision: Number(project.revision) }], nanoid());
        return { sourceSaved: true };
    }, getStoryboardTrack: async (input: { nodeId?: string }): Promise<CanvasStoryboardTracks> => {
        await flush();
        const response = await fetchCanvasStoryboardTracks(projectId, input?.nodeId);
        return { revision: Number(response.revision || 0), tracks: response.tracks as CanvasStoryboardTracks["tracks"] };
    }, setSegmentReferencePolicy: async input => {
        await flush();
        const { project } = await fetchBackendProject(projectId);
        const node = rows(project.nodes).find(item => item.id === input.nodeId);
        const clip = rows(node?.metadata?.segments).find(item => item.id === input.segmentId);
        if (!clip || clip.productionClipProjection?.targetId !== input.targetId) {
            throw new Error("STORYBOARD_PROJECTION_MISMATCH");
        }
        if (input.referenceBaseline !== clipReferenceEditFingerprint(clip)) {
            receiveConfirmedProject?.(project);
            throw new Error(i18n.t("canvasRecovery.h3ReferenceConflict"));
        }
        const { owner, production, director } = await readFormalOwner(input.targetId);
        const source = rows(director.source.segments).find(row => row.id === input.targetId)!;
        const policyEdit = sourceReferenceListEdit(clip, source.referenceOverrides || {}, input.additions, input.excluded);
        const operation: Extract<AtomicCanvasEdit, { type: "set_segment_reference_policy" }> = {
            type: "set_segment_reference_policy", segmentId: input.targetId,
            mode: "manual", order: input.order, ...policyEdit,
            referenceBaseline: clipReferencePolicyBaseline(clip, source),
            canvasEdit: { projectId, nodeId: input.nodeId, segmentId: input.segmentId, expectedCanvasRevision: Number(project.revision) },
        };
        // Save only the requested references. Dangling Picture/Subject citations
        // are generation-preflight diagnostics, never a request to edit the prompt.
        await editAtomicCanvasClip(owner, production.revision, operation);
        if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("drama-production:refresh-storyboard-track", { detail: { canvasId: projectId } }));
        // Do not wait for a WebSocket broadcast to show the committed list in this window.
        if (receiveConfirmedProject) {
            try { receiveConfirmedProject((await fetchBackendProject(projectId)).project); }
            catch { /* The edit is committed; a later canvas event can still refresh it. */ }
        }
        return { sourceSaved: true };
    }, setSegmentSubjectLook: async input => {
        // 正式制作段双击人物造型：真值走 set_segment_subject_look（源稿 shot.subject_usages 显式选造型），
        // 不能在插件本地物化 h3CharacterGroups——那个字段不在 productionStoryboardFields，画布直写会被权威保留旧组。
        await flush();
        const node = getNode(input.nodeId);
        const clip = (Array.isArray(node?.metadata?.segments) ? node!.metadata!.segments as Array<Record<string, any>> : [])
            .find(item => String(item.id || "") === input.segmentId);
        if (!clip || String((clip.productionClipProjection as Record<string, unknown> | undefined)?.targetId || "") !== input.targetId) {
            throw new Error("STORYBOARD_PROJECTION_MISMATCH");
        }
        if (!input.lookBaseline) throw new Error("该参考的造型基线不可用；请刷新制作段后重新打开。");
        const { owner, production } = await readFormalOwner(input.targetId);
        const refreshProjection = async () => {
            // A new GET alone would still return the stale stored look baseline.
            // Reproject only this Clip, then install the confirmed canvas snapshot.
            const fresh = await fetchEpisodeProduction(owner);
            const prepared = await prepareProductionTargets(owner, fresh.production.revision, [`segment:${input.targetId}`], `canvas-look-${nanoid()}`);
            const sync = prepared.referenceSync?.find(item => item.targetId === input.targetId);
            if (sync?.projected !== true) throw new Error(sync?.diagnostics[0]?.message || "未能确认本段画布参考已同步。");
            const { project } = await fetchBackendProject(projectId);
            const refreshed = rows(rows(project.nodes).find(item => item.id === input.nodeId)?.metadata?.segments)
                .find(item => item.id === input.segmentId);
            if (refreshed?.productionClipProjection?.targetId !== input.targetId) throw new Error("STORYBOARD_PROJECTION_MISMATCH");
            receiveConfirmedProject?.(project);
            if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("drama-production:refresh-storyboard-track", { detail: { canvasId: projectId } }));
        };
        try {
            await editEpisodeProduction(owner, production.revision, [{
                type: "set_segment_subject_look",
                segmentId: input.targetId,
                subjectId: input.subjectId,
                storageKey: input.storageKey,
                lookBaseline: input.lookBaseline,
                ...(input.fromStorageKey ? { fromStorageKey: input.fromStorageKey } : {}),
            }]);
        } catch (error) {
            if (!(error instanceof BackendApiError) || error.details.code !== "SEGMENT_LOOK_CONFLICT") throw error;
            await refreshProjection();
            // Never apply an old choice to the new source. The editor closes and
            // a new selection captures the baseline actually displayed to the user.
            return { sourceSaved: false };
        }
        try { await refreshProjection(); }
        catch { return { sourceSaved: true, projectionSynced: false }; }
        return { sourceSaved: true, projectionSynced: true };
    }, replaceStoryboardTrack: async (input: CanvasProductionStoryboardEditor) => {
        // Keep the edit intent immutable across the await and possible second
        // attempt. Never replay the previously built operation on a new revision.
        input = structuredClone(input);
        await flush();
        let retryEligible = false;
        let originalOwner: string | undefined;
        const originalSelections = new Map<string, string>();
        const originalShotIdentities = new Map<string, string>();
        const originalMediaSources = new Map<string, string>();
        return retryStoryboardRevisionOnce(async retry => {
            const { project } = await fetchBackendProject(projectId);
            const node = rows(project.nodes).find(item => item.id === input.nodeId);
            const clip = rows(node?.metadata?.segments).find(item => item.id === input.segmentId);
            const projection = clip?.productionClipProjection;
            const nextProjection = (input.segment.productionClipProjection || {}) as Record<string, unknown>;
            if (!clip || typeof projection?.targetId !== "string" || nextProjection.targetId && nextProjection.targetId !== projection.targetId) throw new Error("STORYBOARD_PROJECTION_MISMATCH");
            const { owner, production, director } = await readFormalOwner(projection.targetId, retry ? new AbortController().signal : undefined);
            const ownerKey = JSON.stringify(owner);
            if (retry && ownerKey !== originalOwner) throw new Error("STORYBOARD_PROJECTION_MISMATCH");
            originalOwner = ownerKey;
            const ownerIdentity = typeof owner === "string" ? { kind: "episode", id: owner }
                : "projectId" in owner ? { kind: "canvas", id: owner.projectId } : { kind: "scene", id: owner.sceneId };
            if (production.episodeId && production.episodeId !== ownerIdentity.id) throw new Error("STORYBOARD_PROJECTION_MISMATCH");
            const matchingTargets = rows(project.nodes).filter(candidate => /^(?:minimax|smart-minimax)/.test(String(candidate.type)) && !candidate.metadata?.productionArchiveLabel
                && (!candidate.metadata?.productionOwnerId || candidate.metadata.productionOwnerId === ownerIdentity.id)
                && (!candidate.metadata?.productionOwnerKind || candidate.metadata.productionOwnerKind === ownerIdentity.kind))
                .flatMap(candidate => rows(candidate.metadata?.segments).filter(segment => segment.productionClipProjection?.targetId === projection.targetId)
                    .map(segment => [candidate.id, segment.id]));
            if (matchingTargets.length !== 1 || matchingTargets[0][0] !== input.nodeId || matchingTargets[0][1] !== input.segmentId) throw new Error("STORYBOARD_PROJECTION_MISMATCH");
            // Use the same source-derived projection that the editor saw. Read it
            // after the owner revision: a subsequent owner change is still caught
            // by the atomic write, even if it occurred during this read.
            const { tracks } = await fetchCanvasStoryboardTracks(projectId, input.nodeId);
            const track = tracks[input.segmentId];
            const current = { ...clip, ...track };
            const edited: Record<string, unknown> = { ...input.segment, productionClipProjection: projection };
            const legacyRemoval = removesLegacyClipAnchor(input.baselineSegment, edited);
            const baseline = clipStoryboardEditState(input.baselineSegment, legacyRemoval);
            const fresh = clipStoryboardEditState(current, legacyRemoval);
            const next = clipStoryboardEditState(edited, legacyRemoval);
            const structureChanged = baseline.layout !== next.layout;
            retryEligible = !structureChanged;
            const changedShots = new Set([...baseline.slots].filter(([id, state]) => next.slots.get(id) !== state).map(([id]) => id));
            const hadChangedShots = changedShots.size > 0;
            const conflict = () => {
                if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("drama-production:refresh-storyboard-track", { detail: { canvasId: projectId } }));
                return new Error(i18n.t("canvasRecovery.h3StoryboardConflict"));
            };
            if (input.baselineSegment.id !== input.segmentId
                || (input.baselineSegment.productionClipProjection as Record<string, unknown> | undefined)?.targetId !== projection.targetId
                || (structureChanged && (baseline.layout !== fresh.layout || baseline.unbound !== fresh.unbound))
                || structureChanged && [...baseline.slots].some(([id, state]) => state !== fresh.slots.get(id))) {
                throw conflict();
            }
            if (!structureChanged) {
                // Compare only edited Shot slots, using their persisted media rather
                // than regenerated cache IDs. The formal owner still has to contain
                // the same Shot, even when the desired image was independently saved.
                const source = rows(director.source.segments).find(item => item.id === projection.targetId);
                for (const id of changedShots) {
                    const shot = rows(director.source.shots).find(item => item.id === id);
                    if (!shot || !source?.shot_ids?.includes(id) || !fresh.slots.has(id)) throw conflict();
                    const beforeMedia = storyboardSlotMedia(input.baselineSegment, id);
                    const freshMedia = storyboardSlotMedia(current, id);
                    const desiredMedia = storyboardSlotMedia(edited, id);
                    if (beforeMedia !== freshMedia && freshMedia !== desiredMedia) throw conflict();
                    const selection = shotStoryboardSelectionKey(director, shot);
                    const identity = JSON.stringify([shot.id, shot.timeline_id, shot.source_scene_id, shot.scene_id]);
                    if (retry && originalShotIdentities.get(id) !== identity) throw conflict();
                    originalShotIdentities.set(id, identity);
                    // A concurrent identical selection is already satisfied. A
                    // removed H3 slot can also be hidden by Skip; don't treat that
                    // as a clear if the formal keyframe selection is still present.
                    if (freshMedia === desiredMedia) {
                        const state = shotStoryboardState(director, shot);
                        if (desiredMedia === "empty" && (state
                            || director.shotInputs[shot.id]?.keyframePolicy !== "none" && director.shotInputs[shot.id]?.keyframeAssetId)) throw conflict();
                        const desiredSlot = rows(edited.storyboardShots).find(slot => slot.id === id);
                        const desiredReference = rows(edited.referenceBindings).find(ref => ref.id === desiredSlot?.referenceBindingId);
                        // In v2 the frame selector is authored too. An equal
                        // bitmap reached through a different selector is not a
                        // confirmed identical edit (e.g. pinned vs follow-node).
                        if (isSubjectPromptAssembly(director.source) && desiredMedia !== "empty"
                            && (!state || state.frame.selection?.mode !== (desiredReference?.sourceNodeId ? "node_selection" : "selected_result")
                                || !desiredReference?.sourceNodeId && state.frame.selection?.resultId !== desiredReference?.storageKey)) throw conflict();
                        changedShots.delete(id);
                        continue;
                    }
                    if (retry && originalSelections.get(id) !== selection) throw conflict();
                    originalSelections.set(id, selection);
                }
            }
            const unboundOnlyEdit = !structureChanged && !hadChangedShots && baseline.unbound !== next.unbound;
            if (unboundOnlyEdit) {
                if (baseline.layout !== fresh.layout || baseline.unbound !== fresh.unbound
                    || [...baseline.slots].some(([id, state]) => state !== fresh.slots.get(id))) throw conflict();
                const previousOrphans = new Set(JSON.parse(baseline.unbound).map((row: unknown) => JSON.stringify(row)));
                if (JSON.parse(next.unbound).some((row: unknown) => !previousOrphans.has(JSON.stringify(row)))) throw conflict();
            }
            if (!structureChanged && !changedShots.size && !unboundOnlyEdit) {
                if (hadChangedShots) {
                    receiveConfirmedProject?.(project);
                    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("drama-production:refresh-storyboard-track", { detail: { canvasId: projectId } }));
                    if (input.readBackSegment !== false) return { sourceSaved: true, segment: current };
                }
                return { sourceSaved: true };
            }
            let operation;
            if (unboundOnlyEdit) {
                const keptIds = new Set((JSON.parse(next.unbound) as string[][]).map(([id]) => id));
                const removedStoryboardBindingIds = (JSON.parse(baseline.unbound) as string[][])
                    .map(([id]) => id).filter(id => id && !keptIds.has(id));
                if (!removedStoryboardBindingIds.length) throw conflict();
                operation = { type: "replace_director_clip_storyboard" as const, segmentId: projection.targetId,
                    patch: true, shots: [], removedStoryboardBindingIds };
            } else if (structureChanged) {
                operation = buildDirectorClipStoryboardOperation(director, projection.targetId, { ...input, segment: edited }, current, projectId);
            } else {
                // Patch only the targeted Shot IDs. Other slots may have been
                // replaced, inserted or adjusted while this edit waited to flush.
                const desired = new Map(rows(edited.storyboardShots).map(slot => [String(slot.id), slot]));
                const desiredRefs = new Map(rows(edited.referenceBindings).map(ref => [String(ref.id), ref]));
                const storyboardShots = rows(current.storyboardShots).map(slot => {
                    if (!changedShots.has(String(slot.id))) return slot;
                    const bindingId = desired.get(String(slot.id))?.referenceBindingId;
                    return { ...slot, referenceBindingId: bindingId };
                });
                const refs = new Map(rows(current.referenceBindings).map(ref => [String(ref.id), ref]));
                for (const slot of storyboardShots) {
                    if (!changedShots.has(String(slot.id)) || !slot.referenceBindingId) continue;
                    const id = String(slot.referenceBindingId), desiredRef = desiredRefs.get(id);
                    if (!desiredRef) throw conflict();
                    const baselineRef = rows(input.baselineSegment.referenceBindings).find(ref => ref.id === id);
                    const freshRef = refs.get(id);
                    if (freshRef && (!baselineRef || storyboardImageMedia(freshRef) !== storyboardImageMedia(baselineRef))
                        && storyboardImageMedia(freshRef) !== storyboardImageMedia(desiredRef)) throw conflict();
                    if (desiredRef.sourceNodeId) {
                        const imageNode = rows(project.nodes).find(node => node.id === desiredRef.sourceNodeId) as CanvasNodeData | undefined;
                        const selected = imageNode && (isEntityAssetNode(imageNode) ? canvasEntityNodeImage(imageNode) : canvasNodeImage(imageNode));
                        const mediaSource = JSON.stringify([desiredRef.sourceNodeId, imageNode?.type, selected?.storageKey]);
                        if (retry && originalMediaSources.get(id) !== mediaSource) throw conflict();
                        originalMediaSources.set(id, mediaSource);
                    }
                    // Two slots may point at the same binding. A replacement of
                    // its media must not change a slot the user didn't edit.
                    if (storyboardShots.some(other => other !== slot && other.referenceBindingId === id && !changedShots.has(String(other.id)))
                        && fresh.slots.get(String(slot.id)) !== next.slots.get(String(slot.id))
                        && canonicalReferenceMedia(refs.get(id)) !== canonicalReferenceMedia(desiredRef)) throw conflict();
                    refs.set(id, desiredRef);
                }
                const activeIds = new Set(storyboardShots.map(slot => String(slot.referenceBindingId || "")));
                for (const slot of rows(current.storyboardShots)) {
                    const id = String(slot.referenceBindingId || "");
                    if (id && changedShots.has(String(slot.id)) && !activeIds.has(id)) refs.delete(id);
                }
                const full = buildDirectorClipStoryboardOperation(director, projection.targetId, { ...input,
                    preserveShotDurations: true, segment: { ...current, storyboardShots, referenceBindings: [...refs.values()] } }, current, projectId);
                const { segment: _segment, ...fields } = full;
                operation = { ...fields, patch: true,
                    shots: full.shots.filter(shot => changedShots.has(String(shot.id))),
                    shotInputs: Object.fromEntries(Object.entries(full.shotInputs || {}).filter(([id]) => changedShots.has(id))),
                    keyframeBindings: full.keyframeBindings?.filter(binding => changedShots.has(binding.shotId)),
                };
            }
            // Both the standalone Canvas and the Studio overlay use the exact same
            // revision-checked owner command. Neither depends on a mounted editor.
            await editAtomicCanvasClip(owner, production.revision, { ...operation,
                canvasEdit: { projectId, nodeId: input.nodeId, segmentId: input.segmentId, expectedCanvasRevision: Number(project.revision) },
            });
            const result = { sourceSaved: true };
            // 分镜轨写回改了 owner：已打开的 H3 面板需要按 owner 重算派生轨。
            if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("drama-production:refresh-storyboard-track", { detail: { canvasId: projectId } }));
            if (input.readBackSegment === false && !receiveConfirmedProject) return result;
            // The production edit reprojects its authoritative Shot data to the H3 canvas.
            // Return that committed Clip so the caller can merge local-only Quick Storyboard
            // fields without replaying an older H3 projection over the new track.
            try {
                const { project: latestProject } = await fetchBackendProject(projectId);
                receiveConfirmedProject?.(latestProject);
                if (input.readBackSegment === false) return result;
                const latestNode = rows(latestProject.nodes).find(node => String(node.id || "") === input.nodeId);
                const latestSegment = rows(latestNode?.metadata?.segments).find(segment => String(segment.id || "") === input.segmentId);
                return latestSegment ? { ...result, segment: latestSegment } : result;
            } catch { return result; }
        }, () => retryEligible);
    }, addClipAtBoundary: async (input: { nodeId: string; segmentId: string; position: "before" | "after" }) => {
        await flush();
        const { project } = await fetchBackendProject(projectId);
        const nodes = rows(project.nodes) as any;
        const owner = await ownerForCanvas();
        const { production } = await fetchEpisodeProduction(owner);
        const director = production.draft.director;
        if (!director || !isSubjectPromptAssembly(director.source)) throw new Error(i18n.t("director.workspace.unsupportedProductionFormat"));
        const source = director.source as Record<string, any>;
        const groupId = sourceSegmentForCanvasClip(nodes, source, input.nodeId, input.segmentId);
        const clipSegments = rows(source.segments);
        const index = clipSegments.findIndex(segment => String(segment.id || "") === String(groupId));
        if (index < 0) throw new Error(`正式制作 Clip 不存在：${groupId}`);
        const position = input.position;
        const anchorGroup = position === "after" ? clipSegments[index] : clipSegments[index - 1];
        if (!anchorGroup) throw new Error("该边界没有可插入新 Clip 的锚点，请在制作台调整 Clip 分组");
        const anchorShotIds = new Set(rows(anchorGroup.shot_ids).map(String));
        const anchorShot = rows(source.shots).filter(shot => anchorShotIds.has(String(shot.id))).slice(-1)[0];
        if (!anchorShot) throw new Error("锚点 Clip 没有镜头，无法插入新 Clip");
        const fps = Number(source.fps_num || 24) / Number(source.fps_den || 1);
        const clipId = `CLIP_${nanoid()}`;
        const segment: Record<string, unknown> = {
            ...(anchorGroup.mode_lock !== undefined ? { mode_lock: anchorGroup.mode_lock } : {}),
            ...(anchorGroup.styleTemplateId !== undefined ? { styleTemplateId: anchorGroup.styleTemplateId } : {}),
            mode: anchorGroup.mode || "Ref2VA", id: clipId,
        };
        const anchorCamera = anchorShot.camera && typeof anchorShot.camera === "object" ? anchorShot.camera as Record<string, any> : {};
        const camera = { ...anchorCamera, framing: anchorCamera.framing || "MS",
            editorial_reason: `由场次 H3 工作台在${position === "after" ? "该 Clip 之后" : "该 Clip 之前"}新增 Clip` };
        const operation: ProductionOperation = { type: "edit_director_shot", action: "insert", segment, anchorShotId: String(anchorShot.id),
            shot: { id: `SHOT_${nanoid()}`, title: `新 Clip 镜头 ${clipSegments.length + 1}`,
                visual: anchorShot.visual ? `${String(anchorShot.visual).slice(0, 40)}（新 Clip 待制作台细化）` : "新 Clip 镜头待制作台细化",
                camera, scene_id: anchorShot.scene_id, timeline_id: anchorShot.timeline_id,
                duration_frames: Math.round(4 * fps), keyframes: [], utterance_refs: [], audio: {} } };
        await editEpisodeProduction(owner, production.revision, [operation], nanoid());
        return { sourceSaved: true, targetId: clipId };
    }, deleteClip: async (input: { nodeId: string; segmentId: string }) => {
        await flush();
        const { project } = await fetchBackendProject(projectId);
        const nodes = rows(project.nodes) as any;
        const node = nodes.find((item: Record<string, any>) => String(item.id) === input.nodeId) || (getNode(input.nodeId) as any);
        const clipSegmentsOnNode = Array.isArray(node?.metadata?.segments) ? node.metadata.segments as Array<Record<string, any>> : [];
        const clip = clipSegmentsOnNode.find((item: Record<string, any>) => item.id === input.segmentId);
        const projection = clip?.productionClipProjection as Record<string, unknown> | undefined;
        if (!clip || typeof projection?.targetId !== "string") throw new Error("CLIP_MEMBERSHIP_NOT_FORMAL: 当前 Clip 不是正式制作 Clip，请直接删除 H3 轨内片段");
        const owner = await ownerForCanvas();
        const { production } = await fetchEpisodeProduction(owner);
        const director = production.draft.director;
        if (!director) throw new Error("CONTINUATION_BOUNDARY_SOURCE_UNAVAILABLE");
        const groupId = sourceSegmentForCanvasClip(nodes, director.source as Record<string, any>, input.nodeId, input.segmentId);
        const clipSegments = rows(director.source.segments);
        const index = clipSegments.findIndex(segment => String(segment.id || "") === String(groupId));
        if (index < 0) throw new Error(`正式制作 Clip 不存在：${groupId}`);
        const confirmed = await new Promise<boolean>(resolve => Modal.confirm({
            title: i18n.t("productionCanvas.deleteClipConfirm", { clip: `Clip ${index + 1}` }),
            okText: i18n.t("productionCanvas.deleteClip"), okType: "danger", cancelText: i18n.t("common.cancel"),
            onOk: () => resolve(true), onCancel: () => resolve(false),
        }));
        if (!confirmed) return { sourceSaved: false };
        await editEpisodeProduction(owner, production.revision, [{ type: "delete_director_clip", segmentId: groupId, expectedCanvasRevision: Number(project.revision), confirmed: true }], nanoid());
        return { sourceSaved: true, targetId: groupId };
    }, setContinuationBoundary: async (input: ContinuationBoundaryInput) => {
        return setContinuationBoundaries({ nodeId: input.nodeId, boundaries: [{ segmentId: input.segmentId, tailFrameContinuation: input.tailFrameContinuation, motionContextEnabled: input.motionContextEnabled, videoContinuation: input.videoContinuation }] }, true);
    }, setContinuationBoundaries: async (input: ContinuationBoundariesInput) => setContinuationBoundaries(input, false) };

    async function setContinuationBoundaries(input: ContinuationBoundariesInput, requireNext: boolean) {
        await flush();
        const node = getNode(input.nodeId), segments = node?.metadata?.segments;
        if (!Array.isArray(segments)) throw new Error("CONTINUATION_BOUNDARY_PROJECTION_MISMATCH");
        const boundaries = input.boundaries.map(boundary => {
            const clip = segments.find(item => String(item.id || "") === boundary.segmentId);
            const projection = clip?.productionClipProjection as Record<string, unknown> | undefined;
            const targetId = typeof projection?.targetId === "string" ? projection.targetId : "";
            if (!clip || !targetId || typeof boundary.tailFrameContinuation !== "boolean" || typeof boundary.motionContextEnabled !== "boolean") throw new Error("CONTINUATION_BOUNDARY_PROJECTION_MISMATCH");
            return { targetId, tailFrameContinuation: boundary.tailFrameContinuation, motionContextEnabled: boundary.motionContextEnabled, videoContinuation: boundary.videoContinuation === true };
        });
        const context = (await fetchProductionCanvasContext(projectId)).context;
        const owner: ProductionTarget | undefined = context.owner?.kind === "episode" ? context.owner.id
            : context.owner?.kind === "scene" ? { sceneId: context.owner.id }
                : context.owner?.kind === "canvas" ? { projectId: context.owner.id } : undefined;
        if (!owner) throw new Error("PRODUCTION_OWNER_MISSING");
        const production = (await fetchEpisodeProduction(owner)).production;
        const director = production.draft.director;
        const sourceSegments = Array.isArray(director?.source.segments) ? director.source.segments as Array<Record<string, unknown>> : [];
        if (!director || !sourceSegments.length) throw new Error("CONTINUATION_BOUNDARY_SOURCE_UNAVAILABLE");
        const operations: ProductionOperation[] = [];
        for (const boundary of boundaries) {
            const index = sourceSegments.findIndex(segment => String(segment.id || "") === boundary.targetId);
            // 节点级批量设置可能包含已从当前制作稿移除的旧投影；不能因此阻断有效边界。
            if (index < 0) {
                if (requireNext) throw new Error(`正式制作 Clip 不存在：${boundary.targetId}`);
                continue;
            }
            const next = sourceSegments[index + 1];
            if (!next) {
                if (requireNext) throw new Error("当前 H3 Clip 没有相邻的下一段，无法登记续段衔接");
                continue;
            }
            const to = String(next.id || "");
            if (!to) throw new Error("下一段缺少正式 Clip 标识，无法保存续段衔接");
            const previous = director.boundaries.find(edge => edge.from === boundary.targetId && edge.to === to);
            const boundaryVideoContinuation = boundary.videoContinuation === true;
            const canvasSegment = (Array.isArray(node?.metadata?.segments) ? node.metadata.segments : [])
                .find(segment => String((segment.productionClipProjection as Record<string, unknown> | undefined)?.targetId || "") === boundary.targetId);
            const projectionOutOfSync = canvasSegment && (
                canvasSegment.tailFrameContinuation !== boundary.tailFrameContinuation
                || canvasSegment.motionContextEnabled !== boundary.motionContextEnabled
                || (canvasSegment.videoContinuation === true) !== boundaryVideoContinuation
            );
            if (previous?.tailFrame === boundary.tailFrameContinuation && previous?.motionContext === boundary.motionContextEnabled && (previous?.videoContinuation === true) === boundaryVideoContinuation && previous.reason?.trim() && !projectionOutOfSync) continue;
            operations.push({ type: "set_director_boundary", boundary: {
                from: boundary.targetId, to, tailFrame: boundary.tailFrameContinuation, motionContext: boundary.motionContextEnabled,
                videoContinuation: boundaryVideoContinuation,
                reason: "由 H3 Clip 设置保存续段衔接",
            } });
        }
        if (!operations.length) return { sourceSaved: true };
        await editEpisodeProduction(owner, production.revision, operations);
        return { sourceSaved: true };
    }
}

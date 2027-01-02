import { referencePromptEditPatch } from "@basketikun/canvas-agent/reference-contract";
import { repartitionDirectorClips, rows as clipRows } from "../clip-storyboard.js";
import { lookSubjectIndex, lookSubjectIds, segmentLookBaselines } from "../shot-outfits.js";
import { ProductionValidationError } from "@basketikun/canvas-agent/drama/production-validation";
import { subjectShotWindows } from "@basketikun/canvas-agent/drama/subject-assembly";

import { canonicalProduction, isClothingPictureBinding, isSubjectPromptAssembly, type EpisodeProductionData, type DirectorProduction, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";

import { directorHash, projectDirector } from "../director.js";
import { applySegmentReferenceOverrides, clipReferenceOrder, referencePolicyMediaKey } from "../clip-inputs.js";
import { deriveSegmentReferenceBindings } from "../segment-reference-bindings.js";
import { mergeAutoReferenceBindings } from "../auto-reference-bindings.js";
import { canvasForClipEdit } from "./storyboard.js";
import crypto from "node:crypto";
import type { BackendDatabase } from "../../db.js";
import { type EditContext, type Op, record, patchDirectorSource } from "./contract.js";

function regroupDirectorSegment(director: NonNullable<EpisodeProductionData["director"]>, segmentId: string, shotIds: string[], removeSegmentIds: string[]) {
    const shots = Array.isArray(director.source.shots) ? director.source.shots.map(record) : [];
    const segments = Array.isArray(director.source.segments) ? director.source.segments.map(record) : [];
    const target = segments.find(item => String(item.id || "") === segmentId);
    if (!target) throw new Error(`Segment 不存在：${segmentId}`);
    if (new Set(shotIds).size !== shotIds.length) throw new Error("Shot 编组中不能重复 ID");
    const selected = new Set(shotIds);
    const ordered = shots.filter(item => selected.has(String(item.id || "")));
    if (ordered.length !== shotIds.length) throw new Error("Shot 编组引用了尚未登记的对象");
    const positions = ordered.map(item => shots.findIndex(shot => String(shot.id || "") === String(item.id || "")));
    if (positions.some((position, index) => index > 0 && position !== positions[index - 1] + 1)) throw new Error("Segment 必须由原镜头顺序中的相邻 Shot 组成");
    const promptV2 = isSubjectPromptAssembly(director.source);
    const shotWindows = promptV2 ? subjectShotWindows(director.source) : undefined;
    const windowFor = (shot: Record<string, any>) => promptV2
        ? shotWindows?.get(String(shot.id || ""))
        : { startFrame: Number(shot.start_frame), endFrame: Number(shot.end_frame) };
    if (ordered.some((item, index) => index > 0 && windowFor(item)?.startFrame !== windowFor(ordered[index - 1])?.endFrame)) throw new Error("Shot 帧窗不连续；请让 Acheng 重新规划边界");
    const fps = Number(director.source.fps_num || 24) / Number(director.source.fps_den || 1);
    const startFrame = Number(windowFor(ordered[0])?.startFrame), endFrame = Number(windowFor(ordered[ordered.length - 1])?.endFrame);
    const seconds = (endFrame - startFrame) / fps;
    if (!Number.isFinite(seconds) || seconds < 4 || seconds > 15) throw new Error("新的 Segment 必须位于 4–15 秒生成窗；不会压缩对白或动作");
    const removals = new Set(removeSegmentIds);
    if (removals.has(segmentId)) throw new Error("不能移除正在编辑的目标 Segment");
    for (const id of removals) if (!segments.some(item => String(item.id || "") === id)) throw new Error(`待合并 Segment 不存在：${id}`);
    for (const segment of segments) {
        const id = String(segment.id || "");
        if (id === segmentId || removals.has(id)) continue;
        const overlap = (Array.isArray(segment.shot_ids) ? segment.shot_ids : []).map(String).filter(id => selected.has(id));
        if (overlap.length) throw new Error(`Shot 已属于 Segment ${id}；合并时须明确移除该完整 Segment`);
    }
    for (const id of removals) {
        const removed = segments.find(item => String(item.id || "") === id)!;
        const members = (Array.isArray(removed.shot_ids) ? removed.shot_ids : []).map(String);
        if (members.some(member => !selected.has(member))) throw new Error(`Segment ${id} 仍包含未选中的 Shot；不能静默丢弃镜头`);
    }
    const patch: Record<string, unknown> = { shot_ids: ordered.map(item => String(item.id)), execution_gate: "Reconfirm mode, references and sound after regrouping" };
    if (promptV2) {
        delete target.start_frame;
        delete target.end_frame;
        delete target.generation_clip_duration;
    } else Object.assign(patch, { start_frame: startFrame, end_frame: endFrame, generation_clip_duration: seconds });
    patchDirectorSource(director, "segment", segmentId, patch);
    director.source.segments = segments.filter(item => !removals.has(String(item.id || "")));
    director.boundaries = director.boundaries.filter(item => item.from !== segmentId && item.to !== segmentId && !removals.has(item.from) && !removals.has(item.to));
    director.sourceHash = directorHash(director.source);
    director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
    director.executionAuthorized = false;
}

/** 段级参考图策略写入创作源稿真值：mode=auto 只恢复自动排序/启停；additions 是显式加入的绑定，独立保留；excluded 是画布手工删除的派生绑定，投影时必须排除（否则 prepare 会把删掉的图派生回来）。 */
function setSegmentReferenceOverrides(director: DirectorProduction, op: Extract<ProductionOperation, { type: "set_segment_reference_policy" }>) {
    const source = director.source as Record<string, unknown>;
    const segments = (Array.isArray(source.segments) ? source.segments : []).map(record);
    const index = segments.findIndex(segment => String(segment.id || "") === op.segmentId);
    if (index < 0) throw new Error(`SEGMENT_REFERENCE_TARGET_UNKNOWN: 段 ${op.segmentId} 不存在于当前源稿`);
    const current = record(segments[index].referenceOverrides);
    // Stable IDs and equal media uses de-duplicate; a frame and a scene may intentionally use the same image.
    // replace covers authored additions only. Derived rows need an explicit exclusion.
    const sourceRows = op.additionsMode === "replace"
        ? (op.additions || [])
        : [...(Array.isArray(current.additions) ? current.additions : []), ...(op.additions || [])];
    const byId = new Map<string, Record<string, unknown>>();
    const seenKeys = new Set<string>();
    for (const row of sourceRows) {
        const binding = record(row), id = String(binding.id || "");
        const key = referencePolicyMediaKey(binding);
        if (!id || !key || seenKeys.has(key) || byId.has(id)) continue;
        byId.set(id, binding);
        seenKeys.add(key);
    }
    const additions = [...byId.values()];
    const withAdditions = additions.length ? { additions } : {};
    // Store the removed use so re-deriving a binding ID cannot resurrect it.
    const excludedRows = (op.additionsMode === "replace" || op.excluded !== undefined)
        ? [...(Array.isArray(current.excluded) ? current.excluded : []), ...(op.excluded || [])]
        : (Array.isArray(current.excluded) ? current.excluded : []);
    const additionIds = new Set(additions.map(binding => String(binding.id || "")));
    const additionKeys = new Set(additions.map(referencePolicyMediaKey));
    const excludedByUse = new Map<string, Record<string, unknown>>();
    for (const row of excludedRows) {
        const binding = record(row), id = String(binding.id || ""), key = referencePolicyMediaKey(binding);
        const assetId = String(binding.assetId || "");
        if (!key && !assetId) continue;
        // Re-adding the exact use removes its exclusion. Another use or a different image does not.
        if (key ? additionKeys.has(key) : id && additionIds.has(id)) continue;
        excludedByUse.set(key || `legacy:${id || assetId}`, binding);
    }
    const excluded = [...excludedByUse.values()];
    const withExcluded = excluded.length ? { excluded } : {};
    const withLooks = Array.isArray(current.lookOverrides) && current.lookOverrides.length ? { lookOverrides: current.lookOverrides } : {};
    if (op.mode === "auto") {
        // Restore automatic order and enablement, without clearing explicit references or character looks.
        if (additions.length || withLooks.lookOverrides) segments[index].referenceOverrides = { mode: "auto", order: [], disabled: [], ...withAdditions, ...withLooks, ...(op.additionsMode === "append" ? withExcluded : {}) };
        else delete segments[index].referenceOverrides;
    } else {
        const order = op.order !== undefined ? op.order.map(String) : Array.isArray(current.order) ? current.order.map(String) : [];
        const disabled = op.disabled !== undefined ? op.disabled.map(String) : Array.isArray(current.disabled) ? current.disabled.map(String) : [];
        segments[index].referenceOverrides = { ...withLooks,
            mode: "manual", order, disabled, ...withAdditions, ...withExcluded };
    }
    source.segments = segments;
}
/**
 * 段级造型/换角色的真值写入：候选图来自角色节点（共享资产回源到共享节点目录），
 * 绑定按主体 + 图片幂等复用，最终把 shot.subject_usages 改成显式选择，投影和编译都读这份真值。
 */
type SegmentSubjectLookOperation = Extract<ProductionOperation, { type: "set_segment_subject_look" } | { type: "set_segment_subject_replacement" }> & {
    segmentId: string;
    subjectId: string;
    storageKey?: string;
    fromStorageKey?: string;
    replacementSubjectId?: string;
};

function changedLook(shotId?: string): never {
    throw new ProductionValidationError([{ code: "SEGMENT_LOOK_CONFLICT", path: "lookBaseline", severity: "error",
        message: `SEGMENT_LOOK_CONFLICT: ${shotId ? "镜头 " + shotId : "当前段"} 的角色造型基线已变化；请重新打开最新参考后再选择，本次未覆盖。` }]);
}

function assertLookBaseline(director: DirectorProduction, op: SegmentSubjectLookOperation, index: ReturnType<typeof lookSubjectIndex>) {
    const baseline = op.lookBaseline;
    if (!baseline) return;
    if ("sourceHash" in baseline) {
        if (baseline.sourceHash !== director.sourceHash) changedLook();
        return;
    }
    const subject = index.requested(op.subjectId);
    if (!subject) changedLook();
    const segment = clipRows(director.source.segments).find(s => s.id === op.segmentId);
    const current = segmentLookBaselines(director.source, Array.isArray(segment?.shot_ids) ? segment.shot_ids.map(String) : [], index)[String(subject.id)] || {};
    // Check all addressed Shots before changing any selector or creating a catalog binding.
    const ids = op.type === "set_segment_subject_look" && op.shotLooks ? op.shotLooks.map(row => row.shotId)
        : new Set([...Object.keys(baseline.shots), ...Object.keys(current)]);
    for (const id of ids) if (!Object.hasOwn(baseline.shots, id) || baseline.shots[id] !== current[id]) changedLook(id);
}

function applySegmentSubjectLook(db: BackendDatabase, episodeCanvasId: string, director: DirectorProduction, op: SegmentSubjectLookOperation, index: ReturnType<typeof lookSubjectIndex>, onlyShotId?: string) {
    const source = record(director.source);
    const segments = clipRows(source.segments);
    const segmentIndex = segments.findIndex(segment => String(segment.id || "") === String(op.segmentId || ""));
    if (segmentIndex < 0) throw new Error(`SEGMENT_LOOK_SEGMENT_UNKNOWN: 段 ${op.segmentId} 不存在于当前源稿`);
    const segment = segments[segmentIndex];
    const shots = clipRows(source.shots);
    const segmentShotIds = new Set(clipRows(segment.shot_ids).map(row => String(row || "")));
    if (onlyShotId && !segmentShotIds.has(onlyShotId)) throw new Error(`SEGMENT_LOOK_SHOT_UNKNOWN: 镜头 ${onlyShotId} 不属于段 ${op.segmentId}`);
    if (onlyShotId) { segmentShotIds.clear(); segmentShotIds.add(onlyShotId); }

    const subjectUsedInSegment = (subject: Record<string, unknown>) => shots.some(shot => segmentShotIds.has(String(shot.id || ""))
        && clipRows(shot.subject_usages).some(usage => (!onlyShotId || usage.presentation === "visible") && index.byId(String(usage.subjectId)) === subject));

    const requestedSubject = index.requested(op.subjectId);
    if (!requestedSubject || !subjectUsedInSegment(requestedSubject)) {
        throw new Error(`SEGMENT_LOOK_SUBJECT_UNKNOWN: 主体 ${op.subjectId} 不在段 ${op.segmentId} 的镜头中`);
    }
    if (!op.lookBaseline && op.fromStorageKey) {
        // Old clients supplied only the displayed image. A later explicit selection (including
        // clearing it) is evidence we can still check without treating a projection hint as an ID.
        const pictures = clipRows(requestedSubject.pictureBindings);
        for (const shot of shots) {
            if (!segmentShotIds.has(String(shot.id))) continue;
            for (const u of clipRows(shot.subject_usages)) {
                if (index.byId(String(u.subjectId)) !== requestedSubject) continue;
                const ids = Array.isArray(u.pictureBindingIds) ? u.pictureBindingIds.map(String) : [];
                const keys = pictures.filter(b => ids.includes(String(b.id)) && isClothingPictureBinding(b))
                    .map(b => {
                        const selection = record(b.selection), result = String(selection.resultId || "");
                        const prefix = String(record(b.sourceNode).nodeId || "") + ":character-image:";
                        return result.startsWith(prefix) ? result.slice(prefix.length) : String(selection.storageKey || b.storageKey || "");
                    }).filter(Boolean);
                if (u.pictureBindingMode === "explicit" && !ids.length || keys.some(key => key !== op.fromStorageKey)) changedLook(String(shot.id));
            }
        }
    }
    const replacementSubjectId = String(op.replacementSubjectId || "");
    const targetSubject = replacementSubjectId ? index.requested(replacementSubjectId) : requestedSubject;
    if (replacementSubjectId && !targetSubject) {
        throw new Error(`SEGMENT_LOOK_SUBJECT_UNKNOWN: 替换主体 ${replacementSubjectId} 不存在于当前源稿`);
    }

    const bindings = clipRows(targetSubject!.pictureBindings);
    const sourceNodeInfo = bindings.map(binding => record(binding.sourceNode)).find(binding => String(binding.nodeId || ""))
        || { projectId: episodeCanvasId, nodeId: String(record(targetSubject!.entityRef).id || "") };
    const projectId = String(sourceNodeInfo.projectId || episodeCanvasId);
    let nodeId = String(sourceNodeInfo.nodeId || "");
    if (!nodeId) throw new Error(`SEGMENT_LOOK_SUBJECT_UNKNOWN: 主体 ${targetSubject!.id} 无法定位角色节点`);
    const targetSubjectIds = lookSubjectIds(targetSubject!);
    const projectNodes = clipRows(db.getCanvasProject(projectId)?.nodes);
    let localNode = projectNodes.find(item => String(item.id || "") === nodeId);
    if (!localNode) {
        localNode = projectNodes.find(item => {
            const metadata = record(item.metadata);
            const productionEntity = record(metadata.productionEntity);
            const candidateIds = [
                String(item.id || ""),
                String(productionEntity.entityId || ""),
                String(productionEntity.id || ""),
                String(metadata.productionAssetId || metadata.assetId || ""),
            ];
            return candidateIds.some(candidate => targetSubjectIds.has(candidate));
        });
        if (localNode) nodeId = String(localNode.id || nodeId);
    }
    const sharedReference = record(record(localNode?.metadata).sharedAssetReference);
    let catalogNode = localNode;
    if (!clipRows(record(catalogNode?.metadata).characterImages).length && sharedReference.sourceProjectId) {
        const sharedNodes = clipRows(db.getCanvasProject(String(sharedReference.sourceProjectId))?.nodes);
        catalogNode = sharedNodes.find(item => String(item.id || "") === String(sharedReference.sourceNodeId || "")) || catalogNode;
    }

    const catalogImageKey = (image: Record<string, unknown>, index: number) => String(image.storageKey || image.url || image.name || image.id || `image-${index}`);
    const images = clipRows(record(catalogNode?.metadata).characterImages);
    const storageKey = String(op.storageKey || "");
    const imageIndex = images.findIndex((image, index) => {
        const keys = new Set([catalogImageKey(image, index), String(image.storageKey || ""), String(image.id || ""), String(image.outfit || "")]);
        return keys.has(storageKey);
    });
    if (imageIndex < 0) throw new Error(`SEGMENT_LOOK_IMAGE_UNKNOWN: 主体 ${op.subjectId} 的角色节点 ${nodeId} 没有造型 ${op.storageKey}`);
    const image = images[imageIndex];
    const imageKey = catalogImageKey(image, imageIndex);
    const resultId = `${nodeId}:character-image:${imageKey}`;

    if (!bindings.length) {
        const assetRows = clipRows(source.asset_plan);
        const assetId = String(assetRows.find(plan => String(plan.entity_id || "") === String(record(targetSubject!.entityRef).id || "")
            || String(plan.id || "") === String(targetSubject!.id || "")
            || String(plan.id || "") === String(record(targetSubject!.entityRef).id || ""))?.id
            || assetRows.find(plan => String(plan.entity_id || "") === nodeId)?.id
            || assetRows.find(plan => String(plan.kind || plan.asset_kind || "") === "character"
                && clipRows(plan.shot_ids).some(shotId => segmentShotIds.has(String(shotId || ""))))?.id
            || String(targetSubject!.id || ""));
        const identity = {
            id: `picture:${String(targetSubject!.id || "")}:${encodeURIComponent(projectId)}:${encodeURIComponent(nodeId)}`,
            assetId,
            sourceNode: { projectId, nodeId },
            selection: { mode: "node_selection" },
            provides: ["identity"],
            retain: ["identity"],
            exclude: ["pose"],
            applicableState: {},
            defaultFor: ["identity"],
        };
        targetSubject!.pictureBindings = [identity];
        bindings.push(identity);
    }

    const selectedMatches = (binding: Record<string, unknown>) => {
        const selection = record(binding.selection);
        if (String(selection.mode || "") !== "selected_result") return false;
        const candidates = new Set([String(selection.resultId || ""), String(selection.storageKey || ""), String(binding.storageKey || "")]);
        return [resultId, storageKey, imageKey, String(image.outfit || "")].some(key => key && candidates.has(key));
    };
    let look = clipRows(targetSubject!.pictureBindings).find(selectedMatches);
    if (!look) {
        look = {
            id: `picture:${String(targetSubject!.id || "")}:${encodeURIComponent(projectId)}:${encodeURIComponent(nodeId)}:look:${encodeURIComponent(imageKey)}`,
            assetId: String(clipRows(targetSubject!.pictureBindings).find(binding => String(binding.assetId || ""))?.assetId || ""),
            sourceNode: { projectId, nodeId },
            selection: { mode: "selected_result", resultId },
            // 角色节点上的一套造型就是这个角色在这张镜头里的身份图（造型解决「这个人是谁」），服装与状态随之带出。
            provides: ["identity", "clothing"],
            retain: ["character identity, face, costume and visual state"],
            exclude: ["pose, camera angle, background, and unrelated composition"],
            applicableState: {},
            defaultFor: [],
        };
        targetSubject!.pictureBindings = [...clipRows(targetSubject!.pictureBindings), look];
    }

    for (const shot of shots) {
        if (!segmentShotIds.has(String(shot.id || ""))) continue;
        for (const usage of clipRows(shot.subject_usages)) {
            if (index.byId(String(usage.subjectId || "")) !== requestedSubject || onlyShotId && usage.presentation !== "visible") continue;
            if (replacementSubjectId) usage.subjectId = String(targetSubject!.id || "");
            usage.pictureBindingMode = "explicit";
            usage.pictureBindingIds = [String(look!.id || "")];
        }
    }

    if (op.fromStorageKey || Array.isArray(record(segment.referenceOverrides).lookOverrides)) {
        const current = record(segment.referenceOverrides);
        const currentOverrides = clipRows(current.lookOverrides);
        const nextOverrides = currentOverrides.filter(row => String(row.subjectId || "") !== String(targetSubject!.id || ""));
        if (op.fromStorageKey && op.fromStorageKey !== storageKey) nextOverrides.push({ subjectId: String(targetSubject!.id || ""), fromStorageKey: String(op.fromStorageKey || ""), toStorageKey: storageKey });
        segment.referenceOverrides = {
            ...current,
            mode: String(current.mode || "auto"),
            order: Array.isArray(current.order) ? current.order.map(String) : [],
            disabled: Array.isArray(current.disabled) ? current.disabled.map(String) : [],
            lookOverrides: nextOverrides,
        };
    }
    source.segments = segments;
}

/** 段全局换位：source.segments 数组顺序就是编号与成片顺序；只重排，不改段内容。 */
export function reorderDirectorSegments(draft: EpisodeProductionData, op: Op<"reorder_director_segments">) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    const segments = (Array.isArray(draft.director.source.segments) ? draft.director.source.segments : []).map(record);
    if (new Set(op.ids.map(String)).size !== op.ids.length) throw new Error("段顺序不能重复 ID");
    if (op.ids.length !== segments.length) throw new Error("段顺序必须覆盖全部段");
    const byId = new Map(segments.map(item => [String(item.id || ""), item]));
    if (op.ids.some(item => !byId.has(String(item)))) throw new Error("段顺序引用了不存在的段");
    if (op.shotIds) {
        const shots = (Array.isArray(draft.director.source.shots) ? draft.director.source.shots : []).map(record);
        const shotById = new Map(shots.map(item => [String(item.id || ""), item]));
        if (new Set(op.shotIds.map(String)).size !== op.shotIds.length) throw new Error("镜头顺序不能重复 ID");
        if (op.shotIds.length !== shots.length) throw new Error("镜头顺序必须覆盖全部镜头");
        if (op.shotIds.some(item => !shotById.has(String(item)))) throw new Error("镜头顺序引用了不存在的镜头");
        draft.director.source.shots = op.shotIds.map(item => shotById.get(String(item)));
    }
    draft.director.source.segments = op.ids.map(item => byId.get(String(item)));
    draft.director.sourceHash = directorHash(draft.director.source);
    draft.director.artifacts = draft.director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
    projectDirector(draft);
}

export function repartitionClips(draft: EpisodeProductionData, op: Op<"repartition_director_clips">, ctx: Pick<EditContext, "assertTargetsIdle">) {
    if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) throw new Error("SUBJECT_SOURCE_VERSION_REQUIRED: 仅 Subject Prompt v2 可重组 Clip");
    const { previousIds, renamed } = repartitionDirectorClips(draft.director, op);
    ctx.assertTargetsIdle("CLIP", previousIds);
    // Keep each side on its physical row even if more than half of one side moves.
    for (const [from, to] of renamed) {
        const group = draft.clipGroups.find(item => item.id === from);
        if (group) group.id = to;
        const models = draft.settings.h3Models;
        if (Object.hasOwn(models, from)) {
            models[to] = models[from];
            delete models[from];
        }
    }
    projectDirector(draft);
}

export function changeSegmentSubject(
    draft: EpisodeProductionData,
    op: Op<"set_segment_subject_look" | "set_segment_subject_replacement">,
    ctx: Pick<EditContext, "db" | "canvasId">,
) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    const index = lookSubjectIndex(clipRows(draft.director.source.subject_registry));
    assertLookBaseline(draft.director, op, index);
    if (op.type === "set_segment_subject_look" && op.shotLooks) {
        const ids = op.shotLooks.map(row => row.shotId);
        if (new Set(ids).size !== ids.length) throw new Error("SEGMENT_LOOK_SHOT_DUPLICATE: 每个镜头只能指定一套造型");
        for (const row of op.shotLooks) applySegmentSubjectLook(ctx.db, ctx.canvasId() || "", draft.director, { ...op, storageKey: row.storageKey }, index, row.shotId);
    } else applySegmentSubjectLook(ctx.db, ctx.canvasId() || "", draft.director, op, index);
    draft.director.sourceHash = directorHash(draft.director.source);
    projectDirector(draft);
}

/** Validate and normalize the authored entries before persisting policy.
 * A supplied canvas address identifies the row to verify; it is not an
 * alternate writable reference list. */
function normalizeReferenceAdditions(existing: Record<string, any>, op: Op<"set_segment_reference_policy">, ctx: EditContext) {
    const ordinary = (ref: Record<string, any>) => !["storyboard", "keyframe"].includes(String(ref.role));
    const current = new Map(clipRows(existing.referenceBindings).map(ref => [String(ref.id), ref]));
    return (op.additions || []).map(ref => {
        const id = String(ref.id || ""), key = String(ref.storageKey || "");
        const prior = current.get(id);
        if (!id || !ordinary(ref) || prior && !ordinary(prior)) throw new Error("CLIP_REFERENCE_ROLE_MISMATCH");
        if (key && key !== prior?.storageKey && !ctx.db.getMediaFile(key)) throw new Error("CLIP_REFERENCE_MEDIA_MISSING: 参考素材尚未入库");
        const next = { ...prior, ...Object.fromEntries(Object.entries(ref).filter(([, value]) => value !== undefined)) };
        if (ref.mediaBinding === "fixed_archive") {
            delete next.sourceNodeId;
            delete next.resultSelectionPolicy;
            delete next.pictureBindingId;
        } else if (ref.sourceNodeId) delete next.mediaBinding;
        if (!referencePolicyMediaKey(next)) throw new Error("CLIP_REFERENCE_MEDIA_MISSING: 参考素材缺少归档身份");
        if (op.additionsMode === "append" && prior && referencePolicyMediaKey(prior) !== referencePolicyMediaKey(next))
            throw new Error("CLIP_REFERENCE_SLOT_OCCUPIED: 新增参考的槽位已被另一素材占用");
        return next;
    });
}

export function setSegmentReferencePolicy(draft: EpisodeProductionData, op: Op<"set_segment_reference_policy">, ctx: EditContext) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    if (op.referenceBaseline && !op.canvasEdit) throw new Error("CLIP_REFERENCE_BASELINE_REQUIRES_ADDRESS");
    const replace = op.canvasEdit && op.additionsMode === "replace";
    const append = op.canvasEdit && op.additionsMode === "append" && !op.mode && !op.order && !op.disabled && !op.excluded && op.additions?.length;
    const restore = op.mode === "auto" && !op.additionsMode && !op.order && !op.disabled && !op.additions && !op.excluded;
    if (op.canvasEdit && !append && !restore && (op.mode !== "manual" || !op.order || !replace && (op.additions || op.excluded || op.additionsMode))) {
        throw new Error("CLIP_REFERENCE_REPLACE_REQUIRED");
    }
    // Resolve old Studio requests against the current transaction too.
    let address = op.canvasEdit;
    if (!address && op.mode !== "auto") {
        const group = draft.clipGroups.find(item => item.id === op.segmentId);
        const projectId = ctx.owner.kind === "canvas" ? ctx.owner.id : ctx.canvasId();
        if (group?.nodeId && group.segmentId && projectId) {
            address = { projectId, nodeId: group.nodeId, segmentId: group.segmentId, expectedCanvasRevision: Number(ctx.db.getCanvasProjectRevision(projectId)) };
        }
    }
    const target = address ? canvasForClipEdit(draft, op.segmentId, address, ctx, op.referenceBaseline) : undefined;
    const beforePolicy = record(clipRows(draft.director.source.segments).find(row => row.id === op.segmentId)?.referenceOverrides);
    const normalized = (replace || append) && target ? {
        ...op, ...(append ? { mode: beforePolicy.mode === "manual" ? "manual" as const : "auto" as const } : {}),
        additions: normalizeReferenceAdditions(target.existing, op, ctx),
    } : op;
    setSegmentReferenceOverrides(draft.director, normalized);
    draft.director.sourceHash = directorHash(draft.director.source);
    projectDirector(draft);
    if (!target) return;

    const { project, existing, group } = target;
    // Omitted authored additions are removed before applying the new policy.
    // Leave legacy canvas-only bindings alone until they are explicitly removed.
    const retained = new Set((normalized.additions || []).map(ref => String(ref.id)));
    const rowKey = (ref: Record<string, any>) => JSON.stringify([ref.id, referencePolicyMediaKey(ref)]);
    const retired = new Set(replace ? clipRows(beforePolicy.additions).filter(ref => !retained.has(String(ref.id))).map(rowKey) : []);
    let baseline = clipRows(existing.referenceBindings).filter(ref => !retired.has(rowKey(ref)));
    let requestedOrder = Array.isArray(existing.referenceOrder) ? existing.referenceOrder.map(String) : [];
    if (restore) {
        // Release only the old policy's disables. Keep independent disabled rows as they were,
        // and recover eligible derived rows after discarding the old exclusions.
        const source = draft.director.source;
        const derived = deriveSegmentReferenceBindings(source, draft.director, op.segmentId, group.shotIds, clipRows(source.shots)).bindings.filter(ref => ref.storageKey);
        const wasDisabled = new Set(Array.isArray(beforePolicy.disabled) ? beforePolicy.disabled : []);
        baseline = mergeAutoReferenceBindings(baseline.map(ref => wasDisabled.has(ref.id) ? { ...ref, enabled: true } : ref), derived);
        requestedOrder = [...derived.map(ref => ref.id), ...clipRows(beforePolicy.additions).map(ref => ref.id), ...requestedOrder];
    }
    const projected = applySegmentReferenceOverrides({ referenceBindings: baseline, referenceOrder: requestedOrder },
        draft.director.source.segments, op.segmentId, existing.h3CharacterGroups);
    const referenceBindings = projected.referenceBindings;
    const referenceOrder = restore || append && normalized.mode === "auto"
        ? clipReferenceOrder(requestedOrder, referenceBindings.map((r: Record<string, any>) => String(r.id)), existing.h3CharacterGroups)
        : projected.referenceOrder;
    const refsChanged = canonicalProduction(referenceOrder) !== canonicalProduction(existing.referenceOrder)
        || canonicalProduction(referenceBindings) !== canonicalProduction(existing.referenceBindings);
    const patch: Record<string, unknown> = refsChanged ? { referenceBindings, referenceOrder } : {};
    if (ctx.supersededClipPromptTarget !== op.segmentId
        && (refsChanged || record(existing.productionClipProjection).referencePromptBaseline)) {
        // Even an explicitly saved equivalent reference list may repair a stale
        // witness. Evaluate it with the same conservative authoring rules.
        Object.assign(patch, referencePromptEditPatch(project, existing, { ...existing, ...patch }));
    }
    if (!Object.keys(patch).some(key => canonicalProduction(patch[key]) !== canonicalProduction(existing[key]))) return;
    if ((refsChanged || Object.hasOwn(patch, "prompt")) && (existing.resultStorageKey || existing.result)) patch.inputOutdated = true;
    ctx.db.applyCanvasProjectOperations(project.id, Number(project.revision), [{
        type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!, patch,
    }], { operationId: `${crypto.randomUUID()}:clip-references`, runtimeWrite: true, withinTransaction: true,
        deferredCommits: ctx.canvasCommits, source: { kind: "system", clientId: "production:clip-references", label: "保存 Clip 参考与图片编号" } });
}

export function setBoundary(draft: EpisodeProductionData, op: Op<"set_director_boundary">) {
    if ([op.boundary.tailFrame, op.boundary.motionContext, op.boundary.videoContinuation].filter(Boolean).length > 1) throw new Error("段间承接方式必须互斥");
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    const segments = Array.isArray(draft.director.source.segments) ? draft.director.source.segments.map(record) : [];
    const index = segments.findIndex(item => String(item.id || "") === op.boundary.from);
    if (index < 0 || String(segments[index + 1]?.id || "") !== op.boundary.to) throw new Error("连续性边界必须连接相邻 Segment");
    const prior = draft.director.boundaries.find(item => item.from === op.boundary.from && item.to === op.boundary.to);
    const changed = Boolean(prior?.tailFrame) !== op.boundary.tailFrame || Boolean(prior?.motionContext) !== op.boundary.motionContext
        || Boolean(prior?.videoContinuation) !== Boolean(op.boundary.videoContinuation);
    draft.director.boundaries = [...draft.director.boundaries.filter(item => item.from !== op.boundary.from), op.boundary];
    if (changed) {
        draft.director.executionAuthorized = false;
        // The source clip supplies media; only the consuming clip changes input.
        draft.director.artifacts = draft.director.artifacts.map(artifact => artifact.kind === "h3" && artifact.targetId === op.boundary.to ? { ...artifact, status: "stale" as const } : artifact);
    }
}

export function setSegmentGroup(draft: EpisodeProductionData, op: Op<"set_director_segment_group">, ctx: Pick<EditContext, "assertTargetsIdle">) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    ctx.assertTargetsIdle("CLIP", [op.segmentId, ...op.removeSegmentIds]);
    regroupDirectorSegment(draft.director, op.segmentId, op.shotIds, op.removeSegmentIds);
    projectDirector(draft);
}

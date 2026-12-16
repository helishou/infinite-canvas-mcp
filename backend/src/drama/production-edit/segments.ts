import { repartitionDirectorClips, rows as clipRows } from "../clip-storyboard.js";
import { subjectShotWindows } from "@basketikun/canvas-agent/drama/subject-assembly";

import { canonicalProduction, isSubjectPromptAssembly, type EpisodeProductionData, type DirectorProduction, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";

import { directorHash, projectDirector } from "../director.js";
import { applySegmentReferenceOverrides, clipReferenceOrder, remapEditedClipPictureTags } from "../clip-inputs.js";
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
    // additions 按稳定 binding id 去重；同一 storageKey 也只保留一条，避免重复占 Picture 槽位。
    // append（默认）= 制作台追加；replace = 画布手工编辑后的全量清单，删除的绑定才会被移除。
    const sourceRows = op.additionsMode === "replace"
        ? (op.additions || [])
        : [...(Array.isArray(current.additions) ? current.additions : []), ...(op.additions || [])];
    const byId = new Map<string, Record<string, unknown>>();
    const seenKeys = new Set<string>();
    for (const row of sourceRows) {
        const binding = record(row), id = String(binding.id || "");
        const key = String(binding.storageKey || "");
        const identity = op.canvasEdit ? [key, binding.role, binding.usage, binding.subjectId].join("\0") : key;
        if (!id || !key || seenKeys.has(identity) || byId.has(id)) continue;
        byId.set(id, binding);
        seenKeys.add(identity);
    }
    const additions = [...byId.values()];
    const withAdditions = additions.length ? { additions } : {};
    // excluded：画布 replace 全量清单语义下，本次没有送进 additions 的派生绑定视为已删除。
    // 调用方也可显式传 excluded（与 replace 同批）；append 模式只增不删，传了才记。
    // 排除按绑定快照整行存，投影时按 id/assetId/storageKey 认身份——binding id 会随派生口径漂移，
    // 只认 id 会漏掉同图换 id 的派生行。
    const excludedRows = (op.additionsMode === "replace" || op.excluded !== undefined)
        ? [...(Array.isArray(current.excluded) ? current.excluded : []), ...(op.excluded || [])]
        : (Array.isArray(current.excluded) ? current.excluded : []);
    const additionIds = new Set(additions.map(binding => String(binding.id || "")));
    const additionKeys = new Set(additions.map(binding => String(binding.storageKey || "")).filter(Boolean));
    const excludedById = new Map<string, Record<string, unknown>>();
    const excludedKeys = new Set<string>();
    for (const row of excludedRows) {
        const binding = record(row), id = String(binding.id || ""), key = String(binding.storageKey || "");
        const assetId = String(binding.assetId || "");
        if (!id && !key && !assetId) continue;
        // 已被本次清单重新加入的同一张图不再排除；替换时 bindingId 沿用但 storageKey 已换，
        // 旧行必须保留在 excluded 里（投影按 storageKey 认旧图，不会误杀新图）。
        if (key && additionKeys.has(key)) continue;
        if (!key && id && additionIds.has(id)) continue;
        if (id) excludedById.set(id, binding);
        if (key) excludedKeys.add(key);
        if (assetId) excludedKeys.add(`asset:${assetId}`);
        if (!id && !key && assetId) excludedById.set(`asset:${assetId}`, binding);
    }
    const excluded = [...excludedById.values()].filter(binding => String(binding.storageKey || "") || String(binding.assetId || ""));
    const withExcluded = excluded.length ? { excluded } : {};
    if (op.mode === "auto") {
        // 恢复自动排序/启停，但不丢弃用户显式加入的绑定（它们是创作内容，不是排序策略）；删除排除一并清除，派生图回来。
        if (additions.length) segments[index].referenceOverrides = { mode: "auto", order: [], disabled: [], ...withAdditions };
        else delete segments[index].referenceOverrides;
    } else {
        const order = op.order !== undefined ? op.order.map(String) : Array.isArray(current.order) ? current.order.map(String) : [];
        const disabled = op.disabled !== undefined ? op.disabled.map(String) : Array.isArray(current.disabled) ? current.disabled.map(String) : [];
        segments[index].referenceOverrides = { ...(current.lookOverrides ? { lookOverrides: current.lookOverrides } : {}),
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

function applySegmentSubjectLook(db: BackendDatabase, episodeCanvasId: string, director: DirectorProduction, op: SegmentSubjectLookOperation) {
    const source = record(director.source);
    const segments = clipRows(source.segments);
    const segmentIndex = segments.findIndex(segment => String(segment.id || "") === String(op.segmentId || ""));
    if (segmentIndex < 0) throw new Error(`SEGMENT_LOOK_SEGMENT_UNKNOWN: 段 ${op.segmentId} 不存在于当前源稿`);
    const segment = segments[segmentIndex];
    const shots = clipRows(source.shots);
    const segmentShotIds = new Set(clipRows(segment.shot_ids).map(row => String(row || "")));
    const subjectRows = clipRows(source.subject_registry);

    const subjectIds = (subject: Record<string, unknown>) => {
        const ids = new Set<string>([String(subject.id || "")]);
        const entityRef = record(subject.entityRef);
        if (entityRef.id) ids.add(String(entityRef.id));
        const sharedAssetId = String(entityRef.sharedAssetId || entityRef.assetId || subject.sharedAssetId || subject.assetId || "");
        if (sharedAssetId) ids.add(sharedAssetId);
        for (const binding of clipRows(subject.pictureBindings)) {
            const nodeId = String(record(binding.sourceNode).nodeId || "");
            if (nodeId) ids.add(nodeId);
        }
        return ids;
    };
    const findSubject = (wanted: string) => {
        const wantedId = String(wanted || "");
        return subjectRows.find(subject => {
            const ids = subjectIds(subject);
            return ids.has(wantedId)
                || [...ids].some(id => id.endsWith(`_${wantedId}`))
                || ids.has(`SHARED_${wantedId}`)
                || [...ids].some(id => id.endsWith(`SHARED_${wantedId}`));
        });
    };
    const subjectUsedInSegment = (subject: Record<string, unknown>) => {
        const ids = subjectIds(subject);
        return shots.some(shot => segmentShotIds.has(String(shot.id || ""))
            && clipRows(shot.subject_usages).some(usage => ids.has(String(usage.subjectId || ""))));
    };

    const requestedSubject = findSubject(op.subjectId);
    if (!requestedSubject || !subjectUsedInSegment(requestedSubject)) {
        throw new Error(`SEGMENT_LOOK_SUBJECT_UNKNOWN: 主体 ${op.subjectId} 不在段 ${op.segmentId} 的镜头中`);
    }
    const replacementSubjectId = String(op.replacementSubjectId || "");
    const targetSubject = replacementSubjectId ? findSubject(replacementSubjectId) : requestedSubject;
    if (replacementSubjectId && !targetSubject) {
        throw new Error(`SEGMENT_LOOK_SUBJECT_UNKNOWN: 替换主体 ${replacementSubjectId} 不存在于当前源稿`);
    }

    const bindings = clipRows(targetSubject!.pictureBindings);
    const sourceNodeInfo = bindings.map(binding => record(binding.sourceNode)).find(binding => String(binding.nodeId || ""))
        || { projectId: episodeCanvasId, nodeId: String(record(targetSubject!.entityRef).id || "") };
    const projectId = String(sourceNodeInfo.projectId || episodeCanvasId);
    let nodeId = String(sourceNodeInfo.nodeId || "");
    if (!nodeId) throw new Error(`SEGMENT_LOOK_SUBJECT_UNKNOWN: 主体 ${targetSubject!.id} 无法定位角色节点`);
    const targetSubjectIds = subjectIds(targetSubject!);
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
        return candidates.has(resultId) || candidates.has(storageKey) || candidates.has(imageKey) || candidates.has(String(image.outfit || ""));
    };
    let look = clipRows(targetSubject!.pictureBindings).find(selectedMatches);
    if (!look) {
        look = {
            id: `picture:${String(targetSubject!.id || "")}:${encodeURIComponent(projectId)}:${encodeURIComponent(nodeId)}:look:${encodeURIComponent(imageKey)}`,
            assetId: String(clipRows(targetSubject!.pictureBindings).find(binding => String(binding.assetId || ""))?.assetId || ""),
            sourceNode: { projectId, nodeId },
            selection: { mode: "selected_result", resultId },
            provides: ["clothing"],
            retain: ["character costume and visual state"],
            exclude: ["face, pose, camera angle, background, and unrelated composition"],
            applicableState: {},
            defaultFor: [],
        };
        targetSubject!.pictureBindings = [...clipRows(targetSubject!.pictureBindings), look];
    }

    const requestedIds = subjectIds(requestedSubject);
    for (const shot of shots) {
        if (!segmentShotIds.has(String(shot.id || ""))) continue;
        for (const usage of clipRows(shot.subject_usages)) {
            if (!requestedIds.has(String(usage.subjectId || ""))) continue;
            if (replacementSubjectId) usage.subjectId = String(targetSubject!.id || "");
            usage.pictureBindingMode = "explicit";
            usage.pictureBindingIds = [String(look!.id || "")];
        }
    }

    if (op.fromStorageKey) {
        const current = record(segment.referenceOverrides);
        const currentOverrides = clipRows(current.lookOverrides);
        const nextOverrides = currentOverrides.filter(row => String(row.subjectId || "") !== String(targetSubject!.id || "")
            || String(row.fromStorageKey || "") !== String(op.fromStorageKey || ""));
        nextOverrides.push({ subjectId: String(targetSubject!.id || ""), fromStorageKey: String(op.fromStorageKey || ""), toStorageKey: storageKey });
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
    applySegmentSubjectLook(ctx.db, ctx.canvasId() || "", draft.director, op);
    draft.director.sourceHash = directorHash(draft.director.source);
    projectDirector(draft);
}

/** H3 sends an explicit replacement list. Studio only changes ordering
 * and enablement; it must not replace media or recreate group snapshots. */
function replaceClipReferences(existing: Record<string, any>, op: Op<"set_segment_reference_policy">, ctx: EditContext) {
    const ordinary = (ref: Record<string, any>) => !["storyboard", "keyframe"].includes(String(ref.role));
    const existingBindings = clipRows(existing.referenceBindings);
    const current = new Map(existingBindings.map(ref => [String(ref.id), ref]));
    const excluded = new Set((op.excluded || []).map(ref => String(ref.id || "") + "\0" + String(ref.storageKey || "")));
    const nextBindings = new Map(existingBindings.filter(ref => !ordinary(ref) || !excluded.has(String(ref.id || "") + "\0" + String(ref.storageKey || "")))
        .map(ref => [String(ref.id), ref]));
    for (const ref of op.additions || []) {
        const id = String(ref.id || ""), key = String(ref.storageKey || "");
        if (!id || !ordinary(ref) || current.has(id) && !ordinary(current.get(id)!)) throw new Error("CLIP_REFERENCE_ROLE_MISMATCH");
        const prior = current.get(id);
        if (key && key !== prior?.storageKey && !ctx.db.getMediaFile(key)) throw new Error("CLIP_REFERENCE_MEDIA_MISSING: 参考素材尚未入库");
        // Preserve untouched selection metadata and explicit same-media roles.
        nextBindings.set(id, { ...prior, ...Object.fromEntries(Object.entries(ref).filter(([, value]) => value !== undefined)) });
    }
    const referenceOrder = clipReferenceOrder(op.order!, nextBindings.keys(), existing.h3CharacterGroups);
    const disabled = op.disabled && new Set(op.disabled);
    const referenceBindings = referenceOrder.filter(id => nextBindings.has(id)).map(id => {
        const binding = nextBindings.get(id)!;
        return disabled ? { ...binding, enabled: !disabled.has(id) } : binding;
    });
    return { referenceBindings, referenceOrder };
}

export function setSegmentReferencePolicy(draft: EpisodeProductionData, op: Op<"set_segment_reference_policy">, ctx: EditContext) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    const replace = op.canvasEdit && op.additionsMode === "replace";
    if (op.canvasEdit && (op.mode !== "manual" || !op.order || !replace && (op.additions || op.excluded || op.additionsMode))) {
        throw new Error("CLIP_REFERENCE_REPLACE_REQUIRED");
    }
    setSegmentReferenceOverrides(draft.director, op);
    draft.director.sourceHash = directorHash(draft.director.source);
    projectDirector(draft);

    // Legacy Studio clients omit the canvas address. Resolve the exact formal
    // row under the production write transaction, not a previous UI preview.
    let address = op.canvasEdit;
    if (!address) {
        const group = draft.clipGroups.find(item => item.id === op.segmentId);
        const projectId = ctx.owner.kind === "canvas" ? ctx.owner.id : ctx.canvasId();
        if (!group?.nodeId || !group.segmentId || !projectId || op.mode === "auto") return;
        address = { projectId, nodeId: group.nodeId, segmentId: group.segmentId, expectedCanvasRevision: Number(ctx.db.getCanvasProjectRevision(projectId)) };
    }
    const { project, existing, group } = canvasForClipEdit(draft, op.segmentId, address, ctx);
    const { referenceOrder, referenceBindings } = replace
        ? replaceClipReferences(existing, op, ctx)
        : applySegmentReferenceOverrides({ referenceBindings: clipRows(existing.referenceBindings) }, draft.director.source.segments, op.segmentId, existing.h3CharacterGroups);
    if (canonicalProduction(referenceOrder) === canonicalProduction(existing.referenceOrder)
        && canonicalProduction(referenceBindings) === canonicalProduction(existing.referenceBindings)) return;
    const patch: Record<string, unknown> = { referenceBindings, referenceOrder };
    const prompt = remapEditedClipPictureTags(project, existing, { ...existing, ...patch });
    if (prompt !== (existing.prompt || "")) patch.prompt = prompt;
    if (existing.resultStorageKey || existing.result) patch.inputOutdated = true;
    ctx.db.applyCanvasProjectOperations(project.id, Number(project.revision), [{
        type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!, patch,
    }], { operationId: `${crypto.randomUUID()}:clip-references`, runtimeWrite: true, withinTransaction: true,
        deferredCommits: ctx.canvasCommits, source: { kind: "system", clientId: "production:clip-references", label: "保存 Clip 参考与图片编号" } });
}

export function setBoundary(draft: EpisodeProductionData, op: Op<"set_director_boundary">) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    const segments = Array.isArray(draft.director.source.segments) ? draft.director.source.segments.map(record) : [];
    const index = segments.findIndex(item => String(item.id || "") === op.boundary.from);
    if (index < 0 || String(segments[index + 1]?.id || "") !== op.boundary.to) throw new Error("连续性边界必须连接相邻 Segment");
    draft.director.boundaries = [...draft.director.boundaries.filter(item => item.from !== op.boundary.from), op.boundary];
    draft.director.executionAuthorized = false;
    draft.director.artifacts = draft.director.artifacts.map(artifact => artifact.kind === "h3" && artifact.targetId === op.boundary.from ? { ...artifact, status: "stale" as const } : artifact);
}

export function setSegmentGroup(draft: EpisodeProductionData, op: Op<"set_director_segment_group">) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    regroupDirectorSegment(draft.director, op.segmentId, op.shotIds, op.removeSegmentIds);
    projectDirector(draft);
}

import { rebuildDirectorSceneStoryboard, replaceDirectorSceneStoryboard } from "../scene-storyboard.js";
import { editDirectorShot } from "../shot-edit.js";
import { replaceDirectorClipStoryboard, rows as clipRows } from "../clip-storyboard.js";
import crypto from "node:crypto";
import fs from "node:fs";

import { canonicalProduction, isSubjectPromptAssembly, type EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";
import { isH3NodeType } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";

import { projectDirector } from "../director.js";
import { formalStoryboardTrack, remapEditedClipPictureTags } from "../clip-inputs.js";
import { archiveDirectorScene, deleteDirectorClip, restoreDirectorScene } from "../production-scene-archive.js";
import { type EditContext, type Op } from "./contract.js";
import { ensurePictureTagsForBindings } from "./prompt.js";
import { compileReferenceSubmission } from "@basketikun/canvas-agent/reference-contract";

export function archiveScene(
    draft: EpisodeProductionData,
    op: Op<"archive_director_scene">,
    ctx: Pick<EditContext, "db" | "owner" | "canvasCommits" | "assertTargetsIdle">,
) {
    if (!op.confirmed) throw new Error("SCENE_DELETE_CONFIRMATION_REQUIRED: 必须先确认删除场次");
    return archiveDirectorScene({ db: ctx.db, owner: ctx.owner, draft, sceneId: op.sceneId,
        expectedCanvasRevision: op.expectedCanvasRevision, canvasCommits: ctx.canvasCommits,
        assertTargetsIdle: targets => ctx.assertTargetsIdle("SCENE", targets) });
}

export function restoreScene(
    draft: EpisodeProductionData,
    op: Op<"restore_director_scene">,
    ctx: Pick<EditContext, "db" | "owner" | "canvasCommits">,
) {
    return restoreDirectorScene({ db: ctx.db, owner: ctx.owner, draft,
        archiveId: op.archiveId, expectedCanvasRevision: op.expectedCanvasRevision, canvasCommits: ctx.canvasCommits });
}

export function removeClip(
    draft: EpisodeProductionData,
    op: Op<"delete_director_clip">,
    ctx: Pick<EditContext, "db" | "owner" | "canvasCommits" | "assertTargetsIdle">,
) {
    if (!op.confirmed) throw new Error("CLIP_DELETE_CONFIRMATION_REQUIRED: 必须先确认删除 Clip");
    return deleteDirectorClip({ db: ctx.db, owner: ctx.owner, draft, segmentId: op.segmentId,
        expectedCanvasRevision: op.expectedCanvasRevision, canvasCommits: ctx.canvasCommits,
        assertTargetsIdle: targets => ctx.assertTargetsIdle("CLIP", targets) });
}

export function bindSegment(draft: EpisodeProductionData, op: Op<"bind_director_segment">, ctx: Pick<EditContext, "canvasNode">) {
    const group = draft.clipGroups.find(item => item.id === op.targetId);
    const node = ctx.canvasNode(op.nodeId);
    if (!group || !isH3NodeType(String(node.type))) throw new Error("Segment 或 H3 节点不属于当前制作");
    // 允许外部 Agent 绑定：不再要求 segment 已预先登记在 H3 节点的 segments 列表中。
    group.nodeId = op.nodeId; group.segmentId = op.segmentId;
    projectDirector(draft);
}

export function canvasForClipEdit(draft: EpisodeProductionData, targetId: string,
    address: { projectId: string; nodeId: string; segmentId: string; expectedCanvasRevision: number },
    ctx: Pick<EditContext, "owner" | "canvasId" | "db">) {
    const projectId = ctx.owner.kind === "canvas" ? ctx.owner.id : ctx.canvasId();
    const group = draft.clipGroups.find(item => item.id === targetId);
    if (projectId !== address.projectId || !group || group.nodeId !== address.nodeId || group.segmentId !== address.segmentId) {
        throw new Error("CLIP_STORYBOARD_CANVAS_BINDING_MISMATCH: H3 Clip 与制作稿的归属不一致");
    }
    const project = ctx.db.getCanvasProject(projectId);
    const node = clipRows(project?.nodes).find(node => node.id === group.nodeId);
    const existing = clipRows(node?.metadata?.segments).find(item => item.id === group.segmentId);
    if (!project || !existing || existing.productionClipProjection?.targetId !== targetId) {
        throw new Error("CLIP_STORYBOARD_CANVAS_BINDING_MISMATCH: H3 Clip 与制作稿的归属不一致");
    }
    if (Number(project.revision) !== address.expectedCanvasRevision) {
        throw Object.assign(new Error("画布版本已变化，请刷新后重试"), { code: "CLIP_CANVAS_REVISION_CHANGED" });
    }
    return { project, existing, group };
}

/** Remove optional Clip anchors without rebuilding or modifying formal Shots. */
function detachClipFrames(draft: EpisodeProductionData, op: Op<"replace_director_clip_storyboard">,
    ctx: Pick<EditContext, "db" | "owner" | "canvasId" | "canvasCommits">) {
    if (!op.patch || !op.canvasEdit || !op.removedStoryboardBindingIds?.length || op.segment || op.shotInputs || op.keyframeBindings) {
        throw new Error("CLIP_FRAME_REMOVE_INVALID: 缺少有效的 Clip 关键帧解除关联操作");
    }
    const { project, existing, group } = canvasForClipEdit(draft, op.segmentId, op.canvasEdit, ctx);
    const ids = new Set(op.removedStoryboardBindingIds);
    const before = clipRows(existing.referenceBindings);
    const formalTrack = formalStoryboardTrack(draft, group, existing,
        Array.isArray(project.referenceCatalog) ? project.referenceCatalog : []);
    const used = new Set([...clipRows(existing.storyboardShots), ...(formalTrack?.storyboardShots || [])]
        .map(slot => String(slot.referenceBindingId || "")));
    const detached = new Set<string>();
    const referenceBindings = before.filter(ref => {
        const id = String(ref.id || "");
        if (!ids.has(id) || used.has(id) || !["storyboard", "keyframe"].includes(ref.role)
            || (ref.mediaType || "image") !== "image") return true;
        detached.add(id);
        return false;
    });
    if (detached.size !== ids.size) {
        throw new Error("CLIP_FRAME_REMOVE_CONFLICT: 图片不存在或已关联镜头，请刷新后在对应镜头解除分镜图");
    }
    const patch: Record<string, unknown> = { referenceBindings };
    if (Array.isArray(existing.referenceOrder)) patch.referenceOrder = existing.referenceOrder.filter((id: string) => !ids.has(id));
    if (typeof existing.prompt === "string") {
        let authored = existing.prompt;
        let rebuildLegend = false;
        // Only strip the exact generated header. Never delete authored references
        // or let an old ordinal silently point at a different image.
        const newline = authored.indexOf("\n");
        if (authored.startsWith("参考图对应：") && newline >= 0) {
            const body = authored.slice(newline + 1);
            const currentSlots = compileReferenceSubmission(project, { ...existing, prompt: "" }).references;
            if (ensurePictureTagsForBindings(body, currentSlots) === authored) {
                authored = body;
                rebuildLegend = true;
            }
        }
        const next = { ...existing, ...patch };
        const prompt = remapEditedClipPictureTags(project, { ...existing, prompt: authored }, next);
        patch.prompt = rebuildLegend ? ensurePictureTagsForBindings(prompt,
            compileReferenceSubmission(project, { ...next, prompt: "" }).references) : prompt;
    }
    if (existing.resultStorageKey || existing.result) patch.inputOutdated = true;
    ctx.db.applyCanvasProjectOperations(op.canvasEdit.projectId, op.canvasEdit.expectedCanvasRevision,
        [{ type: "update_h3_segment", nodeId: group.nodeId!, segmentId: group.segmentId!, patch }], {
            operationId: `${crypto.randomUUID()}:clip-frame-detach`, runtimeWrite: true, withinTransaction: true,
            deferredCommits: ctx.canvasCommits, source: { kind: "system", clientId: "production:clip-storyboard", label: "解除 Clip 关键帧关联" },
        });
}

export function writeClipStoryboard(
    draft: EpisodeProductionData,
    op: Op<"replace_director_clip_storyboard">,
    ctx: Pick<EditContext, "db" | "mediaHash" | "owner" | "canvasId" | "canvasCommits">,
) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    if (!op.shots.length) return detachClipFrames(draft, op, ctx);
    if (op.canvasEdit) canvasForClipEdit(draft, op.segmentId, op.canvasEdit, ctx);
    replaceDirectorClipStoryboard(draft.director, op);
    for (const binding of op.keyframeBindings || []) {
        if (!binding.storageKey) continue;
        const media = ctx.db.getMediaFile(binding.storageKey);
        if (!media || !fs.existsSync(media.filePath)) continue;
        const asset = draft.director.assets[binding.assetId];
        if (asset) {
            asset.sha256 = ctx.mediaHash(media.filePath);
            asset.status = "generated";
        }
    }
    if (!isSubjectPromptAssembly(draft.director.source)) {
        const group = draft.clipGroups.find(item => item.id === op.segmentId);
        for (const shotId of group?.shotIds || []) {
            const binding = op.keyframeBindings?.find(item => item.shotId === shotId);
            const input = draft.director.shotInputs[shotId];
            const nodeId = binding?.nodeId || binding?.containerNodeId || group?.nodeId;
            if (binding?.storageKey && nodeId) {
                draft.keyframes[shotId] = { nodeId, storageKey: binding.storageKey, sourceVersion: 0 };
                delete draft.keyframeReviews[shotId];
            } else if (binding || input?.keyframePolicy === "none" || !input?.keyframeAssetId) {
                delete draft.keyframes[shotId];
                delete draft.keyframeReviews[shotId];
            }
        }
    }
    projectDirector(draft);
    const group = draft.clipGroups.find(item => item.id === op.segmentId);
    const projectId = ctx.owner.kind === "canvas" ? ctx.owner.id : ctx.canvasId();
    const project = projectId ? ctx.db.getCanvasProject(projectId) : null;
    if (!group?.nodeId || !group.segmentId || !projectId || !project) throw new Error("CLIP_STORYBOARD_CANVAS_BINDING_MISSING: Clip 未绑定唯一的 H3 节点");
    const node = (project.nodes as Array<Record<string, any>> || []).find(item => item.id === group.nodeId);
    const existing = (node?.metadata?.segments as Array<Record<string, any>> | undefined)?.find(item => item.id === group.segmentId);
    if (!existing || existing.productionClipProjection?.targetId !== group.id) throw new Error("CLIP_STORYBOARD_CANVAS_BINDING_MISMATCH: H3 Clip 与制作台绑定不一致");
    const removedStoryboardBindingIds = new Set(op.removedStoryboardBindingIds || []);
    const referenceBindings = (Array.isArray(existing.referenceBindings) ? existing.referenceBindings : []).filter((ref: Record<string, unknown>) =>
        !(removedStoryboardBindingIds.has(String(ref.id || "")) && ref.mediaType === "image" && ref.role === "storyboard"));
    const storyboard = formalStoryboardTrack(draft, group, removedStoryboardBindingIds.size ? { ...existing, referenceBindings } : existing,
        Array.isArray(project.referenceCatalog) ? project.referenceCatalog : []);
    if (!storyboard) throw new Error("CLIP_STORYBOARD_SOURCE_INVALID: 无法从正式 Shot 生成 H3 分镜轨");
    const storyboardPatch: Record<string, unknown> = {
        ...(referenceBindings.length !== (Array.isArray(existing.referenceBindings) ? existing.referenceBindings.length : 0) ? { referenceBindings } : {}),
        ...storyboard };
    if (typeof existing.prompt === "string") {
        const prompt = remapEditedClipPictureTags(project, existing, { ...existing, ...storyboardPatch });
        if (prompt !== existing.prompt) storyboardPatch.prompt = prompt;
    }
    if (canonicalProduction(existing.storyboardShots || []) !== canonicalProduction(storyboard.storyboardShots)
        || canonicalProduction(existing.referenceBindings || []) !== canonicalProduction(storyboardPatch.referenceBindings || existing.referenceBindings || [])
        || Number(existing.duration || 0) !== storyboard.duration || existing.storyboardModeEnabled !== true
        || referenceBindings.length !== (Array.isArray(existing.referenceBindings) ? existing.referenceBindings.length : 0)
        || storyboardPatch.prompt !== undefined) {
        if (op.canvasEdit && (existing.resultStorageKey || existing.result)) storyboardPatch.inputOutdated = true;
        ctx.db.applyCanvasProjectOperations(projectId, Number(project.revision || 0), [{ type: "update_h3_segment", nodeId: group.nodeId, segmentId: group.segmentId, patch: storyboardPatch }], {
            operationId: `${crypto.randomUUID()}:clip-storyboard-writeback`, runtimeWrite: true, withinTransaction: true, deferredCommits: ctx.canvasCommits,
            source: { kind: "system", clientId: "production:clip-storyboard", label: "同步制作分镜轨" },
        });
    }
}

export function replaceSceneStoryboard(draft: EpisodeProductionData, op: Op<"replace_director_scene_storyboard">) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    replaceDirectorSceneStoryboard(draft.director, op);
    projectDirector(draft);
}

export function rebuildSceneStoryboard(draft: EpisodeProductionData, op: Op<"rebuild_director_scene_storyboard">) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    rebuildDirectorSceneStoryboard(draft.director, op);
    projectDirector(draft);
}

export function editStoryboardShot(
    draft: EpisodeProductionData,
    op: Op<"edit_director_shot">,
    ctx: Pick<EditContext, "canvasId" | "owner" | "db" | "canvasCommits" | "assertTargetsIdle">,
) {
    if (!draft.director) throw new Error("缺少导演源稿");
    if (op.action === "delete") {
        const segment = clipRows(draft.director.source.segments).find(row => row.shot_ids?.includes(op.shotId));
        if (segment?.shot_ids?.length === 1) {
            const projectId = ctx.canvasId() || (ctx.owner.kind === "canvas" ? ctx.owner.id : undefined);
            const project = projectId ? ctx.db.getCanvasProject(projectId) : null;
            return deleteDirectorClip({ db: ctx.db, owner: ctx.owner, draft, segmentId: String(segment.id), expectedCanvasRevision: Number(project?.revision || 0), canvasCommits: ctx.canvasCommits, assertTargetsIdle: targets => ctx.assertTargetsIdle("CLIP", targets) });
        }
    }
    const beforeIds = clipRows(draft.director.source.shots).map(shot => String(shot.id));
    editDirectorShot(draft.director, op);
    const afterIds = new Set(clipRows(draft.director.source.shots).map(shot => String(shot.id)));
    for (const id of beforeIds) if (!afterIds.has(id)) { delete draft.keyframes[id]; delete draft.keyframeReviews[id]; }
    projectDirector(draft); return;
}

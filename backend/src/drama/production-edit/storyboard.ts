import { rebuildDirectorSceneStoryboard, replaceDirectorSceneStoryboard } from "../scene-storyboard.js";
import { editDirectorShot } from "../shot-edit.js";
import { replaceDirectorClipStoryboard, rows as clipRows } from "../clip-storyboard.js";
import crypto from "node:crypto";
import fs from "node:fs";

import { canonicalProduction, isSubjectPromptAssembly, type EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";
import { isH3NodeType } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";

import { directorHash, projectDirector } from "../director.js";
import { formalStoryboardTrack } from "../clip-inputs.js";
import { imageStorageKey } from "../reference-storage.js";
import { selectedVideoArchiveDigest } from "../../canvas/archived-media-digest.js";
import { archiveDirectorScene, deleteDirectorClip, restoreDirectorScene } from "../production-scene-archive.js";
import { type EditContext, type Op } from "./contract.js";
import { segmentExecutionIndex } from "../segment-execution.js";
import { clipReferencePolicyBaseline, isClipStoryboardFrame, referencePromptEditPatch } from "@basketikun/canvas-agent/reference-contract";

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
    ctx: Pick<EditContext, "owner" | "canvasId" | "db">, referenceBaseline?: string) {
    const projectId = ctx.owner.kind === "canvas" ? ctx.owner.id : ctx.canvasId();
    const group = draft.clipGroups.find(item => item.id === targetId);
    if (projectId !== address.projectId || !group || group.nodeId !== address.nodeId || group.segmentId !== address.segmentId) {
        throw new Error("CLIP_STORYBOARD_CANVAS_BINDING_MISMATCH: H3 Clip 与制作稿的归属不一致");
    }
    const project = ctx.db.getCanvasProject(projectId);
    const anchor = project && segmentExecutionIndex(project.nodes, ctx.owner, { targetIds: new Set([targetId]) }).byTarget.get(targetId);
    if (!project || !anchor || anchor.nodeId !== group.nodeId || anchor.segmentId !== group.segmentId) {
        throw new Error("CLIP_STORYBOARD_CANVAS_BINDING_MISMATCH: H3 Clip 与制作稿的归属不一致");
    }
    const existing = anchor.clip as Record<string, any>;
    if (referenceBaseline) {
        const source = clipRows(draft.director?.source.segments).find(row => row.id === targetId);
        if (!source || referenceBaseline !== clipReferencePolicyBaseline(existing, source)) {
            throw Object.assign(new Error("本段参考顺序、素材或来源策略已变化，请核对最新参考再保存"), { code: "CLIP_CANVAS_REVISION_CHANGED" });
        }
    }
    if (address.expectedCanvasRevision > Number(project.revision) || !referenceBaseline && Number(project.revision) !== address.expectedCanvasRevision) {
        throw Object.assign(new Error("画布版本已变化，请刷新后重试"), { code: "CLIP_CANVAS_REVISION_CHANGED" });
    }
    return { project, existing, group };
}

/** Remove optional Clip anchors without rebuilding or modifying formal Shots. */
function detachClipFrames(draft: EpisodeProductionData, op: Op<"replace_director_clip_storyboard">,
    ctx: Pick<EditContext, "db" | "owner" | "canvasId" | "canvasCommits" | "supersededClipPromptTarget">) {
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
        if (!ids.has(id) || used.has(id) || !isClipStoryboardFrame(ref)) return true;
        detached.add(id);
        return false;
    });
    if (detached.size !== ids.size) {
        throw new Error("CLIP_FRAME_REMOVE_CONFLICT: 图片不存在或已关联镜头，请刷新后在对应镜头解除分镜图");
    }
    const patch: Record<string, unknown> = { referenceBindings };
    if (Array.isArray(existing.referenceOrder)) patch.referenceOrder = existing.referenceOrder.filter((id: string) => !ids.has(id));
    if (typeof existing.prompt === "string" && ctx.supersededClipPromptTarget !== op.segmentId) {
        Object.assign(patch, referencePromptEditPatch(project, existing, { ...existing, ...patch }));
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
    ctx: Pick<EditContext, "db" | "mediaHash" | "owner" | "canvasId" | "canvasCommits" | "supersededClipPromptTarget">,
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
    if (ctx.supersededClipPromptTarget !== op.segmentId) {
        Object.assign(storyboardPatch, referencePromptEditPatch(project, existing, { ...existing, ...storyboardPatch }));
    }
    if (canonicalProduction(existing.storyboardShots || []) !== canonicalProduction(storyboard.storyboardShots)
        || canonicalProduction(existing.referenceBindings || []) !== canonicalProduction(storyboardPatch.referenceBindings || existing.referenceBindings || [])
        || Number(existing.duration || 0) !== storyboard.duration || existing.storyboardModeEnabled !== true
        || referenceBindings.length !== (Array.isArray(existing.referenceBindings) ? existing.referenceBindings.length : 0)
        || storyboardPatch.prompt !== undefined || storyboardPatch.productionClipProjection !== undefined) {
        if (op.canvasEdit && (existing.resultStorageKey || existing.result)) storyboardPatch.inputOutdated = true;
        ctx.db.applyCanvasProjectOperations(projectId, Number(project.revision || 0), [{ type: "update_h3_segment", nodeId: group.nodeId, segmentId: group.segmentId, patch: storyboardPatch }], {
            operationId: `${crypto.randomUUID()}:clip-storyboard-writeback`, runtimeWrite: true, withinTransaction: true, deferredCommits: ctx.canvasCommits,
            source: { kind: "system", clientId: "production:clip-storyboard", label: "同步制作分镜轨" },
        });
    }
}

const asRecord = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const asRows = (value: unknown): Array<Record<string, any>> => Array.isArray(value) ? value.map(asRecord) : [];
const asText = (value: unknown): string => String(value ?? "").trim();
const shortHash = (value: string): string => crypto.createHash("sha256").update(value).digest("hex").slice(0, 8);

/**
 * MCP 拆镜写入后的资产桥接：分镜设计的场景在写入同批次登记 scene_registry / asset_plan(kind=scene)
 * / subject_registry，并把画布实体节点与共享源节点的真图同步到可派生的资产位置。
 * 只填空、不覆盖已有场景卡与用户手工图片；共享源按稳定来源身份对齐，不按名称猜测。
 */
export function alignStoryboardSceneAssets(
    director: NonNullable<EpisodeProductionData["director"]>,
    op: { sceneId: string; shots: Array<Record<string, any>> },
    ctx: Pick<EditContext, "db" | "owner" | "canvasId">,
) {
    const source = asRecord(director.source);
    const canvasId = asText(ctx.canvasId() || (ctx.owner.kind === "canvas" ? ctx.owner.id : ""));
    const canvas = canvasId ? ctx.db.getCanvasProject(canvasId) : null;
    const sceneNodes = new Map<string, Record<string, any>>();
    for (const node of asRows(canvas?.nodes)) {
        const md = asRecord(node.metadata);
        const entity = asRecord(md.productionEntity);
        const entityId = asText(entity.entityId);
        if (entityId && (String(entity.kind || "") === "scene" || node.type === "scene")) sceneNodes.set(entityId, node);
    }
    const shots = asRows(op.shots);
    const scriptRows = asRows(source.script_scenes);
    const readableSceneName = (value: unknown, sceneId: string) => {
        const name = asText(value);
        return name && name !== sceneId && !/^(?:entity(?:-scene)?|env|scene|asset|shared|script)-[a-z0-9-]+(?:#[0-9]+)?$/i.test(name) ? name : "";
    };
    const syncArchivedAsset = (assetId: string, plan: Record<string, any> | undefined, key: string) => {
        if (!key) return false;
        const old = asRecord(asRecord(director.assets)[assetId]);
        // This bridge supplies missing projections, not a new media selection.
        // Never change an existing selected result or a manually adopted image.
        if (old.storageKey && old.storageKey !== key) return false;
        const media = ctx.db.getMediaFile(key);
        if (!media || (media.mimeType && !media.mimeType.toLowerCase().startsWith("image/"))) return false;
        const digest = selectedVideoArchiveDigest(media);
        if (!digest) return false;
        if (old.storageKey === key && old.sha256 === digest && old.version && ["generated", "approved", "rejected"].includes(old.status)) return true;
        const { evidence: _evidence, selectedResult: _selection, generationTaskId: _task, sha256: _sha, ...base } = old;
        asRecord(director.assets)[assetId] = { ...base, version: asText(old.version || plan?.version) || "v1", storageKey: key, sha256: digest, status: "generated" };
        return true;
    };
    const planRows = asRows(source.asset_plan);
    const registryRows = asRows(source.scene_registry);
    const subjectRows = asRows(source.subject_registry);
    const sceneAssetByEntity = new Map<string, string>();
    const touchedSceneIds = [...new Set(shots.map(shot => asText(shot.scene_id || shot.source_scene_id || op.sceneId)).filter(Boolean))];

    for (const sceneId of touchedSceneIds) {
        const node = sceneNodes.get(sceneId);
        const md = asRecord(node?.metadata);
        const reg = registryRows.find(row => asText(row.id) === sceneId);
        const sceneShots = shots.filter(shot => asText(shot.scene_id || shot.source_scene_id || op.sceneId) === sceneId);
        const designed = (sceneShots.map(shot => asText(shot.imagePrompt || shot.visual || shot.action)).find(Boolean) || "").slice(0, 600);
        const existingPlan = planRows.find(row => asText(row.kind || row.asset_kind).toLowerCase() === "scene" && asText(row.entity_id || row.entityId) === sceneId);
        const script = scriptRows.find(row => asText(row.scene_id || row.id) === sceneId || asText(row.id) === op.sceneId);
        const sceneName = [md.sceneName, reg?.name, existingPlan?.asset_name, existingPlan?.name, node?.title,
            script?.scene_name, script?.heading, script?.title].map(value => readableSceneName(value, sceneId)).find(Boolean) || "";
        if (!existingPlan && !sceneName) continue;
        const assetId = asText(existingPlan?.id || existingPlan?.asset_id) || `asset-scene-${shortHash(sceneId)}`;
        sceneAssetByEntity.set(sceneId, assetId);

        if (sceneName && !existingPlan) {
            planRows.push({
                id: assetId, kind: "scene", entity_id: sceneId, asset_name: sceneName,
                description: designed, purpose: designed, depends_on: [],
                version: "v1", status: "planned",
            });
        }
        if (sceneName && !reg) registryRows.push({ id: sceneId, name: sceneName, location: sceneName, ...(designed ? { description: designed } : {}) });
        else if (reg && !asText(reg.description) && designed) reg.description = designed;

        if (!subjectRows.some(row => asText(row.kind).toLowerCase() === "scene" && asText(asRecord(row.entityRef).id) === sceneId)) {
            const subjectId = sceneId;
            const key = imageStorageKey(md);
            subjectRows.push({
                id: subjectId, kind: "scene",
                entityRef: { ownerKind: ctx.owner.kind, ownerId: ctx.owner.id, kind: "scene", id: sceneId },
                pictureBindings: key ? [{
                    id: `pb-${subjectId}`, assetId,
                    sourceNode: { projectId: canvasId, nodeId: asText(node?.id) },
                    selection: { mode: "node_selection" },
                    provides: ["environment"], retain: [], exclude: [],
                    applicableState: {}, defaultFor: ["environment"],
                }] : [],
            });
        }
        const key = imageStorageKey(md);
        if (!asRecord(existingPlan?.sharedSource).sourceNodeId && syncArchivedAsset(assetId, existingPlan, key) && !existingPlan) {
            planRows[planRows.length - 1].status = "ready";
        }
    }

    for (const shot of shots) {
        const shotId = asText(shot.id);
        const assetId = sceneAssetByEntity.get(asText(shot.scene_id || shot.source_scene_id || op.sceneId));
        if (!shotId || !assetId) continue;
        const input = asRecord(director.shotInputs[shotId]);
        if (!asText(input.sceneAssetId)) director.shotInputs[shotId] = { keyframePolicy: "none", assetIds: [], ...input, sceneAssetId: assetId } as any;
    }

    // 共享源真图按稳定来源身份同步：分集实体节点是 write-through 引用，图在共享画布 canonical 节点上。
    const relevant = new Set<string>(touchedSceneIds);
    for (const shot of shots) {
        const input = asRecord(director.shotInputs[asText(shot.id)]);
        for (const value of [...(Array.isArray(shot.characters) ? shot.characters : []),
            ...(Array.isArray(shot.props) ? shot.props : []), ...(Array.isArray(input.assetIds) ? input.assetIds : []), input.sceneAssetId]) {
            const key = asText(typeof value === "object" && value ? value.id || value.character_id || value.asset_id : value);
            if (key) relevant.add(key);
        }
        for (const usage of asRows(shot.subject_usages)) {
            const subject = subjectRows.find(row => row.id === usage.subjectId);
            if (!subject) continue;
            relevant.add(asText(asRecord(subject.entityRef).id));
            for (const binding of asRows(subject.pictureBindings)) relevant.add(asText(binding.assetId));
        }
    }
    const sharedByProject = new Map<string, Array<Record<string, any>>>();
    for (const plan of planRows) {
        const ref = asRecord(plan.sharedSource);
        const sourceProjectId = asText(ref.sourceProjectId);
        const sourceNodeId = asText(ref.sourceNodeId);
        const assetId = asText(plan.id || plan.asset_id);
        if (!sourceProjectId || !sourceNodeId || !assetId || (!relevant.has(assetId) && !relevant.has(asText(plan.entity_id || plan.entityId)))) continue;
        let nodes = sharedByProject.get(sourceProjectId);
        if (!nodes) {
            nodes = asRows(ctx.db.getCanvasProject(sourceProjectId)?.nodes);
            sharedByProject.set(sourceProjectId, nodes);
        }
        const matches = nodes.filter(node => asText(node.id) === sourceNodeId);
        const kind = asText(plan.kind || plan.asset_kind);
        if (matches.length !== 1 || (matches[0].type && matches[0].type !== kind)) continue;
        const key = imageStorageKey(asRecord(matches[0].metadata), kind);
        syncArchivedAsset(assetId, plan, key);
    }

    // Directly authored rows explicitly specify who is visible, voice-only,
    // and which physical environment/props are required. Resolve stable IDs
    // into the existing Subject contract; missing or ambiguous identity must
    // be actionable before saving, while missing media remains preflight work.
    for (const shot of asRows(source.shots).filter(row => row.referenceAuthority === "explicit" && shots.some(raw => raw.id === row.id))) {
        const input = asRecord(director.shotInputs[asText(shot.id)]);
        const fail = (kind: string, key: string): never => {
            throw new Error(`AUTHORED_REFERENCE_IDENTITY: 镜头 ${shot.title || shot.id} 的 ${kind} ${key} 未登记或身份不唯一；请先登记明确稳定 ID`);
        };
        const subjectFor = (kind: "character" | "scene" | "prop", key: string) => {
            const matchingPlans = planRows.filter(plan => asText(plan.kind || plan.asset_kind) === kind
                && [asText(plan.id || plan.asset_id), asText(plan.entity_id || plan.entityId)].includes(key));
            const entityIds = new Set(matchingPlans.map(plan => asText(plan.entity_id || plan.entityId || plan.id || plan.asset_id)));
            const exact = subjectRows.filter(subject => subject.kind === kind && asText(subject.id) === key);
            const candidates = exact.length ? exact : subjectRows.filter(subject => subject.kind === kind &&
                (asText(asRecord(subject.entityRef).id) === key || entityIds.has(asText(asRecord(subject.entityRef).id))));
            if (candidates.length > 1) fail(kind, key);
            if (candidates.length === 1) return candidates[0];
            const registry = kind === "character" ? asRows(source.character_registry) : kind === "scene" ? registryRows : [];
            const entityId = registry.some(row => asText(row.id) === key) ? key : entityIds.size === 1 ? [...entityIds][0] : "";
            if (!entityId || subjectRows.some(subject => asText(subject.id) === entityId)) fail(kind, key);
            const plan = matchingPlans.length === 1 ? matchingPlans[0] : undefined;
            const assetId = asText(plan?.id || plan?.asset_id);
            const ownerAsset = asRecord(asRecord(director.assets)[assetId]);
            const shared = asRecord(plan?.sharedSource);
            const projectId = asText(shared.sourceProjectId || ownerAsset.projectId || canvasId), nodeId = asText(shared.sourceNodeId || ownerAsset.nodeId);
            const purpose = kind === "character" ? "identity" : kind === "scene" ? "environment" : "prop";
            const subject = {
                id: entityId, kind, entityRef: { ownerKind: ctx.owner.kind, ownerId: ctx.owner.id, kind: kind === "prop" ? "asset" : kind, id: entityId },
                pictureBindings: assetId && projectId && nodeId ? [{
                    id: `pb-${entityId}`, assetId, sourceNode: { projectId, nodeId },
                    selection: { mode: "node_selection" }, provides: [purpose], retain: [], exclude: [], applicableState: {}, defaultFor: [purpose],
                }] : [],
            };
            subjectRows.push(subject);
            return subject;
        };
        const usages: Array<Record<string,unknown>> = [];
        const add = (kind: "character" | "scene" | "prop", key: string, presentation: "visible" | "offscreen_voice" | "state_context") => {
            const subject = subjectFor(kind, key);
            const old = usages.find(usage => usage.subjectId === subject.id);
            if (old && old.presentation !== presentation) fail(kind, key);
            if (!old) usages.push({ subjectId: subject.id, presentation, pictureBindingMode: presentation === "offscreen_voice" ? "explicit" : "default",
                pictureBindingIds: [], referencePurpose: presentation === "offscreen_voice" ? [] : [kind === "character" ? "identity" : kind === "scene" ? "environment" : "prop"] });
            return asText(asRecord(subject.entityRef).id);
        };
        shot.characters = [...new Set((shot.characters || []).map((id: string) => add("character", id, "visible")))];
        shot.offscreen_character_ids = [...new Set((shot.offscreen_character_ids || []).map((id: string) => add("character", id, "offscreen_voice")))];
        const sceneKey = asText(input.sceneAssetId || shot.scene_id);
        const sceneEntity = add("scene", sceneKey, "state_context");
        const scenePlans = planRows.filter(plan => asText(plan.kind || plan.asset_kind) === "scene" && asText(plan.entity_id || plan.entityId) === sceneEntity);
        const selectedScenePlan = scenePlans.find(plan => asText(plan.id || plan.asset_id) === sceneKey) || (scenePlans.length === 1 ? scenePlans[0] : undefined);
        input.sceneAssetId = selectedScenePlan ? asText(selectedScenePlan.id || selectedScenePlan.asset_id) : sceneEntity;
        // Preserve exact asset ID (used by the rest of the production system);
        // resolve a Subject/entity ID into a unique formal asset, never name-match.
        input.assetIds = [...new Set((input.assetIds || []).map((key: string) => {
            const entityId = add("prop", key, "visible");
            const candidates = planRows.filter(plan => asText(plan.kind || plan.asset_kind) === "prop"
                && [entityId, key].includes(asText(plan.entity_id || plan.entityId || plan.id || plan.asset_id)));
            const direct = planRows.find(plan => asText(plan.kind || plan.asset_kind) === "prop" && asText(plan.id || plan.asset_id) === key);
            const plan = direct || (candidates.length === 1 ? candidates[0] : undefined);
            if (!plan) fail("prop", key);
            return asText(plan!.id || plan!.asset_id);
        }))];
        shot.subject_usages = usages;
    }

    source.asset_plan = planRows;
    source.scene_registry = registryRows;
    source.subject_registry = subjectRows;
    director.sourceHash = directorHash(source);
}

export function replaceSceneStoryboard(
    draft: EpisodeProductionData,
    op: Op<"replace_director_scene_storyboard">,
    ctx: Pick<EditContext, "db" | "owner" | "canvasId">,
) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    replaceDirectorSceneStoryboard(draft.director, op);
    alignStoryboardSceneAssets(draft.director, op, ctx);
    projectDirector(draft);
}

export function rebuildSceneStoryboard(
    draft: EpisodeProductionData,
    op: Op<"rebuild_director_scene_storyboard">,
    ctx: Pick<EditContext, "db" | "owner" | "canvasId">,
) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    rebuildDirectorSceneStoryboard(draft.director, op);
    alignStoryboardSceneAssets(draft.director, op, ctx);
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

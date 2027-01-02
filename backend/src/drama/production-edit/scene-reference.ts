import crypto from "node:crypto";
import { isSubjectPromptAssembly, resolveSubjectPictureBindingIds, pictureBindingPurposes, type EpisodeProductionData } from "@basketikun/canvas-agent/drama/production-contract";
import { referencePromptEditPatch } from "@basketikun/canvas-agent/reference-contract";
import { rows } from "../clip-storyboard.js";
import { projectDirector } from "../director.js";
import { deriveSegmentReferenceBindings } from "../segment-reference-bindings.js";
import { entityStorageMap } from "../reference-storage.js";
import { segmentExecutionIndex } from "../segment-execution.js";
import { clipReferenceOrder, applySegmentReferenceOverrides } from "../clip-inputs.js";
import { type EditContext, type Op, refreshSource } from "./contract.js";

type Row = Record<string, any>;
const str = (v: unknown) => String(v ?? "");
const obj = (v: unknown): Row => v && typeof v === "object" && !Array.isArray(v) ? v as Row : {};
const sceneRole = (r: Row) => ["scene", "environment"].includes(str(r.role)) && !["first_frame", "last_frame"].includes(str(r.usage));
const assetKey = (r: Row) => str(r.id || r.asset_id);
const isScene = (r: Row) => str(r.kind || r.asset_kind) === "scene";

/** Scene identity is independent of the script occurrence (scene_id/source_scene_id).
 * Replace the concrete environment and its effective Picture without rewriting story or text. */
export function setSegmentSceneReference(draft: EpisodeProductionData, op: Op<"set_segment_scene_reference">, ctx: EditContext) {
    const d = draft.director;
    if (!d || !isSubjectPromptAssembly(d.source)) throw new Error("换场景需要 Subject Prompt v2 制作稿");
    const source = d.source;
    const segments = rows(source.segments);
    const segment = segments.find(s => s.id === op.segmentId);
    const membership = (segment?.shot_ids || []).map(String) as string[];
    const selected = new Set(op.shotIds);
    if (!segment || selected.size !== op.shotIds.length || !membership.length || op.shotIds.some(id => !membership.includes(id)))
        throw new Error("SCENE_REFERENCE_SCOPE: 镜头不属于当前段，未保存");
    if (segment.locked) throw new Error("当前段已锁定，请解锁后换场景");
    if(!ctx.sceneReferenceBatch) ctx.assertTargetsIdle("CLIP", [op.segmentId]);

    const plans = rows(source.asset_plan).filter(isScene);
    const plan = plans.find(p => assetKey(p) === op.assetId);
    if (!plan) throw new Error("SCENE_REFERENCE_ASSET_UNKNOWN: 请选择本集已登记的场景资产");
    const entityId = str(plan.entity_id || plan.entityId || op.assetId);
    const subjects = rows(source.subject_registry);
    const sceneSubjects = subjects.filter(s => s.kind === "scene" && s.entityRef?.kind === "scene");
    const candidates = sceneSubjects.filter(s => str(s.entityRef.id) === entityId);
    if (candidates.length > 1) throw new Error("SCENE_REFERENCE_AMBIGUOUS: 场景存在多个正式主体，请先核对共享来源");
    const subject = candidates[0];
    const usage: Row | undefined = subject && { subjectId: subject.id, presentation: "state_context", referencePurpose: ["environment"],
        pictureBindingMode: op.pictureBindingId ? "explicit" : "default", pictureBindingIds: op.pictureBindingId ? [op.pictureBindingId] : [],
        continuityFactIds: [], stateRequirements: [] };
    if (op.pictureBindingId) {
        const binding = rows(subject?.pictureBindings).find(b => b.id === op.pictureBindingId && str(b.assetId) === op.assetId);
        if (!binding || !pictureBindingPurposes(binding).includes("environment")) throw new Error("SCENE_REFERENCE_PICTURE_UNKNOWN: 图片不属于该场景环境");
    }
    if (subject && usage) {
        const bindings = rows(subject.pictureBindings);
        const selection = resolveSubjectPictureBindingIds(subject, usage);
        if (selection.issues.some(issue => issue.includes("歧义") || !issue.startsWith("缺少适用于 ")))
            throw new Error("SCENE_REFERENCE_PICTURE_AMBIGUOUS: " + selection.issues.join("；"));
        if (selection.bindingIds.some(id => str(bindings.find(b => b.id === id)?.assetId) !== op.assetId))
            throw new Error("SCENE_REFERENCE_ASSET_MISMATCH: 请选择该图片对应的场景资产");
    }

    const projectId = ctx.canvasId();
    const project = ctx.sceneReferenceBatch?.project ?? (projectId ? ctx.db.getCanvasProject(projectId) : undefined);
    const anchor = ctx.sceneReferenceBatch?.targets.get(op.segmentId) ?? (project ? segmentExecutionIndex(project.nodes, ctx.owner, { targetIds: new Set([op.segmentId]) }).byTarget.get(op.segmentId) : undefined);
    const existing = anchor?.clip as Row | undefined;
    const group = draft.clipGroups.find(g => g.id === op.segmentId);
    if (group?.nodeId && group.segmentId && !anchor) throw new Error("SCENE_REFERENCE_TARGET_UNBOUND: 请先恢复本段画布绑定");
    const shots = rows(source.shots);
    if (selected.size !== shots.filter(s => selected.has(str(s.id))).length) throw new Error("SCENE_REFERENCE_SCOPE: 目标镜头不存在或身份重复");
    const storageOverride = entityStorageMap(project?.nodes, source);
    const archivedChoice=ctx.sceneReferenceBatch?.choices.get(JSON.stringify([op.assetId,op.pictureBindingId]));
    if (ctx.sceneReferenceBatch && !archivedChoice) throw Error("SCENE_REFERENCE_BATCH_CHOICE_MISSING");
    if(archivedChoice){
        // Use exactly the resolver-verified archive. A local empty/stale shared
        // projection cannot replace the canonical chosen scene in a batch.
        storageOverride.set(op.assetId,archivedChoice.storageKey);
    }
    const derive = () => deriveSegmentReferenceBindings(source, d, op.segmentId, membership, shots, storageOverride, true).bindings.filter(sceneRole);
    const oldDerived = derive();
    const originalSourceHash = d.sourceHash;
    const originalSceneInputs = JSON.stringify(op.shotIds.map(id => d.shotInputs[id]));
    const oldSubjectIds = new Set(sceneSubjects.map(s => str(s.id)));
    for (const shot of shots.filter(s => selected.has(str(s.id)))) {
        const input = obj(d.shotInputs[str(shot.id)]);
        // scene_id still documents the narrative occurrence's environment. The
        // concrete environment was already modelled by sceneAssetId at split time.
        d.shotInputs[str(shot.id)] = { keyframePolicy: "none", ...input,
            sceneAssetId: op.assetId,
            assetIds: (Array.isArray(input.assetIds) ? input.assetIds : []).filter((id: string) => !plans.some(p => assetKey(p) === id || p.entity_id === id)),
        } as any;
        const usages = rows(shot.subject_usages).filter(u => !oldSubjectIds.has(str(u.subjectId)));
        if (usage && (rows(subject?.pictureBindings).length || shot.referenceAuthority === "explicit")) usages.unshift(structuredClone(usage));
        if (usage || Array.isArray(shot.subject_usages)) shot.subject_usages = usages;
        // Clear stale scene-name fallback; explicit sceneAssetId is authoritative.
        if (shot.hermesSceneName) delete shot.hermesSceneName;
    }
    const nextDerived = derive();
    const full = selected.size === membership.length;
    const targetDerived = nextDerived.filter(r => str(r.assetId) === op.assetId && (!op.pictureBindingId || r.pictureBindingId === op.pictureBindingId));
    if(archivedChoice && (targetDerived.length!==1||!targetDerived[0].storageKey||targetDerived[0].storageKey!==archivedChoice.storageKey))
        throw Error("SCENE_REFERENCE_PROJECTION_MISMATCH: 正式派生图片与归档选择不一致");
    if (!targetDerived.length) throw new Error("SCENE_REFERENCE_UNRESOLVED: 该场景没有可解析的正式环境图片绑定");
    const matches = (ref: Row, candidate: Row) => Boolean(
        ref.id === candidate.id || ref.pictureBindingId && ref.pictureBindingId === candidate.pictureBindingId && ref.subjectId === candidate.subjectId
        || !ref.pictureBindingId && ref.assetId && ref.assetId === candidate.assetId
        || !ref.pictureBindingId && !ref.assetId && ref.sourceNodeId && ref.sourceNodeId === candidate.sourceNodeId);
    const isOld = (ref: Row) => sceneRole(ref) && (full || oldDerived.some(row => matches(ref, row))) && !nextDerived.some(row => matches(ref, row));
    const policy = obj(segment.referenceOverrides);
    if (Array.isArray(segment.referenceBindings)) segment.referenceBindings = rows(segment.referenceBindings).filter(r => !isOld(r));
    const oldRefs = existing ? rows(existing.referenceBindings) : [];
    const obsolete = oldRefs.filter(isOld);
    const retiredIds = new Set([...obsolete.map(r => str(r.id)), ...oldDerived.filter(isOld).map(r => str(r.id))]);
    // Only scene additions/exclusions affected by the explicit choice are reset.
    // Character, prop, composition, audio and storyboard choices remain intact.
    const additions = rows(policy.additions).filter(r => !isOld(r) && !targetDerived.some(n => sceneRole(r) && matches(r, n)));
    const excluded = rows(policy.excluded).filter(r => !targetDerived.some(n => sceneRole(r) && matches(r, n)));
    const requestedIds = new Set([...targetDerived.map(r => str(r.id)), ...oldRefs.filter(r => targetDerived.some(n => sceneRole(r) && matches(r, n))).map(r => str(r.id))]);
    const disabled = (Array.isArray(policy.disabled) ? policy.disabled : []).map(String).filter((id: string) => !retiredIds.has(id) && !requestedIds.has(id));
    const order = (Array.isArray(policy.order) ? policy.order : []).map(String).filter((id: string) => !retiredIds.has(id));
    if (Object.keys(policy).length) segment.referenceOverrides = { ...policy, additions, excluded, disabled, order };
    refreshSource(d);
    if(!ctx.sceneReferenceBatch)projectDirector(draft);

    if (!project || !anchor || !existing) return; // formal source can be prepared later
    const keep = oldRefs.filter(r => !isOld(r));
    const desired = nextDerived.filter(r => r.storageKey && (requestedIds.has(str(r.id)) || oldRefs.some(old => sceneRole(old) && matches(old, r))));
    // Exact logical identities only; replace stale environment rows in their
    // existing location if possible, preserving all other pictures and order.
    const chosen = new Set<string>();
    const referenceBindings = keep.flatMap(r => {
        if (!sceneRole(r)) return [r];
        const next = desired.find(n => matches(r, n));
        if (!next) return [r];
        if (chosen.has(next.id)) return [];
        chosen.add(next.id);
        return [{ ...next, id: r.id || next.id, enabled: requestedIds.has(next.id) ? true : r.enabled !== false }];
    });
    const fresh = desired.filter(r => !chosen.has(r.id));
    const first = oldRefs.findIndex(isOld);
    referenceBindings.splice(first < 0 ? referenceBindings.length : Math.min(first, referenceBindings.length), 0, ...fresh);
    const oldOrder = Array.isArray(existing.referenceOrder) ? existing.referenceOrder.map(String) : oldRefs.map(r => str(r.id));
    const surviving = new Set(referenceBindings.map(r => str(r.id)));
    const oldToNew = new Map<string,string>();
    for (const old of oldRefs) {
        const mapped = referenceBindings.find(n => sceneRole(n) && matches(old, n));
        if (mapped) oldToNew.set(str(old.id), str(mapped.id));
    }
    const priorOrder = oldOrder.map((id: string) => oldToNew.get(id) || id).filter((id: string) => surviving.has(id) || !oldRefs.some(r=>str(r.id)===id));
    const insertion = obsolete.length ? oldOrder.indexOf(str(obsolete[0].id)) : -1;
    if (insertion >= 0) priorOrder.splice(insertion, 0, ...fresh.map(r=>str(r.id)));
    const ordered = clipReferenceOrder(priorOrder, referenceBindings.map(r => str(r.id)), existing.h3CharacterGroups);
    if (policy.mode === "manual") segment.referenceOverrides = { ...segment.referenceOverrides, order: ordered, disabled };
    refreshSource(d);
    const projected = applySegmentReferenceOverrides({ referenceBindings, referenceOrder: ordered }, segments, op.segmentId, existing.h3CharacterGroups);
    const patch: Row = { referenceBindings: projected.referenceBindings, referenceOrder: projected.referenceOrder,
        ...(existing.resultStorageKey || existing.result ? { inputOutdated: true } : {}) };
    Object.assign(patch, referencePromptEditPatch(project, existing, { ...existing, ...patch }));
    if(ctx.sceneReferenceBatch&&(originalSourceHash!==d.sourceHash||originalSceneInputs!==JSON.stringify(op.shotIds.map(id=>d.shotInputs[id]))))ctx.sceneReferenceBatch.changedSourceTargets.add(op.segmentId);
    if (originalSourceHash === d.sourceHash && originalSceneInputs === JSON.stringify(op.shotIds.map(id => d.shotInputs[id]))
        && JSON.stringify(existing.referenceBindings) === JSON.stringify(projected.referenceBindings) && JSON.stringify(existing.referenceOrder) === JSON.stringify(projected.referenceOrder)) return;
    const command={ type: "update_h3_segment", nodeId: anchor.nodeId, segmentId: anchor.segmentId, patch } as const;
    if(ctx.sceneReferenceBatch){ctx.sceneReferenceBatch.operations.push(command);return;}
    ctx.db.applyCanvasProjectOperations(project.id, Number(project.revision), [command],
        { operationId: crypto.randomUUID() + ":scene-reference", runtimeWrite: true, withinTransaction: true, deferredCommits: ctx.canvasCommits,
            source: { kind: "system", clientId: "production:scene-reference", label: "更换镜头场景参考" } });
}

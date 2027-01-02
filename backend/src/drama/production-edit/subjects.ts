import { initializeDirector } from "./source.js";
import { createManualDirectorAsset, deleteDirectorAsset } from "../director-asset-delete.js";
import { entityAliases } from "../entity-nodes.js";
import { searchSharedIdentityCandidates, resolveExactSharedIdentity, type SharedKind } from "../shared-identity.js";
import { checkedSource, SubjectSourceError } from "./subject-source.js";
import type { SharedSourceRecoveryCandidate } from "@basketikun/canvas-agent/drama/production-contract";
import { rows as clipRows } from "../clip-storyboard.js";
import crypto from "node:crypto";
import fs from "node:fs";

import { canonicalProduction, productionEntities, isSubjectPromptAssembly, type EpisodeProductionData, type DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";

import { directorHash, projectDirector } from "../director.js";
import { resolveCanvasImageReferenceNode } from "../../canvas/image-references.js";
import { sharedAssetNodeMatchesVerifiedSource } from "../shared-assets.js";
import { productionLayoutStableId } from "../production-layout-geometry.js";
import { sharedSubjectOutfitPictureBindings, sharedSubjectPictureBinding } from "../shared-subject-picture.js";
import { type EditContext, type Op, record, refreshSource } from "./contract.js";

function remapSubjectEntityReferences(source: Record<string, any>, kind: string, fromId: string, toId: string) {
    if (!fromId || !toId || fromId === toId) return;
    const objectKinds = kind === "prop" ? new Set(["asset", "prop"]) : new Set([kind]);
    const ledger = record(source.ledger);
    for (const fact of clipRows(ledger.facts)) if (objectKinds.has(String(fact.object_kind || "")) && String(fact.object_id || "") === fromId) fact.object_id = toId;
    for (const shot of clipRows(source.shots)) {
        if (kind === "scene" && String(shot.scene_id || "") === fromId) shot.scene_id = toId;
        if (kind !== "character") continue;
        if (Array.isArray(shot.characters)) shot.characters = shot.characters.map((item: unknown) => {
            if (typeof item === "string") return item === fromId ? toId : item;
            if (!item || typeof item !== "object" || Array.isArray(item)) return item;
            const value = item as Record<string, any>;
            if (String(value.id || "") === fromId) value.id = toId;
            if (String(value.character_id || "") === fromId) value.character_id = toId;
            return value;
        });
    }
    if (kind === "scene") for (const scene of clipRows(source.script_scenes)) {
        if (String(scene.scene_id || "") === fromId) scene.scene_id = toId;
        if (String(scene.sceneId || "") === fromId) scene.sceneId = toId;
    }
}
function clearSubjectEntityLedgerReferences(source: Record<string, any>, subject: Record<string, any>) {
    const entityRef = record(subject.entityRef);
    const kind = String(entityRef.kind || "");
    const entityId = String(entityRef.id || "");
    if (!kind || !entityId) return;
    const objectKinds = kind === "asset" ? new Set(["asset", "prop"]) : new Set([kind]);
    const ledger = record(source.ledger);
    const removedFacts = new Set(clipRows(ledger.facts).filter(fact => objectKinds.has(String(fact.object_kind || "")) && String(fact.object_id || "") === entityId)
        .map(fact => String(fact.id || "")).filter(Boolean));
    if (!removedFacts.size) return;
    const removedEvents = new Set(clipRows(ledger.events).filter(event => removedFacts.has(String(event.fact_id || ""))).map(event => String(event.id || "")).filter(Boolean));
    if (Array.isArray(ledger.facts)) ledger.facts = ledger.facts.filter((fact: Record<string, any>) => !removedFacts.has(String(fact.id || "")));
    if (Array.isArray(ledger.initial)) ledger.initial = ledger.initial.filter((item: Record<string, any>) => !removedFacts.has(String(item.fact_id || "")));
    if (Array.isArray(ledger.events)) ledger.events = ledger.events.filter((item: Record<string, any>) => !removedFacts.has(String(item.fact_id || "")));
    if (Array.isArray(ledger.requirements)) ledger.requirements = ledger.requirements.filter((item: Record<string, any>) => !removedFacts.has(String(item.fact_id || "")))
        .map((item: Record<string, any>) => ({ ...item, event_ids: Array.isArray(item.event_ids) ? item.event_ids.filter((id: unknown) => !removedEvents.has(String(id))) : item.event_ids }));
    if (Array.isArray(ledger.coverage)) ledger.coverage = ledger.coverage.map((item: Record<string, any>) => ({
        ...item,
        fact_ids: Array.isArray(item.fact_ids) ? item.fact_ids.filter((id: unknown) => !removedFacts.has(String(id))) : item.fact_ids,
        event_ids: Array.isArray(item.event_ids) ? item.event_ids.filter((id: unknown) => !removedEvents.has(String(id))) : item.event_ids,
    }));
}
/**
 * 旧绑定（可能指向本地导入的副本、另一个资产记录或另一张同媒体图片）在本集共享绑定落位后必须被顶掉，
 * 否则同一 Subject 会解析出两张一模一样的参考图。判据不能只看 assetId：本地导入会为同一实体再登记一条
 * 资产记录，assetId 不同但实体相同，旧绑定就会活下来。
 */
export function legacySharedBindingIds(director: DirectorProduction, bindings: Array<Record<string, any>>, assetId: string, entityId: string, boundNodeId: string, purpose: string) {
    const planEntityByAsset = new Map(clipRows(director.source.asset_plan)
        .map(plan => [String(plan.id || plan.asset_id || ""), String(plan.entity_id || "")]));
    const sharedStorageKey = String((director.assets as Record<string, any> | undefined)?.[assetId]?.storageKey || "");
    return new Set(bindings.filter(item => {
        if (item.selection?.mode === "selected_result") return false;
        if (String(item.sourceNode?.nodeId || "") === boundNodeId) return false;
        const itemAssetId = String(item.assetId || "");
        if (itemAssetId === assetId) return true;
        const itemEntityId = itemAssetId ? String(planEntityByAsset.get(itemAssetId) || "") : "";
        if (itemEntityId && itemEntityId === entityId) return true;
        const purposes = new Set((Array.isArray(item.provides) ? item.provides : []).map(String));
        // 本地导入的副本往往没有 entity_id（只登记了 canvas_scope），assetId 也对不上。
        // 这类“来源不明”的本地绑定只要占用了同一用途，就视为共享资产的副本让位。
        if (!itemEntityId && purposes.has(purpose)) return true;
        const itemStorageKey = String(item.storageKey || "");
        return Boolean(itemStorageKey && sharedStorageKey && itemStorageKey === sharedStorageKey);
    }).map(item => String(item.id || "")).filter(Boolean));
}
/** 把镜头/关键帧里选中的旧绑定改指到新绑定，保证替换后引用不断。 */
function remapSubjectPictureBindings(director: DirectorProduction, legacyIds: Set<string>, replacementId: string) {
    if (!legacyIds.size) return;
    const remap = (id: unknown) => legacyIds.has(String(id)) ? replacementId : String(id);
    for (const shot of clipRows(director.source.shots)) {
        for (const usage of clipRows(shot.subject_usages)) {
            if (Array.isArray(usage.pictureBindingIds)) usage.pictureBindingIds = [...new Set(usage.pictureBindingIds.map(remap))];
        }
        for (const frame of clipRows(shot.keyframes)) {
            const bySubject = frame.subjectPictureBindingIds && typeof frame.subjectPictureBindingIds === "object" ? frame.subjectPictureBindingIds as Record<string, unknown> : undefined;
            for (const [key, ids] of Object.entries(bySubject || {})) {
                if (Array.isArray(ids)) bySubject![key] = [...new Set(ids.map(remap))];
            }
        }
    }
}
/**
 * 共享来源绑定在同一 Subject 上存在时，用途重叠的本地副本绑定必须让位：共享画布才是本集的唯一参考来源。
 * 旧数据可能同时存着共享绑定与本地导入副本，任何一次 Subject 保存都要一并收敛。
 * 只针对本地绑定：`selected_result`（服装变体）与其他共享绑定保持原样。
 * 返回 旧绑定 id → 顶替它的共享绑定 id，供调用方改指镜头/关键帧引用。
 */
export function localBindingsShadowedByShared(director: DirectorProduction, bindings: Array<Record<string, any>>, canonicalNodeId = "") {
    const shadowed = new Map<string, string>();
    if (!bindings.length) return shadowed;
    const plans = clipRows(director.source.asset_plan);
    // A binding can carry a ":selection:<hash>" suffix when one subject selects several
    // images from the same shared asset. The suffix is a presentation key, not a different
    // asset: grouping must use the base asset id or the canonical binding looks unrelated
    // to the shared source and loses to a legacy copy.
    const baseAssetId = (value: unknown) => {
        const id = String(value || "");
        const cut = id.indexOf(":selection:");
        return cut < 0 ? id : id.slice(0, cut);
    };
    const sharedAssetIds = new Set(plans.filter(plan => plan.sharedSource && typeof plan.sharedSource === "object")
        .map(plan => String(plan.id || plan.asset_id || "")));
    if (!sharedAssetIds.size) return shadowed;
    const groups = new Map<string, Array<Record<string, any>>>();
    for (const binding of bindings) {
        const base = baseAssetId(binding.assetId);
        if (!sharedAssetIds.has(base)) continue;
        groups.set(base, [...(groups.get(base) || []), binding]);
    }
    for (const [assetId, group] of groups) {
        const plan = plans.find(item => String(item.id || item.asset_id || "") === assetId);
        const kind = String(plan?.kind || "");
        if (!["character", "scene", "prop"].includes(kind)) continue;
        // The binding that points at this episode's own stable entity node is canonical.
        // A copied legacy binding keeps the same asset id but another canvas's node id;
        // letting it win hides the canonical binding forever, and every workspace read
        // re-requests the same projection (a self-feeding prepare loop).
        const survivor = (canonicalNodeId ? group.find(item => String(item.sourceNode?.nodeId || "") === canonicalNodeId) : undefined)
            || group.find(item => item.selection?.mode !== "selected_result") || group[0];
        const survivorId = String(survivor.id || "");
        const survivorNode = String(survivor.sourceNode?.nodeId || "");
        for (const candidate of group) {
            const candidateId = String(candidate.id || "");
            if (!candidateId || candidateId === survivorId) continue;
            // Costume/variant selections are explicit user choices and stay untouched.
            if (candidate.selection?.mode === "selected_result") continue;
            if (String(candidate.sourceNode?.nodeId || "") === survivorNode) continue;
            shadowed.set(candidateId, survivorId);
        }
        // Legacy fallback: a local import of the same entity/storage under another asset id.
        const entityId = String(plan?.entity_id || plan?.id || plan?.asset_id || "");
        const purpose = kind === "scene" ? "environment" : kind === "prop" ? "prop" : "identity";
        for (const legacyId of legacySharedBindingIds(director, bindings, assetId, entityId, survivorNode, purpose)) {
            if (legacyId === survivorId || shadowed.has(legacyId)) continue;
            const legacy = bindings.find(item => String(item.id || "") === legacyId);
            if (legacy && baseAssetId(legacy.assetId) === assetId) continue;
            shadowed.set(legacyId, survivorId);
        }
    }
    return shadowed;
}
function ensureSharedSubjectPictureBinding(director: DirectorProduction, episodeId: string, canvasId: string, assetPlan: Record<string, any>, subjectId: string, sourceNode?: Record<string, any> | null): boolean {
    const kind = String(assetPlan.kind || "");
    const assetId = String(assetPlan.id || assetPlan.asset_id || "");
    const entityId = String(assetPlan.entity_id || assetPlan.id || assetPlan.asset_id || "");
    if (!assetId) return false;
    const entityRefKind = kind === "prop" ? "asset" : kind;
    const subject = clipRows(director.source.subject_registry).find(row => String(row.id || "") === subjectId
        || row.entityRef?.ownerKind === "episode" && row.entityRef?.ownerId === episodeId && row.entityRef?.kind === entityRefKind && String(row.entityRef?.id || "") === entityId);
    if (!subject) return false;
    const bindings = clipRows(subject.pictureBindings);
    const binding = sharedSubjectPictureBinding(subject, assetPlan, episodeId, canvasId);
    const outfitBindings = sharedSubjectOutfitPictureBindings(subject, assetPlan, episodeId, canvasId, sourceNode);
    if (!binding && !outfitBindings.length) return false;
    // A legacy binding can already point at the same shared asset through its mirror image node,
    // or at a locally imported copy registered under a second asset record. Supersede it and remap
    // the Shots/keyframes that selected it, instead of leaving two entries for one picture.
    // Costume variants stay untouched: they are explicit `selected_result` bindings.
    const legacyIds = binding ? legacySharedBindingIds(director, bindings, assetId, entityId, binding.sourceNode.nodeId,
        kind === "scene" ? "environment" : kind === "prop" ? "prop" : "identity") : new Set<string>();
    if (binding) remapSubjectPictureBindings(director, legacyIds, binding.id);
    subject.pictureBindings = [...bindings.filter(item => !legacyIds.has(String(item.id || ""))), ...(binding ? [binding] : []), ...outfitBindings];
    director.sourceHash = directorHash(director.source);
    director.executionAuthorized = false;
    director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
    if (director.workflow.currentWork) director.workflow.currentWork = { ...director.workflow.currentWork, sourceHash: director.sourceHash };
    return true;
}

export function upsertSubject(
    draft: EpisodeProductionData,
    op: Op<"upsert_director_subject">,
    ctx: Pick<EditContext, "owner" | "db" | "canvasId">,
) {
    if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) throw new Error("SUBJECT_SOURCE_VERSION_REQUIRED: 仅 Subject Prompt v2 可写 Subject");
    const rows = clipRows(draft.director.source.subject_registry);
    const incoming = structuredClone(op.subject);
    const previousSubject = rows.find(subject => subject.id === incoming.id);
    const previousBindings = clipRows(previousSubject?.pictureBindings);
    // First registration follows the canonical entity node. Existing edits and
    // explicit unbinding stay user-controlled; reads never create bindings.
    const ref = incoming.entityRef;
    const entityKind = ref.kind === "asset" ? "prop" : ref.kind;
    const rebindIdentityChanged = Boolean(previousSubject && canonicalProduction(previousSubject.entityRef) !== canonicalProduction(ref));
    if (previousSubject && rebindIdentityChanged) {
        if (previousSubject.entityRef.kind !== ref.kind || previousSubject.entityRef.ownerId !== ctx.owner.id || previousSubject.entityRef.ownerKind !== ctx.owner.kind || ref.ownerKind !== ctx.owner.kind || ref.ownerId !== ctx.owner.id
            || !productionEntities(draft.director.source, ctx.owner).some(entity => entity.kind === entityKind && entity.entityId === ref.id)) {
            throw new Error("主体只能切换到当前本集已登记的同类型画布实体");
        }
        const occupiedSubject = rows.find(subject => subject.id !== incoming.id && canonicalProduction(subject.entityRef) === canonicalProduction(ref));
        if (occupiedSubject) throw new SubjectSourceError("SHARED_SOURCE_OCCUPIED", "目标已被另一主体占用。仅显式交换操作可改动两个主体。");
        {
            const previousRef = previousSubject.entityRef;
            remapSubjectEntityReferences(draft.director.source, previousRef.kind === "asset" ? "prop" : previousRef.kind, String(previousRef.id || ""), String(ref.id || ""));
        }
    }
    if (!previousSubject && incoming.pictureBindings.length === 0 && ref.ownerKind === ctx.owner.kind && ref.ownerId === ctx.owner.id
        && productionEntities(draft.director.source, ctx.owner).some(entity => entity.kind === entityKind && entity.entityId === ref.id)) {
        const projectId = ctx.owner.kind === "canvas" ? ctx.owner.id : ctx.db.getDramaEpisode(ctx.owner.id)?.canvasId;
        if (projectId) {
            const nodeId = productionLayoutStableId("production-entity", ctx.owner.kind, ctx.owner.id, entityKind, ref.id);
            const bindingId = `picture:${incoming.id}:${encodeURIComponent(projectId)}:${encodeURIComponent(nodeId)}`;
            const purpose = entityKind === "scene" ? "environment" : entityKind === "prop" ? "prop" : "identity";
            incoming.pictureBindings = [{ id: bindingId, assetId: bindingId, sourceNode: { projectId, nodeId },
                selection: { mode: "node_selection" }, provides: [purpose], retain: [entityKind === "prop" ? "道具身份、形状与材质" : entityKind === "scene" ? "场景环境与布局" : "主体身份与已登记外观"],
                exclude: ["原图姿势", "无关背景"], applicableState: {}, defaultFor: [purpose] }];
        }
    }
    if (previousSubject && rebindIdentityChanged && ref.ownerKind === ctx.owner.kind && ref.ownerId === ctx.owner.id) {
        const sharedPlan = clipRows(draft.director.source.asset_plan).find(plan => plan.sharedSource
            && String(plan.kind || "") === entityKind
            && String(plan.entity_id || (entityKind === "prop" ? plan.id || plan.asset_id : "")) === String(ref.id || ""));
        if (sharedPlan) {
            const canvasId = String(ctx.db.getDramaEpisode(ctx.owner.id)?.canvasId || "");
            const binding = sharedSubjectPictureBinding(incoming, sharedPlan, ctx.owner.id, canvasId);
            if (binding) {
                // Same rule as ensureSharedSubjectPictureBinding: the shared binding supersedes
                // any legacy local-copy binding instead of sitting next to it.
                const currentBindings = clipRows(incoming.pictureBindings) as Array<Record<string, any>>;
                const legacyIds = legacySharedBindingIds(draft.director, currentBindings,
                    String(sharedPlan.id || sharedPlan.asset_id || ""), String(sharedPlan.entity_id || sharedPlan.id || sharedPlan.asset_id || ""), binding.sourceNode.nodeId,
                    entityKind === "scene" ? "environment" : entityKind === "prop" ? "prop" : "identity");
                remapSubjectPictureBindings(draft.director, legacyIds, binding.id);
                const sharedNode = (ctx.db.getCanvasProject(String(sharedPlan.sharedSource?.sourceProjectId || ""))?.nodes as Array<Record<string, any>> || [])
                    .find(node => node.id === String(sharedPlan.sharedSource?.sourceNodeId || ""));
                const outfitBindings = sharedSubjectOutfitPictureBindings(incoming, sharedPlan, ctx.owner.id, canvasId, sharedNode);
                incoming.pictureBindings = [...currentBindings.filter(item => !legacyIds.has(String(item.id || ""))), binding, ...outfitBindings] as typeof incoming.pictureBindings;
            }
        }
    }
    const bindings = clipRows(incoming.pictureBindings);
    // One Subject can bind multiple selected images from the same shared
    // character node. `director.assets` is keyed by assetId, so distinct
    // selections cannot share that key or the later image overwrites the
    // earlier one during prompt compilation.
    const selectionByAssetId = new Map<string, string>();
    for (const binding of bindings) {
        const assetId = String(binding.assetId || "");
        if (!assetId) continue;
        const selectionKey = canonicalProduction({ sourceNode: binding.sourceNode, selection: binding.selection });
        const previousSelection = selectionByAssetId.get(assetId);
        if (previousSelection && previousSelection !== selectionKey) {
            const suffix = crypto.createHash("sha256").update(`${binding.id}\0${selectionKey}`).digest("hex").slice(0, 12);
            binding.assetId = `${assetId}:selection:${suffix}`;
            selectionByAssetId.set(String(binding.assetId), selectionKey);
        } else selectionByAssetId.set(assetId, selectionKey);
    }
    const canonicalByKey = new Map<string, string>();
    const bindingRemap = new Map<string, string>();
    const deduped = bindings.filter(binding => {
        const { id: bindingId, ...semantics } = binding;
        const key = canonicalProduction(semantics);
        const prior = canonicalByKey.get(key);
        if (prior) {
            bindingRemap.set(String(binding.id), prior);
            return false;
        }
        canonicalByKey.set(key, String(binding.id));
        return true;
    });
    for (const binding of previousBindings) {
        const { id: bindingId, ...semantics } = binding;
        const key = canonicalProduction(semantics);
        const canonical = canonicalByKey.get(key);
        if (canonical && canonical !== String(binding.id)) bindingRemap.set(String(binding.id), canonical);
    }
    for (const shot of clipRows(draft.director!.source.shots)) for (const usage of clipRows(shot.subject_usages)) {
        if (usage.subjectId !== incoming.id) continue;
        usage.pictureBindingIds = [...new Set((Array.isArray(usage.pictureBindingIds) ? usage.pictureBindingIds : []).map(id => bindingRemap.get(String(id)) || String(id)))];
    }
    incoming.pictureBindings = deduped as typeof incoming.pictureBindings;
    // 共享来源绑定在场时，本地副本绑定在落库前就让位，镜头/关键帧引用改指共享绑定。
    // 让位规则必须以本集自己的稳定实体节点为准：从别的画布复制来的旧绑定同样带 shared
    // assetId，如果让它当"胜者"，规范绑定每次都被删掉，工作区就会反复重发同一次投影。
    const subjectEntityKind = String(incoming.entityRef?.kind || "") === "asset" ? "prop" : String(incoming.entityRef?.kind || "");
    const canonicalSharedNodeId = ctx.owner.kind === "episode" && incoming.entityRef?.ownerKind === "episode" && incoming.entityRef?.ownerId === ctx.owner.id
        && ["character", "scene", "prop"].includes(subjectEntityKind)
        ? productionLayoutStableId("production-entity", "episode", ctx.owner.id, subjectEntityKind, String(incoming.entityRef?.id || "")) : "";
    const shadowedBindings = localBindingsShadowedByShared(draft.director, incoming.pictureBindings as Array<Record<string, any>>, canonicalSharedNodeId);
    if (shadowedBindings.size) {
        for (const [legacyId, replacementId] of shadowedBindings) remapSubjectPictureBindings(draft.director, new Set([legacyId]), replacementId);
        incoming.pictureBindings = incoming.pictureBindings.filter(binding => !shadowedBindings.has(String(binding.id))) as typeof incoming.pictureBindings;
        // 收敛后同一共享资产只剩一条绑定：把 ":selection:<hash>" 后缀还原成共享资产 id。
        // 后缀本来只是同一资产多选时的展示键，留着会让 director.assets 查不到这条绑定，
        // 图片变成空引用，下一次投影又把同一条绑定当成缺失。
        const remainingBindings = incoming.pictureBindings as Array<Record<string, any>>;
        for (const binding of remainingBindings) {
            const assetId = String(binding.assetId || ""), cut = assetId.indexOf(":selection:");
            if (cut < 0) continue;
            const baseAssetId = assetId.slice(0, cut);
            if (!clipRows(draft.director.source.asset_plan).some(plan => plan.sharedSource && String(plan.id || plan.asset_id || "") === baseAssetId)) continue;
            if (remainingBindings.some(other => other !== binding && String(other.assetId || "").startsWith(`${baseAssetId}:selection:`))) continue;
            binding.assetId = baseAssetId;
        }
    }
    const episodeCanvasId = ctx.canvasId();
    if (episodeCanvasId) {
        const episodeProject = ctx.db.getCanvasProject(episodeCanvasId);
        const projectNodes = clipRows(episodeProject?.nodes);
        for (const binding of incoming.pictureBindings) {
            const assetId = String(binding.assetId || ""), sourcePlan = clipRows(draft.director.source.asset_plan).find(item => String(item.id || item.asset_id || "") === assetId);
            if (!sourcePlan?.sharedSource || binding.sourceNode?.projectId !== episodeCanvasId) continue;
            const sourceNode = projectNodes.find(node => String(node.id || "") === String(binding.sourceNode?.nodeId || ""));
            if (!sourceNode || !sharedAssetNodeMatchesVerifiedSource(ctx.db, episodeCanvasId, String(sourcePlan.kind || ""), sourceNode, sourcePlan.sharedSource)) continue;
            const previousAsset = draft.director.assets[assetId];
            if (!previousAsset) continue;
            const singleSourceAsset = { ...previousAsset } as DirectorProduction["assets"][string] & { sharedSource?: unknown };
            delete singleSourceAsset.sharedSource;
            draft.director.assets[assetId] = { ...singleSourceAsset, nodeId: String(sourceNode.id) };
        }
    }
    if (rebindIdentityChanged) {
        const validBindingIds = new Set(incoming.pictureBindings.map(binding => String(binding.id)));
        const defaultIdentity = incoming.pictureBindings.find(binding => Array.isArray(binding.defaultFor) && binding.defaultFor.includes("identity"));
        for (const shot of clipRows(draft.director.source.shots)) {
            for (const usage of clipRows(shot.subject_usages)) if (usage.subjectId === incoming.id) {
                usage.pictureBindingIds = [...new Set((Array.isArray(usage.pictureBindingIds) ? usage.pictureBindingIds : []).map(id => bindingRemap.get(String(id)) || (defaultIdentity && previousBindings.some(binding => String(binding.id) === String(id)) ? String(defaultIdentity.id) : String(id))).filter(id => validBindingIds.has(String(id))))];
            }
            for (const frame of clipRows(shot.keyframes)) {
                const bySubject = frame.subjectPictureBindingIds && typeof frame.subjectPictureBindingIds === "object" ? frame.subjectPictureBindingIds as Record<string, unknown> : undefined;
                if (!bySubject || !Object.hasOwn(bySubject, incoming.id)) continue;
                const mapped = (Array.isArray(bySubject[incoming.id]) ? bySubject[incoming.id] as unknown[] : []).map(bindingId => {
                    const id = String(bindingId);
                    return bindingRemap.get(id) || (defaultIdentity && previousBindings.some(binding => String(binding.id) === id) ? String(defaultIdentity.id) : id);
                }).filter(id => validBindingIds.has(String(id)));
                if (mapped.length) bySubject[incoming.id] = [...new Set(mapped)]; else delete bySubject[incoming.id];
            }
        }
    }
    const index = rows.findIndex(subject => subject.id === incoming.id);
    if (index < 0) rows.push(incoming); else rows[index] = incoming;
    draft.director.source.subject_registry = rows;
    refreshSource(draft.director);
    projectDirector(draft);
}

export function repairSubjectBindings(draft: EpisodeProductionData) {
    if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) throw new Error("SUBJECT_SOURCE_VERSION_REQUIRED: 仅 Subject Prompt v2 可修复绑定");
    const source = draft.director.source;
    const subjects = clipRows(source.subject_registry);
    const remaps = new Map<string, string>();
    for (const subject of subjects) {
        const seen = new Map<string, any>();
        const kept: any[] = [];
        for (const binding of clipRows(subject.pictureBindings)) {
            const { id: bindingId, ...semantics } = binding;
            const key = canonicalProduction(semantics);
            const prior = seen.get(key);
            if (prior) remaps.set(String(binding.id), String(prior.id));
            else { seen.set(key, binding); kept.push(binding); }
        }
        subject.pictureBindings = kept;
    }
    for (const shot of clipRows(source.shots)) for (const usage of clipRows(shot.subject_usages)) {
        const ids = (Array.isArray(usage.pictureBindingIds) ? usage.pictureBindingIds : []).map(id => remaps.get(String(id)) || String(id));
        usage.pictureBindingIds = [...new Set(ids)];
    }
    source.subject_registry = subjects;
    refreshSource(draft.director);
    projectDirector(draft);
}

// An explicit sharedSource is checked by createManualAsset below. For an unbound
// manual registration, never equate distinct entities just because titles match.
function manualCharacterSource(director: DirectorProduction, op: Op<"create_manual_director_asset">, ctx: Pick<EditContext, "owner" | "db">) {
    if (ctx.owner.kind !== "episode" || op.registryKind !== "character" || op.assetPlan.kind !== "character") return;
    if (op.sourceDecision === "create_independent") return;
    const name = String(op.registryEntity?.name || op.assetPlan.asset_name || "").trim();
    if (!name) return;
    const matches = (row: Record<string, any>) => String(row.name || "").trim() === name
        || entityAliases({}, row, undefined, undefined).includes(name);
    const dramaId = ctx.db.getDramaEpisode(ctx.owner.id)?.dramaId;
    if (!dramaId) return;
    const candidates = visibleCandidates(director, op, ctx);
    if (clipRows(director.source.character_registry).some(matches)) throw new SubjectSourceError("CHARACTER_ALREADY_IN_EPISODE", "本集已有同名角色；请核对来源或明确创建另一角色", candidates,
        { version: 1, action: "retry_create_with_shared_source", allowIndependent: true, committed: false });
    if (candidates.length) throw new SubjectSourceError("CHARACTER_SHARED_SOURCE_AMBIGUOUS", "请明确选择共享角色节点，或将其作为新的独立角色创建",
        candidates, { version: 1, action: "retry_create_with_shared_source", allowIndependent: true, committed: false });
    const siblings = ctx.db.db.prepare(`SELECT json_extract(p.draft_json,'$.director.source.character_registry') AS registry
        FROM drama_episodes e JOIN episode_productions p ON p.episode_id=e.id
        WHERE e.drama_id=? AND e.id<>? AND p.archived_at IS NULL`).iterate(dramaId, ctx.owner.id);
    for (const { registry } of siblings) {
        if (typeof registry === "string" && clipRows(JSON.parse(registry)).some(matches)) {
            throw new SubjectSourceError("CHARACTER_ALREADY_IN_PRODUCTION", "其他分集已有同名角色；如是不同实体，可明确选择独立创建", [], { version: 1, action: "retry_create_with_shared_source", allowIndependent: true, committed: false });
        }
    }
}

function visibleCandidates(director: DirectorProduction, op: Op<"create_manual_director_asset">, ctx: Pick<EditContext, "owner" | "db">): SharedSourceRecoveryCandidate[] {
    const kind = op.assetPlan.kind, name = String(op.registryEntity?.name || op.assetPlan.asset_name || "").trim();
    if (!name || ctx.owner.kind !== "episode") return [];
    const plans = clipRows(director.source.asset_plan).filter(p => p.sharedSource && p.kind === kind);
    return searchSharedIdentityCandidates(ctx.db, { consumerOwner: ctx.owner, kind, name }).map(c => ({
        dramaId: c.dramaId, sourceProjectId: c.sourceProjectId, sourceNodeId: c.sourceNodeId, kind, name: c.name, aliases: c.aliases,
        assetId: c.sourceRole === "canonical" ? c.assetId : "", selectable: c.sourceRole === "canonical" && !!c.assetId,
        sourceType: c.sourceRole === "canonical" ? "library" : "unresolved", identityRevision: c.identityRevision, sourceRevision: c.sourceRevision,
        adopted: plans.some(p => p.sharedSource.sourceProjectId === c.sourceProjectId && p.sharedSource.sourceNodeId === c.sourceNodeId),
        ...(c.storageKey?.startsWith("image:") && !/[/?#]/.test(c.storageKey) ? { storageKey: c.storageKey } : {}),
    }));
}

export function createManualAsset(
    draft: EpisodeProductionData,
    op: Op<"create_manual_director_asset">,
    ctx: Pick<EditContext, "assertPlanningTopic" | "owner" | "db">,
) {
    const sharedCanvas = ctx.owner.kind === "canvas" && op.assetPlan.canvas_scope === "shared" && !op.assetPlan.sharedSource
        ? ctx.db.listCanvasFolders().find(folder => folder.isDrama && folder.sharedAssetCanvasId === ctx.owner.id)
        : undefined;
    if (!draft.director && sharedCanvas) {
        initializeDirector(draft, `《${sharedCanvas.name}》共享资产制作稿；以共享画布正式节点为唯一来源。`);
    }
    if (!op.assetPlan.sharedSource && !sharedCanvas) ctx.assertPlanningTopic("建资产");
    if (!draft.director) throw new Error("DIRECTOR_NOT_INITIALIZED: 没有正式制作稿");
    if (sharedCanvas && clipRows(draft.director.source.asset_plan).some(item => String(item.id || item.asset_id || "") === op.assetPlan.id)) {
        draft.director.assets[op.assetPlan.id] ||= { version: op.assetPlan.version, status: "planned" };
        projectDirector(draft);
        return;
    }
    if (op.attachExistingEntity && (!op.assetPlan.sharedSource || ctx.owner.kind !== "episode")) throw new Error("ASSET_ATTACH_REQUIRES_VERIFIED_SHARED_SOURCE");
    if (op.sourceDecision && op.assetPlan.sharedSource || op.sourceSelection && !op.assetPlan.sharedSource)
        throw new SubjectSourceError("SHARED_SOURCE_CONFLICT", "来源选择和独立创建不能同时提交");
    if (!op.assetPlan.sharedSource && !sharedCanvas) manualCharacterSource(draft.director, op, ctx);
    let sharedSource = op.assetPlan.sharedSource;
    if (sharedSource) {
        try { sharedSource = checkedSource(ctx, op.assetPlan.kind, sharedSource, op.sourceSelection).canonical; }
        catch (error) {
            if (error instanceof SubjectSourceError && op.sourceSelection && error.code !== "SHARED_SOURCE_OWNER_MISMATCH") {
                throw new SubjectSourceError(error.code, "共享来源已变化，请核对当前候选", visibleCandidates(draft.director, op, ctx),
                    { version: 1, action: "retry_create_with_shared_source", allowIndependent: false, committed: false });
            }
            throw error;
        }
    }
    let assetOperation = sharedSource ? { ...op, assetPlan: { ...op.assetPlan, sharedSource } } : op;
    if (sharedSource) {
        if (ctx.owner.kind !== "episode") throw new Error("共享节点只能登记到分集制作稿");
        const currentSource = sharedSource;
        const matching = clipRows(draft.director.source.asset_plan).filter(p => {
            if (p.kind !== op.assetPlan.kind || !p.sharedSource) return false;
            const existing = resolveExactSharedIdentity(ctx.db, { ...p.sharedSource, consumerOwner: ctx.owner, kind: op.assetPlan.kind });
            return existing.status === "resolved" && canonicalProduction(existing.canonical) === canonicalProduction(currentSource);
        });
        if (matching.length > 1) throw new SubjectSourceError("SHARED_SOURCE_CONFLICT", "本集已有多个计划声明该来源，请核对资产计划");
        const existingPlan = matching[0], episode = ctx.db.getDramaEpisode(ctx.owner.id);
        if (!episode?.canvasId) throw new SubjectSourceError("SHARED_SOURCE_OWNER_MISMATCH", "当前分集没有登记画布");
        const sourceNode = clipRows(ctx.db.getCanvasProject(sharedSource.sourceProjectId)?.nodes).find(n => n.id === currentSource.sourceNodeId);
        if (!sourceNode) throw new SubjectSourceError("SHARED_SOURCE_MISSING", "共享来源节点已删除");
        if (existingPlan) {
            const localId = existingPlan.id || existingPlan.asset_id, entityId = existingPlan.entity_id || localId;
            // An existing adoption may be replayed but a different requested local entity is not a successful creation.
            if (op.assetPlan.entity_id && op.assetPlan.entity_id !== entityId || op.registryEntity?.id && op.registryEntity.id !== entityId)
                throw new SubjectSourceError("SHARED_SOURCE_OCCUPIED", "该共享来源已属于另一登记实体，原始创建请求未执行");
            const subjects = clipRows(draft.director.source.subject_registry);
            const adopted = subjects.filter(s => s.entityRef?.ownerKind === "episode" && s.entityRef?.ownerId === ctx.owner.id && s.entityRef?.id === entityId
                && s.entityRef?.kind === (op.assetPlan.kind === "prop" ? "asset" : op.assetPlan.kind));
            if (op.subject && (!adopted.some(s => s.id === op.subject!.id) || op.subject.entityRef.ownerKind !== "episode"
                || op.subject.entityRef.ownerId !== ctx.owner.id || op.subject.entityRef.id !== entityId))
                throw new SubjectSourceError("SHARED_SOURCE_OCCUPIED", "这个共享来源已登记到另一主体，未改动原主体或图片");
            if (adopted.length > 1) throw new SubjectSourceError("SHARED_SOURCE_CONFLICT", "同一实体已有多份主体登记");
            if (adopted.length && !clipRows(adopted[0].pictureBindings).length && ensureSharedSubjectPictureBinding(draft.director, ctx.owner.id, episode.canvasId, existingPlan, adopted[0].id, sourceNode)) projectDirector(draft);
            return;
        }
        const stableAssetId = currentSource.assetId;
        const subject = op.subject && op.assetPlan.kind === "prop" && op.subject.entityRef.kind === "asset"
            ? { ...op.subject, entityRef: { ...op.subject.entityRef, id: stableAssetId } } : op.subject;
        assetOperation = { ...op, assetPlan: { ...op.assetPlan, id: stableAssetId, sharedSource: currentSource },
            assetCard: { ...op.assetCard, id: stableAssetId, asset_id: stableAssetId }, ...(subject ? { subject } : {}) };
    }
    // Bind the canonical source before choosing a shared registry ID. A preexisting
    // library entity can have an older stable formal ID even if it has no asset card.
    // The episode's registry ID must not displace that formal owner.
    const sharedIdentity = sharedCanvas && resolveExactSharedIdentity(ctx.db, { consumerOwner: ctx.owner, kind: assetOperation.assetPlan.kind,
        dramaId: sharedCanvas.id, assetId: assetOperation.assetPlan.id });
    if (sharedIdentity) {
        if (sharedIdentity.status !== "resolved") throw new SubjectSourceError(sharedIdentity.code, "无法验证该资产的权威共享源节点");
        const node = clipRows(ctx.db.getCanvasProject(ctx.owner.id)?.nodes).find(n => n.id === sharedIdentity.canonical.sourceNodeId);
        if (!node || node.type !== assetOperation.assetPlan.kind) throw new SubjectSourceError("SHARED_SOURCE_CONFLICT", "共享源节点类型不一致");
        const binding = node.metadata?.productionEntity;
        if (binding) {
            const kind = assetOperation.assetPlan.kind;
            if (binding.ownerKind !== "canvas" || binding.ownerId !== ctx.owner.id || binding.kind !== kind || !binding.entityId)
                throw new SubjectSourceError("SHARED_SOURCE_CONFLICT", "共享源已绑定其他制作归属");
            if (kind === "prop") {
                if (binding.entityId !== assetOperation.assetPlan.id) throw new SubjectSourceError("SHARED_SOURCE_CONFLICT", "道具正式实体与资产ID不一致");
            } else {
                const entityId = String(binding.entityId);
                if (assetOperation.subject && assetOperation.subject.entityRef.id !== entityId)
                    throw new SubjectSourceError("SHARED_SOURCE_CONFLICT", "主体登记与共享实体身份不一致");
                const registry = clipRows(draft.director.source[kind === "character" ? "character_registry" : "scene_registry"]);
                const existing = registry.filter(r => String(r.id) === entityId);
                if (existing.length > 1) throw new SubjectSourceError("SHARED_SOURCE_CONFLICT", "共享实体档案不唯一");
                assetOperation = { ...assetOperation, assetPlan: { ...assetOperation.assetPlan, entity_id: entityId },
                    registryEntity: { ...assetOperation.registryEntity, id: entityId,
                        ...(existing.length ? { name: existing[0].name || existing[0].scene_name } : {}) },
                    ...(existing.length ? { attachExistingEntity: true as const } : {}) };
            }
        }
    }
    createManualDirectorAsset(draft.director, assetOperation, ctx.owner);
    if (sharedIdentity && sharedIdentity.status === "resolved") {
        draft.director.assets[assetOperation.assetPlan.id] = { version: assetOperation.assetPlan.version, status: "planned", nodeId: sharedIdentity.canonical.sourceNodeId };
    } else if (sharedSource) {
        draft.director.assets[assetOperation.assetPlan.id] = { version: assetOperation.assetPlan.version, status: "planned" };
        const episodeCanvasId = ctx.db.getDramaEpisode(ctx.owner.id)?.canvasId;
        if (episodeCanvasId) {
            const nodeForBinding = (ctx.db.getCanvasProject(sharedSource.sourceProjectId)?.nodes as Array<Record<string, any>> || [])
                .find(node => node.id === sharedSource.sourceNodeId);
            ensureSharedSubjectPictureBinding(draft.director, ctx.owner.id, episodeCanvasId, assetOperation.assetPlan as Record<string, any>, String(op.subject?.id || ""), nodeForBinding ?? null);
        }
    }
    projectDirector(draft);
}

export function deleteAsset(draft: EpisodeProductionData, op: Op<"delete_director_asset">) {
    if (!draft.director) throw new Error("DIRECTOR_NOT_INITIALIZED: 没有正式制作稿");
    // 共享资产的本体在共享画布上，不属于单集：删除必须走「解除本集登记」，
    // 否则制作稿删了、共享节点还在，其他集继续引用同一节点 → 资产库与画布分叉。
    const sharedPlan = clipRows(draft.director.source?.asset_plan).find(item => String(item.id || item.asset_id || "") === op.id);
    if (sharedPlan?.sharedSource) throw new Error("SHARED_ASSET_USE_REMOVE_OP: 共享资产请用 remove_shared_director_asset 解除本集登记；共享画布节点与资产记录保留");
    deleteDirectorAsset(draft.director, op.id, { removeEntity: op.removeEntity === true });
    projectDirector(draft);
}

export function removeSharedAsset(
    draft: EpisodeProductionData,
    op: Op<"remove_shared_director_asset">,
    ctx: Pick<EditContext, "owner">,
) {
    if (!draft.director || ctx.owner.kind !== "episode") throw new Error("共享资产只能从分集使用范围移除");
    const source = draft.director.source as Record<string, any>;
    const plan = clipRows(source.asset_plan).find(item => String(item.id || item.asset_id || "") === op.id && item.sharedSource);
    if (!plan) return;
    const kind = String(plan.kind || ""), entityId = String(plan.entity_id || op.id);
    const entityRefKind = kind === "prop" ? "asset" : kind;
    // Subject ownership is not always episode-scoped: shared assets selected from the drama
    // canvas register `ownerKind: "drama"` (or `"canvas"`). Match the stable entity identity
    // and any picture binding that points at this asset instead of the owner, otherwise this
    // guard is skipped for those registrations and the removal silently detaches Shot
    // references while leaving an orphan Subject behind.
    const subjects = clipRows(source.subject_registry).filter(subject => {
        const reference = subject.entityRef && typeof subject.entityRef === "object" ? subject.entityRef : {};
        const entityMatches = String(reference.kind || "") === entityRefKind && [entityId, op.id].includes(String(reference.id || ""));
        const bindingMatches = clipRows(subject.pictureBindings).some(binding => String(binding.assetId || binding.asset_id || "") === op.id);
        return entityMatches || bindingMatches;
    });
    const subjectIds = new Set(subjects.map(subject => String(subject.id || "")));
    if (clipRows(source.shots).some(shot => clipRows(shot.subject_usages).some(usage => subjectIds.has(String(usage.subjectId || "")))
        || (shot.camera?.attention_subject_ids || []).some((id: unknown) => subjectIds.has(String(id)))
        || clipRows(shot.keyframes).some(frame => clipRows(frame.subjectIds).some(id => subjectIds.has(String(id))))
        || clipRows(shot.reference_requirements).some(ref => clipRows(ref.subjectIds).some(id => subjectIds.has(String(id)))))
        || clipRows(source.utterances).some(line => subjectIds.has(String(line.speakerSubjectId || "")))
        || kind === "character" && clipRows(source.shots).some(shot => clipRows(shot.characters).some(character => String(character.id || character.character_id || character) === entityId))
        || kind === "scene" && (clipRows(source.shots).some(shot => String(shot.scene_id || "") === entityId) || clipRows(source.script_scenes).some(scene => String(scene.scene_id || scene.id || "") === entityId))) throw new Error("SUBJECT_STILL_REFERENCED: 先解除分镜和对白中的主体引用，再移出共享资产");
    deleteDirectorAsset(draft.director, op.id);
    const nextSource = draft.director.source as Record<string, any>;
    nextSource.asset_plan = clipRows(nextSource.asset_plan).filter(item => String(item.id || item.asset_id || "") !== op.id);
    nextSource.asset_cards = clipRows(nextSource.asset_cards).filter(item => String(item.id || item.asset_id || "") !== op.id);
    nextSource.subject_registry = clipRows(nextSource.subject_registry).filter(subject => !subjectIds.has(String(subject.id || "")));
    if (kind === "character") nextSource.character_registry = clipRows(nextSource.character_registry).filter(item => String(item.id || "") !== entityId);
    if (kind === "scene") nextSource.scene_registry = clipRows(nextSource.scene_registry).filter(item => String(item.id || "") !== entityId);
    draft.director.sourceHash = directorHash(nextSource);
    projectDirector(draft);
}

export function deleteSubject(draft: EpisodeProductionData, op: Op<"delete_director_subject">) {
    if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) throw new Error("SUBJECT_SOURCE_VERSION_REQUIRED");
    const source = draft.director.source;
    const subject = clipRows(source.subject_registry).find(item => String(item.id || "") === op.id);
    if (!subject) return;
    const shots = clipRows(source.shots);
    const utterances = clipRows(source.utterances);
    const usedUtterances = new Set(utterances.filter(line => String(line.speakerSubjectId || "") === op.id).map(line => String(line.id || "")));
    const entityRef = record(subject.entityRef);
    const entityKind = String(entityRef.kind || "");
    const entityId = String(entityRef.id || "");
    const objectKinds = entityKind === "asset" ? new Set(["asset", "prop"]) : new Set([entityKind]);
    const ledgerFacts = clipRows(record(source.ledger).facts).filter(fact => objectKinds.has(String(fact.object_kind || "")) && String(fact.object_id || "") === entityId);
    const hasReferences = ledgerFacts.length > 0 || shots.some(shot => clipRows(shot.subject_usages).some(usage => String(usage.subjectId || "") === op.id)
        || (Array.isArray(shot.camera?.attention_subject_ids) && shot.camera.attention_subject_ids.some((id: unknown) => String(id) === op.id))
        || clipRows(shot.keyframes).some(frame => clipRows(frame.subjectIds).some(id => String(id) === op.id))
        || clipRows(shot.reference_requirements).some(reference => clipRows(reference.subjectIds).some(id => String(id) === op.id))
        || clipRows(shot.utterance_refs).some(reference => usedUtterances.has(String(reference.utteranceId || ""))));
    if (hasReferences && !op.referenceAction) throw new Error("SUBJECT_STILL_REFERENCED: 删除前请选择清除引用或改绑主体");
    let replacement: Record<string, any> | undefined;
    if (op.referenceAction === "replace") {
        replacement = clipRows(source.subject_registry).find(item => String(item.id || "") === String(op.replacementSubjectId || ""));
        if (!replacement || replacement.id === op.id || replacement.kind !== subject.kind) throw new Error("SUBJECT_REPLACEMENT_INVALID: 请选择另一个同类型主体");
        const replacementEntityId = String(replacement.entityRef?.id || "");
        remapSubjectEntityReferences(source, subject.kind === "prop" ? "prop" : entityKind, entityId, replacementEntityId);
    } else if (op.referenceAction === "clear") {
        clearSubjectEntityLedgerReferences(source, subject);
    }
    const subjectId = String(op.id);
    for (const shot of shots) {
        if (Array.isArray(shot.subject_usages)) shot.subject_usages = shot.subject_usages.flatMap((usage: Record<string, any>) => {
            if (String(usage.subjectId || "") !== subjectId) return [usage];
            if (!replacement) return [];
            // Picture bindings belong to the original Subject. Let the replacement's
            // default binding resolve instead of carrying stale binding IDs across.
            return [{ ...usage, subjectId: replacement.id, pictureBindingMode: "default", pictureBindingIds: [] }];
        });
        if (shot.camera && Array.isArray(shot.camera.attention_subject_ids)) {
            shot.camera.attention_subject_ids = shot.camera.attention_subject_ids.flatMap((id: unknown) => String(id) === subjectId ? replacement ? [replacement.id] : [] : [id]);
        }
        if (Array.isArray(shot.keyframes)) for (const frame of shot.keyframes) {
            if (Array.isArray(frame.subjectIds)) frame.subjectIds = [...new Set(frame.subjectIds.map(String).flatMap((id: string) => id === subjectId ? replacement ? [String(replacement.id)] : [] : [id]))];
            if (frame.subjectPictureBindingIds && typeof frame.subjectPictureBindingIds === "object") {
                const mappings = { ...frame.subjectPictureBindingIds };
                delete mappings[subjectId];
                frame.subjectPictureBindingIds = mappings;
            }
        }
        if (Array.isArray(shot.reference_requirements)) for (const reference of shot.reference_requirements) {
            if (Array.isArray(reference.subjectIds)) reference.subjectIds = [...new Set(reference.subjectIds.map(String).flatMap((id: string) => id === subjectId ? replacement ? [String(replacement.id)] : [] : [id]))];
            if (reference.subjectPictureBindingIds && typeof reference.subjectPictureBindingIds === "object") {
                const mappings = { ...reference.subjectPictureBindingIds };
                delete mappings[subjectId];
                reference.subjectPictureBindingIds = mappings;
            }
        }
        if (!replacement && usedUtterances.size && Array.isArray(shot.utterance_refs)) shot.utterance_refs = shot.utterance_refs.filter((reference: Record<string, any>) => !usedUtterances.has(String(reference.utteranceId || "")));
    }
    if (replacement) {
        for (const line of utterances) if (String(line.speakerSubjectId || "") === subjectId) line.speakerSubjectId = replacement.id;
    } else if (usedUtterances.size) {
        source.utterances = utterances.filter(line => !usedUtterances.has(String(line.id || "")));
    }
    source.subject_registry = clipRows(source.subject_registry).filter(subject => subject.id !== op.id);
    draft.director.sourceHash = directorHash(source);
    draft.director.artifacts = draft.director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
    projectDirector(draft);
}

export function bindAsset(
    draft: EpisodeProductionData,
    op: Op<"bind_director_asset">,
    ctx: Pick<EditContext, "canvasNode" | "db" | "sourceVersion" | "mediaHash">,
) {
    if (!draft.director) throw new Error("缺少 Acheng 制作稿");
    const planned = (Array.isArray(draft.director.source.asset_plan) ? draft.director.source.asset_plan : []).map(record).some(item => String(item.asset_id || item.id || "") === op.assetId);
    const isKeyframe = Object.values(draft.director.shotInputs).some(input => input.keyframeAssetId === op.assetId);
    if (!planned && !isKeyframe) throw new Error(`资产 ${op.assetId} 不属于当前 Acheng 制作稿`);
    const node = ctx.canvasNode(op.nodeId);
    const metadata = record(node.metadata);
    if (!["image", "character", "scene", "prop"].includes(String(node.type)) && !(node.type === "config" && metadata.generationMode === "image")) throw new Error("资产只能绑定图片、角色、场景或道具节点");
    const prior = draft.director.assets[op.assetId];
    const entry = (Array.isArray(draft.director.source.asset_plan) ? draft.director.source.asset_plan : []).map(record).find(item => String(item.asset_id || item.id || "") === op.assetId);
    const storageKey = resolveCanvasImageReferenceNode(node)[0]?.storageKey;

    // 用显式三元而非 `storageKey && ...`：后者短路会把空串假值类型 "" 带进 media，使下方 media!.filePath 类型不合法。
    const media = storageKey ? ctx.db.getMediaFile(storageKey) : null;
    const synced = Boolean(media && storageKey && fs.existsSync(media.filePath));
    const sha256 = synced ? ctx.mediaHash(media!.filePath) : "";
    if (prior?.nodeId === op.nodeId && synced && prior.storageKey === storageKey && prior.sha256 === sha256) return;
    // 已绑定但缺 storageKey/sha256 的条目按当前归档媒体自愈，避免共享资产投影后生产门禁误判「媒体未就绪」。
    draft.director.assets[op.assetId] = { ...prior, nodeId: op.nodeId, version: String(entry?.version || prior?.version || `v${ctx.sourceVersion + 1}`), status: synced ? "generated" : "planned",
        ...(synced ? { storageKey: storageKey!, sha256 } : {}) };
}

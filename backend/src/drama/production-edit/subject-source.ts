import { canonicalProduction, isSubjectPromptAssembly, type EpisodeProductionData, type SharedSourceRecoveryCandidate, type SharedSourceRecovery } from "@basketikun/canvas-agent/drama/production-contract";
import { projectDirector } from "../director.js";
import { rows } from "../clip-storyboard.js";
import { resolveExactSharedIdentity, type ExactSource, type SharedKind } from "../shared-identity.js";
import { refreshSource, type EditContext, type Op } from "./contract.js";

type Context = Pick<EditContext, "db" | "owner">;
type Baseline = Op<"repair_subject_source_alias_v2">["baseline"];
type Selection = Op<"repair_subject_source_alias_v2">["sourceSelection"];
type Cmd = Op<"repair_subject_source_alias_v2" | "change_subject_shared_source_v2" | "swap_subject_entities_v2">;
const eq = (a: unknown, b: unknown) => canonicalProduction(a ?? null) === canonicalProduction(b ?? null);
export class SubjectSourceError extends Error {
    constructor(readonly code: string, message: string, readonly candidates?: SharedSourceRecoveryCandidate[], readonly resolution?: SharedSourceRecovery) {
        super(code + ": " + message);
    }
}
export function rejectUnsafeRebind(): never {
    throw new SubjectSourceError("SUBJECT_REBIND_INTENT_REQUIRED", "请选择明确操作：同一来源修复、改变共享来源或交换两个主体。旧重绑请求未执行。");
}
function reject(code: string, message: string): never { throw new SubjectSourceError(code, message); }
export function checkedSource(ctx: Context, kind: SharedKind, source: ExactSource, selection?: Selection) {
    const hit = resolveExactSharedIdentity(ctx.db, { ...source, consumerOwner: ctx.owner, kind });
    if (hit.status !== "resolved") return reject(hit.code, hit.status === "forbidden" ? "该共享节点不属于当前剧目" : hit.reason);
    if (selection && (selection.identityRevision !== hit.identityRevision || selection.sourceRevision !== hit.sourceRevision))
        return reject("SHARED_SOURCE_SELECTION_STALE", "刚才选择的共享来源已变化，请重新核对该条目");
    return hit;
}
function footprint(data: EpisodeProductionData, baseline: Omit<Baseline, "source"> & { source: ExactSource | null }, ctx: Context) {
    const director = data.director;
    if (!director || !isSubjectPromptAssembly(director.source) || ctx.owner.kind !== "episode") return reject("SHARED_SOURCE_OWNER_MISMATCH", "仅可操作本集当前制作稿的主体");
    const { entityRef } = baseline; const kind: SharedKind = entityRef.kind === "asset" ? "prop" : entityRef.kind;
    const all = rows(director.source.subject_registry);
    const subjects = all.filter(s => s.id === baseline.subjectId);
    const plans = rows(director.source.asset_plan);
    const matching = plans.filter(p => (p.id || p.asset_id) === baseline.assetPlanId && p.kind === kind &&
        ((p.entity_id || p.id || p.asset_id) === entityRef.id || !p.entity_id && !p.sharedSource && subjects.length === 1
            && rows(subjects[0].pictureBindings).some(b => b.assetId === baseline.assetPlanId)));
    if (entityRef.ownerKind !== ctx.owner.kind || entityRef.ownerId !== ctx.owner.id) return reject("SHARED_SOURCE_OWNER_MISMATCH", "当前主体的 owner 不匹配");
    if (subjects.length !== 1 || !eq(subjects[0].entityRef, entityRef) || !eq(subjects[0].pictureBindings, baseline.pictureBindings) || subjects[0].kind !== kind
        || all.filter(s => eq(s.entityRef, entityRef)).length !== 1 || matching.length !== 1 || !eq(matching[0].sharedSource, baseline.source))
        return reject("SHARED_SOURCE_BASELINE_CHANGED", "主体、资产计划或其共享来源已变化，请重新读取当前绑定");
    if (plans.some(p => p !== matching[0] && p.kind === kind && (p.entity_id || p.id || p.asset_id) === entityRef.id && p.sharedSource))
        return reject("SHARED_SOURCE_CONFLICT", "该实体有多个共享计划；请先核对每个计划的用途");
    return { subject: subjects[0], plan: matching[0], plans, kind, director };
}
export function subjectSourceImpact(data: EpisodeProductionData, ops: readonly { type: string }[]) {
    const result = ops.filter((op): op is Cmd => ["swap_subject_entities_v2","change_subject_shared_source_v2","repair_subject_source_alias_v2"].includes(op.type));
    if (!result.length || !data.director) return undefined;
    const subjectIds = [...new Set(result.flatMap(op => op.type === "swap_subject_entities_v2" ? [op.left.subjectId, op.right.subjectId] : [op.baseline.subjectId]))];
    const shotIds = rows(data.director.source.shots).filter(s => rows(s.subject_usages).some(u => subjectIds.includes(u.subjectId)) ||
        [...rows(s.keyframes), ...rows(s.reference_requirements)].some(f => (f.subjectIds || []).some((id:string) => subjectIds.includes(id)) || Object.keys(f.subjectPictureBindingIds || {}).some(id => subjectIds.includes(id)))).map(s=>String(s.id));
    const clipIds = data.clipGroups.filter(g => g.shotIds.some(id => shotIds.includes(id))).map(g=>g.id);
    return { subjectIds, shotIds, clipIds, operations: result.map(op => op.type === "swap_subject_entities_v2" ?
        { type:op.type, subjectIds:[op.left.subjectId,op.right.subjectId],picturePairs:op.picturePairs } :
        { type:op.type,subjectIds:[op.baseline.subjectId],from:op.baseline.source,to:op.target }) };
}
function sourcePinnedKeys(node: Record<string, any> | undefined) {
    const images = [...rows(node?.metadata?.characterImages), node?.metadata?.sceneImage, node?.metadata?.propImage, node?.metadata].filter(Boolean);
    return new Set(images.flatMap(i => [i.id, i.storageKey].filter((s): s is string => typeof s === "string" && !!s)));
}
function remapBindingsOnShots(source: Record<string, any>, subjectId: string, mapping: Map<string, string>) {
    const map = (ids: unknown[]) => ids.map(id => mapping.get(String(id)) ?? reject("SUBJECT_SWAP_BINDING_MISMATCH", "镜头引用了未列入交换映射的图片绑定"));
    for (const shot of rows(source.shots)) {
        for (const u of rows(shot.subject_usages)) if (u.subjectId === subjectId && Array.isArray(u.pictureBindingIds)) u.pictureBindingIds = map(u.pictureBindingIds);
        for (const f of [...rows(shot.keyframes), ...rows(shot.reference_requirements)]) if (Array.isArray(f.subjectPictureBindingIds?.[subjectId])) f.subjectPictureBindingIds[subjectId] = map(f.subjectPictureBindingIds[subjectId]);
    }
}
export function applySubjectSourceCommand(data: EpisodeProductionData, op: Cmd, ctx: Context) {
    if (op.type === "swap_subject_entities_v2") {
        const a = footprint(data, op.left, ctx), b = footprint(data, op.right, ctx);
        if (a.kind !== b.kind || a.subject === b.subject || a.plan === b.plan) return reject("SUBJECT_SWAP_INVALID", "请选择本集两个不同、同类型的主体");
        if (Boolean(op.left.source) !== Boolean(op.leftSelection) || Boolean(op.right.source) !== Boolean(op.rightSelection)) return reject("SHARED_SOURCE_BASELINE_CHANGED", "共享一侧需要原来源修订号；本地登记不使用来源修订号");
        const x = op.left.source && checkedSource(ctx, a.kind, op.left.source, op.leftSelection!);
        const y = op.right.source && checkedSource(ctx, b.kind, op.right.source, op.rightSelection!);
        if (x && y && eq(x.canonical, y.canonical)) return reject("SUBJECT_SWAP_INVALID", "两个主体指向相同共享身份，请先核对来源");
        const left = rows(a.subject.pictureBindings), right = rows(b.subject.pictureBindings);
        const forward = new Map(op.picturePairs.map(p => [p.leftId, p.rightId]));
        const reverse = new Map(op.picturePairs.map(p => [p.rightId, p.leftId]));
        if (left.length !== right.length || left.length !== op.picturePairs.length || left.length !== forward.size || right.length !== reverse.size ||
            !left.every(p => forward.has(p.id)) || !right.every(p => reverse.has(p.id)))
            return reject("SUBJECT_SWAP_BINDING_MISMATCH", "每个现有图片绑定都需要明确的一对一交换映射");
        for (const old of left) {
            const paired = right.find(p => p.id === forward.get(old.id))!;
            if (!eq([...old.provides].sort(), [...paired.provides].sort()) || !eq([...(old.defaultFor || [])].sort(), [...(paired.defaultFor || [])].sort()))
                return reject("SUBJECT_SWAP_BINDING_MISMATCH", "交换映射的图片用途不一致");
        }
        remapBindingsOnShots(a.director.source, a.subject.id, forward);
        remapBindingsOnShots(a.director.source, b.subject.id, reverse);
        [a.subject.entityRef, b.subject.entityRef] = [b.subject.entityRef, a.subject.entityRef];
        [a.subject.pictureBindings, b.subject.pictureBindings] = [b.subject.pictureBindings, a.subject.pictureBindings];
        refreshSource(a.director); projectDirector(data); return;
    }
    const { subject, plan, plans, kind, director } = footprint(data, op.baseline, ctx);
    const prior = checkedSource(ctx, kind, op.baseline.source);
    const next = checkedSource(ctx, kind, op.target, op.sourceSelection);
    const same = eq(prior.canonical, next.canonical);
    if (op.type === "repair_subject_source_alias_v2" && !same) return reject("SHARED_SOURCE_DIFFERENT_IDENTITY", "仅能修复已证明指向同一身份的地址；换角色需要单独操作");
    if (op.type === "change_subject_shared_source_v2") {
        if (same) return reject("SHARED_SOURCE_SAME_IDENTITY", "两个地址指向同一身份，请使用来源修复");
        // Unknown or conflicting records are never interpreted as an available destination.
        for (const p of plans) if (p !== plan && p.kind === kind && p.sharedSource) {
            const h = resolveExactSharedIdentity(ctx.db, { ...p.sharedSource, consumerOwner: ctx.owner, kind });
            if (h.status === "resolved" ? eq(h.canonical, next.canonical) : p.sharedSource.assetId === next.canonical.assetId || p.sharedSource.sourceNodeId === next.canonical.sourceNodeId)
                return reject("SHARED_SOURCE_OCCUPIED", "目标已经登记到另一资产计划；不会隐式交换主体");
        }
    }
    const targetNode = rows(ctx.db.getCanvasProject(next.canonical.sourceProjectId)?.nodes).find(n => n.id === next.canonical.sourceNodeId);
    const keys = sourcePinnedKeys(targetNode);
    for (const binding of rows(subject.pictureBindings)) {
        const direct = binding.sourceNode?.projectId === op.baseline.source.sourceProjectId && binding.sourceNode?.nodeId === op.baseline.source.sourceNodeId;
        if (!direct && String(binding.assetId || "").split(":selection:")[0] !== op.baseline.assetPlanId) continue;
        if ((!same || direct && next.canonical.sourceNodeId !== binding.sourceNode.nodeId) && binding.selection?.mode === "selected_result") {
            const resultId = String(binding.selection.resultId), prefix = String(binding.sourceNode?.nodeId) + ":character-image:";
            const key = resultId.startsWith(prefix) ? resultId.slice(prefix.length) : resultId;
            if (!keys.has(key)) return reject("SHARED_SOURCE_SELECTED_MEDIA_CONFLICT", "所选造型或归档图在目标来源中无法核实，请先调整该图片绑定");
            if (direct && resultId.startsWith(prefix) && next.canonical.sourceNodeId !== binding.sourceNode.nodeId) return reject("SHARED_SOURCE_SELECTED_MEDIA_CONFLICT", "固定图像回执含旧节点地址，不能静默替换");
        }
        if (direct) binding.sourceNode = { projectId: next.canonical.sourceProjectId, nodeId: next.canonical.sourceNodeId };
    }
    plan.sharedSource = next.canonical;
    refreshSource(director); projectDirector(data);
}

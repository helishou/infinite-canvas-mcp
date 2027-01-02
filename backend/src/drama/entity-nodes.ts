import crypto from "node:crypto";
import { decodeStoredJson } from "../json-storage.js";
import { clipInputHash } from "./clip-inputs.js";
import { canonicalProduction, isSubjectPromptAssembly, productionEntities, type EpisodeProductionData, type ProductionEntityBinding, type ProductionLayoutPlan } from "@basketikun/canvas-agent/drama/production-contract";
import { applyDirectorSourcePatch, changedModelTextIdDiagnostics, ProductionValidationError } from "@basketikun/canvas-agent/drama/production-validation";
import type { BackendDatabase } from "../db.js";
import type { CanvasOperation } from "../canvas/project-ops.js";
import { directorHash, projectDirector, withoutDirectorProjection } from "./director.js";
import { deleteDirectorAsset } from "./director-asset-delete.js";
import { productionLayoutStableId } from "./production-layout-geometry.js";
import { resolveCanvasImageReferenceNode } from "../canvas/image-references.js";

type Owner = { kind: "episode" | "canvas" | "scene"; id: string };
const nodes = (project: Record<string, any>): Record<string, any>[] => project.nodes || [];
const projectionHash = (value: unknown) => crypto.createHash("sha256").update(canonicalProduction(value ?? null)).digest("hex");
function subjectImageForEntity(project: Record<string, any>, source: Record<string, any>, owner: Owner, entity: { kind: string; entityId: string }) {
    if (entity.kind !== "prop" && entity.kind !== "scene") return undefined;
    const refKind = entity.kind === "prop" ? "asset" : "scene";
    const subject = (Array.isArray(source.subject_registry) ? source.subject_registry : []).find((item: Record<string, any>) => item.entityRef?.ownerKind === owner.kind
        && item.entityRef?.ownerId === owner.id && item.entityRef?.kind === refKind && String(item.entityRef?.id || "") === entity.entityId);
    const bindings = (Array.isArray(subject?.pictureBindings) ? subject.pictureBindings : []) as Array<Record<string, any>>;
    const binding = bindings.find(item => Array.isArray(item.defaultFor) && item.defaultFor.includes("identity")) || bindings[0];
    const sourceNode = binding?.sourceNode?.projectId === project.id ? nodes(project).find(node => node.id === binding.sourceNode.nodeId) : undefined;
    if (!sourceNode) return undefined;
    const selection = binding.selection && typeof binding.selection === "object" ? binding.selection as Record<string, any> : {};
    const references = resolveCanvasImageReferenceNode(sourceNode);
    const selectedId = selection.mode === "selected_result" ? String(selection.resultId || "") : "";
    const reference = selectedId ? references.find(item => item.id === selectedId || item.storageKey === selectedId) : references[0];
    const metadata = sourceNode.metadata || {};
    const imageRows = Array.isArray(metadata.images) ? metadata.images as Array<Record<string, any>> : [];
    const image = imageRows.find(item => String(item.id || "") === selectedId || String(item.storageKey || "") === selectedId) || {};
    const storageKey = String(reference?.storageKey || image.storageKey || metadata.storageKey || sourceNode.storageKey || "");
    if (!storageKey) return undefined;
    const key = entity.kind === "prop" ? "propImage" : "sceneImage";
    return { [key]: {
        storageKey,
        ...(reference?.url || image.url || metadata.content || sourceNode.content ? { url: String(reference?.url || image.url || metadata.content || sourceNode.content) } : {}),
        name: String(image.name || reference?.name || sourceNode.title || entity.entityId),
        ...(Number(image.width || image.naturalWidth || metadata.naturalWidth || sourceNode.naturalWidth) ? { width: Number(image.width || image.naturalWidth || metadata.naturalWidth || sourceNode.naturalWidth) } : {}),
        ...(Number(image.height || image.naturalHeight || metadata.naturalHeight || sourceNode.naturalHeight) ? { height: Number(image.height || image.naturalHeight || metadata.naturalHeight || sourceNode.naturalHeight) } : {}),
        ...(Number(image.bytes || metadata.bytes || sourceNode.bytes) ? { bytes: Number(image.bytes || metadata.bytes || sourceNode.bytes) } : {}),
        mimeType: String(image.mimeType || reference?.mimeType || metadata.mimeType || sourceNode.mimeType || "image/png"),
    } };
}
export function normalizeEntityNodeOperation(project: Record<string, any>, operation: CanvasOperation) {
    if (operation.type !== "update_node") return operation;
    const node = nodes(project).find(node => node.id === operation.id), binding = node?.metadata?.productionEntity as ProductionEntityBinding | undefined;
    if (!binding) return operation;
    const patch = (operation.patch || {}) as Record<string, any>, metadata = (operation.metadata || {}) as Record<string, any>;
    if (patch.type && patch.type !== binding.kind) throw new Error("制作实体节点类型不能直接修改");
    const nameKey = `${binding.kind}Name`;
    const name = metadata[nameKey] ?? patch.metadata?.[nameKey];
    if (name !== undefined) operation.patch = { ...patch, title: String(name) };
    else if (patch.title !== undefined) operation.metadata = { ...metadata, [nameKey]: String(patch.title) };
    return operation;
}
export const entityNodeId = (owner: Owner, kind: string, id: string) => productionLayoutStableId("production-entity", owner.kind, owner.id, kind, id);

/**
 * 主体的图片绑定只指向自己的制作实体节点。
 *
 * 场景/道具/角色在画布上只有一个权威节点（`production-entity-*`），制作台的主体图片必须跟着它走；
 * 仅在同资产、同画布的唯一主用途实时绑定可安全归并时就地改指向，保留绑定 ID 与用途。
 * 用户固定的产物、混合用途及外借来源不由布局准备覆盖。
 */
export function entitySubjectPictureBinding(source: Record<string, any>, owner: Owner, kind: "character" | "scene" | "prop",
    entityId: string, canvasId: string, nodeId: string, assetId?: string) {
    const entityRefKind = kind === "prop" ? "asset" : kind;
    const subject = (Array.isArray(source.subject_registry) ? source.subject_registry : []).find((item: Record<string, any>) =>
        item?.entityRef?.ownerKind === owner.kind && item.entityRef?.ownerId === owner.id
        && item.entityRef?.kind === entityRefKind && String(item.entityRef?.id || "") === entityId);
    if (!subject) return undefined;
    const pictureBindings = (Array.isArray(subject.pictureBindings) ? subject.pictureBindings : []) as Array<Record<string, any>>;
    const purpose = kind === "scene" ? "environment" : kind === "prop" ? "prop" : "identity";
    // A drawing with an explicit selection, a costume slot or a borrowed reference is authored
    // content. Layout refresh may supply a missing primary slot; it must never rewrite these.
    if (!assetId) return undefined;
    let primary = pictureBindings.filter(b => Array.isArray(b?.provides) && b.provides.includes(purpose));
    // Match the subject-reference compiler's historical purpose compatibility:
    // scene -> environment, prop identity -> prop, only when no modern binding exists.
    // In particular, do not append a modern slot that would shadow a pinned legacy slot.
    const legacyPurpose = kind === "scene" ? "scene" : kind === "prop" ? "identity" : undefined;
    if (!primary.length && legacyPurpose) {
        primary = pictureBindings.filter(b => Array.isArray(b?.provides) && b.provides.includes(legacyPurpose));
    }
    if (primary.some(b => b.assetId === assetId && b.sourceNode?.projectId === canvasId && b.sourceNode?.nodeId === nodeId)) return undefined;
    if (primary.length) {
        const [b] = primary;
        if (primary.length !== 1 || b.assetId !== assetId || b.selection?.mode !== "node_selection" ||
            b.sourceNode?.projectId !== canvasId || b.provides.length !== 1) return undefined;
        return { type: "upsert_director_subject" as const, subject: { ...subject, pictureBindings: pictureBindings.map(old =>
            old === b ? { ...b, sourceNode: { projectId: canvasId, nodeId } } : old) } };
    }
    const bindingId = 'picture:' + String(subject.id) + ':' + encodeURIComponent(canvasId) + ':' + encodeURIComponent(nodeId);
    if (pictureBindings.some(b => b.id === bindingId)) return undefined;
    return { type: "upsert_director_subject" as const, subject: { ...subject, pictureBindings: [...pictureBindings, {
        id: bindingId, assetId, sourceNode: { projectId: canvasId, nodeId },
        selection: { mode: "node_selection" }, provides: [purpose],
        retain: [kind === "scene" ? "场景环境与布局" : kind === "prop" ? "道具身份、形状与材质" : "主体身份与已登记外观"],
        exclude: ["姿势、机位与背景"], applicableState: {}, defaultFor: [purpose],
    }] } };
}
type SharedIdentityResolution = { productionAssetId: string; canonicalName: string; aliases: string[] };
type SharedIdentitySource = { dramaId?: string; assetId?: string; sourceProjectId?: string; sourceNodeId?: string };
type EntityIdentityResolver = (kind: "character" | "scene" | "prop", name: string, aliases: string[], source?: SharedIdentitySource) => SharedIdentityResolution | undefined;
const asRecord = (value: unknown): Record<string, any> => value && typeof value === "object" ? value as Record<string, any> : {};
const readAliases = (value: unknown): string[] => Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map(item => item.trim()) : [];
export function entityAliases(source: Record<string, any>, characterRow: Record<string, any> | undefined,
    linkedPlan: Record<string, any> | undefined, node: Record<string, any> | undefined) {
    // 别名真值在角色档案行（character_registry[].identity.aliasNames/aliases），不在 director.source 顶层；
    // 这里兼容 JSON 字符串与对象两种存法（旧稿把 identity 存成字符串）。
    const identity = characterRow?.identity ?? source.identity;
    const extra = typeof identity === "string" && identity.trim().startsWith("{")
        ? (() => { try { return JSON.parse(identity) as Record<string, any>; } catch { return {}; } })()
        : asRecord(identity);
    return Array.from(new Set([
        ...readAliases(node?.metadata?.characterAliases),
        ...readAliases(extra.aliasNames), ...readAliases(extra.aliases),
        ...readAliases(characterRow?.aliases ?? characterRow?.alias),
        ...readAliases(linkedPlan?.aliases ?? linkedPlan?.aliasNames),
    ]));
}
/** 只补身份字段：用户已编辑（sharedAssetReference.edits）的字段永不覆盖，其余缺失/不一致才回填。 */
function identityBackfill(kind: "character" | "scene" | "prop", identity: SharedIdentityResolution,
    node: Record<string, any> | undefined) {
    const fields: Record<string, unknown> = { productionAssetId: identity.productionAssetId };
    if (identity.canonicalName) fields[`${kind}CanonicalName`] = identity.canonicalName;
    if (identity.aliases.length) fields[`${kind}Aliases`] = identity.aliases;
    const edits = asRecord(node?.metadata?.sharedAssetReference?.edits);
    const result: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(fields)) {
        if (Object.hasOwn(edits, `metadata.${field}`)) continue;
        if (JSON.stringify(node?.metadata?.[field]) !== JSON.stringify(value)) result[field] = value;
    }
    return result;
}
export function entityNodeOperations(project: Record<string, any>, data: EpisodeProductionData, owner: Owner, previous: EpisodeProductionData | undefined, layout: ProductionLayoutPlan, resolver?: EntityIdentityResolver): CanvasOperation[] {
    if (!data.director) return [];
    const planRows = Array.isArray(data.director.source.asset_plan) ? data.director.source.asset_plan as Array<Record<string, any>> : [];
    const prior = new Map(productionEntities(previous?.director?.source || {}, owner).map(entity => [`${entity.kind}:${entity.entityId}`, entity]));
    return productionEntities(data.director.source, owner).flatMap((entity): CanvasOperation[] => {
        const binding: ProductionEntityBinding = { ownerKind: owner.kind, ownerId: owner.id, kind: entity.kind, entityId: entity.entityId };
        const unit = layout.units.find(unit => unit.id === `entity:${entity.kind}:${entity.entityId}`);
        const member = unit?.members[0];
        if (!member) throw new Error("制作实体缺少正式画布布局");
        const node = nodes(project).find(node => node.id === member.nodeId);
        const nameKey = `${entity.kind}Name`, descriptionKey = `${entity.kind}Description`;
        const characterRow = entity.kind === "character"
            ? ((data.director!.source.character_registry as Array<Record<string, any>> || []).find(row => String(row.id || "") === entity.entityId))
            : undefined;
        const voice = characterRow?.voice && typeof characterRow.voice === "object" ? characterRow.voice : {};
        const voiceProjection = characterRow && (Object.hasOwn(characterRow, "voice_description") || Object.hasOwn(characterRow, "voice") || Object.values(voice).some(Boolean)) ? {
            characterVoiceDescription: String(characterRow.voice_description || ""),
            characterVoiceUrl: String(voice.url || ""),
            characterVoiceName: String(voice.name || ""),
            characterVoiceStorageKey: String(voice.storageKey || ""),
            characterVoiceAssetId: String(voice.assetId || ""),
        } : {};
        const imageProjection = subjectImageForEntity(project, data.director!.source as Record<string, any>, owner, entity);
        const linkedPlan = planRows.find(plan => plan.kind === entity.kind && String(plan.entity_id || plan.id || plan.asset_id || "") === entity.entityId && plan.sharedSource);
        const sharedSource = linkedPlan?.sharedSource as { dramaId?: string; assetId?: string; sourceProjectId?: string; sourceNodeId?: string } | undefined;
        const sharedAssetReference = !(sharedSource?.sourceProjectId === project.id && sharedSource?.sourceNodeId === member.nodeId) && sharedSource?.dramaId && sharedSource.assetId && sharedSource.sourceProjectId && sharedSource.sourceNodeId
            ? { dramaId: sharedSource.dramaId, assetId: sharedSource.assetId, sourceProjectId: sharedSource.sourceProjectId, sourceNodeId: sharedSource.sourceNodeId, writeThrough: true }
            : undefined;
        // Only the formal shared owner may nominate an asset ID for an original card.
        // A layout-only projection has no write authority and can never mint a hashed asset.
        const plans=planRows.filter(p=>p.kind===entity.kind && String(p.entity_id||p.id||p.asset_id||"")===entity.entityId);
        const primary=plans.filter(p=>!p.sharedSource && p.canvas_scope==="shared");
        const role=owner.kind==="canvas" && owner.id===project.id && !node?.metadata?.sharedLibraryAssetId ? {
            directorNodeRole: primary.length===1 && plans.length===1 ? "formal-source" : "projection",
            ...(primary.length===1 && plans.length===1 ? {directorSourceAssetId:String(primary[0].asset_id||primary[0].id||"")} : {}),
        } : {};
        const aliases = entityAliases(data.director!.source as Record<string, any>, characterRow, linkedPlan, node);
        const aliasProjection = entity.kind === "character" && aliases.length ? { characterAliases: aliases } : {};
        const resolvedIdentity = resolver?.(entity.kind, entity.name, aliases, sharedSource);
        const backfill = resolvedIdentity ? identityBackfill(entity.kind, resolvedIdentity, node) : undefined;
        if (!node) return [{ type: "add_node", id: member.nodeId, nodeType: entity.kind, title: entity.name, position: member.position, width: member.size.width, height: member.size.height,
            metadata: { ...role, productionEntity: binding, [nameKey]: entity.name, [descriptionKey]: entity.description, productionLayoutUnitId: unit!.id, productionLayoutBounds: member.size,
                ...aliasProjection, ...(sharedAssetReference ? { sharedAssetReference } : {}), ...voiceProjection, ...(imageProjection || {}), ...(backfill || {}) } }];
        if (node.type !== entity.kind) throw new Error("制作实体节点类型冲突，未覆盖原节点");
        if (node.metadata?.productionEntity && JSON.stringify(node.metadata.productionEntity) !== JSON.stringify(binding)) throw new Error("制作实体节点来源冲突");
        const metadata: Record<string, any> = { ...role, productionEntity: binding, productionLayoutUnitId: unit!.id, productionLayoutBounds: member.size, ...aliasProjection };
        Object.assign(metadata, voiceProjection);
        if (backfill) Object.assign(metadata, backfill);
        if (sharedAssetReference) metadata.sharedAssetReference = sharedAssetReference;
        if (imageProjection) Object.assign(metadata, imageProjection);
        const old = prior.get(`${entity.kind}:${entity.entityId}`);
        for (const [field, value, baseline] of [[nameKey, entity.name, old?.name], [descriptionKey, entity.description, old?.description]] as const) {
            if (old && value === baseline) continue;
            const actual = String(node.metadata?.[field] || "");
            if (actual === value) continue;
            // Only a changed source field can conflict; leave unrelated local fields untouched.
            if (old && node.metadata?.productionEntity && actual !== baseline) throw new Error("制作实体的同一字段已变化，请回读后再编辑");
            metadata[field] = value;
        }
        const reference = node.metadata?.sharedAssetReference;
        if (reference) {
            if (reference.writeThrough) {
                // 正式资产计划选出的共享来源（sharedAssetReference，行177）是当前真值，
                // 节点上残留的旧声明不能反盖新来源；本地编辑记录仍按原逻辑清理。
                if (!metadata.sharedAssetReference) metadata.sharedAssetReference = { ...reference };
                delete metadata.sharedAssetReference.edits;
            } else {
            const edits = { ...reference.edits };
            for (const key of [nameKey, descriptionKey]) if (Object.hasOwn(metadata, key)) {
                const field = `metadata.${key}`, base = edits[field] ? edits[field].base : node.metadata?.[key];
                if (JSON.stringify(metadata[key]) === JSON.stringify(base)) delete edits[field];
                else edits[field] = { base, value: metadata[key] };
            }
            if (metadata[nameKey] !== undefined) {
                const base = edits.title ? edits.title.base : node.title;
                if (entity.name === base) delete edits.title; else edits.title = { base, value: entity.name };
            }
            metadata.sharedAssetReference = { ...reference, edits };
            }
        }
        const patch = (!old || old.name !== entity.name) && node.title !== entity.name ? { title: entity.name } : undefined;
        return patch || Object.entries(metadata).some(([key, value]) => JSON.stringify(node.metadata?.[key]) !== JSON.stringify(value)) ? [{ type: "update_node", id: node.id, patch, metadata }] : [];
    });
}

/** Unlink an explicitly removed shared production entity from its episode canvas. */
export function removedSharedEntityNodeOperations(project: Record<string, any>, before: EpisodeProductionData | undefined, after: EpisodeProductionData, owner: Owner): CanvasOperation[] {
    if (!before?.director || !after.director || owner.kind !== "episode") return [];
    const nextIds = new Set(productionEntities(after.director.source, owner).map(entity => `${entity.kind}:${entity.entityId}`));
    return productionEntities(before.director.source, owner).flatMap((entity): CanvasOperation[] => {
        if (!entity.assetIds.some(assetId => {
            const plan = (before.director!.source.asset_plan as Array<Record<string, any>> || []).find(item => String(item.id || item.asset_id || "") === assetId);
            return Boolean(plan?.sharedSource);
        }) || nextIds.has(`${entity.kind}:${entity.entityId}`)) return [];
        const binding: ProductionEntityBinding = { ownerKind: owner.kind, ownerId: owner.id, kind: entity.kind, entityId: entity.entityId };
        const node = nodes(project).find(item => JSON.stringify(item.metadata?.productionEntity) === JSON.stringify(binding));
        return node ? [{ type: "delete_node", id: node.id }] : [];
    });
}

/** Delete the episode-owned entity node when its Subject registration is removed. */
export function removedSubjectEntityNodeOperations(project: Record<string, any>, before: EpisodeProductionData | undefined, after: EpisodeProductionData, owner: Owner, preserveSharedSources = false): CanvasOperation[] {
    // Removing a subject registration may delete its episode projection, never the library source itself.
    if (preserveSharedSources || !before?.director || !after.director) return [];
    const nextSubjects = new Set((Array.isArray(after.director.source.subject_registry) ? after.director.source.subject_registry : []).map((subject: Record<string, any>) => String(subject.id || "")));
    return (Array.isArray(before.director.source.subject_registry) ? before.director.source.subject_registry : []).flatMap((subject: Record<string, any>): CanvasOperation[] => {
        if (nextSubjects.has(String(subject.id || ""))) return [];
        const reference = subject.entityRef || {};
        if (reference.ownerKind !== owner.kind || String(reference.ownerId || "") !== owner.id) return [];
        const kind = reference.kind === "asset" ? "prop" : String(reference.kind || "");
        const binding: ProductionEntityBinding = { ownerKind: owner.kind as ProductionEntityBinding["ownerKind"], ownerId: owner.id, kind: kind as ProductionEntityBinding["kind"], entityId: String(reference.id || "") };
        if (!binding.entityId || !["character", "scene", "prop"].includes(binding.kind)) return [];
        const node = nodes(project).find(item => {
            const existing = item.metadata?.productionEntity;
            return existing?.ownerKind === binding.ownerKind && existing?.ownerId === binding.ownerId && existing?.kind === binding.kind && existing?.entityId === binding.entityId;
        });
        return node ? [{ type: "delete_node", id: node.id }] : [];
    });
}

/** Reverse edits to definitions in the same ops transaction; media remains on its canvas node. */
export function syncEntityNodeEdits(db: BackendDatabase, projectId: string, before: Record<string, any>, after: Record<string, any>, options: { syncImageProjections?: boolean } = {}) {
    const empty = { updates: [] as Array<{ entityId: string; revision: number }>, operations: [] as CanvasOperation[] };
    if (!nodes(before).some(node => node.metadata?.productionEntity)) return empty;
    const episode = db.getDramaEpisodeByCanvasId(projectId);
    const owner: Owner = episode ? { kind: "episode", id: episode.id } : { kind: "canvas", id: projectId };
    const historicalNodes = new Set(owner.kind === "canvas" ? db.db.prepare("SELECT alias_id FROM shared_asset_aliases WHERE alias_type='node' AND alias_project_id=?").all(projectId).map(row => String(row.alias_id)) : []);
    const table = episode ? "episode_productions" : "canvas_productions", column = episode ? "episode_id" : "project_id";
    const row = db.db.prepare(`SELECT revision,draft_json FROM ${table} WHERE ${column}=?`).get(owner.id) as { revision: number; draft_json: string } | undefined;
    if (!row) return empty;
    const draft = decodeStoredJson<EpisodeProductionData>(row.draft_json);
    if (!draft.director) return empty;
    const previousSource = structuredClone(draft.director.source);
    let changed = false;
    for (const entity of productionEntities(draft.director.source, owner)) {
        const old = nodes(before).find(node => !historicalNodes.has(node.id) && node.metadata?.productionEntity?.kind === entity.kind && node.metadata.productionEntity.entityId === entity.entityId);
        if (!old) continue;
        const node = nodes(after).find(node => node.id === old.id);
        if (!node) {
            const entityReferenceKind = entity.kind === "prop" ? "asset" : entity.kind;
            const source = draft.director.source as Record<string, any>;
            const assetIds = new Set(entity.assetIds);
            const subjects = (Array.isArray(source.subject_registry) ? source.subject_registry : []).filter((subject: Record<string, any>) =>
                subject.entityRef?.kind === entityReferenceKind && String(subject.entityRef?.id || "") === entity.entityId);
            const subjectIds = new Set(subjects.map((subject: Record<string, any>) => String(subject.id || "")));
            const references = (value: unknown): boolean => {
                if (typeof value === "string") return subjectIds.has(value) || assetIds.has(value);
                if (Array.isArray(value)) return value.some(references);
                if (!value || typeof value !== "object") return false;
                const row = value as Record<string, any>;
                if ((row.projectId === projectId && row.nodeId === old.id) ||
                    (row.sourceProjectId === projectId && row.sourceNodeId === old.id) ||
                    (row.sourceNodeId === old.id && !row.sourceProjectId)) return true;
                // Only structured reference fields, never a matching word in user prose.
                return Object.entries(row).some(([key, child]) =>
                    /^(?:asset_?ids?|subject_?ids?|speakerSubjectId|attention_subject_ids|required_assets|depends_on|keyframeAssetId|keyframe_asset_id|anchor_asset_id|sourceAssetId|source_asset_id)$/i.test(key)
                        ? references(child) : typeof child === "object" && references(child));
            };
            const shots = Array.isArray(source.shots) ? source.shots : [];
            const used = shots.filter((shot: Record<string, any>) => references(shot)
                || (entity.kind === "character" && (shot.characters || []).some((character: any) => String(character.id || character.character_id || character) === entity.entityId))
                || (entity.kind === "scene" && String(shot.scene_id || "") === entity.entityId));
            if (used.length || (Array.isArray(source.utterances) ? source.utterances : []).some(references)
                || (entity.kind === "scene" && (Array.isArray(source.script_scenes) ? source.script_scenes : []).some((scene: Record<string, any>) => String(scene.scene_id || scene.id || "") === entity.entityId))
                || (Array.isArray(source.ledger?.facts) ? source.ledger.facts : []).some((fact: Record<string, any>) => String(fact.object_id || "") === entity.entityId || assetIds.has(String(fact.object_id || "")))
                || (Array.isArray(source.subject_registry) ? source.subject_registry : []).some((subject: Record<string, any>) => !subjectIds.has(String(subject.id || "")) && references(subject.pictureBindings))
                || (Array.isArray(source.asset_plan) ? source.asset_plan : []).some((plan: Record<string, any>) => !assetIds.has(String(plan.id || plan.asset_id || "")) && references(plan.depends_on))
                || (Array.isArray(source.asset_cards) ? source.asset_cards : []).some((card: Record<string, any>) => !assetIds.has(String(card.id || card.asset_id || "")) && references(card.references)))
                throw new Error(`SUBJECT_STILL_REFERENCED: 「${entity.name}」仍被分镜、剧本或资产引用${used.length ? "（镜头：" + used.map((shot: Record<string, any>) => shot.id).join("、") + "）" : ""}；请先解除对应引用`);
            const batchTable = episode ? "episode_production_batches" : "canvas_production_batches";
            const active = db.db.prepare(`SELECT run_id FROM ${batchTable} WHERE ${column}=? AND status IN ('pending','running','paused','awaiting_review') AND EXISTS (SELECT 1 FROM json_each(stored_json_text(targets_json)) WHERE value IN (SELECT value FROM json_each(?))) LIMIT 1`)
                .get(owner.id, JSON.stringify([`entity:${entity.kind}:${entity.entityId}`, ...entity.assetIds.map(id => `asset:${id}`)]));
            if (active) throw new Error(`ASSET_RUN_ACTIVE: 资产正被制作批次 ${active.run_id} 使用`);
            for (const assetId of entity.assetIds) deleteDirectorAsset(draft.director, assetId);
            const next = draft.director.source as Record<string, any>;
            if (entity.kind === "character") next.character_registry = (Array.isArray(next.character_registry) ? next.character_registry : []).filter((item: Record<string, any>) => String(item.id || "") !== entity.entityId);
            if (entity.kind === "scene") next.scene_registry = (Array.isArray(next.scene_registry) ? next.scene_registry : []).filter((item: Record<string, any>) => String(item.id || "") !== entity.entityId);
            next.subject_registry = (Array.isArray(next.subject_registry) ? next.subject_registry : []).filter((subject: Record<string, any>) => !subjectIds.has(String(subject.id || "")));
            draft.director.sourceHash = directorHash(next);
            draft.director.artifacts = draft.director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
            draft.director.executionAuthorized = false;
            projectDirector(draft);
            changed = true;
            continue;
        }
        const nameKey = `${entity.kind}Name`, descriptionKey = `${entity.kind}Description`;
        const name = String(node.metadata?.[nameKey] || node.title || ""), description = String(node.metadata?.[descriptionKey] || "");
        const character = entity.kind === "character"
            ? (draft.director.source.character_registry as Array<Record<string, any>> || []).find(item => String(item.id || "") === entity.entityId)
            : undefined;
        const voiceDescription = String(node.metadata?.characterVoiceDescription || "");
        const voiceFields = ["characterVoiceUrl", "characterVoiceName", "characterVoiceStorageKey", "characterVoiceAssetId"] as const;
        const voice = {
            url: String(node.metadata?.characterVoiceUrl || ""),
            name: String(node.metadata?.characterVoiceName || ""),
            storageKey: String(node.metadata?.characterVoiceStorageKey || ""),
            assetId: String(node.metadata?.characterVoiceAssetId || ""),
        };
        const hasVoiceBinding = Object.values(voice).some(Boolean);
        const reference = node.metadata?.sharedAssetReference;
        if (reference?.writeThrough) {
            const oldName = String(old.metadata?.[nameKey] || old.title || ""), oldDescription = String(old.metadata?.[descriptionKey] || "");
            const referenceEdits = Object.keys(reference.edits || {});
            if (referenceEdits.length) {
                if (name !== oldName && name !== entity.name || description !== oldDescription && description !== entity.description) throw new Error("共享资产相同字段已变化，请回读后再编辑");
                // Name and description may already be written through; continue below
                // so voice edits in the same node operation reach the same source.
            }
            const patch: Record<string, any> = {};
            if (name !== oldName && name !== entity.name) patch[entity.kind === "prop" ? "asset_name" : "name"] = name;
            if (description !== oldDescription && description !== entity.description) {
                const collection = entity.kind === "character" ? "character_registry" : entity.kind === "scene" ? "scene_registry" : "asset_plan";
                const target = (draft.director.source[collection] as Record<string, any>[]).find(item => String(item.id || item.asset_id) === entity.entityId)!;
                const value = target[entity.descriptionField];
                patch[entity.descriptionField] = value && typeof value === "object" ? { ...value, description } : description;
            }
            if (character && voiceDescription !== String(old.metadata?.characterVoiceDescription || "") && voiceDescription !== String(character.voice_description || "")) patch.voice_description = voiceDescription;
            if (character && voiceFields.some(field => String(node.metadata?.[field] || "") !== String(old.metadata?.[field] || ""))) patch.voice = hasVoiceBinding ? voice : null;
            if (Object.keys(patch).length) {
                applyDirectorSourcePatch(draft.director, entity.kind === "scene" ? "environment" : entity.kind === "prop" ? "asset" : "character", entity.entityId, patch);
                changed = true;
            }
            continue;
        }
        const patch: Record<string, any> = {};
        if (name !== String(old.metadata?.[nameKey] || old.title || "")) {
            if (String(old.metadata?.[nameKey] || old.title || "") !== entity.name) throw new Error("制作实体名称已变化，请回读后再编辑");
            patch[entity.kind === "prop" ? "asset_name" : "name"] = name;
        }
        if (description !== String(old.metadata?.[descriptionKey] || "")) {
            if (String(old.metadata?.[descriptionKey] || "") !== entity.description) throw new Error("制作实体描述已变化，请回读后再编辑");
            const collection = entity.kind === "character" ? "character_registry" : entity.kind === "scene" ? "scene_registry" : "asset_plan";
            const target = (draft.director.source[collection] as Record<string, any>[]).find(item => String(item.id || item.asset_id) === entity.entityId)!;
            const value = target[entity.descriptionField];
            patch[entity.descriptionField] = value && typeof value === "object" ? { ...value, description } : description;
        }
        if (character && voiceDescription !== String(old.metadata?.characterVoiceDescription || "")) {
            if (String(old.metadata?.characterVoiceDescription || "") !== String(character.voice_description || "")) throw new Error("制作实体声线说明已变化，请回读后再编辑");
            patch.voice_description = voiceDescription;
        }
        if (character && voiceFields.some(field => String(node.metadata?.[field] || "") !== String(old.metadata?.[field] || ""))) {
            const oldVoice = {
                url: String(old.metadata?.characterVoiceUrl || ""), name: String(old.metadata?.characterVoiceName || ""),
                storageKey: String(old.metadata?.characterVoiceStorageKey || ""), assetId: String(old.metadata?.characterVoiceAssetId || ""),
            };
            if (JSON.stringify(character.voice || null) !== JSON.stringify(Object.values(oldVoice).some(Boolean) ? oldVoice : null)) throw new Error("制作实体绑定声线已变化，请回读后再编辑");
            patch.voice = hasVoiceBinding ? voice : null;
        }
        if (Object.keys(patch).length) {
            applyDirectorSourcePatch(draft.director, entity.kind === "scene" ? "environment" : entity.kind === "prop" ? "asset" : "character", entity.entityId, patch);
            changed = true;
        }
    }
    const imageOperations: CanvasOperation[] = [];
    if (options.syncImageProjections !== false) for (const entity of productionEntities(draft.director.source, owner)) {
        const imageProjection = subjectImageForEntity(after, draft.director.source as Record<string, any>, owner, entity);
        if (!imageProjection) continue;
        const binding: ProductionEntityBinding = { ownerKind: owner.kind, ownerId: owner.id, kind: entity.kind, entityId: entity.entityId };
        const entityNode = nodes(after).find(node => !historicalNodes.has(node.id) && JSON.stringify(node.metadata?.productionEntity) === JSON.stringify(binding));
        if (!entityNode || Object.entries(imageProjection).every(([key, value]) => JSON.stringify(entityNode.metadata?.[key]) === JSON.stringify(value))) continue;
        imageOperations.push({ type: "update_node", id: entityNode.id, metadata: imageProjection });
    }
    if (!changed && !imageOperations.length) return empty;
    if (changed) {
        if (isSubjectPromptAssembly(draft.director.source)) {
            const diagnostics = changedModelTextIdDiagnostics(previousSource, draft.director.source);
            if (diagnostics.length) throw new ProductionValidationError(diagnostics);
        }
        projectDirector(draft);
        db.db.prepare(`UPDATE ${table} SET revision=?,draft_json=?,updated_at=? WHERE ${column}=?`).run(row.revision + 1, JSON.stringify(withoutDirectorProjection(draft)), new Date().toISOString(), owner.id);
    }
    return { updates: changed ? [{ entityId: owner.id, revision: row.revision + 1 }] : [], operations: imageOperations };
}

/** Keep explicit H3 references to scene nodes current in the same canvas transaction. */
export function syncH3SceneImageReferences(before: Record<string, any>, after: Record<string, any>, protectedBindings: ReadonlySet<string> = new Set()): CanvasOperation[] {
    const scenes = new Map<string, Record<string, any>>();
    for (const oldNode of nodes(before)) {
        if (oldNode.type !== "scene") continue;
        const nextNode = nodes(after).find(node => node.id === oldNode.id);
        if (!nextNode) continue;
        const oldImage = oldNode.metadata?.sceneImage || {}, image = nextNode.metadata?.sceneImage || {};
        if (["url", "storageKey", "mimeType"].every(key => String(oldImage[key] || "") === String(image[key] || ""))) continue;
        scenes.set(oldNode.id, image);
    }
    if (!scenes.size) return [];
    return nodes(after).filter(node => String(node.type || "").startsWith("minimax-h3:")).flatMap(h3 => {
        let changed = false;
        const segments = (Array.isArray(h3.metadata?.segments) ? h3.metadata.segments : []).map((segment: Record<string, any>) => {
            const references = Array.isArray(segment.referenceBindings) ? segment.referenceBindings : [];
            let referencesChanged = false;
            const nextReferences = references.map((reference: Record<string, any>) => {
                const image = scenes.get(String(reference.sourceNodeId || ""));
                if (!image || reference.role !== "scene" || reference.mediaType !== "image"
                    || reference.resultSelectionPolicy?.mode === "selected_result" || protectedBindings.has(String(reference.pictureBindingId || ""))) return reference;
                const next: Record<string, any> = { ...reference, url: String(image.url || ""), storageKey: String(image.storageKey || ""), mimeType: String(image.mimeType || "image/png") };
                if (["url", "storageKey", "mimeType"].every(key => String(reference[key] || "") === String(next[key] || ""))) return reference;
                referencesChanged = true;
                return next;
            });
            if (!referencesChanged) return segment;
            changed = true;
            const nextSegment: Record<string, any> = { ...segment, referenceBindings: nextReferences,
                ...(segment.result || segment.resultStorageKey ? { inputOutdated: true } : {}) };
            if (segment.productionClipProjection) {
                const projection = { ...segment.productionClipProjection, fieldHashes: { ...segment.productionClipProjection.fieldHashes, referenceBindings: projectionHash(nextReferences) } };
                nextSegment.productionClipProjection = { ...projection, inputHash: clipInputHash(nextSegment) };
            }
            return nextSegment;
        });
        return changed ? [{ type: "update_node", id: h3.id, metadata: { segments } }] : [];
    });
}

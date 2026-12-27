import crypto from "node:crypto";
import { canonicalProduction, type DirectorProduction, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { normalizeAssetCard } from "@basketikun/canvas-agent/drama/asset-card-contract";
import { currentCompilationArtifact } from "@basketikun/canvas-agent/drama/compilation-scope";

type Row = Record<string, any>;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter((item): item is Row => Boolean(item) && typeof item === "object" && !Array.isArray(item)) : [];
const valueOf = (row: Row) => String(row.asset_id || row.id || "");
const assetReferenceFields = new Set([
    "asset_id", "assetId", "asset_ids", "assetIds", "depends_on", "required_assets", "requiredAssets",
    "keyframeAssetId", "keyframe_asset_id", "anchor_asset_id", "sourceAssetId", "source_asset_id",
]);
const entityReferenceFields = new Set([
    "scene_id", "sceneId", "source_scene_id", "character_id", "characterId", "character_ids", "characterIds",
]);
const subjectReferenceFields = new Set([
    "subjectId", "subject_id", "subjectIds", "subject_ids", "speakerSubjectId", "speaker_subject_id",
    "pictureBindingIds", "picture_binding_ids", "attention_subject_ids",
]);
const factReferenceFields = new Set(["fact_id", "factId", "fact_ids", "factIds", "continuityFactIds", "continuity_facts"]);
const OMIT = Symbol("omit");

function hasDirectMatch(value: unknown, wanted: Set<string>): boolean {
    return typeof value === "string" && wanted.has(value);
}

function stripDirectMatches(value: unknown, wanted: Set<string>): unknown {
    return Array.isArray(value) ? value.filter(item => !hasDirectMatch(item, wanted)) : value;
}

/** Clear only structured links to the removed draft asset; prose and unrelated records remain intact. */
function detachReferences(value: unknown, assetIds: Set<string>, subjectIds: Set<string>, entityIds: Set<string>, factIds: Set<string>, parentKey = ""): any {
    if (Array.isArray(value)) {
        const result: unknown[] = [];
        for (const item of value) {
            if (item && typeof item === "object" && !Array.isArray(item)) {
                const row = item as Row;
                if (parentKey === "subject_usages" && hasDirectMatch(row.subjectId ?? row.subject_id, subjectIds)) continue;
                if (parentKey === "stateRequirements" && hasDirectMatch(row.factId ?? row.fact_id, factIds)) continue;
                if (parentKey === "pictureBindings" && hasDirectMatch(row.assetId ?? row.asset_id, assetIds)) continue;
                if ((parentKey === "keyframes" || parentKey === "references" || parentKey === "reference_requirements") && hasDirectMatch(row.assetId ?? row.asset_id, assetIds)) continue;
            }
            const next = detachReferences(item, assetIds, subjectIds, entityIds, factIds);
            if (next !== OMIT) result.push(next);
        }
        return result;
    }
    if (!value || typeof value !== "object") return value;
    const row = value as Row;
    if (typeof row.object_kind === "string" && (hasDirectMatch(row.object_id, assetIds) || hasDirectMatch(row.object_id, entityIds))) return OMIT;
    if (row.entityRef && typeof row.entityRef === "object") {
        const ref = row.entityRef as Row;
        if ((ref.kind === "asset" && hasDirectMatch(ref.id, assetIds)) || ((ref.kind === "scene" || ref.kind === "character") && hasDirectMatch(ref.id, entityIds))) return OMIT;
    }
    const result: Row = {};
    for (const [key, child] of Object.entries(row)) {
        if (key === "sharedSource" && child && typeof child === "object" && hasDirectMatch((child as Row).assetId, assetIds)) continue;
        if (key === "source_anchor" && child && typeof child === "object" && hasDirectMatch((child as Row).scene_id, entityIds)) {
            const anchor = detachReferences(child, assetIds, subjectIds, entityIds, factIds) as Row;
            if (hasDirectMatch((child as Row).id, entityIds)) delete anchor.id;
            if (Object.keys(anchor).length) result[key] = anchor;
            continue;
        }
        if (assetReferenceFields.has(key)) {
            if (Array.isArray(child)) result[key] = stripDirectMatches(child, assetIds);
            else if (!hasDirectMatch(child, assetIds)) result[key] = detachReferences(child, assetIds, subjectIds, entityIds, factIds, key);
            continue;
        }
        if (entityReferenceFields.has(key)) {
            if (Array.isArray(child)) result[key] = stripDirectMatches(child, entityIds);
            else if (!hasDirectMatch(child, entityIds)) result[key] = detachReferences(child, assetIds, subjectIds, entityIds, factIds, key);
            continue;
        }
        if (subjectReferenceFields.has(key)) {
            if (Array.isArray(child)) result[key] = stripDirectMatches(child, subjectIds);
            else if (!hasDirectMatch(child, subjectIds)) result[key] = detachReferences(child, assetIds, subjectIds, entityIds, factIds, key);
            continue;
        }
        if (factReferenceFields.has(key)) {
            if (Array.isArray(child)) result[key] = stripDirectMatches(child, factIds);
            else if (!hasDirectMatch(child, factIds)) result[key] = detachReferences(child, assetIds, subjectIds, entityIds, factIds, key);
            continue;
        }
        const next = detachReferences(child, assetIds, subjectIds, entityIds, factIds, key);
        if (next !== OMIT) result[key] = next;
    }
    return result;
}

/** Keyframe subject→binding maps are records of id arrays, not reference fields; drop orphaned ids. */
function stripRemovedPictureBindingIds(source: Record<string, any>, removed: Set<string>) {
    if (!removed.size) return;
    for (const shot of rows(source.shots)) for (const frame of rows(shot.keyframes)) {
        const map = frame.subjectPictureBindingIds;
        if (!map || typeof map !== "object" || Array.isArray(map)) continue;
        for (const [subjectId, ids] of Object.entries(map as Record<string, unknown>)) {
            if (!Array.isArray(ids)) continue;
            const kept = ids.filter(id => !removed.has(String(id)));
            if (kept.length) map[subjectId] = kept; else delete map[subjectId];
        }
    }
}

export function createManualDirectorAsset(director: DirectorProduction, operation: Extract<ProductionOperation, { type: "create_manual_director_asset" }>, owner: { kind: "episode" | "canvas"; id: string }): void {
    const source = director.source as Record<string, any>;
    const plan = { ...structuredClone(operation.assetPlan), created_by: "manual" } as Row;
    // 图片路由、配方、模式和生成状态由卡片自身推导，调用方不需要（也不能）手填；
    // 内容字段（seven_steps/transaction）缺了会在编译预检里按卡报出，而不是等到编译器抛出
    // "IM2 alias routing missing" 这种无法归因的错误。
    const normalized = normalizeAssetCard(structuredClone({ ...operation.assetCard }) as Row);
    const card = normalized.card;
    const id = String(plan.id || "").trim();
    const kind = String(plan.kind || "");
    if (!id || !["character", "scene", "prop"].includes(kind) || plan.status !== "planned") throw new Error("MANUAL_ASSET_INVALID: assetPlan must be a planned character, scene or prop with a stable ID");
    if (String(card.id || "") !== id || String(card.asset_id || "") !== id || card.asset_kind !== kind) throw new Error(`MANUAL_ASSET_CARD_MISMATCH: ${id}`);
    if (rows(plan.depends_on).length || (Array.isArray(plan.depends_on) && plan.depends_on.length)) throw new Error(`MANUAL_ASSET_DEPENDENCIES_NOT_EMPTY: ${id}`);
    if (Array.isArray(card.references) && card.references.length) throw new Error(`MANUAL_ASSET_REFERENCES_NOT_EMPTY: ${id}`);
    if (card.reference_policy === undefined) card.reference_policy = "none";
    if (card.reference_policy !== "none") throw new Error(`MANUAL_ASSET_REFERENCE_POLICY_INVALID: ${id}`);
    if (rows(source.asset_plan).some(row => valueOf(row) === id) || rows(source.asset_cards).some(row => valueOf(row) === id)) throw new Error(`ASSET_ALREADY_EXISTS: ${id}`);

    const registryKind = kind === "character" || kind === "scene" ? kind : undefined;
    const entityId = registryKind ? String(plan.entity_id || "") : id;
    const registryEntity = operation.registryEntity ? structuredClone(operation.registryEntity) as Row : undefined;
    let attachedExistingEntity = false;
    if (registryKind) {
        if (operation.registryKind !== registryKind || !registryEntity || String(registryEntity.id || "") !== entityId || !String(registryEntity.name || "").trim()) throw new Error(`MANUAL_ASSET_REGISTRY_MISMATCH: ${id}`);
        const registry = registryKind === "character" ? "character_registry" : "scene_registry";
        const existing = rows(source[registry]).filter(row => String(row.id || "") === entityId);
        if (existing.length) {
            if (!operation.attachExistingEntity || existing.length !== 1 || String(existing[0].name || existing[0].scene_name || "").trim() !== String(registryEntity.name).trim()
                || rows(source.asset_plan).some(row => String(row.entity_id || "") === entityId && String(row.kind || row.asset_kind) === kind))
                throw new Error(`ASSET_ENTITY_ALREADY_EXISTS: ${entityId}`);
            attachedExistingEntity = true;
        } else if (operation.attachExistingEntity) throw new Error(`ASSET_ENTITY_MISSING: ${entityId}`);
    } else if (operation.registryKind || operation.registryEntity) throw new Error(`MANUAL_ASSET_REGISTRY_UNEXPECTED: ${id}`);

    // The registered rows must never alias the caller's operation objects: the same operation set
    // is applied more than once per request (candidate pass, then the committed pass), and later
    // steps such as ensureSharedSubjectPictureBinding mutate the registered Subject in place. An
    // aliased op would come back with a picture binding and fail this operation's own contract
    // ("SUBJECT_MISMATCH" on the second pass), so every row is deep-copied before it is stored.
    const subject = operation.subject ? structuredClone(operation.subject) as Row : undefined;
    if (subject) {
        const expectedSubjectKind = registryKind || "asset";
        if (String(subject.entityRef?.ownerKind || "") !== owner.kind || String(subject.entityRef?.ownerId || "") !== owner.id) throw new Error(`MANUAL_ASSET_SUBJECT_OWNER_MISMATCH: ${id}`);
        if (String(subject.entityRef?.kind || "") !== expectedSubjectKind || String(subject.entityRef?.id || "") !== entityId || rows(subject.pictureBindings).length) throw new Error(`MANUAL_ASSET_SUBJECT_MISMATCH: ${id}`);
        if (rows(source.subject_registry).some(row => String(row.id || "") === String(subject.id || ""))) throw new Error(`SUBJECT_ALREADY_EXISTS: ${String(subject.id || "")}`);
    }

    const nextSource: Row = {
        ...source,
        asset_plan: [...rows(source.asset_plan), plan],
        asset_cards: [...rows(source.asset_cards), card],
    };
    if (registryKind && !attachedExistingEntity) {
        const registry = registryKind === "character" ? "character_registry" : "scene_registry";
        nextSource[registry] = [...rows(source[registry]), registryEntity];
    }
    if (subject) nextSource.subject_registry = [...rows(source.subject_registry), subject];
    director.source = nextSource as DirectorProduction["source"];
    director.sourceHash = crypto.createHash("sha256").update(canonicalProduction(director.source)).digest("hex");
    // 按 scoped inputHash 判新旧，而不是一刀切：增删某个资产不该废掉无关 Clip 的产物。
    director.artifacts = director.artifacts.map(artifact => currentCompilationArtifact(director, artifact) ? artifact : { ...artifact, status: "stale" as const });
    director.executionAuthorized = false;
    if (director.workflow.currentWork) director.workflow.currentWork = { ...director.workflow.currentWork, sourceHash: director.sourceHash };
}

/** Removes an asset definition and its asset-ID links while preserving its registered scene/character entity. */
export function deleteDirectorAsset(director: DirectorProduction, assetId: string, options: { removeEntity?: boolean } = {}): void {
    const id = assetId.trim();
    if (!id) throw new Error("ASSET_ID_REQUIRED: 资产 ID 不能为空");
    const source = director.source as Record<string, any>;
    const plans = rows(source.asset_plan), plan = plans.find(row => valueOf(row) === id);
    // 绑定型资产没有 asset_plan 条目：它只以 binding key 存在于 director.assets（多为跨集残留的
    // keyframe/storyboard 绑定）。这类条目没有任何 plan 可删，但仍然阻塞 readiness，必须能清掉。
    const bindingOnly = !plan && Object.entries(director.assets || {}).some(([key, value]) =>
        key === id || String((value as Row)?.canvasReferenceBindingId || "") === id);
    if (!plan && !bindingOnly) throw new Error(`ASSET_NOT_FOUND: ${id}`);

    const kind = String(plan?.kind || plan?.asset_type || plan?.role || "").toLowerCase();
    const entityKind = kind === "character" || kind === "person" || kind === "role" ? "character"
        : kind === "scene" || kind === "environment" || kind === "location" ? "scene" : "asset";
    const allSubjects = rows(source.subject_registry);
    let relatedSubjects = entityKind === "asset"
        ? allSubjects.filter(subject => subject.entityRef?.kind === "asset" && String(subject.entityRef?.id || "") === id)
        : [];

    // 显式 removeEntity：删除素材的同时清掉它登记的角色/场景实体与关联主体。默认关闭，
    // 保留现有「删素材只删定义、实体与场次结构不动」的语义。仅在实体确实无人引用时允许，
    // 否则会留下指向已删实体的镜头/台词/连续性悬空引用，制作稿合同反而不可读。
    let entityRegistryKey: "character_registry" | "scene_registry" | undefined;
    let entityIdToRemove: string | undefined;
    if (options.removeEntity === true) {
        if (!plan) throw new Error(`ASSET_REMOVE_ENTITY_NO_PLAN: ${id}`);
        entityIdToRemove = String(plan.entity_id || "").trim();
        if (!entityIdToRemove) throw new Error(`ASSET_ENTITY_ID_REQUIRED: ${id}`);
        entityRegistryKey = entityKind === "character" ? "character_registry" : entityKind === "scene" ? "scene_registry" : undefined;
        if (!entityRegistryKey) throw new Error(`ASSET_REMOVE_ENTITY_UNSUPPORTED: ${entityKind}`);
        // 关联主体：按实体身份或指向本素材的图片绑定命中；与原有 asset 型主体合并去重。
        const extraSubjects = allSubjects.filter(subject => {
            const ref = subject.entityRef && typeof subject.entityRef === "object" ? subject.entityRef as Row : {};
            const byEntity = String(ref.kind || "") === entityKind && String(ref.id || "") === entityIdToRemove;
            const byBinding = rows(subject.pictureBindings).some(binding => String(binding.assetId || binding.asset_id || "") === id);
            return byEntity || byBinding;
        });
        relatedSubjects = [...new Set([...relatedSubjects, ...extraSubjects])];
        const removingSubjectIds = new Set(relatedSubjects.map(subject => String(subject.id || "")));
        const hasSubjectRef = (ids: unknown): boolean => Array.isArray(ids) && ids.some(item => removingSubjectIds.has(String(item)));
        const ledger = source.ledger && typeof source.ledger === "object" ? source.ledger as Row : undefined;
        const stillReferenced = rows(source.shots).some(shot =>
            rows(shot.subject_usages).some(usage => removingSubjectIds.has(String(usage.subjectId ?? usage.subject_id ?? "")))
            || hasSubjectRef(shot.camera?.attention_subject_ids)
            || rows(shot.keyframes).some(frame => hasSubjectRef(frame.subjectIds ?? frame.subject_ids))
            || rows(shot.reference_requirements).some(ref => hasSubjectRef(ref.subjectIds ?? ref.subject_ids))
            || (entityKind === "character" && Array.isArray(shot.characters) && shot.characters.some(row => String(((row && typeof row === "object") ? (row.id ?? row.character_id) : row) || "") === entityIdToRemove))
            || (entityKind === "scene" && String(shot.scene_id || "") === entityIdToRemove))
            || rows(source.utterances).some(line => removingSubjectIds.has(String(line.speakerSubjectId || "")))
            || rows(ledger?.facts).some(fact => String(fact.object_id || "") === entityIdToRemove)
            || (entityKind === "scene" && rows(source.script_scenes).some(scene => String(scene.scene_id || scene.id || "") === entityIdToRemove));
        if (stillReferenced) throw new Error(`ASSET_ENTITY_STILL_REFERENCED: ${entityIdToRemove} 仍被镜头/台词/连续性/场次引用，不能连同实体删除`);
    }
    const subjectIds = new Set(relatedSubjects.map(subject => String(subject.id || "")));
    // Character and scene subjects stay registered on purpose, but the picture bindings that point
    // at this asset must disappear from the Subject *and* from every Shot/keyframe that selected
    // them: a binding id left in `pictureBindingIds` has no owner any more and blocks the whole
    // production contract, which makes every later edit (including "移出本集") fail validation.
    const bindingIds = new Set(allSubjects.flatMap(subject => rows(subject.pictureBindings)
        .filter(binding => String(binding.assetId || binding.asset_id || "") === id)
        .map(binding => String(binding.id || ""))).filter(Boolean));
    const subjectAndBindingIds = new Set([...subjectIds, ...bindingIds]);
    const assetIds = new Set([id]);
    const noEntityIds = new Set<string>();
    const cards = rows(source.asset_cards);
    const ledger = source.ledger && typeof source.ledger === "object" ? source.ledger as Row : undefined;
    const facts = rows(ledger?.facts);
    const removedFacts = new Set(facts.filter(fact => typeof fact.object_kind === "string" && assetIds.has(String(fact.object_id || "")))
        .map(fact => String(fact.id || "")).filter(Boolean));
    const removedEvents = new Set(rows(ledger?.events).filter(event => removedFacts.has(String(event.fact_id || ""))).map(event => String(event.id || "")).filter(Boolean));

    const sourceWithoutAsset: Record<string, any> = {
        ...source,
        asset_plan: plans.filter(row => valueOf(row) !== id),
        asset_cards: cards.filter(row => valueOf(row) !== id),
    };
    if (relatedSubjects.length) sourceWithoutAsset.subject_registry = allSubjects.filter(subject => !relatedSubjects.includes(subject));
    if (entityRegistryKey && entityIdToRemove) {
        sourceWithoutAsset[entityRegistryKey] = rows(source[entityRegistryKey])
            .filter(row => String(row.id || "") !== entityIdToRemove);
    }
    if (ledger) {
        const nextLedger = { ...ledger };
        if (Array.isArray(ledger.facts)) nextLedger.facts = ledger.facts.filter((fact: Row) => !removedFacts.has(String(fact?.id || "")));
        if (Array.isArray(ledger.initial)) nextLedger.initial = ledger.initial.filter((item: Row) => !removedFacts.has(String(item?.fact_id || "")));
        if (Array.isArray(ledger.events)) nextLedger.events = ledger.events.filter((item: Row) => !removedFacts.has(String(item?.fact_id || "")));
        if (Array.isArray(ledger.requirements)) nextLedger.requirements = ledger.requirements
            .filter((item: Row) => !removedFacts.has(String(item?.fact_id || "")))
            .map((item: Row) => ({
                ...item,
                event_ids: Array.isArray(item.event_ids) ? item.event_ids.filter((eventId: unknown) => !removedEvents.has(String(eventId))) : item.event_ids,
            }));
        if (Array.isArray(ledger.coverage)) nextLedger.coverage = ledger.coverage.map((item: Row) => ({
            ...item,
            fact_ids: Array.isArray(item.fact_ids) ? item.fact_ids.filter((factId: unknown) => !removedFacts.has(String(factId))) : item.fact_ids,
            event_ids: Array.isArray(item.event_ids) ? item.event_ids.filter((eventId: unknown) => !removedEvents.has(String(eventId))) : item.event_ids,
        }));
        sourceWithoutAsset.ledger = nextLedger;
    }
    const nextSource = detachReferences(sourceWithoutAsset, assetIds, subjectAndBindingIds, noEntityIds, removedFacts) as Record<string, any>;
    stripRemovedPictureBindingIds(nextSource, bindingIds);
    director.source = nextSource as DirectorProduction["source"];
    const nextAssets = Object.fromEntries(Object.entries(director.assets || {})
        .filter(([key]) => key !== id)
        .map(([key, value]) => [key, detachReferences(value, assetIds, subjectAndBindingIds, noEntityIds, removedFacts)])) as DirectorProduction["assets"];
    director.assets = nextAssets;
    director.shotInputs = detachReferences(director.shotInputs || {}, assetIds, subjectAndBindingIds, noEntityIds, removedFacts) as DirectorProduction["shotInputs"];
    director.sourceHash = crypto.createHash("sha256").update(canonicalProduction(director.source)).digest("hex");
    // 按 scoped inputHash 判新旧，而不是一刀切：增删某个资产不该废掉无关 Clip 的产物。
    director.artifacts = director.artifacts.map(artifact => currentCompilationArtifact(director, artifact) ? artifact : { ...artifact, status: "stale" as const });
    director.executionAuthorized = false;
    if (director.workflow.currentWork) director.workflow.currentWork = { ...director.workflow.currentWork, sourceHash: director.sourceHash };
}

export type DirectorAssetPromptIssue = {
    code: "prompt_reference_dangling";
    severity: "warning";
    assetId: string;
    targetId: string;
    tokens: string[];
    message: string;
};

/**
 * 删除资产前的只读预检：找出「正式产物正文仍带 <Picture N> 等逻辑编号，且该产物引用了这份资产」的段。
 * 只报告、不阻断、不改任何数据；deleteDirectorAsset 的签名与行为保持不变。
 * 阶段一切换阻断前，由上层在删除前调用本函数把 issues 带进回执 / 诊断。
 */
export function scanDirectorAssetPromptReferences(director: DirectorProduction, assetId: string): DirectorAssetPromptIssue[] {
    const id = String(assetId || "").trim();
    if (!id) return [];
    const issues: DirectorAssetPromptIssue[] = [];
    for (const artifact of director.artifacts || []) {
        const item = artifact as Row;
        const references = rows(item.references);
        const matched = references.some((reference) =>
            [reference.assetId, reference.asset_id, reference.bindingId, reference.binding_id, reference.nodeId, reference.node_id, reference.storageKey, reference.storage_key]
                .some((value) => typeof value === "string" && value === id));
        if (!matched) continue;
        const tokens = [...new Set([...String(item.prompt || "").matchAll(/<(?:Picture|Video|Audio)\s+\d+>/giu)].map((match) => match[0]))];
        if (!tokens.length) continue;
        const targetId = String(item.targetId || item.target_id || "");
        issues.push({
            code: "prompt_reference_dangling",
            severity: "warning",
            assetId: id,
            targetId,
            tokens,
            message: `删除资产 ${id} 前请核对 ${targetId || "该产物"} 的提示词：正文仍引用 ${tokens.join("、")}，且该产物引用了此资产；只读提示，不阻断删除`,
        });
    }
    return issues;
}

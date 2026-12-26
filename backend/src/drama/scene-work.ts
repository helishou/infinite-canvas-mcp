import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { ProductionAgentPool, type ProductionAgentRequest } from "@basketikun/canvas-agent/agent/production";
import { compilationHash, compilationScopeInput, currentCompilationArtifact, productionReviewHash } from "@basketikun/canvas-agent/drama/compilation-scope";
import { directorProductionSchema, directorSceneWorkSchema, directorSharedReviewWorkSchema, productionSceneEntries, type DirectorProduction, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { resolveAchengEngine } from "@basketikun/canvas-agent/skills/acheng";
import { EpisodeProductionService, ProductionConflictError } from "./production.js";
import { validateH3SixSectionPrompt } from "@basketikun/canvas-agent/drama/segment-writer";
import { effectiveTargetInput } from "./canvas-inputs.js";
import type { CanvasOperation } from "../canvas/project-ops.js";
import type { EpisodeProductionRunner } from "./production-runner.js";
import { directorArtifact, directorAdoption, directorWorkPolicy, type DirectorWorkPackage } from "@basketikun/canvas-agent/agent/work-package";
import { productionWorkPackage, verifyWorkRuntime, loadWorkContract } from "./director-work-package.js";

type SceneWork = z.infer<typeof directorSceneWorkSchema>;
type SharedWork = z.infer<typeof directorSharedReviewWorkSchema>;
const rows = (value: unknown): Record<string, any>[] => Array.isArray(value) ? value : [];
const objectId = (value: Record<string, any>) => String(value.asset_id || value.id || "");
const requiredSceneAssets = (projected: DirectorProduction, skipFrames: boolean) => {
    const frameIds = new Set(Object.values(projected.shotInputs).map(input => input.keyframeAssetId).filter(Boolean));
    return rows(projected.source.asset_plan).filter(item => !(skipFrames && (item.kind === "keyframe" || frameIds.has(objectId(item))))).map(objectId);
};
const workers = new ProductionAgentPool();
process.once("exit", () => workers.stop());
const clipPromptSchema = z.object({ segmentId: z.string().trim().min(1), prompt: z.string().trim().min(1) }).strict();
const responseSchema = z.object({ status: z.enum(["complete", "partial", "needs_human"]), sourceJson: z.string(), shotInputsJson: z.string(), boundariesJson: z.string(), clipPrompts: z.array(clipPromptSchema).optional(), evidence: z.array(z.string()), unresolved: z.array(z.string()), cursor: z.string() }).strict();
const outputSchema = { type: "object", additionalProperties: false, properties: { status: { type: "string", enum: ["complete", "partial", "needs_human"] }, sourceJson: { type: "string" }, shotInputsJson: { type: "string" }, boundariesJson: { type: "string" }, clipPrompts: { type: "array", items: { type: "object", additionalProperties: false, properties: { segmentId: { type: "string" }, prompt: { type: "string" } }, required: ["segmentId", "prompt"] } }, evidence: { type: "array", items: { type: "string" } }, unresolved: { type: "array", items: { type: "string" } }, cursor: { type: "string" } }, required: ["status", "sourceJson", "shotInputsJson", "boundariesJson", "clipPrompts", "evidence", "unresolved", "cursor"] };
const reviewSchema = z.object({ verdict: z.enum(["approved", "rejected", "needs_human"]), evidence: z.string().trim().min(1), inspectedMedia: z.array(z.string()), unresolved: z.array(z.string()) }).strict();
const reviewOutputSchema = { type: "object", additionalProperties: false, properties: { verdict: { type: "string", enum: ["approved", "rejected", "needs_human"] }, evidence: { type: "string" }, inspectedMedia: { type: "array", items: { type: "string" } }, unresolved: { type: "array", items: { type: "string" } } }, required: ["verdict", "evidence", "inspectedMedia", "unresolved"] };

/** Only declared scene arrays can change. Shared facts and other scene IDs are immutable. */
export function mergeSceneSource(current: DirectorProduction, work: SceneWork, raw: unknown) {
    const result = responseSchema.parse(raw);
    if (result.status !== "complete" || result.unresolved.length) return { result };
    const baseline = compilationScopeInput({ ...current, engine: current.workflow.sceneWorks?.[work.workId]?.inputEngine || work.inputEngine || current.engine }, { sceneId: work.sceneId });
    if (baseline.inputHash !== work.inputHash && baseline.legacyInputHash !== work.inputHash) throw new Error("SCENE_INPUT_CHANGED: 场次或共同输入已变化，保留回包并回读后处理");
    const source = JSON.parse(result.sourceJson) as Record<string, any>;
    const mutable = new Set(["shots", "segments", "asset_plan", "asset_cards", "ledger"]);
    for (const key of new Set([...Object.keys(source), ...Object.keys(baseline.director.source)])) if (!mutable.has(key) && compilationHash(source[key] ?? null) !== compilationHash(baseline.director.source[key] ?? null)) throw new Error(`SCENE_WRITE_OUTSIDE_SCOPE: ${key}`);
    const sharedIds = new Set(rows(current.source.asset_plan).filter(item => item.canvas_scope === "shared").map(objectId));
    const shots = rows(source.shots), shotIds = new Set(shots.map(objectId));
    if (shotIds.size !== shots.length || shots.some(shot => String(shot.source_scene_id || "") !== work.sceneId)) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: 镜头须显式属于当前正式场次");
    const otherShots = new Set(rows(current.source.shots).filter(shot => !rows(baseline.director.source.shots).some(item => objectId(item) === objectId(shot))).map(objectId));
    if ([...shotIds].some(id => otherShots.has(id))) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: 镜头 ID 属于其他场次");
    const segments = rows(source.segments), segmentIds = new Set(segments.map(objectId));
    const authoredIds = new Set(result.clipPrompts?.map(clip => clip.segmentId));
    if (authoredIds.size !== (result.clipPrompts?.length || 0) || [...authoredIds].some(id => !segmentIds.has(id))) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: Clip 正文必须唯一归属本场 Segment");
    for (const { segmentId, prompt } of result.clipPrompts || []) {
        if (/<Picture\s+\d+\s*>/i.test(prompt)) throw new Error(`SCENE_CLIP_PICTURE_UNRESOLVED: ${segmentId} 的参考图序号须由当前画布绑定生成，不能由源稿推测`);
        const checked = validateH3SixSectionPrompt(prompt);
        if (!checked.ok) throw new Error(`SCENE_CLIP_PROMPT_INVALID: ${segmentId}：${checked.error}`);
    }
    if (segments.some(segment => !segment.shot_ids?.length || segment.shot_ids.some((id: string) => !shotIds.has(id)))) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: Segment 引用了其他场次");
    const newPlans = rows(source.asset_plan);
    for (const plan of newPlans) {
        const id = objectId(plan);
        if (sharedIds.has(id)) {
            if (compilationHash(plan) !== compilationHash(rows(current.source.asset_plan).find(item => objectId(item) === id))) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: 共同资产不能修改");
        } else if (plan.canvas_scope !== "episode" || !plan.shot_ids?.length || plan.shot_ids.some((id: string) => !shotIds.has(id))) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: 专用资产须绑定本场镜头");
    }
    const priorIds = new Set(baseline.targetIds);
    const priorAssetIds = new Set([...rows(baseline.director.source.asset_plan), ...rows(baseline.director.source.asset_cards)].map(objectId));
    const existingSegments = rows(current.source.segments).filter(item => !priorIds.has(objectId(item)));
    if (existingSegments.some(item => segmentIds.has(objectId(item)))) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: Segment ID 已被其他场次使用");
    const localAssets = new Set(newPlans.filter(item => !sharedIds.has(objectId(item))).map(objectId));
    if (rows(current.source.asset_plan).some(item => !priorAssetIds.has(objectId(item)) && localAssets.has(objectId(item)))) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: 资产 ID 已被其他场次使用");
    for (const card of rows(source.asset_cards)) if (sharedIds.has(objectId(card))) {
        if (compilationHash(card) !== compilationHash(rows(current.source.asset_cards).find(item => objectId(item) === objectId(card)))) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: 共同资产卡不能修改");
    } else if (!localAssets.has(objectId(card))) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: 资产卡无本场资产");
    const next = structuredClone(current);
    next.source.shots = [...rows(current.source.shots).filter(item => otherShots.has(objectId(item))), ...shots];
    next.source.segments = [...existingSegments, ...segments];
    const order = productionSceneEntries(next.source);
    const rank = (shotId: string) => order.findIndex(scene => scene.shotIds.includes(shotId));
    next.source.shots = rows(next.source.shots).sort((a, b) => rank(objectId(a)) - rank(objectId(b)));
    next.source.segments = rows(next.source.segments).sort((a, b) => rank(String(a.shot_ids?.[0])) - rank(String(b.shot_ids?.[0])));
    for (const field of ["asset_plan", "asset_cards"]) next.source[field] = [...rows(current.source[field]).filter(item => sharedIds.has(objectId(item)) || !priorAssetIds.has(objectId(item))), ...rows(source[field]).filter(item => !sharedIds.has(objectId(item)))];
    const inputs = JSON.parse(result.shotInputsJson) as DirectorProduction["shotInputs"];
    if (Object.keys(inputs).some(id => !shotIds.has(id))) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: 镜头输入越界");
    next.shotInputs = { ...Object.fromEntries(Object.entries(current.shotInputs).filter(([id]) => otherShots.has(id))), ...inputs };
    const boundaries = JSON.parse(result.boundariesJson) as DirectorProduction["boundaries"];
    if (boundaries.some(item => !segmentIds.has(item.from) || !segmentIds.has(item.to))) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: 承接边界越界");
    next.boundaries = [...current.boundaries.filter(item => !(priorIds.has(item.from) && priorIds.has(item.to))), ...boundaries];
    const orderedSegments = rows(next.source.segments);
    const shotScene = new Map(rows(next.source.shots).map(shot => [objectId(shot), String(shot.source_scene_id)]));
    for (let index = 0; index < orderedSegments.length - 1; index++) {
        const from = orderedSegments[index], to = orderedSegments[index + 1];
        if (shotScene.get(String(from.shot_ids?.[0])) !== shotScene.get(String(to.shot_ids?.[0])) && !next.boundaries.some(item => item.from === objectId(from))) next.boundaries.push({ from: objectId(from), to: objectId(to), tailFrame: false, motionContext: false, reason: "场次切换，独立切镜" });
    }
    if (current.source.ledger) {
        const before = current.source.ledger as Record<string, any>, projected = baseline.director.source.ledger as Record<string, any>;
        const proposed = source.ledger as Record<string, any>;
        if (!proposed || before.contract_version !== 2) throw new Error("SCENE_WRITE_OUTSIDE_SCOPE: 连续性合同缺失或需显式升级");
        const blocks = new Set(rows(baseline.director.source.script_scenes).flatMap(item => rows(item.blocks).map(block => objectId(block))));
        const allowed = new Set(["events", "requirements", "coverage"]);
        for (const key of new Set([...Object.keys(projected), ...Object.keys(proposed)])) if (!allowed.has(key) && compilationHash(projected[key] ?? null) !== compilationHash(proposed[key] ?? null)) throw new Error(`SCENE_WRITE_OUTSIDE_SCOPE: ledger.${key} 是共同基础`);
        const ledger = structuredClone(before);
        for (const field of allowed) {
            const belongs = (item: Record<string, any>) => field === "coverage" ? blocks.has(String(item.source_anchor?.block_id || item.block_id)) : shotIds.has(String(item.shot_id));
            if (rows(proposed[field]).some(item => !belongs(item))) throw new Error(`SCENE_WRITE_OUTSIDE_SCOPE: ledger.${field}`);
            const ownedBefore = (item: Record<string, any>) => belongs(item) || (field !== "coverage" && rows(baseline.director.source.shots).some(shot => objectId(shot) === item.shot_id));
            ledger[field] = [...rows(before[field]).filter(item => !ownedBefore(item)), ...rows(proposed[field])];
        }
        next.source.ledger = ledger;
    }
    for (const id of localAssets) next.assets[id] ||= { status: "planned", version: String(newPlans.find(item => objectId(item) === id)?.version || "v1") };
    const changedAssets = new Set([...localAssets].filter(id => ["asset_plan", "asset_cards"].some(field => compilationHash(rows(current.source[field]).find(item => objectId(item) === id) || null) !== compilationHash(rows(next.source[field]).find(item => objectId(item) === id) || null))));
    for (const id of localAssets) if (newPlans.find(item => objectId(item) === id)?.kind === "keyframe" || Object.values(next.shotInputs).some(input => input.keyframeAssetId === id)) {
        const associated = new Set(newPlans.find(item => objectId(item) === id)?.shot_ids || []);
        for (const [shotId, input] of Object.entries(next.shotInputs)) if (input.keyframeAssetId === id) associated.add(shotId);
        if (compilationHash(rows(current.source.shots).filter(item => associated.has(objectId(item)))) !== compilationHash(rows(next.source.shots).filter(item => associated.has(objectId(item))))) changedAssets.add(id);
    }
    let grew = true;
    while (grew) { grew = false; for (const id of localAssets) {
        const plan = rows(next.source.asset_plan).find(item => objectId(item) === id), card = rows(next.source.asset_cards).find(item => objectId(item) === id);
        if (!changedAssets.has(id) && [...(plan?.depends_on || []), ...rows(card?.references).map(item => item.asset_id)].some(dep => changedAssets.has(String(dep)))) { changedAssets.add(id); grew = true; }
    } }
    for (const id of changedAssets) if (current.assets[id]?.storageKey) next.assets[id].inputOutdated = true;
    next.sourceHash = compilationHash(next.source);
    next.artifacts = next.artifacts.map(item => currentCompilationArtifact(next, item) ? item : { ...item, status: "stale" });
    next.executionAuthorized = false;
    return { result, director: directorProductionSchema.parse(next) };
}

export class SceneWorkCoordinator {
    private active = new Set<string>();
    private root: string;
    constructor(private service: EpisodeProductionService, private runner: EpisodeProductionRunner | undefined, private owner: string, private agent: Pick<ProductionAgentPool, "run"> = workers) {
        this.root = path.join(service.compilationRoot(), "scene-work");
    }
    private save(id: string, work: SceneWork, operationId = `scene-state:${work.workId}:${compilationHash(work)}`) {
        const current = this.service.get(id);
        const sceneWorks = { ...current.draft.director!.workflow.sceneWorks, [work.workId]: directorSceneWorkSchema.parse(work) };
        return this.service.edit(id, { operationId, expectedRevision: current.revision, ops: [{ type: "set_director_workflow", patch: { sceneWorks } }] }, undefined, true);
    }
    private update(id: string, workId: string, patch: Partial<SceneWork>, resume = false, operationId?: string) {
        const current = this.service.get(id), work = current.draft.director?.workflow.sceneWorks?.[workId];
        if (!work) throw new Error("场次工作不存在");
        if (work.status === "paused" && patch.status !== "paused" && !resume) return current;
        if (!operationId && Object.entries(patch).every(([key, value]) => compilationHash((work as any)[key] ?? null) === compilationHash(value ?? null))) return current;
        return this.save(id, { ...work, ...patch, updatedAt: new Date().toISOString() }, operationId);
    }
    private file(workId: string, cursor?: string) { return path.join(this.root, `${compilationHash({ workId, cursor: cursor || "" })}.json`); }
    private reviewPackage(id: string, authorizationId: string, director: DirectorProduction, inputHash: string, media: Array<{ targetId: string; storageKey: string; sha256: string; mimeType: string }>, scope?: DirectorWorkPackage["scope"]) {
        const current = this.service.get(id);
        const packet = productionWorkPackage(this.service.ownerIdentity(id), this.service.episodeInfo(id).canvasId!, current.revision, director, "review", scope);
        packet.inputHash = inputHash;
        packet.policy = directorWorkPolicy(current.draft.director!.workflow.contentDeliveryMode, authorizationId, inputHash, "review");
        packet.media = media.map(({ targetId, storageKey, sha256, mimeType }) => ({ targetId, storageKey, sha256, mimeType }));
        return packet;
    }
    private saveReviewPackage(id: string, workId: string, key: string, packet: DirectorWorkPackage) {
        const work = this.service.get(id).draft.director!.workflow.sceneWorks![workId];
        this.update(id, workId, { status: work.status, reviewPackages: { ...work.reviewPackages, [key]: packet } });
    }
    commandReceipt(id: string, operationId: string, request: unknown) {
        const file = path.join(this.root, `command-${compilationHash({ owner: this.owner, id, operationId })}.json`);
        const requestHash = compilationHash(request), prior = this.service.operationReceipt(id, operationId);
        if (fs.existsSync(file)) {
            if (JSON.parse(fs.readFileSync(file, "utf8")).requestHash !== requestHash) throw new Error("IDEMPOTENCY_CONFLICT: operationId 已用于不同场次操作");
        } else {
            if (prior) throw new Error("IDEMPOTENCY_CONFLICT: operationId 已属于其他制作操作");
            fs.mkdirSync(this.root, { recursive: true });
            const temporary = `${file}.${randomUUID()}.pending`;
            fs.writeFileSync(temporary, JSON.stringify({ requestHash }), { flag: "wx" }); fs.renameSync(temporary, file);
        }
        return prior;
    }
    inspect(id: string, view: "summary" | "full" = "summary") {
        const current = this.service.get(id), director = current.draft.director;
        if (!director) return { revision: current.revision, works: [], shared: null };
        const sharedWorks = Object.values(director.workflow.sharedReviewWorks || {}).map(work => {
            const { workPackage: _packet, workArtifacts: _artifacts, reviewPackages: _reviews, reviewArtifacts: _reviewArtifacts, ...summary } = work;
            return { ...summary, reviewArtifactHashes: work.reviewArtifacts?.map(item => item.artifactHash) };
        });
        let shared: Record<string, unknown>;
        try {
            const selection = this.sharedSelection(id), value = this.shared(id, true, selection);
            shared = { reviewAssetIds: selection, reviewCurrent: !selection && director.workflow.sharedReview?.inputHash === value.inputHash && director.workflow.sharedReview?.verdict === "approved",
                reviews: director.workflow.sharedAssetReviews, continuation: director.workflow.sharedReviewContinuation, reviewWorks: sharedWorks,
                inputHash: value.inputHash, review: director.workflow.sharedReview, mediaCount: value.media.length,
                ...(view === "full" ? { source: director.source, media: value.media.map(({ filePath: _file, ...item }) => item) } : { sourceHash: director.sourceHash }) };
        }
        catch (error) { shared = { continuation: director.workflow.sharedReviewContinuation, reviewWorks: sharedWorks, error: error instanceof Error ? error.message : String(error) }; }
        const works = Object.values(director.workflow.sceneWorks || {}).map(work => {
            const { workPackage: _packet, workArtifacts: _artifacts, reviewPackages: _reviews, reviewArtifacts: _reviewArtifacts, ...summary } = work;
            try {
                const projection = compilationScopeInput({ ...director, engine: work.inputEngine || director.engine }, { sceneId: work.sceneId });
                const media = this.service.sceneReviewMedia(id, Object.keys(projection.director.assets).filter(targetId => director.assets[targetId]?.storageKey));
                const missing = requiredSceneAssets(projection.director, current.draft.settings.storyboardImageMode === "skip").some(id => !director.assets[id]?.storageKey);
                const reviewAssetIds = missing ? media.filter(item => director.assets[item.targetId]?.status === "generated").map(item => item.targetId) : undefined;
                return { ...summary, workArtifactHashes: work.workArtifacts?.map(item => item.artifactHash), reviewArtifactHashes: work.reviewArtifacts?.map(item => item.artifactHash), reviewInputHash: productionReviewHash(projection.inputHash, media), inputChanged: projection.inputHash !== work.inputHash && projection.legacyInputHash !== work.inputHash, reviewAssetIds,
                    sourceHash: director.sourceHash, mediaCount: media.length,
                    ...(view === "full" ? { source: projection.director.source, media: media.map(({ filePath: _file, ...item }) => item) } : {}) };
            } catch (error) { return { ...summary, error: error instanceof Error ? error.message : String(error) }; }
        });
        return { revision: current.revision, works, shared };
    }
    private sharedIds(id: string) {
        const director = this.service.get(id).draft.director!;
        return rows(director.source.asset_plan).filter(item => item.canvas_scope === "shared" || item.sharedSource).map(objectId);
    }
    private sharedSelection(id: string) {
        const director = this.service.get(id).draft.director!, ids = this.sharedIds(id);
        if (ids.every(assetId => ["generated", "approved"].includes(director.assets[assetId]?.status || "") && director.assets[assetId]?.storageKey)) return undefined;
        const ready = ids.filter(assetId => director.assets[assetId]?.status === "generated" && director.assets[assetId]?.storageKey);
        if (!ready.length) throw new Error("SHARED_ASSET_MEDIA_REQUIRED: 共同素材尚未就绪，请先生成或处理被退回的素材");
        return ready;
    }
    private shared(id: string, allowGenerated = false, assetIds?: string[]) {
        const director = this.service.get(id).draft.director!, ids = this.sharedIds(id);
        const selected = assetIds || ids;
        if (assetIds && (!assetIds.length || assetIds.some(assetId => !ids.includes(assetId)))) throw new Error("审核素材不属于共同基础");
        const closure = new Set(selected), plans = rows(director.source.asset_plan), cards = rows(director.source.asset_cards);
        const visit = (assetId: string) => {
            const plan = plans.find(item => objectId(item) === assetId), card = cards.find(item => objectId(item) === assetId);
            for (const dep of [...(plan?.depends_on || []), ...rows(card?.references).map(item => item.asset_id)].filter(Boolean)) if (!closure.has(String(dep))) { closure.add(String(dep)); visit(String(dep)); }
        };
        selected.forEach(visit);
        if ([...closure].some(assetId => !director.assets[assetId]?.storageKey || !(allowGenerated ? ["generated", "approved"] : ["approved"]).includes(director.assets[assetId]?.status || ""))) throw new Error("SHARED_ASSET_MEDIA_REQUIRED: 共同资产或依赖尚未准备好");
        const media = this.service.sceneReviewMedia(id, [...closure]);
        const ledger = director.source.ledger as Record<string, unknown> | undefined;
        const inputHash = compilationHash({ brief: director.source.brief, story: director.source.story, scripts: director.source.script_scenes, style: director.source.style_lock, characters: director.source.character_registry, scenes: director.source.scene_registry,
            plans: plans.filter(item => closure.has(objectId(item))), cards: cards.filter(item => closure.has(objectId(item))),
            ledger: ledger && { contract_version: ledger.contract_version, facts: ledger.facts, timelines: ledger.timelines, initial: ledger.initial },
            assets: [...closure].sort().map(assetId => { const asset = director.assets[assetId]; return { assetId, nodeId: asset.nodeId, version: asset.version, storageKey: asset.storageKey, sha256: asset.sha256 }; }), media: media.map(({ filePath: _file, ...item }) => item) });
        return { director, media, inputHash };
    }
    private saveSharedWork(id: string, work: SharedWork, operationId = `shared-review-state:${work.workId}:${compilationHash(work)}`) {
        const current = this.service.get(id);
        return this.service.edit(id, { operationId, expectedRevision: current.revision, ops: [{ type: "set_director_workflow", patch: { sharedReviewWorks: { ...current.draft.director!.workflow.sharedReviewWorks, [work.workId]: directorSharedReviewWorkSchema.parse(work) } } }] }, undefined, true);
    }
    private updateSharedWork(id: string, workId: string, patch: Partial<SharedWork>) {
        const current = this.service.get(id).draft.director!.workflow.sharedReviewWorks![workId];
        return this.saveSharedWork(id, { ...current, ...patch, updatedAt: new Date().toISOString() });
    }
    private sharedContextHash(id: string) {
        const source = this.service.get(id).draft.director!.source, ids = new Set(this.sharedIds(id)), ledger = source.ledger as Record<string, unknown> | undefined;
        return compilationHash({ brief: source.brief, story: source.story, scripts: source.script_scenes, style: source.style_lock, characters: source.character_registry, scenes: source.scene_registry, plans: rows(source.asset_plan).filter(item => ids.has(objectId(item))), cards: rows(source.asset_cards).filter(item => ids.has(objectId(item))), ledger: ledger && { contract_version: ledger.contract_version, facts: ledger.facts, timelines: ledger.timelines, initial: ledger.initial } });
    }
    private saveSharedContinuation(id: string, patch: Partial<NonNullable<DirectorProduction["workflow"]["sharedReviewContinuation"]>>, operationId?: string) {
        const current = this.service.get(id), value = { ...current.draft.director!.workflow.sharedReviewContinuation!, ...patch, updatedAt: new Date().toISOString() };
        return this.service.edit(id, { operationId: operationId || `shared-continuation:${compilationHash(value)}`, expectedRevision: current.revision, ops: [{ type: "set_director_workflow", patch: { sharedReviewContinuation: value } }] }, undefined, true);
    }
    startSharedReview(id: string, input: { operationId: string; expectedRevision: number; model?: string; effort?: string }) {
        const prior = this.service.operationReceipt(id, input.operationId); if (prior) return prior;
        const current = this.service.get(id), settings = current.draft.settings;
        if (current.revision !== input.expectedRevision) throw new ProductionConflictError(current);
        if (!current.draft.director || !settings.parallelScenes || settings.reviewPolicy?.shared !== "automatic") throw new Error("SHARED_AUTO_REVIEW_NOT_ENABLED: 请在开局选择共同基础自动审核");
        const existing = Object.values(current.draft.director.workflow.sharedReviewWorks || {}).find(work => ["pending", "running"].includes(work.status));
        if (existing) throw new Error("共同基础审核已在运行，请查看原工作回执");
        const result = this.saveSharedContinuation(id, { authorizationId: input.operationId, contextHash: this.sharedContextHash(id), status: "active", policy: structuredClone(settings.reviewPolicy), model: input.model, effort: input.effort, error: null }, input.operationId);
        this.wake(id); return result;
    }
    private continueSharedReview(id: string) {
        const current = this.service.get(id), director = current.draft.director!, continuation = director.workflow.sharedReviewContinuation;
        if (!continuation || continuation.status !== "active") return;
        if (continuation.contextHash !== this.sharedContextHash(id)) { this.saveSharedContinuation(id, { status: "paused", error: "共同源稿或资产范围已变化，请核对后明确重新启动审核" }); return; }
        const works = Object.values(director.workflow.sharedReviewWorks || {});
        if (works.some(work => ["pending", "running"].includes(work.status))) return;
        let assetIds: string[] | undefined, shared: ReturnType<SceneWorkCoordinator["shared"]>;
        try { assetIds = this.sharedSelection(id); shared = this.shared(id, true, assetIds); }
        catch { return; } // Media is not ready; the next persisted production event wakes this continuation.
        if (!assetIds && director.workflow.sharedReview?.inputHash === shared.inputHash && director.workflow.sharedReview.verdict === "approved") { this.saveSharedContinuation(id, { status: "complete", error: null }); return; }
        const prior = works.find(work => work.inputHash === shared.inputHash && compilationHash(work.assetIds || null) === compilationHash(assetIds || null));
        if (prior?.status === "paused") { this.saveSharedWork(id, { ...prior, status: "pending", error: null }); void this.advanceSharedReview(id, prior.workId); return; }
        if (prior && prior.status !== "succeeded") { this.saveSharedContinuation(id, { status: "awaiting_review", error: prior.error || "原审核需要人工决定，不自动重跑" }); return; }
        if (prior?.status === "succeeded") return;
        const workId = `shared-review:${compilationHash({ id, authorizationId: continuation.authorizationId, inputHash: shared.inputHash, assetIds }).slice(0, 24)}`;
        const work: SharedWork = { workId, assetIds, sourceHash: shared.director.sourceHash, inputHash: shared.inputHash, inputRevision: current.revision + 1, status: "pending", policy: structuredClone(continuation.policy), model: continuation.model, effort: continuation.effort, updatedAt: new Date().toISOString() };
        this.saveSharedWork(id, work); void this.advanceSharedReview(id, workId);
    }
    private async advanceSharedReview(id: string, workId: string) {
        const key = `shared:${id}:${workId}`; if (this.active.has(key)) return; this.active.add(key);
        try {
            const work = this.service.get(id).draft.director!.workflow.sharedReviewWorks![workId];
            if (!["pending", "running"].includes(work.status)) return;
            const shared = this.shared(id, true, work.assetIds);
            if (shared.inputHash !== work.inputHash) throw new Error("审核源稿或媒体已变化，请查看新版本后人工审核");
            if (shared.media.some(item => !item.mimeType.startsWith("image/"))) throw new Error("自动审核缺少此媒体类型的分析能力");
            this.updateSharedWork(id, workId, { status: "running" });
            const file = this.file(workId);
            const packet = work.workPackage as DirectorWorkPackage | undefined || this.reviewPackage(id, workId, shared.director, work.inputHash, shared.media);
            const loaded = loadWorkContract(packet), runtime = loaded.runtime;
            if (!work.workPackage) this.updateSharedWork(id, workId, { workPackage: packet });
            let raw: unknown;
            if (fs.existsSync(file)) raw = JSON.parse(fs.readFileSync(file, "utf8"));
            else {
                raw = (await this.agent.run({ workId, review: true, threadId: work.agentThreadId, turnId: work.agentTurnId, recoverOutput: work.recoveryPending, model: work.model, effort: work.effort as ProductionAgentRequest["effort"], cwd: process.cwd(), schema: reviewOutputSchema, readRoots: [runtime.path],
                    images: shared.media.map(item => item.filePath),
                    prompt: `必载专业模块与交付验收合同已预载，按固定工作包与原审核范围执行，不重复读取入口、不扩大授权；其他引用按需读取。审核${work.assetIds ? "当前就绪的一批共同资产，不批准完整共同基础" : "完整共同基础"}。实际查看每张图片，检查身份、画风、构图、跨资产一致性、共同叙事事实与连续性。缺少图片分析能力、证据不足或需要创作选择必须 needs_human，不以文件存在当作通过。inspectedMedia 填实际查看的 storageKey。\n${loaded.text}\n${JSON.stringify({ workPackage: packet, source: packet.director.source, assetIds: work.assetIds, media: packet.media })}`,
                    onThread: agentThreadId => { this.updateSharedWork(id, workId, { agentThreadId }); }, onTurn: agentTurnId => { this.updateSharedWork(id, workId, { agentTurnId }); },
                })).output;
                fs.mkdirSync(this.root, { recursive: true }); const temporary = `${file}.${randomUUID()}.pending`; fs.writeFileSync(temporary, JSON.stringify(raw), { flag: "wx" }); fs.renameSync(temporary, file);
            }
            const latest = this.service.get(id).draft.director!.workflow.sharedReviewWorks![workId]; if (latest.status !== "running") return;
            const output = reviewSchema.parse(raw);
            const artifact = directorArtifact(packet.inputHash, packet.runtimeId, raw as Record<string, unknown>, packet.contractHash);
            const reviewArtifacts = latest.reviewArtifacts || [];
            if (!reviewArtifacts.some(item => item.artifactHash === artifact.artifactHash)) this.updateSharedWork(id, workId, { reviewArtifacts: [...reviewArtifacts, artifact] });
            if (output.verdict === "needs_human" || output.unresolved.length || shared.media.some(item => !output.inspectedMedia.includes(item.storageKey))) throw new Error(output.evidence);
            await this.review(id, { assetIds: work.assetIds, inputHash: work.inputHash, verdict: output.verdict, evidence: output.evidence, artifactHash: artifact.artifactHash }, "automatic");
        } catch (error) { const message = error instanceof Error ? error.message : String(error); this.updateSharedWork(id, workId, { status: "awaiting_review", error: message }); if (this.service.get(id).draft.director!.workflow.sharedReviewContinuation) this.saveSharedContinuation(id, { status: "awaiting_review", error: message }); }
        finally { this.active.delete(key); queueMicrotask(() => this.wake(id)); }
    }
    start(id: string, input: { operationId: string; expectedRevision: number; sceneIds: string[]; generateMedia: boolean; model?: string; effort?: string; kind?: "canvas" | "episode" }) {
        const prior = this.service.operationReceipt(id, input.operationId);
        if (prior) return { production: prior, replayed: true };
        const current = this.service.get(id), director = current.draft.director;
        if (current.revision !== input.expectedRevision) throw new ProductionConflictError(current);
        const ownerKind = input.kind === "canvas" ? "canvas" as const : "episode" as const;
        // Two different preconditions used to share one opaque message, so the agent
        // could only find out by trial. Each now carries the field, the current value
        // and a ready-to-execute next action.
        if (!director) throw Object.assign(new Error("PRODUCTION_SOURCE_REQUIRED: 该制作对象还没有已保存的导演源稿，不能启动场次制作。"), {
            code: "PRODUCTION_SOURCE_REQUIRED",
            details: { setting: "director.source", current: null, revision: current.revision },
            nextActions: [{ action: "configure", message: "先建立正式剧本首稿，再按本回执 revision 与原 operationId 重试启动。", ...(ownerKind === "episode" ? { tool: "production_initialize_from_current_demand", input: { episodeId: id, operationId: `${input.operationId}:init-source` } } : {}) }],
        });
        if (!current.draft.settings.parallelScenes) throw Object.assign(new Error("SCENE_SETTINGS_REQUIRED: settings.parallelScenes 当前为 false，场次并行制作未启用。"), {
            code: "SCENE_SETTINGS_REQUIRED",
            details: { setting: "parallelScenes", current: false, required: true, revision: current.revision },
            nextActions: [{ action: "configure", message: "按 nextActions.input 启用 parallelScenes 后，用原 operationId 与同一 revision 重试；不需要重读合同或场次目录。", tool: "production_edit",
                input: { kind: ownerKind, id, operationId: `${input.operationId}:enable-parallel-scenes`, expectedRevision: current.revision, ops: [{ type: "set_settings", patch: { parallelScenes: true } }] } }],
        });
        // Review policy is legacy metadata. Latest committed source and technically
        // valid bound media drive this workflow; no verdict is a production gate.
        const shared: ReturnType<SceneWorkCoordinator["shared"]> | undefined = undefined;
        const sceneEntries = productionSceneEntries(director.source);
        const known = new Set(sceneEntries.map(scene => scene.id));
        const sceneWorks = { ...director.workflow.sceneWorks };
        for (const sceneId of [...new Set(input.sceneIds)]) {
            if (!known.has(sceneId)) {
                // Return the usable directory instead of only echoing the wrong id:
                // the two real-world failures passed a Segment id and an environment id.
                const detectedKind = rows(director.source.segments).some(segment => objectId(segment) === sceneId) || /^SEG-/i.test(sceneId) ? "segment"
                    : rows(director.source.scene_registry).some(scene => objectId(scene) === sceneId) || /^ENV-/i.test(sceneId) ? "environment" : "unknown";
                const hint = detectedKind === "segment" ? `${sceneId} 是 Segment（Clip）ID，不是场次实例 ID；先用该 Clip 的 shot_ids 反查所属场次。`
                    : detectedKind === "environment" ? `${sceneId} 是环境（scene_registry）ID，不是场次实例 ID；同一环境可能对应多个场次实例。`
                    : "该 ID 不在当前场次目录中。";
                const availableScenes = sceneEntries.slice(0, 20).map(scene => ({ sceneId: scene.id, title: scene.title, shotCount: scene.shotIds.length }));
                throw Object.assign(new Error(`SCENE_NOT_FOUND: 正式场次不存在：${sceneId}。${hint} 当前共 ${sceneEntries.length} 个场次${availableScenes.length ? `，可用：${availableScenes.map(scene => scene.sceneId).join("、")}${sceneEntries.length > availableScenes.length ? " 等" : ""}` : ""}。`), {
                    code: "SCENE_NOT_FOUND",
                    details: { unknownSceneId: sceneId, detectedKind, availableScenes, availableSceneCount: sceneEntries.length, revision: current.revision },
                    nextActions: [{ action: "correct_source", message: availableScenes.length ? `改用 details.availableScenes 中的场次实例 id（如 ${availableScenes[0].sceneId}）重提；不要重读整份源稿。` : "当前制作稿还没有场次目录；先同步场次或建立正式剧本段落后重试。" }],
                });
            }
            const existing = Object.values(sceneWorks).find(work => work.sceneId === sceneId && !["failed", "succeeded"].includes(work.status));
            if (existing) {
                // Explicit H3 continuation may authorize an unfinished source work, or retry
                // a review that stopped. Keep its identity and running/paused state intact.
                if (input.generateMedia && (!existing.generationAuthorized || existing.status === "awaiting_review")) {
                    sceneWorks[existing.workId] = { ...existing, generationAuthorized: true, model: existing.model || input.model, effort: existing.effort || input.effort, ...(existing.status === "awaiting_review" ? { status: "pending" as const, error: null } : {}), inputRevision: current.revision + 1, updatedAt: new Date().toISOString() };
                    continue;
                }
                throw new Error(`场次 ${sceneId} 已有工作；请恢复原 workId`);
            }
            const workId = `scene:${compilationHash({ id, operationId: input.operationId, sceneId }).slice(0, 24)}`;
            sceneWorks[workId] = { workId, sceneId, inputRevision: current.revision + 1, sourceHash: director.sourceHash, inputHash: compilationScopeInput(director, { sceneId }).inputHash,
                status: "pending", stage: "create", runIds: [], artifactIds: [], generationAuthorized: input.generateMedia,
                policy: { mode: "none", shared: "none", scene: "none" }, model: input.model, effort: input.effort, updatedAt: new Date().toISOString() };
        }
        const production = this.service.edit(id, { operationId: input.operationId, expectedRevision: input.expectedRevision, ops: [{ type: "set_director_workflow", patch: { sceneWorks } }] }, undefined, true);
        for (const work of Object.values(sceneWorks).filter(work => work.inputRevision === current.revision + 1 && !["running", "paused"].includes(work.status))) void this.advance(id, work.workId);
        return { production, sharedReview: { media: [] }, mediaAuthorized: input.generateMedia };
    }
    pause(id: string, workId: string, operationId?: string) {
        const existing = this.service.get(id).draft.director?.workflow.sceneWorks?.[workId];
        if (!existing || ["succeeded", "failed"].includes(existing.status)) throw new Error("场次工作不存在或已结束");
        this.update(id, workId, { status: "paused" }, false, operationId);
        const work = this.service.get(id).draft.director!.workflow.sceneWorks![workId];
        for (const runId of work.runIds) if (["pending", "running", "awaiting_review"].includes(this.service.getBatch(id, runId)?.status || "")) this.service.pauseBatch(id, runId);
        return this.service.get(id);
    }
    resume(id: string, workId: string, operationId?: string) {
        let current = this.service.get(id);
        let work = current.draft.director?.workflow.sceneWorks?.[workId];
        if (!work || ["succeeded", "failed"].includes(work.status)) throw new Error("场次工作不存在或已结束；退回或失败请明确新建返修工作");
        if (work.runIds.some(runId => this.service.getBatch(id, runId)?.status === "failed")) throw new Error("媒体运行已失败；请明确返修并新建生成运行，不自动重提交");
        if (work.status === "awaiting_review") {
            this.update(id, workId, { status: "pending", error: null }, false);
            current = this.service.get(id); work = current.draft.director!.workflow.sceneWorks![workId];
        }
        for (const runId of work.runIds) if (["paused", "awaiting_review"].includes(this.service.getBatch(id, runId)?.status || "") || this.service.getBatch(id, runId)?.pauseRequested) {
            this.service.resumeBatch(id, runId); if (this.runner) void this.runner.runBatch(id, runId);
        }
        // A create-stage work may legitimately wait for the human to supply the shared
        // ledger it asked for; once that shared input lands, re-anchor the work to the
        // fresh projection instead of dead-locking on SCENE_INPUT_CHANGED forever.
        let reanchor: Partial<SceneWork> = {};
        if (work.stage === "create" && current.draft.director) {
            const projection = compilationScopeInput({ ...current.draft.director, engine: work.inputEngine || current.draft.director.engine }, { sceneId: work.sceneId });
            const stalePacket = Boolean(work.workPackage) && (work.workPackage as Record<string, any>).sourceHash !== current.draft.director.sourceHash;
            if (projection.inputHash !== work.inputHash || stalePacket) {
                for (const key of new Set([work.cursor || "", ""])) {
                    const stale = this.file(workId, key);
                    if (fs.existsSync(stale)) fs.rmSync(stale);
                }
                // The frozen work package carries the old source snapshot; drop it so the
                // next turn rebuilds the packet from the current projection. The old agent
                // thread argued against the missing shared input it just received, so its
                // stale context must not steer the next turn either — start a fresh thread.
                reanchor = { inputHash: projection.inputHash, sourceHash: current.draft.director.sourceHash, workPackage: undefined, agentThreadId: undefined, agentTurnId: undefined, cursor: "" };
            }
        }
        this.update(id, workId, { status: "pending", error: null, ...reanchor }, true, operationId); void this.advance(id, workId);
        return this.service.get(id);
    }
    async review(id: string, input: { operationId?: string; workId?: string; assetIds?: string[]; inputHash: string; verdict: "approved" | "rejected"; evidence: string; artifactHash?: string; artifactWorkId?: string }, mode: "manual" | "automatic" = "manual") {
        const current = this.service.get(id), director = current.draft.director!;
        const work = input.workId ? director.workflow.sceneWorks?.[input.workId] : undefined;
        if (input.workId && !work) throw new Error("场次审核工作不存在");
        if (work && (work.stage !== "review" || !["awaiting_review", "paused"].includes(work.status))) throw new Error("SCENE_REVIEW_NOT_READY: 本场源稿或媒体尚未进入审核阶段");
        const projection = work ? compilationScopeInput(director, { sceneId: work.sceneId }) : undefined;
        if (work && input.assetIds && input.assetIds.some(assetId => !Object.hasOwn(projection!.director.assets, assetId))) throw new Error("审核素材不属于当前场次");
        const allMedia = work ? this.service.sceneReviewMedia(id, Object.keys(projection!.director.assets).filter(assetId => director.assets[assetId]?.storageKey)) : this.shared(id, true, input.assetIds).media;
        const media = input.assetIds ? allMedia.filter(item => input.assetIds!.includes(item.targetId)) : allMedia;
        if (input.assetIds && (!input.assetIds.length || input.assetIds.some(assetId => !media.some(item => item.targetId === assetId)))) throw new Error("审核缺少真实素材");
        const inputHash = projection?.inputHash || this.shared(id, true, input.assetIds).inputHash;
        const mediaInputHash = work ? productionReviewHash(inputHash, allMedia) : inputHash;
        if (mediaInputHash !== input.inputHash) throw new Error("REVIEW_INPUT_CHANGED: 审核输入或媒体版本已变化");
        if (work && input.verdict === "approved") {
            const missing = requiredSceneAssets(projection!.director, current.draft.settings.storyboardImageMode === "skip").filter(assetId => !director.assets[assetId]?.storageKey);
            if (!input.assetIds && missing.length) throw new Error(`审核缺少真实素材：${missing.join(", ")}`);
        }
        const checkedAt = new Date().toISOString();
        const review = { sourceHash: director.sourceHash, inputHash, mediaInputHash, verdict: input.verdict, mode, evidence: input.evidence, media: media.map(({ targetId, storageKey, sha256 }) => ({ targetId, storageKey, sha256 })), checkedAt };
        const ops: ProductionOperation[] = [];
        for (const item of media) if (director.assets[item.targetId]?.status !== input.verdict || director.assets[item.targetId]?.inputOutdated) {
            if (!current.published?.director) throw new Error("审核素材尚未发布");
            ops.push({ type: "review_director_asset", assetId: item.targetId, version: current.publishedVersion, sourceHash: current.published.director.sourceHash, nodeId: item.nodeId, storageKey: item.storageKey, sha256: item.sha256, verdict: input.verdict, evidence: input.evidence });
        }
        if (work) {
            const next = { ...work, status: work.status === "paused" ? "paused" as const : input.verdict === "approved" ? "pending" as const : "failed" as const, error: input.verdict === "approved" ? null : input.evidence, updatedAt: checkedAt,
                ...(input.assetIds ? { stage: "assets" as const, assetReviews: [...(work.assetReviews || []), review] } : { review, stage: input.verdict === "approved" ? "assets" as const : "review" as const }) };
            ops.push({ type: "set_director_workflow", patch: { sceneWorks: { ...director.workflow.sceneWorks, [work.workId]: next } } });
        } else {
            const sharedReviewWorks = { ...director.workflow.sharedReviewWorks };
            for (const [key, audit] of Object.entries(sharedReviewWorks)) if (audit.inputHash === inputHash && !["succeeded", "failed"].includes(audit.status)) sharedReviewWorks[key] = { ...audit, review, status: input.verdict === "approved" ? "succeeded" : "failed", error: input.verdict === "approved" ? null : input.evidence, updatedAt: checkedAt };
            ops.push({ type: "set_director_workflow", patch: { sharedReviewWorks, ...(director.workflow.sharedReviewContinuation ? { sharedReviewContinuation: { ...director.workflow.sharedReviewContinuation, status: input.verdict === "approved" ? input.assetIds ? "active" as const : "complete" as const : "awaiting_review" as const, error: input.verdict === "approved" ? null : input.evidence, updatedAt: checkedAt } } : {}), ...(input.assetIds ? { sharedAssetReviews: [...(director.workflow.sharedAssetReviews || []), review] } : { sharedReview: review }) } });
        }
        const operationId = input.operationId || `scene-review:${compilationHash({ workId: work?.workId, inputHash: mediaInputHash, assetIds: input.assetIds, verdict: input.verdict, evidence: input.evidence, mode })}`;
        if (mode === "automatic" && input.artifactHash) {
            const artifactHash = input.artifactHash;
            const provenanceWork = input.artifactWorkId ? director.workflow.sceneWorks?.[input.artifactWorkId] : work;
            const recipients = provenanceWork ? [provenanceWork] : Object.values(director.workflow.sharedReviewWorks || {}).filter(item => item.inputHash === inputHash);
            if (!recipients.some(item => item.reviewArtifacts?.some(artifact => artifact.artifactHash === artifactHash))) throw new Error("REVIEW_ARTIFACT_MISSING");
            const receipt = directorAdoption(operationId, current.revision + 1, director.sourceHash, ops, artifactHash);
            if (provenanceWork && !work) ops.push({ type: "set_director_workflow", patch: { sceneWorks: { ...director.workflow.sceneWorks, [provenanceWork.workId]: { ...provenanceWork, workAdoptions: { ...provenanceWork.workAdoptions, [artifactHash]: receipt } } } } });
            for (const op of ops) if (op.type === "set_director_workflow") {
                const values = provenanceWork ? op.patch.sceneWorks : op.patch.sharedReviewWorks;
                for (const item of Object.values(values || {})) if (recipients.some(recipient => recipient.workId === item.workId) && item.reviewArtifacts?.some((artifact: Record<string, unknown>) => artifact.artifactHash === artifactHash)) item.workAdoptions = { ...item.workAdoptions, [artifactHash]: receipt };
            }
        }
        this.service.edit(id, { operationId, expectedRevision: current.revision, ops }, undefined, true);
        for (const item of Object.values(this.service.get(id).draft.director!.workflow.sceneWorks || {})) if (input.verdict === "approved" && (!work || item.workId === work.workId) && item.status !== "paused") void this.advance(id, item.workId);
        if (!work && input.verdict === "approved") queueMicrotask(() => this.wake(id));
        return this.service.get(id);
    }
    private async automaticReview(id: string, work: SceneWork, shared = false, assetIds?: string[]) {
        if (!shared) this.update(id, work.workId, { status: "awaiting_review" });
        const state = shared ? this.shared(id) : undefined;
        const director = this.service.get(id).draft.director!;
        const projection = compilationScopeInput(director, { sceneId: work.sceneId });
        const allMedia = state?.media || this.service.sceneReviewMedia(id, Object.keys(projection.director.assets).filter(targetId => director.assets[targetId]?.storageKey));
        const media = assetIds ? allMedia.filter(item => assetIds.includes(item.targetId)) : allMedia;
        const inputHash = state?.inputHash || productionReviewHash(projection.inputHash, allMedia);
        if (media.some(item => !String(item.mimeType).startsWith("image/"))) return this.update(id, work.workId, { status: "awaiting_review", error: "自动审核缺少此媒体类型的分析能力，请人工核对" });
        let result: z.infer<typeof reviewSchema>;
        const reviewKey = compilationHash({ shared, inputHash, assetIds });
        let artifactHash: string;
        try {
            const latest = this.service.get(id).draft.director!.workflow.sceneWorks![work.workId];
            let packet = latest.reviewPackages?.[reviewKey] as DirectorWorkPackage | undefined;
            if (!packet) { packet = this.reviewPackage(id, work.workId, director, inputHash, media, shared ? undefined : { sceneId: work.sceneId }); this.saveReviewPackage(id, work.workId, reviewKey, packet); }
            const frozen = packet, loaded = loadWorkContract(frozen), runtime = loaded.runtime, file = this.file(`review:${work.workId}:${reviewKey}`);
            const saveThread = (patch: Partial<DirectorWorkPackage>) => { const fresh = this.service.get(id).draft.director!.workflow.sceneWorks![work.workId].reviewPackages![reviewKey] as DirectorWorkPackage; this.saveReviewPackage(id, work.workId, reviewKey, { ...fresh, ...patch }); };
            let raw: unknown;
            if (fs.existsSync(file)) raw = JSON.parse(fs.readFileSync(file, "utf8"));
            else {
                raw = (await this.agent.run({ workId: `review:${shared ? id : work.workId}:${reviewKey}`, review: true, cwd: process.cwd(), model: work.model, effort: work.effort as ProductionAgentRequest["effort"], schema: reviewOutputSchema, readRoots: [runtime.path], threadId: frozen.workerThreadId, turnId: frozen.workerTurnId, recoverOutput: Boolean(frozen.workerThreadId),
            images: media.map(item => item.filePath),
            prompt: `必载专业模块与交付验收合同已预载，按固定工作包与原审核范围执行，不重复读取入口、不扩大授权；其他引用按需读取。审核${shared ? "共同基础" : assetIds ? "本场当前就绪的前置素材；其他未生成图片不属于这次审核，不批准整个场次开拍" : "当前场次开拍条件"}。逐一查看实际图片，检查剧情、表演设计、身份、画风、构图与连续性。没有充分证据必须 needs_human；不能以文件存在代替视觉通过。inspectedMedia 填实际查看的 storageKey。\n${loaded.text}\n${JSON.stringify({ workPackage: frozen, source: frozen.director.source, media: frozen.media })}`,
            onThread: workerThreadId => saveThread({ workerThreadId }), onTurn: workerTurnId => saveThread({ workerTurnId }) })).output;
                fs.mkdirSync(this.root, { recursive: true }); const temporary = `${file}.${randomUUID()}.pending`; fs.writeFileSync(temporary, JSON.stringify(raw), { flag: "wx" }); fs.renameSync(temporary, file);
            }
            result = reviewSchema.parse(raw);
            const artifact = directorArtifact(frozen.inputHash, frozen.runtimeId, raw as Record<string, unknown>, frozen.contractHash); artifactHash = artifact.artifactHash;
            const artifacts = this.service.get(id).draft.director!.workflow.sceneWorks![work.workId].reviewArtifacts || [];
            if (!artifacts.some(item => item.artifactHash === artifactHash)) this.update(id, work.workId, { reviewArtifacts: [...artifacts, artifact] });
        }
        catch (error) { return this.update(id, work.workId, { status: "awaiting_review", error: `自动审核不可用，请人工核对：${error instanceof Error ? error.message : String(error)}` }); }
        const latestWork = this.service.get(id).draft.director?.workflow.sceneWorks?.[work.workId];
        if (!latestWork || latestWork.status === "paused" || (!shared && (latestWork.stage !== "review" || latestWork.status !== "awaiting_review"))) return;
        if (result.verdict === "needs_human" || result.unresolved.length || media.some(item => !result.inspectedMedia.includes(item.storageKey))) return this.update(id, work.workId, { status: "awaiting_review", error: result.evidence });
        try { return await this.review(id, { workId: shared ? undefined : work.workId, assetIds, inputHash, verdict: result.verdict, evidence: result.evidence, artifactHash, artifactWorkId: shared ? work.workId : undefined }, "automatic"); }
        catch (error) {
            if (String(error).includes("REVIEW_INPUT_CHANGED")) return this.update(id, work.workId, { status: "awaiting_review", error: "审核期间源稿或图片已变化，请查看最新版本重新审核" });
            throw error;
        }
    }
    async advance(id: string, workId: string) {
        const activeId = `${id}:${workId}`; if (this.active.has(activeId)) return;
        this.active.add(activeId);
        try {
            let current = this.service.get(id), work = current.draft.director!.workflow.sceneWorks![workId];
            if (current.archivedAt || !work || ["paused", "succeeded", "failed", "blocked"].includes(work.status)) return;
            if (work.stage === "create") {
                this.update(id, workId, { status: "running" });
                const projection = compilationScopeInput({ ...current.draft.director!, engine: work.inputEngine || current.draft.director!.engine }, { sceneId: work.sceneId });
                if (projection.inputHash !== work.inputHash && projection.legacyInputHash !== work.inputHash) throw new Error("SCENE_INPUT_CHANGED: 工作输入已变化");
                let raw: unknown;
                const resultFile = this.file(workId, work.cursor);
                if (fs.existsSync(resultFile)) raw = JSON.parse(fs.readFileSync(resultFile, "utf8"));
                else {
                    const packet = work.workPackage as DirectorWorkPackage | undefined || productionWorkPackage(this.service.ownerIdentity(id), this.service.episodeInfo(id).canvasId!, current.revision, current.draft.director!, "shots", { sceneId: work.sceneId });
                    const loaded = loadWorkContract(packet), runtime = loaded.runtime;
                    if (!packet.policy) packet.policy = directorWorkPolicy(current.draft.director!.workflow.contentDeliveryMode, workId, packet.inputHash);
                    if (!work.workPackage) this.update(id, workId, { workPackage: packet });
                    const contract = { engine: packet.runtimeId, sourceContract: runtime.sourceContract };
                    raw = (await this.agent.run({ workId, cwd: process.cwd(), readRoots: [path.dirname(runtime.skillPath)], threadId: work.agentThreadId, recoverOutput: work.recoveryPending, turnId: work.agentTurnId, onTurn: agentTurnId => { this.update(id, workId, { agentTurnId }); }, model: work.model, effort: work.effort as ProductionAgentRequest["effort"], schema: outputSchema,
                        prompt: `读取 ${runtime.skillPath} 与当前需要的专业模块。根据当前激活 Acheng 合同完成当前场次的详细分镜、表演、动作、资产卡和 Segment 源稿。不得改变剧本、共同事实或其他场次。若有 priorFeedback，按退回意见定位本场源字段并返修，不提交媒体或自动重生成。所有镜头 source_scene_id 必须为 ${work.sceneId}；专用资产 canvas_scope=episode 并写 shot_ids。返回完整输入源稿的 JSON 字符串 sourceJson，镜头映射 shotInputsJson 与本场相邻边界 boundariesJson。另用 clipPrompts 返回每个本场 Segment 的完整 H3 正文（segmentId 与实际分组一一对应，不能在 source.segments 内另存 prompt）。依次写 subject_definitions、summary、retention_analysis、detailed_description、overall_soundscape、non_diegetic_music 六段，按实际分镜顺序写 [Shot N] 并逐字保留 <d>[Chinese]对白</d>。以正式主体名描述对象，不猜测 <Picture N> 序号；画布绑定准备后，生成请求会依据正式参考顺序单独提交图片。素材卡中写好正式图片提示词。未完成时返回 partial 与游标。只有 shots/segments/asset_plan/asset_cards 和本场 ledger.events/requirements/coverage 可改；事实、时间线、初态及其他字段逐字保留。若缺共同连续性骨架，返回 needs_human，不新建或猜测事实。每镜写 timeline_id/story_order，本场剧本块登记真实覆盖，保持完整详细度。必载模块已预载，依固定工作包执行，不重复读取入口选择题，其他引用按需读取。续写游标：${work.cursor || "首次"}。\n${loaded.text}\n${JSON.stringify({ workPackage: packet, source: packet.director.source, priorFeedback: Object.values(current.draft.director!.workflow.sceneWorks || {}).filter(item => item.sceneId === work.sceneId && item.workId !== workId).map(item => ({ workId: item.workId, review: item.review, error: item.error })), approvedAssets: packet.director.assets, settings: current.draft.settings, engine: contract.engine, contract: contract.sourceContract })}`,
                        onThread: threadId => { this.update(id, workId, { agentThreadId: threadId }); } })).output;
                    fs.mkdirSync(this.root, { recursive: true }); const temporary = `${resultFile}.${randomUUID()}.pending`; fs.writeFileSync(temporary, JSON.stringify(raw), { flag: "wx" }); fs.renameSync(temporary, resultFile);
                }
                const latest = this.service.get(id), merged = mergeSceneSource(latest.draft.director!, work, raw);
                if (latest.draft.director?.workflow.sceneWorks?.[workId]?.status === "paused") return;
                const packet = latest.draft.director?.workflow.sceneWorks?.[workId]?.workPackage as DirectorWorkPackage | undefined;
                const artifact = directorArtifact(packet?.inputHash || work.inputHash, packet?.runtimeId || work.inputEngine?.runtimeId, raw as Record<string, unknown>, packet?.contractHash);
                const priorArtifacts = latest.draft.director!.workflow.sceneWorks![workId].workArtifacts || [];
                if (!priorArtifacts.some(item => item.artifactHash === artifact.artifactHash)) this.update(id, workId, { workArtifacts: [...priorArtifacts, artifact] });
                if (!merged.director) { this.update(id, workId, { status: "blocked", cursor: merged.result.cursor, agentTurnId: undefined, recoveryPending: false, error: merged.result.unresolved.join("；") || "源稿尚未完成" }); return; }
                const beforeMerge = this.service.get(id);
                merged.director.workflow = beforeMerge.draft.director!.workflow;
                const operationId = `scene-merge:${workId}:${compilationHash(raw)}`;
                const ops: ProductionOperation[] = [{ type: "set_director_production", director: merged.director }];
                // Whole-source replacement intentionally preserves runtime maps; adopt
                // the validated scene inputs and adjacent boundaries with their own ops.
                const ownedShots = rows(merged.director.source.shots).filter(shot => String(shot.source_scene_id) === work.sceneId);
                const shotPatch: Record<string, Record<string, unknown>> = {};
                for (const shot of ownedShots) {
                    const shotId = objectId(shot), next = merged.director.shotInputs[shotId];
                    if (!next) continue;
                    const prior = beforeMerge.draft.director!.shotInputs[shotId] || {};
                    if (compilationHash(next) !== compilationHash(prior)) shotPatch[shotId] = {
                        ...Object.fromEntries(Object.keys(prior).filter(key => !Object.hasOwn(next, key)).map(key => [key, null])), ...next,
                    };
                }
                if (Object.keys(shotPatch).length) ops.push({ type: "patch_shot_inputs", patch: shotPatch });
                for (const boundary of merged.director.boundaries) if (
                    !beforeMerge.draft.director!.boundaries.some(prior => compilationHash(prior) === compilationHash(boundary))
                ) ops.push({ type:"set_director_boundary", boundary });
                const mergedWork = merged.director.workflow.sceneWorks![workId];
                Object.assign(mergedWork, { stage: "assets", status: "pending", recoveryPending: false, sourceHash: merged.director.sourceHash,
                    inputHash: compilationScopeInput(merged.director, { sceneId: work.sceneId }).inputHash });
                ops.push({ type: "set_director_workflow", patch: { sceneWorks: merged.director.workflow.sceneWorks } });
                const adopted = directorAdoption(operationId, beforeMerge.revision + 1, merged.director.sourceHash, ops, artifact.artifactHash);
                mergedWork.workAdoptions = { ...mergedWork.workAdoptions, [artifact.artifactHash]: adopted };
                await this.service.edit(id, { operationId, expectedRevision: beforeMerge.revision, orchestrationIntentHash: compilationHash({ scope: work.inputHash, artifact: artifact.artifactHash }), ops }, undefined, true);
            }
            await this.continueProduction(id, workId);
        } catch (error) {
            const record = this.service.get(id); if (record.archivedAt) return;
            const state = record.draft.director?.workflow.sceneWorks?.[workId];
            const failedMedia = state?.runIds.some(runId => this.service.getBatch(id, runId)?.status === "failed");
            this.update(id, workId, { status: failedMedia ? "failed" : "blocked", error: error instanceof Error ? error.message : String(error) });
        }
        finally {
            this.active.delete(activeId);
            const latest = this.service.get(id);
            if (!latest.archivedAt && latest.draft.director?.workflow.sceneWorks?.[workId]?.status === "pending") queueMicrotask(() => { void this.advance(id, workId); });
        }
    }
    /** Seed only untouched image inputs owned by this scene. The graph then remains
     * authoritative; a later wake must not repair or replace an editor's selection. */
    private prepareSceneImageInputs(id: string, work: SceneWork, targetIds: string[]) {
        const current = this.service.get(id);
        if (current.archivedAt || current.draft.director?.workflow.sceneWorks?.[work.workId]?.status === "paused") return;
        const director = current.draft.director!, db = this.service.storageDatabase();
        const canvasId = this.service.episodeInfo(id).canvasId, project = canvasId && db.getCanvasProject(canvasId);
        if (!project) throw new Error("场次画布不可用");
        const nodes = rows(project.nodes), ops: CanvasOperation[] = [], touched = new Set<string>();
        for (const target of targetIds.filter(t => !t.startsWith("segment:"))) {
            const key = target.slice(target.indexOf(":") + 1);
            const assetId = target.startsWith("frame:") ? director.shotInputs[key]?.keyframeAssetId : key;
            if (!assetId) continue;
            const plan = rows(director.source.asset_plan).find(item => objectId(item) === assetId);
            const card = rows(director.source.asset_cards).find(item => objectId(item) === assetId);
            const asset = director.assets[assetId];
            if (!plan || plan.sharedSource || plan.canvas_scope === "shared" || !asset?.nodeId || asset.storageKey || !String(card?.prompt || "").trim()) continue;
            const input = effectiveTargetInput(project, asset.nodeId);
            const source = nodes.find(node => node.id === input.sourceNodeId);
            if (!source || source.metadata?.sharedAssetOrigin || touched.has(source.id) || input.prompt.trim() || String(source.metadata?.composerContent || "").trim()) continue;
            if (this.service.targetOccupancy(id, [target]).length) continue;
            const dependencies = [...new Set<string>([...(plan.depends_on || []), ...rows(card!.references).map(ref => ref.asset_id)].filter(Boolean).map(String))];
            const dependenciesByNode = dependencies.map(ref => director.assets[ref]?.nodeId);
            if (dependenciesByNode.some(nodeId => !nodeId || nodeId === source.id || !nodes.some(node => node.id === nodeId))) {
                throw new Error(`SCENE_IMAGE_DEPENDENCY_UNBOUND: ${assetId} 的参考资产尚未绑定当前画布，请先绑定后恢复`);
            }
            if (input.referenceNodes?.length && dependenciesByNode.some(nodeId => !input.referenceNodes!.includes(nodeId))) {
                throw new Error(`SCENE_IMAGE_REFERENCE_CONFLICT: ${assetId} 的手选参考与源稿不同，保留手选，请核对后恢复`);
            }
            touched.add(source.id);
            ops.push({ type: "update_node", id: source.id, metadata: { prompt: card!.prompt, ...(source.metadata?.smart ? { composerContent: card!.prompt } : {}) } });
            if (!input.referenceNodes?.length) [...new Set(dependenciesByNode)].forEach((nodeId, order) => ops.push({ type: "connect_nodes", id: `scene-input-${compilationHash({ from: nodeId, to: source.id }).slice(0, 24)}`, fromNodeId: nodeId!, toNodeId: source.id, order }));
        }
        if (ops.length) db.applyCanvasProjectOperations(project.id, Number(project.revision), ops);
    }
    private async writeScenePrompts(id: string, work: SceneWork, projected: DirectorProduction) {
        const segments = rows(projected.source.segments);
        const artifact = work.workArtifacts?.slice().reverse().find(item => !!work.workAdoptions?.[String(item.artifactHash)]);
        const authored = responseSchema.safeParse(artifact?.output);
        const op = artifact && work.workAdoptions?.[String(artifact.artifactHash)]?.operationId;
        let original: DirectorProduction["source"] | undefined;
        const prompts = new Map((authored.success ? authored.data.clipPrompts || [] : []).map(row => [row.segmentId, row.prompt]));
        const live = new Map(this.service.canvasEditorialState(id, segments.map(segment => `segment:${objectId(segment)}`)).map(row => [row.targetId, row]));
        const writes: ProductionOperation[] = [];
        const before = this.service.get(id);
        for (const segment of segments) {
            const targetId = objectId(segment);
            const row = live.get(targetId);
            if (!row?.nodeId || !row.segmentId) throw new Error(`SCENE_CLIP_UNBOUND: ${targetId} 未绑定当前画布`);
            if (String(row.current.prompt || "").trim()) {
                const checked = validateH3SixSectionPrompt(String(row.current.prompt));
                if (!checked.ok) throw new Error(`SCENE_CLIP_PROMPT_INVALID: ${targetId}：${checked.error}；请修正当前画布正文后恢复`);
                continue;
            } // The current canvas text belongs to its editor.
            const prompt = prompts.get(targetId);
            if (!prompt) throw new Error(`SCENE_CLIP_PROMPT_REQUIRED: 请用 set_director_clip_prompt 为 ${targetId} 写入正式正文后恢复本场`);
            if (authored.success) {
                if (!original && op) {
                    const adopted = this.service.operationReceipt(id, op)?.draft.director;
                    if (adopted) original = compilationScopeInput(adopted, { sceneId: work.sceneId }).director.source;
                }
                if (!original) throw new Error(`SCENE_BASELINE_UNAVAILABLE: ${targetId} 的源稿采纳基线不可核验，请核对并直接撰写`);
                // Source validation materializes an empty pictureBindingIds list on a
                // default usage when the entity receives its first picture. This is not
                // an author edit; preserve non-empty choices and every creative field.
                const fingerprint = (source: DirectorProduction["source"], field: string, ids: Set<string>) =>
                    compilationHash(rows(source[field]).filter(row => ids.has(objectId(row))).map(row => field !== "shots" ? row : {
                        ...row, subject_usages: rows(row.subject_usages).map(usage => ({ ...usage, pictureBindingIds: usage.pictureBindingIds ?? [] })),
                    }));
                const matches = (field: string, ids: Set<string>) => fingerprint(original!, field, ids) === fingerprint(projected.source, field, ids);
                if (!matches("shots", new Set(segment.shot_ids)) || !matches("segments", new Set([targetId]))) {
                    throw new Error(`SCENE_INPUT_CHANGED: ${targetId} 的源镜头已变化，保留建议；请核对后直接撰写正文`);
                }
            }
            writes.push({ type: "set_director_clip_prompt", nodeId: row.nodeId, segmentId: row.segmentId, prompt, confirmed: true, ...(!writes.length ? { canvasRevision: Number(row.canvasRevision) } : {}) });
        }
        if (writes.length) await this.service.edit(id, { operationId: `scene-author:${work.workId}:${compilationHash(writes)}`, expectedRevision: before.revision, orchestrationIntentHash: compilationHash(writes), ops: writes });
    }
    private async continueProduction(id: string, workId: string) {
        let current = this.service.get(id), work = current.draft.director!.workflow.sceneWorks![workId];
        if (work.status === "paused") return;
        // "compile" is an archived cursor. Never enqueue, apply, or rewrite its receipt.
        if (work.stage === "assets" || work.stage === "compile") {
            const runs = work.runIds.map(runId => this.service.getBatch(id, runId));
            if (runs.some(run => run && ["pending", "running", "paused", "awaiting_review"].includes(run.status))) {
                this.update(id, workId, { status: "awaiting_media" }); return;
            }
            if (!this.runner) throw new Error("场次画布执行器不可用，无法准备正式目标");
            const projection = compilationScopeInput(current.draft.director!, { sceneId: work.sceneId });
            const segments = rows(projection.director.source.segments);
            const skipFrames = current.draft.settings.storyboardImageMode === "skip";
            const frameIds = new Set(Object.values(projection.director.shotInputs).map(input => input.keyframeAssetId));
            const targetIds = [
                ...rows(projection.director.source.asset_plan).filter(asset => !asset.sharedSource && asset.canvas_scope !== "shared" &&
                    !frameIds.has(objectId(asset)) && !(skipFrames && asset.kind === "keyframe")).map(asset => `asset:${objectId(asset)}`),
                ...Object.entries(projection.director.shotInputs).filter(([, input]) => !skipFrames && input.keyframeAssetId).map(([shot]) => `frame:${shot}`),
            ];
            if (!segments.length) throw new Error("本场还没有正式 Clip，请先完成镜头分组");
            // Prepare images first. Materialize Clips with the final reference graph
            // in review; an empty provisional input must not choose their mode.
            const prepareId = `scene-direct:${workId}:${work.stage}:${projection.inputHash}:${current.revision}`;
            if (targetIds.length) await this.runner.prepareTargets(id, current.revision, targetIds, prepareId,
                { sceneId: work.sceneId, inputHash: projection.inputHash }, { directClipSync: true });
            current = this.service.get(id); work = current.draft.director!.workflow.sceneWorks![workId];
            if (work.status === "paused") return;
            this.prepareSceneImageInputs(id, work, targetIds);
            this.update(id, workId, { stage: "review", status: "pending", error: null });
        }
        current = this.service.get(id); work = current.draft.director!.workflow.sceneWorks![workId];
        const projection = compilationScopeInput(current.draft.director!, { sceneId: work.sceneId });
        const allowed = new Set(projection.targetIds);
        const shotIds = new Set(rows(projection.director.source.shots).map(objectId));
        const ready = this.service.workflowReadiness(id, "draft");
        const targets = ready.targets.filter(item => item.status === "ready" && (work.stage === "produce" ? item.kind === "segment" && allowed.has(item.targetId) : item.kind !== "segment" && (allowed.has(item.targetId) || shotIds.has(item.targetId))));
        if (targets.length && work.generationAuthorized && this.runner) {
            const runIds = [...work.runIds];
            const claimed = new Set(runIds.flatMap(runId => this.service.getBatch(id, runId)?.targets || []));
            for (const target of targets) {
                if (this.service.get(id).draft.director?.workflow.sceneWorks?.[workId]?.status === "paused") return;
                if (claimed.has(target.id)) continue;
                if (target.kind === "segment") {
                    const predecessor = current.draft.director!.boundaries.find(item => item.to === target.targetId && item.tailFrame && !item.motionContext);
                    if (predecessor && ready.targets.find(item => item.id === `segment:${predecessor.from}`)?.status !== "complete") continue;
                }
                const { planHash } = this.service.canvasExecution(id, [target.id]);
                const runId = `scene-run:${workId}:${compilationHash({ target: target.id, hash: planHash }).slice(0, 24)}`;
                if (runIds.includes(runId)) continue;
                const prepared = this.service.get(id);
                const batch = await this.service.startBatch(id, { runId, idempotencyKey: runId, expectedRevision: prepared.revision, version: prepared.publishedVersion, inputBasis: "canvas", expectedPlanHash: planHash, targets: [target.id], scope: "selected" });
                for (const targetId of batch.targets) claimed.add(targetId);
                runIds.push(runId);
                const paused = this.service.get(id).draft.director?.workflow.sceneWorks?.[workId]?.status === "paused";
                this.update(id, workId, { runIds, status: paused ? "paused" : "awaiting_media" });
                if (paused) { this.service.pauseBatch(id, runId); return; }
                void this.runner.runBatch(id, runId);
            }
            if (runIds.length > work.runIds.length) return;
        }
        const batches = work.runIds.map(runId => this.service.getBatch(id, runId)).filter(Boolean);
        if (batches.some(batch => batch!.status === "failed")) throw new Error("场次媒体任务失败；保留其他成果，须显式返修");
        if (work.generationAuthorized && batches.some(batch => batch!.status === "cancelled")) { this.update(id, workId, { status: "blocked", error: "场次已有取消的媒体任务；请核对后显式处理，不自动重新提交" }); return; }
        if (batches.some(batch => ["pending", "running", "paused", "awaiting_review"].includes(batch!.status))) { this.update(id, workId, { status: "awaiting_media" }); return; }
        if (work.stage === "review") {
            const missing = requiredSceneAssets(projection.director, current.draft.settings.storyboardImageMode === "skip").filter(assetId => !current.draft.director!.assets[assetId]?.storageKey);
            if (missing.length) {
                if (work.generationAuthorized) {
                    const reasons = ready.targets.filter(target => target.kind !== "segment" && (missing.includes(target.targetId) || shotIds.has(target.targetId))).flatMap(target => target.blockers);
                    this.update(id, workId, { status: "awaiting_media", error: [`本场所需媒体未归档：${missing.join("、")}`, ...new Set(reasons)].join("；") });
                    return;
                }
            }
            // Refresh the scoped reference projection after the image wave, before the first
            // authoring transaction. Source-only work may still deliver text without buying media.
            if (this.runner && projection.targetIds.length) {
                const clips = rows(projection.director.source.segments).map(segment => `segment:${objectId(segment)}`);
                if (clips.length) await this.runner.prepareTargets(id, current.revision, clips, `scene-inputs:${workId}:${projection.inputHash}:${current.revision}`,
                    { sceneId: work.sceneId, inputHash: projection.inputHash }, { directClipSync: true });
            }
            const fresh = this.service.get(id);
            work = fresh.draft.director!.workflow.sceneWorks![workId];
            if (work.status === "paused") return;
            await this.writeScenePrompts(id, work, compilationScopeInput(fresh.draft.director!, { sceneId: work.sceneId }).director);
            this.update(id, workId, { stage: "produce", status: "pending", error: null });
            await this.continueProduction(id, workId);
        } else if (work.stage === "produce") {
            const segmentTargets = ready.targets.filter(item => item.kind === "segment" && allowed.has(item.targetId));
            if (segmentTargets.length && segmentTargets.every(item => item.status === "complete")) this.update(id, workId, { stage: "complete", status: "succeeded", inputHash: compilationScopeInput(this.service.get(id).draft.director!, { sceneId: work.sceneId }).inputHash, sourceHash: this.service.get(id).draft.director!.sourceHash, error: null });
            else if (!segmentTargets.length) this.update(id, workId, { status: "blocked", error: "SCENE_CLIP_UNBOUND: 未找到本场可核验的 Clip，请先核对正式分组" });
            else if (segmentTargets.some(item => item.diagnostics?.some(check => !check.passed && ["clip_binding", "clip_prompt"].includes(check.gate)))) {
                this.update(id, workId, { status: "blocked", error: segmentTargets.flatMap(item => item.blockers).join("；") });
            } else if (!work.generationAuthorized) this.update(id, workId, { stage: "complete", status: "succeeded", error: "本场 H3 正文已写入画布；本次未授权生成媒体" });
            else if (segmentTargets.some(target => target.status !== "complete" && batches.some(batch => batch?.status === "succeeded" && batch.targets.includes(target.id)))) {
                this.update(id, workId, { status: "blocked", error: "SCENE_RESULT_CHANGED: 已完成批次的输入或归档与当前 Clip 不一致，请核对；不会自动重新生成" });
            } else this.update(id, workId, { status: "awaiting_media", error: segmentTargets.flatMap(item => item.blockers).join("；") || "等待 H3 媒体任务" });
        }
    }
    wake(id: string) {
        if (this.service.get(id).archivedAt) return;
        this.continueSharedReview(id);
        const director = this.service.get(id).draft.director;
        for (const work of Object.values(director?.workflow.sharedReviewWorks || {}))
            if (work.status === "pending") void this.advanceSharedReview(id, work.workId);
        for (const work of Object.values(director?.workflow.sceneWorks || {}))
            if (["pending", "awaiting_media"].includes(work.status)) void this.advance(id, work.workId);
    }
    recover(id: string) {
        if (this.service.get(id).archivedAt) return;
        for (const audit of Object.values(this.service.get(id).draft.director?.workflow.sharedReviewWorks || {})) if (audit.status === "running") {
            if (fs.existsSync(this.file(audit.workId))) this.updateSharedWork(id, audit.workId, { status: "pending", recoveryPending: false });
            else {
                this.updateSharedWork(id, audit.workId, { status: "paused", recoveryPending: true, error: "共同审核回合被中断；恢复时回读原线程，不自动重跑" });
                if (this.service.get(id).draft.director!.workflow.sharedReviewContinuation) this.saveSharedContinuation(id, { status: "paused", error: "共同审核回合被中断，请核对原线程后明确恢复" });
            }
        }
        for (const work of Object.values(this.service.get(id).draft.director?.workflow.sceneWorks || {})) {
            if (work.stage === "create" && work.status === "running" && fs.existsSync(this.file(work.workId, work.cursor))) this.update(id, work.workId, { status: "pending", recoveryPending: false });
            else if (work.stage === "create" && ["running", "paused"].includes(work.status) && !fs.existsSync(this.file(work.workId, work.cursor))) this.update(id, work.workId, { status: "paused", recoveryPending: true, error: "代理回合被中断；请核对原线程后恢复，未自动重跑" });
        }
        this.wake(id);
    }
}

// probe-reload-trigger-1
import { entityNodeOperations, removedSharedEntityNodeOperations, removedSubjectEntityNodeOperations } from "./entity-nodes.js";
import { compareVersionSnapshots, summarizeVersionSnapshot, type MediaDurationLookup, type VersionDiff, type VersionRef, type VersionSnapshotSummary } from "./production-version-compare.js";
import { captureCanvasInputs, effectiveTargetInput, hasExecutableH3Prompt, inputHash, type CanvasExecutionSnapshot } from "./canvas-inputs.js";
import { rebuildDirectorSceneStoryboard, replaceDirectorSceneStoryboard } from "./scene-storyboard.js";
import { editDirectorShot } from "./shot-edit.js";
import { createManualDirectorAsset, deleteDirectorAsset } from "./director-asset-delete.js";
import { sourceOf } from "../canvas/drama-asset-library.js";
import { replaceDirectorClipStoryboard, repartitionDirectorClips, assertClipEdit, clipShots, rows as clipRows } from "./clip-storyboard.js";
import { ClipRefreshStore, clipRefreshReceipt, clipRefreshScope } from "./clip-refresh.js";
import { markSegmentInputChanged, cascadeSerialSegmentInvalidation, completeAuthorizedPromptWrite } from "../segment-prompt-events.js";
import { reverseSyncPromptEdit, type PromptSourceMap } from "./prompt-reverse-sync.js";
import { subjectShotWindows, subjectStateProjection } from "@basketikun/canvas-agent/drama/subject-assembly";
import { adoptedDirectorFields } from "./input-merge.js";
import crypto from "node:crypto";
import { assertDirectorWorkScope, directorArtifact, directorAdoption, type DirectorWorkPackage } from "@basketikun/canvas-agent/agent/work-package";
import { DIRECTOR_SUBAGENT_KIND } from "@basketikun/canvas-agent/agent/delegation";
import { currentCompilationArtifact, compilationScopeInput, preserveCompilationProvenance, preserveH3ArtifactsAfterShotDurationOnlyEdit, scopedCompilerInput, productionReviewHash } from "@basketikun/canvas-agent/drama/compilation-scope";
import { validateH3SixSectionPrompt } from "@basketikun/canvas-agent/drama/segment-writer";
import fs from "node:fs";
import path from "node:path";

import {
    emptyEpisodeProduction,
    canonicalProduction,
    productionImageModel,
    productionSceneEntries,
    productionScriptGroups,
    episodeProductionDataSchema,
    episodeProductionHistoryDataSchema,
    directorRunStartSchema,
    directorModules,
    directorProductionSchema,
    productionEditSchema,
    productionPublishSchema,
    productionPreflightRequestSchema,
    productionContinuityReadSchema,
    productionContinuityCheckSchema,
    productionContractVersion,
    productionEntities,
    diagnosticBlocksAction,
    isSubjectPromptAssembly,
    defaultRequiredShotKeyframes,
    resolveSubjectPictureBindingIds,
    promptSourceMapSchema,
    type ProductionLayoutPlan,
    type ProductionLayoutReceipt,
    type ProductionLayoutUnit,
    directorPatchFields,
    type ProductionEdit,
    type DirectorRunStart,
    type ProductionPreflight,
    type ProductionDiagnostic,
    type EpisodeProductionData,
    type DirectorProduction,
    type ProductionOperation,
} from "@basketikun/canvas-agent/drama/production-contract";
import { BASE_H3_NODE_METADATA, createH3NodeMetadata, isH3NodeType } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import { H3_DEFAULTS_KEY, H3_PARAM_KEYS } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import { generationSettingsSnapshot } from "../engine-contract/generation-settings.js";
import { H3_RUNTIME_NODE_FIELDS, H3_RUNTIME_SEGMENT_FIELDS } from "@basketikun/canvas-agent/runtime-fields";
import { resolveAchengEngine } from "@basketikun/canvas-agent/skills/acheng";
import { auditAchengContinuity, validateAchengSource, preflightCompilationDirector, type AchengRuntime } from "@basketikun/canvas-agent/skills/acheng";
import { schemaDiagnostics, ProductionValidationError, applyDirectorSourcePatch, changedModelTextIdDiagnostics } from "@basketikun/canvas-agent/drama/production-validation";
import { selectSmartImageResult, compileReferenceSubmission, type CompiledReference } from "@basketikun/canvas-agent/reference-contract";

/** 手写整段提示词写入前，按本段实际参考绑定把缺失的 <Picture N> 标签补进正文（权威编译边界）。
 *  只补确实绑定的图片槽位（顺序=referenceOrder→绑定数组序→编译 ordinal）；已存在的标签原样保留，
 *  重复写入不重复插入。无图片绑定或模式为 T2V 时不注入（T2V 本就不提交参考素材）。
 *  补不齐（编译引用缺媒体等）时返回原样，交由体检/编译校验明确报错，不伪造标签指向不存在的绑定。 */
export function ensurePictureTagsForBindings(prompt: string, references: CompiledReference[]): string {
    const text = String(prompt || "");
    const images = references.filter(reference => reference.mediaType === "image")
        .sort((a, b) => a.ordinal - b.ordinal);
    if (!images.length) return text;
    const missing = images.filter(reference => !new RegExp(`<Picture\\s+${reference.ordinal}\\s*>`, "i").test(text));
    if (!missing.length) return text;
    const legend = missing.map(reference => `<Picture ${reference.ordinal}> ${String(reference.label || "").replace(/^\s*<Picture\s+\d+>\s*/, "").trim() || "参考图"}`).join("；");
    const header = `参考图对应：${legend}。`;
    return text.trim() ? `${header}\n${text}` : header;
}

export function withPictureTagsForSegment(project: Record<string, unknown>, segment: Record<string, unknown>, prompt: string): string {
    const taskMode = String(segment.taskMode || segment.mode || "").toLowerCase();
    if (taskMode === "t2v") return prompt;
    try {
        const compiled = compileReferenceSubmission(project, { ...segment, prompt });
        return ensurePictureTagsForBindings(prompt, compiled.references);
    } catch {
        return prompt;
    }
}

import { directorHash, projectDirector, validateDirectorMedia, directorMediaReadContext, assertDirectorEngine, withoutDirectorProjection, publicProductionRecord } from "./director.js";
import { captureCanvasClipVideos, captureCanvasPromptReady, recordClipVideoVersions, readClipVideoVersions, countClipVideoVersions } from "./clip-video-versions.js";
import { DATA_DIR } from "../config.js";
import { resolveCanvasCharacterImageReferences, resolveCanvasImageReferenceNode } from "../canvas/image-references.js";
import type { BackendDatabase } from "../db.js";
import type { BackendEventBus } from "../events.js";
import type { CanvasCommit } from "../canvas/collaboration.js";
import type { CanvasOperation } from "../canvas/project-ops.js";
import { listApprovedSharedAssets, registerSharedAssetVersion, resolveSharedIdentity, sharedAssetHistory, sharedAssetNodeMatchesSource, validateSharedAssetSourceIdentity, type ApprovedSharedAsset, type SharedAssetIdentity, type SharedIdentityResolution, type SharedIdentitySource } from "./shared-assets.js";
import { ensureProductionCanvas, productionCanvasContext } from "./production-canvas.js";
import { explicitShotCueCount, importDemandScriptBlocks } from "./script-demand-import.js";
import { scriptNodeOperations } from "./script-nodes.js";
import { compileProductionLayout, existingProductionSceneH3NodeId, productionAssetPosition, productionSceneIdsForShots } from "./production-layout.js";
import { productionLayoutStableId, productionNodePosition } from "./production-layout-geometry.js";
import { sharedSubjectOutfitPictureBindings, sharedSubjectPictureBinding } from "./shared-subject-picture.js";
import { deriveSegmentReferenceBindings } from "./segment-reference-bindings.js";
import { mergeAutoReferenceBindings, referenceBindingsChanged } from "./auto-reference-bindings.js";
import { diffSharedAssetMetadata, sharedNodeMetadataPatch } from "./shared-asset-metadata.js";
import { compiledImageInput, assertImageReferenceCoverage, imageInputOperations, verifyImageInput } from "./image-inputs.js";
import { buildPublishedProductionClip, claimableProductionClipNodes, applySegmentReferenceOverrides, clipInputHash, clipInputOperations, formalStoryboardTrack, productionClipProjection, type ReferenceSync } from "./clip-inputs.js";
import { structureEditTargetIds } from "./production-structure-targets.js";
import { aiConfigMaxAudiosResolver } from "../canvas/model-audio-capability.js";
import { mediaReadable, planJianyingDraftPreview, JIANYING_ARCHIVE_MAX_BYTES, type JianyingPreflightSegmentInput, type DramaJianyingDraftPreview } from "./jianying-preflight.js";
import { JianyingRevisionConflictError, JianyingExportBlockedError, makeJianyingExportPlan, type JianyingExportPlan, type SubtitleCalibration } from "./jianying-export.js";
import { productionSceneCreationOperations } from "./production-scene-nodes.js";
import { archiveDirectorScene, deleteDirectorClip, listArchivedDirectorScenes, restoreDirectorScene } from "./production-scene-archive.js";
import { continuityTargetBlockers, ProductionContinuityReports } from "./continuity-reports.js";
import { auditContinuityFactBindings } from "./continuity-binding.js";
import { isArchivedStoryboardKeyframeBinding } from "./storyboard-media.js";
import { productionModeFromH3TaskMode, synchronizeDirectorModesFromH3 } from "./h3-mode-sync.js";
import { dedupReceipt, resolveReceiptDedup, assertPublicReceipt } from "./receipt-dedup.js";
import { decodeReceipt, encodeReceipt, type StoredReceipt } from "./receipt-storage.js";
import type { NativeProductionTarget } from "./native-generation.js";

type Row = { revision: number; draft_json: string; published_json: string | null; published_version: number; updated_at: string; archived_at: string | null };
export type ProductionImpact = { changedSceneIds: string[]; affectedShotIds: string[]; imageShotIds: string[]; clipGroupIds: string[]; missingAssetNodeIds: string[]; assetIds?: string[] };
export type ProductionRecord = { episodeId: string; revision: number; draft: EpisodeProductionData; published: EpisodeProductionData | null; publishedVersion: number; updatedAt: string; archivedAt: string | null; referenceSync?: ReferenceSync[]; storageFormat?: "v2-single-source" | "v2-projection-migration-required"; publishedFormatStatus?: "legacy-maintenance-required" };
export type ProductionTargetOccupancy = { targetId: string; status: string; runId?: string; taskIds: string[]; tasks: Array<{ taskId: string; status: string }>; nextAction: NonNullable<ProductionDiagnostic["nextAction"]> };
const readinessStampBootId = crypto.randomUUID();
export type ProductionRun = { episodeId: string; version: number; runId?: string; targets?: string[]; engine?: Record<string, unknown> | null; settings?: Record<string, unknown>; executionSnapshot?: CanvasExecutionSnapshot | null; status: string; plan: ProductionImpact; submitted: Array<{ kind: "image" | "h3"; id: string; taskId: string; projectId?: string; nodeId?: string; segmentId?: string; status?: "running" | "succeeded" | "failed" }>; error: string | null; updatedAt: string };
export type ProductionBatch = {
    runId: string; episodeId: string; version: number; sourceRevision: number; idempotencyKey: string; status: string;
    targets: string[]; plan: ProductionImpact; engine: Record<string, unknown> | null; settings: Record<string, unknown>;
    executionSnapshot?: CanvasExecutionSnapshot | null; submitted: ProductionRun["submitted"]; error: string | null; pauseRequested: boolean; createdAt: string; updatedAt: string;
};
export type ReadinessDiagnostic = { gate: string; passed: boolean; detail: string };
export type DirectorReadinessTarget = { id: string; targetId: string; kind: "asset" | "keyframe" | "segment"; title: string; status: "ready" | "blocked" | "needs_review" | "complete"; blockers: string[]; warnings?: string[]; artifactId?: string; executionTargets?: string[]; notice?: string; diagnostics?: ReadinessDiagnostic[] };
export type DirectorPresentation = {
    key: string; workId: string; owner: { kind: "canvas" | "episode" | "scene"; id: string }; aliases?: string[]; workspace: "overview" | "story" | "assets" | "shots" | "continuity" | "production" | "advanced";
    action: "author" | "compile" | "produce" | "review" | "deliver" | "blocked"; targetKind?: string; targetId?: string; canvasId?: string;
    nodeId?: string; segmentId?: string; runId?: string; taskId?: string; status: "ready" | "working" | "needs_review" | "blocked" | "complete"; reason?: string;
};
export type DirectorStageReadiness = {
    draftInitialized: boolean;
    scriptBlocks: number;
    explicitShotCues: number;
    structuredShots: number;
    assetCards: number;
    segments: number;
    compileGate: "not_started" | "blocked" | "preflight_required";
    compileBlockers: string[];
    authoringGaps: string[];
    nextAction: string;
};
export type DirectorReadiness = { revision: number; publishedVersion: number; source: "draft" | "published"; canvasId?: string; canvasRevision?: number; targets: DirectorReadinessTarget[]; modules: Record<string, unknown>; unresolved: string[]; nextAction: string; presentation?: DirectorPresentation; sceneWorks?: DirectorProduction["workflow"]["sceneWorks"]; stage?: DirectorStageReadiness };

const fingerprint = (value: unknown) => crypto.createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");
function assertSingleSourceStorage(record: ProductionRecord) {
    if (record.storageFormat === "v2-projection-migration-required") throw new ProductionValidationError([{
        code: "DIRECTOR_STORAGE_MIGRATION_REQUIRED", path: "draft", message: "当前 v2 草稿仍保存旧工作台镜像。请先通过生产源稿维护命令检查并显式迁移；原稿未修改。", severity: "error",
    }]);
}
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
function validateSharedAssetPlanSources(db: BackendDatabase, canvasId: string, director: DirectorProduction, allowLocalPromotionCandidates = false) {
    for (const plan of clipRows(director.source.asset_plan)) {
        const source = plan.sharedSource;
        if (source && typeof source === "object") {
            validateSharedAssetSourceIdentity(db, canvasId, source as SharedAssetIdentity);
        } else if (String(plan.canvas_scope || "episode") === "shared") {
            const assetId = String(plan.asset_id || plan.id || "");
            const asset = director.assets[assetId];
            const node = asset?.nodeId && (db.getCanvasProject(canvasId)?.nodes as Record<string, any>[] || []).find(item => String(item.id) === asset.nodeId);
            // 共享画布自有资产（canvas_scope=shared、无 sharedSource）：源节点就在本画布，
            // director.assets[assetId].nodeId 只需指向本画布真实节点即为已选来源，不再要求 sharedSource。
            const sharedCanvasOwn = productionCanvasContext(db, canvasId).role === "shared-assets" && Boolean(node);
            const localPromotionCandidate = allowLocalPromotionCandidates && productionCanvasContext(db, canvasId).role === "episode"
                && Boolean(node && asset?.storageKey && asset.sha256 && ["generated", "approved"].includes(asset.status)
                    && JSON.stringify(node).includes(String(asset.storageKey)));
            if (!sharedCanvasOwn && !localPromotionCandidate) throw new Error(`共享素材 ${assetId} 尚未选择共享画布来源`);
        }
    }
}
function stripLegacySharedAssetPointers(director?: DirectorProduction) {
    if (!director) return;
    for (const asset of Object.values(director.assets) as Array<Record<string, any>>) delete asset.sharedSource;
}
const batchRequestHash = (input: DirectorRunStart) => fingerprint({ idempotencyKey: input.idempotencyKey, workId: input.workId, expectedRevision: input.expectedRevision, version: input.version, targets: input.targets, scope: input.scope, inputBasis: input.inputBasis, expectedCanvasRevision: input.expectedCanvasRevision, expectedPlanHash: input.expectedPlanHash });
const promptHashBytes = (file: string) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function clipAudioRuntime(segmentBindings: any[], canvasInput: Record<string, any> | undefined) {
    const enabled = canvasInput?.audioDrive === true;
    const selectedReferenceBindingId = typeof canvasInput?.audioDriveFile === "string" && canvasInput.audioDriveFile ? canvasInput.audioDriveFile : null;
    const result = {
        driverEnabled: enabled,
        selectedReferenceBindingId,
        start: canvasInput?.audioDriveStart != null && canvasInput.audioDriveStart !== "" && Number.isFinite(Number(canvasInput.audioDriveStart)) ? Number(canvasInput.audioDriveStart) : null,
        end: canvasInput?.audioDriveEnd != null && canvasInput.audioDriveEnd !== "" && Number.isFinite(Number(canvasInput.audioDriveEnd)) ? Number(canvasInput.audioDriveEnd) : null,
        authoredBindingId: null as string | null,
        matchStatus: "disabled" as "disabled" | "unselected" | "matched" | "unmatched" | "ambiguous",
    };
    if (!enabled) return result;
    if (!selectedReferenceBindingId) return { ...result, matchStatus: "unselected" as const };

    const reference = clipRows(canvasInput?.referenceBindings).find(binding => String(binding?.id || "") === selectedReferenceBindingId);
    const nodeId = String(reference?.sourceNodeId || reference?.nodeId || "");
    const storageKey = String(reference?.storageKey || "");
    if (!reference || !nodeId || !storageKey) return { ...result, matchStatus: "unmatched" as const };
    const matches = segmentBindings.filter(binding =>
        String(binding?.sourceNode?.nodeId || "") === nodeId
        && String(binding?.storageKey || "") === storageKey
        && (!reference.sha256 || !binding?.sha256 || String(reference.sha256) === String(binding.sha256)));
    if (matches.length !== 1) return { ...result, matchStatus: matches.length > 1 ? "ambiguous" as const : "unmatched" as const };
    return { ...result, authoredBindingId: String(matches[0].id), matchStatus: "matched" as const };
}
const productionMediaDependencyBlockers = (target: DirectorReadinessTarget | undefined) => (target?.blockers || []).filter(message =>
    message.startsWith("依赖资产 ")
    || message.includes("关键帧尚未生成或绑定")
    || message.includes("缺少参考与关键帧映射")
    || message.startsWith("Shot ") && message.includes(": "));

function directorStageReadiness(director?: DirectorProduction): DirectorStageReadiness {
    if (!director) return {
        draftInitialized: false, scriptBlocks: 0, explicitShotCues: 0, structuredShots: 0, assetCards: 0, segments: 0,
        compileGate: "not_started", compileBlockers: [], authoringGaps: [], nextAction: "先从分集当前需求建立正式剧本首稿。",
    };
    const source = director.source as Record<string, unknown>;
    const rows = Array.isArray(source.script_scenes) ? source.script_scenes.filter(item => item && typeof item === "object" && !Array.isArray(item)) as Record<string, any>[] : [];
    const scriptBlocks = rows.reduce((count, row) => count + (Array.isArray(row.blocks) ? row.blocks.length : 1), 0);
    const scriptText = rows.map(row => Array.isArray(row.blocks)
        ? row.blocks.map((block: unknown) => String(record(block).text || "")).join("")
        : String(row.text || "")).join("");
    const explicitShotCues = explicitShotCueCount(scriptText);
    const structuredShots = Array.isArray(source.shots) ? source.shots.length : 0;
    const assetCards = Array.isArray(source.asset_cards) ? source.asset_cards.length : 0;
    const segments = Array.isArray(source.segments) ? source.segments.length : 0;
    const compileBlockers = assetCards === 0 && segments === 0
        ? ["当前没有可编译的资产卡或视频段落；先完成资产提示词卡或 Clip。"]
        : [];
    const authoringGaps = explicitShotCues > structuredShots
        ? [`剧本中有 ${explicitShotCues} 个镜头标记，正式 Shot 只有 ${structuredShots} 个；标记尚未结构化为可生产镜头。`]
        : structuredShots === 0 && scriptBlocks > 0 ? ["正式剧本尚未拆分并登记为生产 Shot。"] : [];
    const compileGate = compileBlockers.length ? "blocked" as const : "preflight_required" as const;
    const nextAction = authoringGaps.length
        ? `${authoringGaps[0]} 下一步补齐镜头时长、主体和镜头信息；不要从标记推断这些字段。`
        : compileBlockers.length
            ? `${compileBlockers[0]} 已登记 ${structuredShots} 个正式 Shot；补资产卡/视频段落后运行编译预检。`
            : "结构已具备基础编译目标；运行正式编译预检确认可编译性。";
    return { draftInitialized: true, scriptBlocks, explicitShotCues, structuredShots, assetCards, segments, compileGate, compileBlockers, authoringGaps, nextAction };
}

/**
 * 制作阶段前置：Clip 生成是唯一烧钱又难返工的动作，只在这一层硬拦；
 * 资产图与关键帧只给提示，不拦流程。阶段游标缺失时一律放行（老项目不因未初始化被卡）。
 */
const PRODUCTION_STAGE_LABELS: Record<string, string> = {
    script: "①剧情设计", assets: "②资产准备", spatial: "③站位与色彩基准", shots: "④镜头设计", keyframes: "⑤分镜关键帧", clips: "⑥Clip 视频",
};
const PRODUCTION_STAGE_REQUIREMENTS: Record<"asset" | "keyframe" | "segment", readonly string[]> = {
    asset: ["script"],
    keyframe: ["script", "shots"],
    segment: ["script", "assets", "shots", "keyframes"],
};

export function productionStageGaps(stage: unknown, kind: "asset" | "keyframe" | "segment"): { blockers: string[]; warnings: string[] } {
    const value = stage && typeof stage === "object" && !Array.isArray(stage) ? stage as Record<string, unknown> : null;
    const current = typeof value?.current === "string" ? value.current : "";
    if (!value || !current) return { blockers: [], warnings: [] };
    const done = new Set((Array.isArray(value.done) ? value.done : []).filter((item): item is string => typeof item === "string"));
    const missing = (PRODUCTION_STAGE_REQUIREMENTS[kind] || []).filter(item => !done.has(item) && item !== current);
    if (!missing.length) return { blockers: [], warnings: [] };
    const text = `阶段未推进：当前在 ${PRODUCTION_STAGE_LABELS[current] || current}，本目标需要先完成 ${missing.map(item => PRODUCTION_STAGE_LABELS[item] || item).join("、")}。确需越序时用 set_settings 把对应阶段写进 done 并在 note 写明理由。`;
    return kind === "segment" ? { blockers: [text], warnings: [] } : { blockers: [], warnings: [text] };
}

export class ProductionConflictError extends Error {
    constructor(readonly current: ProductionRecord) { super("制作稿版本已变化，请核对当前版本后重试"); }
}

/** Archived episodes are read-only: user edits, publishing, generation and shared-asset adoption are refused. */
export class ProductionArchivedError extends Error {
    readonly code = "PRODUCTION_ARCHIVED";
    constructor(readonly episodeId: string) { super("该分集已归档，只能查看；如需继续制作请先取消归档"); }
}

/**
 * Formal production storage per owner kind. The SQL in this class is written in episode wording, so the
 * mapping is explicit rather than a string rewrite: a scene table is a third word shape, not a synonym.
 */
const PRODUCTION_TABLES = {
    episode: { productions: "episode_productions", operations: "episode_production_operations", versions: "episode_production_versions", runs: "episode_production_runs", batches: "episode_production_batches", key: "episode_id" },
    canvas: { productions: "canvas_productions", operations: "canvas_production_operations", versions: "canvas_production_versions", runs: "canvas_production_runs", batches: "canvas_production_batches", key: "project_id" },
} as const;

/**
 * 同一次操作内多次解析共享的只读中间结果：制作画布解析结果与 H3 Clip mode 映射。
 * 画布对象仅被读取不被修改；同一操作的事务期间画布不会变化，跨调用复用是安全的。
 * 不传（默认）时行为与逐次全量解析完全一致。
 */
export type SubjectPictureResolutionContext = {
    canvasProjects?: Map<string, ReturnType<BackendDatabase["getCanvasProject"]>>;
    h3ModesByTarget?: Map<string, string>;
};

/** 写时按共享画布身份回填：把 db / dramaId 绑定到 entityNodeOperations 的 resolver 形状。 */
function sharedIdentityResolverFor(db: BackendDatabase, dramaId: string):
    (kind: "character" | "scene" | "prop", name: string, aliases: string[], source?: SharedIdentitySource) => SharedIdentityResolution | undefined {
    return (kind, name, aliases, source) => resolveSharedIdentity(db, dramaId, kind, name, aliases, source);
}

export class EpisodeProductionService {
    private subjectDependencyIndexReady = false;
    /** 归档媒体 sha256 缓存：按 storageKey + (size, mtimeMs) 失效，避免工作包/编译每次请求重复读盘哈希。 */
    private mediaDigestCache = new Map<string, { statKey: string; digest: string }>();
    constructor(private readonly db: BackendDatabase, private readonly events?: BackendEventBus, private readonly legacyDataDir = DATA_DIR, private readonly projectScope = false, private readonly checkEngine: (engine: DirectorProduction["engine"]) => unknown = assertDirectorEngine) {}

    /** SQLite is the durable store for compilation jobs and continuity receipts. */
    storageDatabase() { return this.db; }
    isArchivedMediaPath(filePath: string) {
        return Boolean(this.db.db.prepare("SELECT 1 FROM media_files WHERE file_path=?").get(filePath));
    }
    archivedMediaDigest(filePath: string) {
        const row = this.db.db.prepare("SELECT sha256 FROM media_files WHERE file_path=?").get(filePath) as { sha256?: string | null } | undefined;
        return row?.sha256 || null;
    }
    mediaStorageKeyForPath(filePath: string) {
        const row = this.db.db.prepare("SELECT storage_key FROM media_files WHERE file_path=?").get(filePath) as { storage_key: string } | undefined;
        return row?.storage_key;
    }
    mediaPathForStorageKey(storageKey: string) { return this.db.getMediaFile(storageKey)?.filePath; }

    private get ownerKind(): keyof typeof PRODUCTION_TABLES { return this.projectScope ? "canvas" : "episode"; }
    private get ownerKey() { return PRODUCTION_TABLES[this.ownerKind].key; }

    isSharedAssetCanvas(id: string) {
        return this.projectScope && productionCanvasContext(this.db, id).role === "shared-assets";
    }

    private linked(projectId: string): { service: EpisodeProductionService; id: string } | null {
        if (!this.projectScope) return null;
        const row = this.db.db.prepare("SELECT id FROM drama_episodes WHERE canvas_id=?").get(projectId) as { id: string } | undefined;
        if (!row) return null;
        const standalone = this.db.db.prepare("SELECT 1 FROM canvas_productions WHERE project_id=?").get(projectId);
        if (standalone) throw new Error("画布已有独立制作记录，请先显式处理分集绑定冲突，不能覆盖任何一份制作稿");
        return { service: new EpisodeProductionService(this.db, this.events, this.legacyDataDir, false, this.checkEngine), id: row.id };
    }

    /** Rewrites the episode wording of one statement to the active owner's tables; only known production tables are allowed. */
    private prepare(sql: string) {
        if (this.ownerKind === "episode") return this.db.db.prepare(sql);
        const tables = PRODUCTION_TABLES[this.ownerKind];
        // Any production-worded table outside every known owner set is refused before it reaches SQLite.
        const known = new Set<string>(Object.values(PRODUCTION_TABLES).flatMap(entry => Object.values(entry)));
        for (const match of sql.matchAll(/\b(episode_[a-z_]+|canvas_[a-z_]+|scene_[a-z_]+)\b/g)) if (!known.has(match[1])) throw new Error(`制作存储映射不包含表 ${match[1]}`);
        const rewritten = sql
            .replaceAll("episode_production_batches", tables.batches)
            .replaceAll("episode_production_operations", tables.operations)
            .replaceAll("episode_production_versions", tables.versions)
            .replaceAll("episode_production_runs", tables.runs)
            .replaceAll("episode_productions", tables.productions)
            .replaceAll("episode_id", tables.key);
        if (/episode_production|episode_id/.test(rewritten)) throw new Error(`制作存储映射不完整：${sql}`);
        return this.db.db.prepare(rewritten);
    }

    episodeInfo(episodeId: string): { id: string; canvasId?: string | null; fullPlot?: string | null; dramaId?: string | null } { const linked = this.linked(episodeId); return linked ? linked.service.episodeInfo(linked.id) : this.episode(episodeId); }
    ownerIdentity(id: string): { kind: "episode" | "canvas"; id: string } {
        const linked = this.linked(id);
        if (linked) return linked.service.ownerIdentity(linked.id);
        this.episode(id);
        return { kind: this.ownerKind, id };
    }
    syncSceneDirectory(id: string, expectedRevision: number, operationId: string): { episodeId: string; dramaId: string; revision: number; sourceHash: string; replayed: boolean; counts: { created: number; updated: number; unchanged: number }; scenes: Array<Record<string, unknown>> } {
        const linked = this.linked(id);
        if (linked) return linked.service.syncSceneDirectory(linked.id, expectedRevision, operationId);
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const current = this.get(id, false, false);
            if (current.revision !== expectedRevision) throw new ProductionConflictError(current);
            const episode = this.episode(id);
            if (!episode.dramaId) throw new Error("SCENE_SYNC_REQUIRES_DRAMA_EPISODE: 只有归属剧目的分集可以同步正式场次");
            const director = current.draft.director;
            if (!director || !isSubjectPromptAssembly(director.source)) throw new Error("SCENE_SYNC_REQUIRES_CURRENT_SOURCE: 当前分集没有可同步的 Acheng v2 导演源稿");
            const scenes = productionSceneEntries(director.source);
            const sourceHash = crypto.createHash("sha256").update(JSON.stringify(scenes)).digest("hex");
            const requestHash = crypto.createHash("sha256").update(JSON.stringify({ ownerKind: this.ownerKind, id, expectedRevision, sourceHash })).digest("hex");
            const now = new Date().toISOString();
            const prior = this.db.db.prepare("SELECT request_hash FROM production_operation_keys WHERE owner_kind=? AND owner_id=? AND operation_id=?")
                .get(this.ownerKind, id, operationId) as { request_hash: string } | undefined;
            if (prior && prior.request_hash !== requestHash) throw new Error("operationId 已用于不同场次同步请求");
            const replayed = Boolean(prior);
            let created = 0, updated = 0, unchanged = 0;
            const find = this.db.db.prepare("SELECT id, episode_id, environment_id, scene_order, title, source_hash FROM drama_scene_instances WHERE drama_id=? AND source_scene_key=?");
            const insert = this.db.db.prepare(`INSERT INTO drama_scene_instances(id,drama_id,episode_id,source_scene_key,environment_id,scene_order,title,source_hash,status,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?, 'active', ?, ?)
                ON CONFLICT(drama_id,source_scene_key) DO UPDATE SET episode_id=excluded.episode_id, environment_id=excluded.environment_id,
                scene_order=excluded.scene_order,title=excluded.title,source_hash=excluded.source_hash,updated_at=excluded.updated_at`);
            for (const [index, scene] of scenes.entries()) {
                const sourceSceneKey = scene.id;
                const old = find.get(episode.dramaId, sourceSceneKey) as { id: string; episode_id: string | null; environment_id: string | null; scene_order: number; title: string; source_hash: string } | undefined;
                if (old && old.episode_id !== id) throw new Error(`SCENE_SOURCE_KEY_CONFLICT: 场次源 ID ${sourceSceneKey} 已属于其他分集`);
                const rowHash = crypto.createHash("sha256").update(JSON.stringify(scene)).digest("hex");
                if (old && old.environment_id === scene.environmentId && Number(old.scene_order) === index && old.title === scene.title && old.source_hash === rowHash) {
                    unchanged++;
                    continue;
                }
                const sceneId = old?.id || sourceSceneKey;
                const idCollision = this.db.db.prepare("SELECT drama_id, source_scene_key FROM drama_scene_instances WHERE id=?").get(sceneId) as { drama_id: string; source_scene_key: string } | undefined;
                if (idCollision && (idCollision.drama_id !== episode.dramaId || idCollision.source_scene_key !== sourceSceneKey)) throw new Error(`SCENE_ID_CONFLICT: 正式场次 ID ${sceneId} 已被其他场次占用`);
                insert.run(sceneId, episode.dramaId, id, sourceSceneKey, scene.environmentId || null, index, scene.title || scene.id, rowHash, now, now);
                if (old) updated++; else created++;
            }
            if (!prior) this.db.db.prepare("INSERT INTO production_operation_keys(owner_kind,owner_id,operation_id,request_hash,committed_revision,created_at) VALUES(?,?,?,?,?,?)")
                .run(this.ownerKind, id, operationId, requestHash, current.revision, now);
            const rows = this.db.db.prepare(`SELECT id, source_scene_key, environment_id, scene_order, title, source_hash, status
                FROM drama_scene_instances WHERE drama_id=? AND episode_id=? ORDER BY scene_order,id`).all(episode.dramaId, id) as Array<Record<string, unknown>>;
            this.db.db.exec("COMMIT");
            return { episodeId: id, dramaId: episode.dramaId, revision: current.revision, sourceHash, replayed,
                counts: { created, updated, unchanged }, scenes: rows.map(row => ({ id: String(row.id), sourceSceneKey: String(row.source_scene_key), environmentId: row.environment_id ?? null,
                    order: Number(row.scene_order), title: String(row.title), sourceHash: String(row.source_hash), status: String(row.status) })) };
        } catch (error) {
            this.db.db.exec("ROLLBACK");
            throw error;
        }
    }
    /** Check before accepting a preparation; create only after all targets are validated. */
    preparationCanvas(id: string, create = false): string | null {
        const linked = this.linked(id); if (linked) return linked.service.preparationCanvas(linked.id, create);
        const owner = this.episode(id);
        if (owner.canvasId) {
            if (!this.db.getCanvasProject(owner.canvasId)) throw new Error("固定绑定的画布不存在，请恢复原画布");
            return owner.canvasId;
        }
        if (this.projectScope) throw new Error("制作画布不存在");
        return create ? ensureProductionCanvas(this.db, "episode", id, this.events).project.id : null;
    }
    compilationRoot() { return path.join(this.legacyDataDir, "production-compilations"); }
    private cachedCanvasProject(id: string, cache?: SubjectPictureResolutionContext["canvasProjects"]): ReturnType<BackendDatabase["getCanvasProject"]> {
        if (!cache) return this.db.getCanvasProject(id);
        if (!cache.has(id)) cache.set(id, this.db.getCanvasProject(id));
        return cache.get(id)!;
    }
    resolveSubjectPictureInputs(id: string, input: DirectorProduction, targetIds?: string[], forCompilation = false, previewSubjectIds?: string[], compileInputDiagnostics?: ProductionDiagnostic[], shared?: SubjectPictureResolutionContext): DirectorProduction {
        const linked = this.linked(id);
        if (linked) return linked.service.resolveSubjectPictureInputs(linked.id, input, targetIds, forCompilation, previewSubjectIds, compileInputDiagnostics, shared);
        if (!isSubjectPromptAssembly(input.source)) return structuredClone(input);
        const director = structuredClone(input), productionCanvasId = this.episodeInfo(id).canvasId;
        stripLegacySharedAssetPointers(director);
        this.validateSubjectEntityOwnership(id, director);
        if (!productionCanvasId) throw new Error("SUBJECT_IMAGE_PRODUCTION_CANVAS_MISSING: 制作对象尚未绑定画布");
        const assetPlans = clipRows(director.source.asset_plan), subjects = clipRows(director.source.subject_registry);
        const shotsById = new Map(clipRows(director.source.shots).map(shot => [String(shot.id), shot]));
        const canvas = this.cachedCanvasProject(productionCanvasId, shared?.canvasProjects);
        const h3ModesByTarget = shared?.h3ModesByTarget ?? new Map<string, string>();
        for (const node of clipRows(canvas?.nodes)) {
            if (!isH3NodeType(String(node.type || ""))) continue;
            const metadata = record(node.metadata);
            if (metadata.productionArchiveLabel) continue;
            if (metadata.productionOwnerId && String(metadata.productionOwnerId) !== id) continue;
            if (metadata.productionOwnerKind && String(metadata.productionOwnerKind) !== this.ownerKind) continue;
            for (const clip of clipRows(metadata.segments)) {
                const targetId = String(record(clip.productionClipProjection).targetId || "");
                const mode = productionModeFromH3TaskMode(clip.taskMode ?? clip.mode);
                if (targetId && mode) h3ModesByTarget.set(targetId, mode);
            }
        }
        if (shared && !shared.h3ModesByTarget) shared.h3ModesByTarget = h3ModesByTarget;
        let sourceModeChanged = false;
        for (const segment of clipRows(director.source.segments)) {
            const segmentId = String(segment.id || "");
            if (!segmentId || targetIds && !targetIds.includes(segmentId)) continue;
            const h3Mode = h3ModesByTarget.get(segmentId);
            if (h3Mode) {
                const reason = "Synchronized from the authoritative H3 Clip taskMode.";
                if (segment.mode !== h3Mode || segment.mode_lock !== h3Mode || segment.mode_selection_reason !== reason) {
                    segment.mode = h3Mode;
                    segment.mode_lock = h3Mode;
                    segment.mode_selection_reason = reason;
                    sourceModeChanged = true;
                }
                continue;
            }
            if (!forCompilation || segment.mode_lock) continue;
            // Only segments without a bound H3 Clip can use source-side inference.
            // Once a Clip exists, its taskMode is the authoritative generation mode.
            const shotIds = clipRows(segment.shot_ids).map(String);
            const selectedShots = shotIds.map(shotId => shotsById.get(shotId)).filter(Boolean) as Array<Record<string, any>>;
            const frames = selectedShots.flatMap(shot => clipRows(shot.keyframes).filter(frame => frame.requiredForSubmission && frame.anchor !== "composition"));
            const compositionReferences = selectedShots.flatMap(shot => [
                ...clipRows(shot.reference_requirements).filter(reference => reference.requiredForSubmission),
                ...clipRows(shot.keyframes).filter(frame => frame.requiredForSubmission && frame.anchor === "composition"),
            ]);
            const hasVisibleSubject = selectedShots.some(shot => clipRows(shot.subject_usages).some(usage => usage.presentation === "visible"));
            const hasSceneEnvironmentReference = selectedShots.some(shot => clipRows(shot.subject_usages).some(usage => {
                const subject = subjects.find(item => String(item.id || "") === String(usage.subjectId || ""));
                return subject?.entityRef?.kind === "scene"
                    && Array.isArray(usage.referencePurpose) && usage.referencePurpose.map(String).includes("environment")
                    && resolveSubjectPictureBindingIds(subject, usage).bindingIds.length > 0;
            }));
            const openingFrames = frames.filter(frame => frame.anchor === "opening").length;
            const closingFrames = frames.filter(frame => frame.anchor === "closing").length;
            // Base modes have fixed image slots: I2VA=one opening, L2VA=one
            // closing, FL2VA=one of each. Additional or in-shot frames need
            // Ref2VA so every required storyboard frame keeps a real mapping.
            const baseMode = frames.length === 1 && openingFrames === 1 ? "I2VA"
                : frames.length === 1 && closingFrames === 1 ? "L2VA"
                    : frames.length === 2 && openingFrames === 1 && closingFrames === 1 ? "FL2VA" : undefined;
            const sourceMode = compositionReferences.length || hasSceneEnvironmentReference ? "Ref2VA"
                : baseMode || (hasVisibleSubject || frames.length ? "Ref2VA" : "T2VA");
            if (!sourceMode || segment.mode === sourceMode) continue;
            segment.mode = sourceMode;
            delete segment.mode_lock;
            delete segment.mode_selection_reason;
            sourceModeChanged = true;
        }
        if (sourceModeChanged) director.sourceHash = directorHash(director.source);
        const bindings: Array<{ subjectId: string; binding: Record<string, any>; sourcePath?: string }> = subjects.flatMap(subject => clipRows(subject.pictureBindings).map(binding => ({ subjectId: String(subject.id), binding })));
        const subjectById = new Map(subjects.map(subject => [String(subject.id), subject]));
        const previewSubjects = new Set(previewSubjectIds || []);
        const selectedShotIds = targetIds !== undefined
            ? new Set(clipRows(director.source.segments).filter(segment => targetIds.includes(String(segment.id))).flatMap(segment => (segment.shot_ids || []).map(String)))
            : undefined;
        const subjectReferenceShotIds = forCompilation ? new Set(clipRows(director.source.segments).filter(segment => String(segment.mode) === "Ref2VA"
            && (!targetIds || targetIds.includes(String(segment.id)))).flatMap(segment => (segment.shot_ids || []).map(String))) : undefined;
        const shots = clipRows(director.source.shots).filter(shot => !selectedShotIds || selectedShotIds.has(String(shot.id))), usedBindings = new Set<string>();
        const segmentTargetsByShot = new Map<string, string[]>(), bindingTargets = new Map<string, Set<string>>();
        for (const segment of clipRows(director.source.segments).filter(item => !targetIds || targetIds.includes(String(item.id)))) for (const shotId of segment.shot_ids || []) {
            const key = String(shotId); segmentTargetsByShot.set(key, [...(segmentTargetsByShot.get(key) || []), String(segment.id)]);
        }
        const markBindingUsed = (bindingId: string, shotId: string) => {
            usedBindings.add(bindingId);
            const targets = bindingTargets.get(bindingId) || new Set<string>();
            for (const target of segmentTargetsByShot.get(shotId) || []) targets.add(target);
            bindingTargets.set(bindingId, targets);
        };
        const unresolvedBinding = (diagnostic: ProductionDiagnostic, bindingId: string, allowDraft: boolean) => {
            if (!compileInputDiagnostics || !allowDraft) throw new ProductionValidationError([diagnostic]);
            const targets = [...(bindingTargets.get(bindingId) || [])];
            for (const targetId of targets.length ? targets : [bindingId]) compileInputDiagnostics.push({ ...diagnostic, targetId, severity: "warning", blocksCompilation: false, blockingActions: ["generate"] });
        };
        const taskOrderCache = new Map<string, ReturnType<BackendDatabase["getTask"]>>();
        const projectCache = shared?.canvasProjects ?? new Map<string, ReturnType<BackendDatabase["getCanvasProject"]>>();
        for (const shot of shots) {
            if (!subjectReferenceShotIds || subjectReferenceShotIds.has(String(shot.id))) for (const usage of clipRows(shot.subject_usages)) for (const bindingId of resolveSubjectPictureBindingIds(subjectById.get(String(usage.subjectId)), usage).bindingIds) markBindingUsed(String(bindingId), String(shot.id));
            for (const frame of clipRows(shot.keyframes)) if (frame.requiredForSubmission && frame.anchor !== "composition") markBindingUsed(String(frame.id), String(shot.id));
            for (const reference of clipRows(shot.reference_requirements)) if (reference.requiredForSubmission) markBindingUsed(String(reference.id || reference.asset_id), String(shot.id));
            for (const frame of clipRows(shot.keyframes)) if (frame.requiredForSubmission && frame.anchor === "composition") markBindingUsed(String(frame.id), String(shot.id));
        }
        for (const shot of shots) for (const frame of clipRows(shot.keyframes).filter(item => item.requiredForSubmission && item.anchor !== "composition")) bindings.push({
            subjectId: String(frame.subjectIds?.[0] || `keyframe:${shot.id}`),
            binding: { id: String(frame.id), assetId: String(frame.assetId || frame.id), sourceNode: frame.sourceNode, selection: frame.selection },
            sourcePath: `shots.${shot.id}.keyframes.${frame.id}`,
        });
        for (const shot of shots) {
            for (const reference of clipRows(shot.reference_requirements).filter(item => item.requiredForSubmission)) bindings.push({
                subjectId: `composition:${shot.id}`,
                binding: { id: String(reference.id || reference.asset_id), assetId: String(reference.asset_id), sourceNode: reference.sourceNode, selection: reference.selection },
                sourcePath: `shots.${shot.id}.reference_requirements.${String(reference.id || reference.asset_id)}`,
            });
            for (const frame of clipRows(shot.keyframes).filter(item => item.requiredForSubmission && item.anchor === "composition")) bindings.push({
                subjectId: `composition:${shot.id}`,
                binding: { id: String(frame.id), assetId: String(frame.assetId || frame.id), sourceNode: frame.sourceNode, selection: frame.selection },
                sourcePath: `shots.${shot.id}.keyframes.${frame.id}`,
            });
        }
        for (const { subjectId, binding, sourcePath } of bindings) {
            if (previewSubjects.size && !previewSubjects.has(subjectId)) continue;
            const bindingId = String(binding.id || ""), assetId = String(binding.assetId || bindingId);
            if (!forCompilation && previewSubjects.has(subjectId)) usedBindings.add(bindingId);
            if (!usedBindings.has(bindingId)) continue;
            const bindingPath = sourcePath || `subject_registry.${subjectId}.pictureBindings.${bindingId}`;
            const plan = assetPlans.find(asset => String(asset.asset_id || asset.id) === assetId);
            const ref = binding.sourceNode && typeof binding.sourceNode === "object" ? binding.sourceNode as Record<string, any> : {};
            const projectId = String(ref.projectId || ""), nodeId = String(ref.nodeId || "");
            const project = projectId ? projectCache.get(projectId) || this.db.getCanvasProject(projectId) : null;
            if (projectId && !projectCache.has(projectId)) projectCache.set(projectId, project);
            const node = (project?.nodes as Array<Record<string, any>> | undefined)?.find(item => item.id === nodeId);
            const old = director.assets[assetId], metadata = node?.metadata || {};
            const planSharedSource = plan?.sharedSource && typeof plan.sharedSource === "object" ? plan.sharedSource as Record<string, any> : undefined;
            const sharedSource = planSharedSource;
            const isSharedAsset = Boolean(sharedSource || String(plan?.canvas_scope || "episode") === "shared");
            const archivedQuickStoryboardReference = Boolean(old?.storageKey && projectId === productionCanvasId
                && node && isH3NodeType(String(node.type || ""))
                && [
                    ...clipRows(metadata.segments).flatMap(segment => clipRows(segment.referenceBindings)),
                    ...clipRows(project?.referenceCatalog),
                ].some(reference => reference.role === "storyboard"
                    && (reference.mediaType === "image" || reference.type === "image")
                    && String(reference.storageKey || "") === String(old.storageKey)));
            // Quick Storyboard frames are already archived H3 reference assets. They
            // have no image-node owner; verify the exact H3 Clip binding, then resolve
            // their bytes by storageKey instead of dereferencing a fabricated node.
            const directStoredMedia = !isSharedAsset && Boolean(old?.storageKey)
                && (!projectId && !nodeId || archivedQuickStoryboardReference);
            const sharedBindingError = (stage: NonNullable<ProductionDiagnostic["details"]>["stage"], reason: string, message: string): never => {
                throw new ProductionValidationError([{
                    code: "SHARED_ASSET_BINDING_INVALID", path: `${bindingPath}.sourceNode`, targetId: bindingId, message, severity: "error",
                    details: { stage, reason, sourceProjectId: projectId || undefined, sourceNodeId: nodeId || undefined,
                        productionProjectId: productionCanvasId, productionNodeId: old?.nodeId,
                        expectedSourceProjectId: sharedSource?.sourceProjectId, expectedSourceNodeId: sharedSource?.sourceNodeId },
                }]);
            };
            if (directStoredMedia) {
                const storageKey = String(old!.storageKey);
                const media = this.db.getMediaFile(storageKey);
                if (!media || !fs.existsSync(media.filePath)) throw new ProductionValidationError([{ code: "SUBJECT_IMAGE_NOT_ARCHIVED", path: `${bindingPath}.selection`, targetId: bindingId, message: "所选图片尚未归档，不能作为模型参考", severity: "error" }]);
                if (media.mimeType && !String(media.mimeType).toLowerCase().startsWith("image/")) throw new ProductionValidationError([{ code: "SUBJECT_IMAGE_TYPE_INVALID", path: `${bindingPath}.selection`, targetId: bindingId, message: "所选归档素材不是受支持的图片类型", severity: "error" }]);
                // promptHashBytes 与下方主路径同为文件字节 sha256，按 (size, mtimeMs) 复用同一缓存。
                const stat = fs.statSync(media.filePath), digestCacheKey = `${stat.size}:${stat.mtimeMs}`, cachedDigest = this.mediaDigestCache.get(storageKey);
                const digest = cachedDigest && cachedDigest.statKey === digestCacheKey ? cachedDigest.digest : promptHashBytes(media.filePath);
                if (!cachedDigest || cachedDigest.statKey !== digestCacheKey) {
                    if (this.mediaDigestCache.size >= 512) this.mediaDigestCache.delete(this.mediaDigestCache.keys().next().value!);
                    this.mediaDigestCache.set(storageKey, { statKey: digestCacheKey, digest });
                }
                director.assets[assetId] = { ...old, storageKey, sha256: digest, status: old.status === "approved" ? "approved" : "generated",
                    selectedResult: { imageId: bindingId, taskId: old.generationTaskId, storageKey, sha256: digest, projectId: "", nodeId: "" } };
                continue;
            }
            const smartImageNode = node?.type === "config" && metadata.smart === true && (metadata.generationMode || "image") === "image";
            // Generated media can remain in a typed asset/reference node after its canvas node
            // changes. Resolve a matching formal projection directly; otherwise use the canvas
            // image-reference resolver below. Archive, ownership, available task provenance,
            // and byte/hash checks remain authoritative.
            const projectedAssetNode = Boolean(node && ["image", "character", "scene", "prop"].includes(String(node.type))
                && metadata.productionAssetId === assetId && old?.nodeId === nodeId
                && old?.storageKey && old?.sha256 && old?.generationTaskId
                && binding.selection?.mode === "node_selection");
            if (!project || !node) {
                if (isSharedAsset) sharedBindingError("source_resolution", "binding_source_missing", "共享素材图片来源画布或节点不存在");
                const shotId = /^shots\.([^.]+)\./.exec(bindingPath)?.[1];
                const clipIds = [...(bindingTargets.get(bindingId) || [])];
                const location = [
                    clipIds.length ? `Clip：${clipIds.join("、")}` : undefined,
                    shotId ? `Shot：${shotId}` : undefined,
                ].filter(Boolean).join("；");
                throw new ProductionValidationError([{
                    code: "SUBJECT_IMAGE_SOURCE_MISSING", path: `${bindingPath}.sourceNode`, targetId: bindingId,
                    ...(shotId ? { shotId } : {}),
                    message: `图片参考来源画布或节点不存在${location ? `（${location}）` : ""}`,
                    severity: "error",
                }]);
            }
            if (isSharedAsset) {
                if (!sharedSource) sharedBindingError("source_resolution", "shared_source_missing", "共享素材计划缺少正式来源身份");
                const expectedSharedSource = sharedSource!;
                try {
                    validateSharedAssetSourceIdentity(this.db, productionCanvasId, expectedSharedSource as any);
                } catch (error) {
                    sharedBindingError("projection_validation", "production_projection_invalid", error instanceof Error ? error.message : String(error));
                }
                if (projectId === productionCanvasId) {
                    if (!sharedAssetNodeMatchesSource(node, expectedSharedSource as any)) {
                        sharedBindingError("projection_validation", "binding_projection_identity_mismatch", "图片绑定指向的本地节点没有声明当前共享来源身份");
                    }
                } else if (projectId !== expectedSharedSource.sourceProjectId || nodeId !== expectedSharedSource.sourceNodeId) {
                    sharedBindingError("source_resolution", "canonical_source_mismatch", "共享图片绑定必须指向正式共享来源节点或其有效分集投影");
                }
            } else if (projectId !== productionCanvasId) {
                throw new ProductionValidationError([{ code: "SUBJECT_IMAGE_NODE_OWNER", path: `${bindingPath}.sourceNode.projectId`, targetId: bindingId, message: "跨画布图片必须通过本集的共享素材选择入口绑定", severity: "error" }]);
            }
            const recordedSingleResult = smartImageNode && metadata.status === "success" && metadata.storageKey && metadata.generationTaskId
                ? [{ id: String(metadata.generationTaskId), storageKey: String(metadata.storageKey), generationTaskId: String(metadata.generationTaskId), status: "success" }]
                : [];
            // Production-managed image runs record a single successful result on
            // the smart node's top-level storageKey/generationTaskId fields. Older
            // canvas selectors consume metadata.images instead, so adapt that
            // proven singleton in memory while keeping the original node/history
            // untouched. Task ownership and archived bytes are verified below.
            const images: Array<Record<string, any>> = smartImageNode
                ? Array.isArray(metadata.images) ? metadata.images as Array<Record<string, any>> : recordedSingleResult
                : [];
            const taskOutputIndices = new Map<string, number>();
            const orderedImages = images.map((image, index) => {
                const taskId = String(image.generationTaskId || "");
                const task = taskId ? taskOrderCache.get(taskId) || this.db.getTask(taskId) : null;
                if (taskId && !taskOrderCache.has(taskId)) taskOrderCache.set(taskId, task);
                const outputIndex = Number.isSafeInteger(Number(image.generationOutputIndex))
                    ? Number(image.generationOutputIndex)
                    : (taskOutputIndices.get(taskId) ?? 0);
                taskOutputIndices.set(taskId, outputIndex + 1);
                return { ...image, ...(image.generationTaskSequence === undefined && taskId ? { generationTaskSequence: this.db.getTaskSequence(taskId) } : {}),
                    ...(image.generationTaskCreatedAt === undefined && task?.createdAt ? { generationTaskCreatedAt: task.createdAt } : {}),
                    ...(image.generationOutputIndex === undefined ? { generationOutputIndex: outputIndex } : {}), __slotOrder: index };
            }).sort((a, b) => {
                const leftSequence = Number.isSafeInteger(Number(a.generationTaskSequence)) ? Number(a.generationTaskSequence) : undefined;
                const rightSequence = Number.isSafeInteger(Number(b.generationTaskSequence)) ? Number(b.generationTaskSequence) : undefined;
                if (leftSequence !== undefined && rightSequence !== undefined && leftSequence !== rightSequence) return leftSequence - rightSequence;
                const leftTime = String(a.generationTaskCreatedAt || ""), rightTime = String(b.generationTaskCreatedAt || "");
                return leftTime.localeCompare(rightTime) || Number(a.generationOutputIndex) - Number(b.generationOutputIndex) || a.__slotOrder - b.__slotOrder;
            }).map(({ __slotOrder: _slotOrder, ...image }) => image);
            let slot: Record<string, any>;
            if (projectedAssetNode) {
                slot = { id: `asset:${assetId}`, storageKey: old!.storageKey, generationTaskId: old!.generationTaskId };
            } else if (smartImageNode) {
                const resolved = selectSmartImageResult({ ...metadata, images: orderedImages }, binding.selection as any);
                if (resolved.error || !resolved.image) throw new ProductionValidationError([{ code: "SUBJECT_IMAGE_RESULT_MISSING", path: `${bindingPath}.selection`, targetId: bindingId, message: resolved.error || "智能节点没有有效结果", severity: "error" }]);
                slot = resolved.image as Record<string, any>;
            } else {
                const selectedResultId = String(binding.selection?.mode === "selected_result" ? binding.selection.resultId || "" : "");
                const characterImages = node.type === "character" && Array.isArray(metadata.characterImages)
                    ? metadata.characterImages.filter((image: unknown) => image && typeof image === "object" && !Array.isArray(image)) as Array<Record<string, any>> : [];
                const characterImageKey = (image: Record<string, any>, index: number) => String(image.storageKey || image.url || image.name || `image-${index}`);
                const sceneImage = node.type === "scene" && metadata.sceneImage && typeof metadata.sceneImage === "object"
                    ? metadata.sceneImage as Record<string, any> : undefined;
                const references: Array<Record<string, any>> = selectedResultId && node.type === "character"
                    ? resolveCanvasCharacterImageReferences(node)
                    : sceneImage ? [{ ...sceneImage, id: String(sceneImage.id || sceneImage.storageKey || nodeId) }]
                        : resolveCanvasImageReferenceNode(node);
                const selectedCharacterImage = selectedResultId && node.type === "character"
                    ? characterImages.find((image, index) => [String(image.id || ""), characterImageKey(image, index), String(image.storageKey || ""), `${nodeId}:character-image:${characterImageKey(image, index)}`].includes(selectedResultId))
                    : undefined;
                const reference = selectedResultId
                    ? references.find(item => item.id === selectedResultId || item.storageKey === selectedResultId || selectedCharacterImage && item.storageKey === selectedCharacterImage.storageKey)
                    : references[0];
                if (!reference?.storageKey) {
                    if (selectedResultId && references.some(item => item.storageKey)) throw new ProductionValidationError([{ code: "SUBJECT_IMAGE_RESULT_MISSING", path: `${bindingPath}.selection`, targetId: bindingId, message: `所选图片结果 ${selectedResultId} 不属于当前来源节点`, severity: "error" }]);
                    unresolvedBinding({ code: "SUBJECT_IMAGE_RESULT_MISSING", path: `${bindingPath}.selection`, targetId: bindingId, message: "来源节点没有可读取的归档图片", severity: "error" }, bindingId, !old?.storageKey);
                    continue;
                }
                const referencedCharacterImage = selectedCharacterImage || characterImages.find(image => String(image.storageKey || "") === String(reference.storageKey || ""));
                const referencedResult = Array.isArray(metadata.images)
                    ? (metadata.images as Array<Record<string, any>>).find(image => String(image.storageKey || "") === String(reference.storageKey || ""))
                    : undefined;
                const nodeGenerationTaskId = String(metadata.generationTaskId || "");
                const nodeGenerationTask = nodeGenerationTaskId ? this.db.getTask(nodeGenerationTaskId) : null;
                const nodeGenerationOutputs = [...(nodeGenerationTask?.outputs || []), ...(Array.isArray(nodeGenerationTask?.result?.media) ? nodeGenerationTask.result.media as Array<Record<string, any>> : [])];
                // A typed entity's propImage/sceneImage can be a manually selected reference, unrelated to the node's latest generated output.
                // Carry node-level provenance only when that exact task actually archived this exact image.
                const matchingNodeGenerationTaskId = nodeGenerationTask?.status === "succeeded" && nodeGenerationTask.projectId === projectId && nodeGenerationTask.nodeId === nodeId
                    && nodeGenerationOutputs.some(output => output.storageKey === reference.storageKey) ? nodeGenerationTaskId : "";
                slot = { id: reference.id, storageKey: reference.storageKey, mimeType: reference.mimeType,
                    ...(referencedCharacterImage?.sha256 ? { sha256: referencedCharacterImage.sha256 } : {}),
                    generationTaskId: referencedCharacterImage?.generationTaskId || referencedResult?.generationTaskId || matchingNodeGenerationTaskId };
            }
            const storageKey = String(slot.storageKey || ""), generationTaskId = String(slot.generationTaskId || "");
            const media = storageKey && this.db.getMediaFile(storageKey);
            if (!media || !fs.existsSync(media.filePath)) throw new ProductionValidationError([{ code: "SUBJECT_IMAGE_NOT_ARCHIVED", path: `${bindingPath}.selection`, targetId: bindingId, message: "所选图片尚未归档，不能作为模型参考", severity: "error" }]);
            const stat = fs.statSync(media.filePath), digestCacheKey = `${stat.size}:${stat.mtimeMs}`, cachedDigest = this.mediaDigestCache.get(storageKey);
            if (media.mimeType && !String(media.mimeType).toLowerCase().startsWith("image/")) throw new ProductionValidationError([{ code: "SUBJECT_IMAGE_TYPE_INVALID", path: `${bindingPath}.selection`, targetId: bindingId, message: "所选归档素材不是受支持的图片类型", severity: "error" }]);
            const digest = cachedDigest && cachedDigest.statKey === digestCacheKey ? cachedDigest.digest
                : crypto.createHash("sha256").update(fs.readFileSync(media.filePath)).digest("hex");
            if (!cachedDigest || cachedDigest.statKey !== digestCacheKey) {
                if (this.mediaDigestCache.size >= 512) this.mediaDigestCache.delete(this.mediaDigestCache.keys().next().value!);
                this.mediaDigestCache.set(storageKey, { statKey: digestCacheKey, digest });
            }
            const expectedDigest = String(slot.sha256 || (projectedAssetNode ? old?.sha256 : "") || "");
            if (expectedDigest && expectedDigest !== digest) throw new ProductionValidationError([{ code: "SUBJECT_IMAGE_HASH_MISMATCH", path: `${bindingPath}.selection`, targetId: bindingId, message: "图片来源记录的哈希与归档字节不一致", severity: "error" }]);
            if (generationTaskId) {
                const task = this.db.getTask(generationTaskId);
                const outputs = [...(task?.outputs || []), ...(Array.isArray(task?.result?.media) ? task.result.media as Array<Record<string, any>> : [])];
                if (!task || task.status !== "succeeded" || task.projectId !== projectId || task.nodeId !== nodeId || !outputs.some(output => output.storageKey === storageKey)) throw new ProductionValidationError([{ code: "SUBJECT_IMAGE_PROVENANCE_INVALID", path: `${bindingPath}.selection`, targetId: bindingId, message: "节点图片缺少对应的成功任务和归档结果记录", severity: "error" }]);
            }
            // Keep the compiler manifest node on the production canvas; the picture binding remains
            // the source of truth for the shared node and the exact image selected in the UI.
            const boundNodeId = projectId === productionCanvasId ? nodeId : (old?.nodeId || nodeId);
            const { sharedSource: _legacySharedSource, ...priorAsset } = (old || {}) as Record<string, any>;
            director.assets[assetId] = { ...priorAsset, version: String(priorAsset.version || plan?.version || `node:${nodeId}`), nodeId: boundNodeId, storageKey,
                generationTaskId: generationTaskId || undefined, sha256: digest, status: old?.status === "approved" && old.sha256 === digest ? "approved" : "generated",
                ...(old?.evidence && old.sha256 === digest ? { evidence: old.evidence } : {}), selectedResult: { imageId: String(slot.id || ""), taskId: generationTaskId || undefined, storageKey, sha256: digest, projectId, nodeId } };
        }
        return director;
    }
    private validateSubjectEntityOwnership(id: string, director: DirectorProduction) {
        const episode = this.ownerKind === "episode" ? this.db.getDramaEpisode(id) : null;
        const canvasId = this.episodeInfo(id).canvasId || (this.projectScope ? id : undefined);
        const dramaId = episode?.dramaId || productionCanvasContext(this.db, canvasId || id).dramaId;
        for (const subject of clipRows(director.source.subject_registry)) {
            const reference = subject.entityRef || {};
            const ownerMatches = reference.ownerKind === "episode" ? this.ownerKind === "episode" && reference.ownerId === id
                : reference.ownerKind === "canvas" ? Boolean(canvasId && reference.ownerId === canvasId)
                : reference.ownerKind === "drama" ? Boolean(dramaId && reference.ownerId === dramaId)
                : false;
            if (!ownerMatches) throw new ProductionValidationError([{ code: "SUBJECT_ENTITY_OWNER_MISMATCH", path: "subject_registry." + subject.id + ".entityRef", targetId: String(subject.id), message: "Subject 实体引用不属于当前分集、剧目或制作画布", severity: "error" }]);
        }
    }
    clipRefreshStore(id: string): ClipRefreshStore {
        const linked = id && this.linked(id);
        return linked ? linked.service.clipRefreshStore(linked.id) : new ClipRefreshStore(this.db.db, { kind: this.ownerKind, id });
    }
    subjectClipConsumers(sourceProjectId: string, nodeIds?: string[]) {
        this.ensureSubjectDependencyIndex();
        const clauses = ["source_project_id=?", "owner_kind=?"];
        const params: Array<string> = [sourceProjectId, this.ownerKind];
        if (nodeIds?.length) { clauses.push(`source_node_id IN (${nodeIds.map(() => "?").join(",")})`); params.push(...nodeIds); }
        return this.db.db.prepare(`SELECT owner_id, segment_id FROM production_clip_source_dependencies WHERE ${clauses.join(" AND ")} ORDER BY owner_id, segment_id`).all(...params) as Array<{ owner_id: string; segment_id: string }>;
    }
    private ensureSubjectDependencyIndex() {
        if (this.subjectDependencyIndexReady) return;
        const tables = PRODUCTION_TABLES[this.ownerKind], table = tables.productions, ownerColumn = tables.key;
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const rows = this.db.db.prepare("SELECT " + ownerColumn + " AS owner_id,draft_json FROM " + table).all() as Array<{ owner_id: string; draft_json: string }>;
            for (const row of rows) {
                const draft = JSON.parse(row.draft_json) as EpisodeProductionData;
                this.syncSubjectClipDependencies(row.owner_id, draft.director);
            }
            this.db.db.exec("COMMIT");
            this.subjectDependencyIndexReady = true;
        } catch (error) {
            this.db.db.exec("ROLLBACK");
            throw error;
        }
    }
    private syncSubjectClipDependencies(episodeId: string, director?: DirectorProduction) {
        this.db.db.prepare("DELETE FROM production_clip_source_dependencies WHERE owner_kind=? AND owner_id=?").run(this.ownerKind, episodeId);
        if (!director || !isSubjectPromptAssembly(director.source)) return;
        const subjects = new Map(clipRows(director.source.subject_registry).map(subject => [String(subject.id), subject]));
        const shots = new Map(clipRows(director.source.shots).map(shot => [String(shot.id), shot]));
        const insert = this.db.db.prepare(`INSERT OR IGNORE INTO production_clip_source_dependencies(owner_kind,owner_id,segment_id,source_project_id,source_node_id,binding_id,asset_id,subject_id,role)
            VALUES(?,?,?,?,?,?,?,?,?)`);
        for (const segment of clipRows(director.source.segments)) for (const shotId of segment.shot_ids || []) {
            const shot = shots.get(String(shotId)); if (!shot) continue;
            for (const usage of clipRows(shot.subject_usages)) {
                const subject = subjects.get(String(usage.subjectId)); if (!subject) continue;
                const selectedBindings = new Set(resolveSubjectPictureBindingIds(subject, usage).bindingIds);
                for (const binding of clipRows(subject.pictureBindings)) if (selectedBindings.has(String(binding.id))) insert.run(this.ownerKind, episodeId, String(segment.id), String(binding.sourceNode?.projectId || ""), String(binding.sourceNode?.nodeId || ""), String(binding.id), String(binding.assetId), String(subject.id), "subject");
            }
            for (const frame of clipRows(shot.keyframes).filter(item => item.requiredForSubmission && item.anchor !== "composition")) insert.run(this.ownerKind, episodeId, String(segment.id), String(frame.sourceNode?.projectId || ""), String(frame.sourceNode?.nodeId || ""), String(frame.id), String(frame.assetId || frame.id), String((frame.subjectIds || [])[0] || ""), "keyframe");
            for (const reference of clipRows(shot.reference_requirements).filter(item => item.requiredForSubmission)) insert.run(this.ownerKind, episodeId, String(segment.id), String(reference.sourceNode?.projectId || ""), String(reference.sourceNode?.nodeId || ""), String(reference.id || reference.asset_id), String(reference.asset_id), "", "composition");
            for (const frame of clipRows(shot.keyframes).filter(item => item.requiredForSubmission && item.anchor === "composition")) insert.run(this.ownerKind, episodeId, String(segment.id), String(frame.sourceNode?.projectId || ""), String(frame.sourceNode?.nodeId || ""), String(frame.id), String(frame.assetId || frame.id), "", "composition");
        }
    }
    clipWorkbench(id: string, segmentId: string, snapshot: "draft" | "published" = "draft") {
        const started = performance.now(), production = this.get(id), d = production[snapshot]?.director;
        if (!d) throw new Error("CLIP_WORKBENCH_SOURCE: 缺少导演源稿");
        if (isSubjectPromptAssembly(d.source)) {
            let resolved = d, resolutionDiagnostics: Array<Record<string, unknown>> = [];
            if (snapshot === "draft") try { resolved = this.resolveSubjectPictureInputs(id, d, [segmentId]); } catch (error) { resolutionDiagnostics = (error as any)?.diagnostics || [{ code: "SUBJECT_IMAGE_RESOLUTION", message: error instanceof Error ? error.message : String(error) }]; }
            const { segment, shots } = clipShots(d, segmentId), shotIds = new Set(shots.map(s => String(s.id)));
            const usages = shots.flatMap(s => clipRows(s.subject_usages).map(usage => ({ shotId: String(s.id), ...usage })));
            const subjectIds = new Set(usages.map(usage => String((usage as any).subjectId)));
            const subjects = clipRows(d.source.subject_registry).filter(subject => subjectIds.has(String(subject.id)));
            const ledger = d.source.ledger as Record<string, any> | undefined, projection = subjectStateProjection(d.source), windows = subjectShotWindows(d.source);
            const states = Object.fromEntries(shots.map(shot => [shot.id, projection[shot.id] || { start: [], end: [], unresolved: [] }]));
            const relatedFacts = new Set(usages.flatMap(usage => (((usage as any).continuityFactIds || []) as string[]).map(String)));
            for (const fact of clipRows(ledger?.facts)) if (subjects.some(subject => subject.entityRef?.kind === fact.object_kind && subject.entityRef?.id === fact.object_id)) relatedFacts.add(String(fact.id));
            const canvasInputs = this.canvasEditorialState(id, [segmentId]);
            const segmentAudioBindings = clipRows(segment.audio_bindings);
            const canvasEntry = canvasInputs.find(input => input.targetId === segmentId);
            const canvasInput = canvasEntry ? { ...canvasEntry.current, ...canvasEntry.runtime } as Record<string, any> : undefined;
            const workbench = { owner: this.ownerIdentity(id), sourceVersion: "subject-prompt-v2", segmentId, sourceHash: d.sourceHash,
                inputHash: compilationScopeInput(resolved, clipRefreshScope(segmentId)).inputHash,
                segment,
                shots,
                context: {
                    timelineWindows: Object.fromEntries(shots.map(shot => [String(shot.id), windows.get(String(shot.id))])),
                    stateByShot: states,
                    resolvedSubjects: subjects.map(subject => ({ id: subject.id, kind: subject.kind, entityRef: subject.entityRef,
                        pictureBindings: clipRows(subject.pictureBindings).map(binding => ({ id: binding.id, assetId: binding.assetId, resolved: resolved.assets[String(binding.assetId)] || null })) })),
                    utterances: clipRows(d.source.utterances).filter(u => shots.some(shot => (shot.utterance_refs || []).some((ref: any) => ref.utteranceId === u.id))),
                    continuity: { status: ledger?.contract_version === 2 ? "available" : "unavailable", facts: clipRows(ledger?.facts).filter(fact => relatedFacts.has(String(fact.id))),
                    events: clipRows(ledger?.events).filter(event => shotIds.has(String(event.shot_id))), requirements: clipRows(ledger?.requirements).filter(req => shotIds.has(String(req.shot_id))),
                    coverage: clipRows(ledger?.coverage).filter(item => (item.shot_ids || []).some((shotId: string) => shotIds.has(shotId))) },
                },
                runtime: { audioBindings: segmentAudioBindings, audio: clipAudioRuntime(segmentAudioBindings, canvasInput), canvasAssociation: this.resolveDirectorSegmentRuntime(id, segmentId), targetStatus: this.targetOccupancy(id, [segmentId]),
                    directorArtifacts: d.artifacts.filter(a => a.targetId === segmentId).map(a => ({ id: a.id, status: a.status, current: currentCompilationArtifact(resolved, a), sha256: a.sha256, promptBytes: Buffer.byteLength(a.prompt), references: a.references })),
                    canvasInputs, boundaries: d.boundaries.filter(b => b.from === segmentId || b.to === segmentId), resolutionDiagnostics, workbenchBuildMs: performance.now() - started } };
            return { ...production, clipWorkbench: workbench, workbenchVersion: directorHash(workbench) };
        }
        const { segment, shots } = clipShots(d, segmentId), projection = compilationScopeInput(d, clipRefreshScope(segmentId));
        const shotIds = new Set(shots.map(s => s.id)), assetIds = new Set(Object.keys(projection.director.assets));
        const subjects = new Set(shots.flatMap(s => [...(s.characters || []).map((c: any) => typeof c === "string" ? c : c.id || c.character_id), ...(s.camera?.attention_subject_ids || [])]));
        const ledger = d.source.ledger as any;
        const related = (r: any) => shotIds.has(r.shot_id) || (r.shot_ids || []).some((s: string) => shotIds.has(s));
        const continuity = this.continuityForDirector(id, d, snapshot);
        const report: any = continuity.report;
        const segmentAudioBindings = clipRows(segment.audio_bindings);
        const canvasInputs = this.canvasEditorialState(id, [segmentId]);
        const canvasEntry = canvasInputs.find(input => input.targetId === segmentId);
        const canvasInput = canvasEntry ? { ...canvasEntry.current, ...canvasEntry.runtime } as Record<string, any> : undefined;
        const workbench = { owner: this.ownerIdentity(id), segmentId, sourceHash: d.sourceHash, inputHash: projection.inputHash, engine: d.engine,
            segment: { ...segment, audio_bindings: segmentAudioBindings }, audioRuntime: clipAudioRuntime(segmentAudioBindings, canvasInput), shots, shotInputs: Object.fromEntries(shots.map(s => [s.id, d.shotInputs[s.id]])),
            characterRegistry: clipRows(d.source.character_registry).filter(c => subjects.has(c.id)),
            sceneRegistry: clipRows(d.source.scene_registry).filter(c => shots.some(s => s.scene_id === c.id)),
            assetPlan: clipRows(projection.director.source.asset_plan), assetCards: clipRows(projection.director.source.asset_cards), assets: Object.fromEntries(Object.entries(d.assets).filter(([key]) => assetIds.has(key))),
            directorReferences: { authored: segment.references || [], compiled: d.artifacts.filter(a => a.targetId === segmentId).map(a => ({ id: a.id, status: a.status, current: currentCompilationArtifact(d, a), sha256: a.sha256, references: a.references })) },
            canvasInputs, targetStatus: this.targetOccupancy(id, [segmentId]),
            continuity: { status: continuity.status, stale: report?.stale ?? true, sourceHash: report?.sourceHash, runtimeId: report?.runtimeId,
                trajectories: Object.fromEntries(Object.entries(report?.trajectories || {}).filter(([s]) => shotIds.has(s))),
                diagnostics: (report?.diagnostics || []).filter((i: any) => !i.affectedTargets?.length || i.affectedTargets.includes(segmentId)),
                events: clipRows(ledger?.events).filter(related), requirements: clipRows(ledger?.requirements).filter(related), coverage: clipRows(ledger?.coverage).filter(related), facts: ledger?.facts || [], initial: ledger?.initial || [] },
            boundaries: d.boundaries.filter(b => b.from === segmentId || b.to === segmentId) };
        return { ...production, clipWorkbench: workbench, workbenchVersion: directorHash(workbench), workbenchBuildMs: performance.now() - started };
    }
    subjectWorkbench(id: string, subjectId: string, snapshot: "draft" | "published" = "draft") {
        const production = this.get(id), authored = production[snapshot]?.director;
        if (!authored || !isSubjectPromptAssembly(authored.source)) throw new Error("SUBJECT_WORKBENCH_SOURCE_VERSION: 所选制作稿尚未采用 Subject Prompt v2");
        let director = authored, resolutionDiagnostics: Array<Record<string, unknown>> = [];
        const consumerSegments = clipRows(authored.source.segments).filter(clip => clipRows(authored.source.shots).some(shot => shot.subject_usages?.some((usage: any) => usage.subjectId === subjectId) && (clip.shot_ids || []).includes(shot.id))).map(clip => String(clip.id));
        if (snapshot === "draft") try { director = this.resolveSubjectPictureInputs(id, authored, consumerSegments, false, [subjectId]); } catch (error) { resolutionDiagnostics = (error as any)?.diagnostics || [{ code: "SUBJECT_IMAGE_RESOLUTION", message: error instanceof Error ? error.message : String(error) }]; }
        const subject = clipRows(director.source.subject_registry).find(item => item.id === subjectId);
        if (!subject) throw new Error(`Subject ${subjectId} 不存在`);
        const ledger = director.source.ledger as Record<string, any> | undefined;
        const facts = clipRows(ledger?.facts).filter(fact => fact.object_kind === subject.entityRef?.kind && fact.object_id === subject.entityRef?.id);
        const factIds = new Set(facts.map(fact => String(fact.id))), state = subjectStateProjection(director.source);
        const usages = clipRows(director.source.shots).flatMap(shot => clipRows(shot.subject_usages).filter(usage => usage.subjectId === subjectId).map(usage => ({
            shotId: String(shot.id), clipIds: clipRows(director.source.segments).filter(clip => (clip.shot_ids || []).includes(shot.id)).map(clip => String(clip.id)),
            usage, state: state[String(shot.id)],
        })));
        const entityReference = record(subject.entityRef);
        const entityProjectId = entityReference.ownerKind === "canvas" ? String(entityReference.ownerId) : this.db.getDramaEpisode(String(entityReference.ownerId))?.canvasId;
        const entityKind = entityReference.kind === "character" || entityReference.kind === "scene" ? entityReference.kind : subject.kind === "prop" ? "prop" : undefined;
        const entityNode = snapshot === "draft" && entityProjectId && entityKind
            ? (this.db.getCanvasProject(entityProjectId)?.nodes as Array<Record<string, any>> || []).find(node => node.metadata?.productionEntity?.ownerId === entityReference.ownerId && node.metadata.productionEntity.ownerKind === entityReference.ownerKind && node.metadata.productionEntity.kind === entityKind && node.metadata.productionEntity.entityId === entityReference.id)
            : undefined;
        const workbench = { subject, ...(entityNode ? { entityNodeSource: { projectId: entityProjectId, nodeId: entityNode.id, kind: entityKind, entityId: entityReference.id } } : {}), pictureBindings: clipRows(subject.pictureBindings).map(binding => ({ ...binding, resolved: director.assets[String(binding.assetId)] || null })),
            facts, timelines: clipRows(ledger?.timelines), initial: clipRows(ledger?.initial).filter(item => factIds.has(String(item.fact_id))),
            events: clipRows(ledger?.events).filter(item => factIds.has(String(item.fact_id))),
            requirements: clipRows(ledger?.requirements).filter(item => factIds.has(String(item.fact_id))), usages, resolutionDiagnostics };
        return { ...production, subjectWorkbench: workbench, workbenchVersion: directorHash({ revision: production.revision, sourceHash: director.sourceHash, workbench }) };
    }
    shotWorkbench(id: string, shotId: string, snapshot: "draft" | "published" = "draft") {
        const production = this.get(id), authored = production[snapshot]?.director;
        if (!authored || !isSubjectPromptAssembly(authored.source)) throw new Error("SHOT_WORKBENCH_SOURCE_VERSION: 所选制作稿尚未采用 Subject Prompt v2");
        let director = authored, resolutionDiagnostics: Array<Record<string, unknown>> = [];
        const segmentId = String(clipRows(director.source.segments).find(clip => (clip.shot_ids || []).includes(shotId))?.id || "");
        const segment = clipRows(director.source.segments).find(clip => String(clip.id) === segmentId);
        const segmentAudioBindings = clipRows(segment?.audio_bindings);
        const canvasEntry = segmentId ? this.canvasEditorialState(id, [segmentId]).find(input => input.targetId === segmentId) : undefined;
        const canvasInput = canvasEntry ? { ...canvasEntry.current, ...canvasEntry.runtime } as Record<string, any> : undefined;
        if (snapshot === "draft") try { director = this.resolveSubjectPictureInputs(id, authored, segmentId ? [segmentId] : []); } catch (error) { resolutionDiagnostics = (error as any)?.diagnostics || [{ code: "SUBJECT_IMAGE_RESOLUTION", message: error instanceof Error ? error.message : String(error) }]; }
        const shot = clipRows(director.source.shots).find(item => item.id === shotId);
        if (!shot) throw new Error(`Shot ${shotId} 不存在`);
        const subjectIds = new Set(clipRows(shot.subject_usages).map(usage => String(usage.subjectId))), states = subjectStateProjection(director.source);
        const usages = clipRows(shot.subject_usages).map(usage => {
            const subject = clipRows(director.source.subject_registry).find(item => item.id === usage.subjectId);
            const bindingIds = new Set(resolveSubjectPictureBindingIds(subject, usage).bindingIds);
            return { ...usage, subject, pictureBindings: clipRows(subject?.pictureBindings).filter(binding => bindingIds.has(String(binding.id))).map(binding => ({ ...binding, resolved: director.assets[String(binding.assetId)] || null })) };
        });
        const clipId = String(clipRows(director.source.segments).find(clip => (clip.shot_ids || []).includes(shotId))?.id || "");
        // Preview bindings can include design-only images that this model mode does not consume.
        let compilationInput: DirectorProduction | undefined = director;
        if (resolutionDiagnostics.length) {
            try { compilationInput = this.resolveSubjectPictureInputs(id, authored, clipId ? [clipId] : [], true); }
            catch { compilationInput = undefined; }
        }
        const workbench = { shot, segment: segment || null,
            context: { timelineWindow: subjectShotWindows(director.source).get(shotId), continuity: states[shotId],
            resolvedSubjectUsages: usages.map(usage => ({ subjectId: String((usage as any).subjectId), pictureBindings: usage.pictureBindings })),
            subjectRegistry: clipRows(director.source.subject_registry).filter(subject => subjectIds.has(String(subject.id))),
            keyframeMedia: clipRows(shot.keyframes).filter(frame => frame.anchor !== "composition").map(frame => {
                let resolved: DirectorProduction["assets"][string] | null = director.assets[String(frame.assetId || frame.id)] || null;
                if (snapshot === "draft" && !frame.requiredForSubmission) {
                    try {
                        const preview = structuredClone(authored);
                        preview.source.shots = [{ ...shot, subject_usages: [], keyframes: [{ ...frame, requiredForSubmission: true }] }];
                        preview.source.segments = clipRows(authored.source.segments).filter(segment => segment.id === clipId).map(segment => ({ ...segment, shot_ids: [shotId] }));
                        resolved = this.resolveSubjectPictureInputs(id, preview, clipId ? [clipId] : [], true).assets[String(frame.assetId || frame.id)] || null;
                    } catch { resolved = null; }
                }
                return { id: frame.id, assetId: frame.assetId || frame.id, resolved };
            }),
            resolvedReferences: [
                ...clipRows(shot.reference_requirements),
                ...clipRows(shot.keyframes).filter(frame => frame.anchor === "composition").map(frame => ({
                    id: String(frame.id), asset_id: String(frame.assetId || frame.id), purpose: "构图参考", sourceNode: frame.sourceNode,
                    selection: frame.selection, retain: frame.retain || [], exclude: frame.exclude || [], requiredForSubmission: frame.requiredForSubmission !== false,
                })),
            ].map(reference => ({ ...reference, resolved: director.assets[String(reference.asset_id || reference.id)] || null })),
            utterances: clipRows(director.source.utterances).filter(u => (shot.utterance_refs || []).some((ref: any) => ref.utteranceId === u.id)) },
            runtime: { audio: clipAudioRuntime(segmentAudioBindings, canvasInput), clipId,
            directorArtifacts: director.artifacts.filter(artifact => artifact.kind === "h3" && artifact.targetId === clipId).map(artifact => ({
                id: artifact.id, status: artifact.status, sha256: artifact.sha256,
                current: Boolean(compilationInput && currentCompilationArtifact(compilationInput, artifact)),
            })),
            canvasAssociation: clipId ? this.resolveDirectorSegmentRuntime(id, clipId) : { targetId: "", status: "missing", matches: [] },
            targetStatus: clipId ? this.targetOccupancy(id, [clipId]) : [], resolutionDiagnostics } };
        return { ...production, shotWorkbench: workbench, workbenchVersion: directorHash({ revision: production.revision, sourceHash: director.sourceHash, workbench }) };
    }
    private continuityReports() { return new ProductionContinuityReports(this.db); }

    getContinuity(id: string, raw: unknown = {}): Record<string, any> {
        return this.readContinuity(id, raw, this.get(id));
    }

    private readContinuity(id: string, raw: unknown, current: ProductionRecord): Record<string, any> {
        const linked = this.linked(id); if (linked) return linked.service.readContinuity(linked.id, raw, current);
        const query = productionContinuityReadSchema.parse(raw);
        const selected = query.snapshot === "published" ? current.published : current.draft;
        const director = selected?.director;
        if (!director) return { owner: { kind: this.ownerKind, id }, snapshot: query.snapshot, revision: current.revision, publishedVersion: current.publishedVersion,
            status: "missing", coverageStatus: "unchecked", semanticDiscovery: "not_performed", checkedAt: null, diagnostics: { total: 1, blocked: 1, unresolved: 1 }, items: [], total: 0, nextCursor: null };
        // Continuity report reads are observational; an older source format must
        // remain inspectable even though compile/check/write paths reject it.
        const reports = this.continuityReports();
        let projected = reports.get({ kind: this.ownerKind, id }, query.snapshot,
            { sourceHash: director.sourceHash, snapshotVersion: current.publishedVersion }, query.view, query.targetId, query.objectId, query.pageSize, query.cursor);
        if (query.snapshot === "published" && !projected.report && director.source.ledger && (director.source.ledger as any).contract_version === 2) {
            const draftReport = reports.get({ kind: this.ownerKind, id }, "draft", { sourceHash: director.sourceHash }, query.view, query.targetId, query.objectId, query.pageSize, query.cursor);
            if (draftReport.report && draftReport.status !== "stale") projected = { ...draftReport, report: { ...draftReport.report, snapshot: "published", snapshotVersion: current.publishedVersion } };
        }
        const items = projected.items as any[];
        const allSegments = ((director.source.segments || []) as any[]).map(item => String(item.id || ""));
        const checkedTargets = projected.report?.selectedTargets as string[] | undefined;
        const effectiveStatus = projected.status === "passed" && checkedTargets?.length && allSegments.some(target => !checkedTargets.includes(target)) ? "partial" : projected.status;
        return { owner: { kind: this.ownerKind, id }, snapshot: query.snapshot, revision: current.revision, publishedVersion: current.publishedVersion,
            sourceHash: director.sourceHash, runtime: projected.report?.engine || { ...director.engine, runtimeId: projected.report?.runtimeId || director.engine.runtimeId }, status: effectiveStatus,
            coverageStatus: projected.report?.coverageStatus || "unchecked", semanticDiscovery: "not_performed", checkedAt: projected.report?.checkedAt || null,
            diagnostics: { total: projected.report?.diagnostics?.length || 0, blocked: (projected.report?.diagnostics || []).filter((item: any) => item.severity !== "warning").length,
                unresolved: (projected.report?.diagnostics || []).filter((item: any) => /UNKNOWN|UNRESOLVED|MISSING/.test(String(item.code))).length },
            items, total: projected.total, nextCursor: projected.nextCursor, ...(projected.report ? { report: projected.report } : {}) };
    }

    continuityForDirector(id: string, director: NonNullable<EpisodeProductionData["director"]>, snapshot: "draft" | "published" = "draft") {
        const current = this.get(id);
        const formal = snapshot === "published" ? current.published?.director : current.draft.director;
        if (!formal || formal.sourceHash !== director.sourceHash) {
            return { status: "stale", sourceHash: director.sourceHash, runtime: director.engine, report: null };
        }
        return this.getContinuity(id, { snapshot, view: "summary" });
    }

    /** 编译前没有有效回执时自动跑一次正式检查；回执精确绑定本次编译 director 的 sourceHash/engine，
     *  与 production_check_continuity 共用同一份报告存储，返回可直接交给 continuityTargetBlockers 的结果。 */
    async autoRecordContinuityForDirector(id: string, director: NonNullable<EpisodeProductionData["director"]>, snapshot: "draft" | "published" = "draft"): Promise<Record<string, any>> {
        const current = this.get(id);
        const owner = { kind: this.ownerKind, id };
        const engineReport = await auditAchengContinuity(director, undefined, false);
        const bindingIssues = auditContinuityFactBindings(director.source);
        const operationId = `compile-auto:${crypto.randomUUID()}`;
        const segments = [...new Set(((director.source.segments || []) as any[]).map(item => String(item.id || "")))];
        const report = { ...engineReport, verdict: bindingIssues.length ? "blocked" : engineReport.status, status: bindingIssues.length ? "blocked" : engineReport.status,
            diagnostics: [...(engineReport.diagnostics || []), ...bindingIssues], owner, snapshot, snapshotVersion: current.publishedVersion, sourceHash: director.sourceHash,
            runtimeId: engineReport.validatorRuntimeId, engine: engineReport.validatorEngine, revision: current.revision, checkedAt: new Date().toISOString(), operationId,
            selectedTargets: segments.length ? segments : [] };
        const requestHash = fingerprint({ owner, snapshot, sourceHash: director.sourceHash, runtimeId: report.runtimeId, autoCheck: true });
        this.continuityReports().persist(owner, operationId, requestHash, report);
        this.events?.publish({ type: "drama-production.updated", entityId: id, payload: { revision: current.revision, continuitySourceHash: director.sourceHash, continuitySnapshot: snapshot } });
        return { status: report.verdict, sourceHash: director.sourceHash, runtime: { runtimeId: report.runtimeId }, report: { ...report, stale: false } };
    }

    async checkContinuity(id: string, raw: unknown): Promise<Record<string, any>> {
        const linked = this.linked(id); if (linked) return linked.service.checkContinuity(linked.id, raw);
        const input = productionContinuityCheckSchema.parse(raw);
        const owner = { kind: this.ownerKind, id };
        const requestHash = fingerprint({ owner, snapshot: input.snapshot, targetIds: input.targetIds || [] });
        const reports = this.continuityReports();
        const prior = reports.operation(owner, input.operationId);
        if (prior) {
            if (prior.requestHash !== requestHash) throw new Error("IDEMPOTENCY_CONFLICT: operationId 已用于不同连续性检查");
            return { ...prior.result, replayed: true };
        }
        const current = this.get(id);
        // 乐观锁放行（last-write-wins）：客户端过期 revision 不再拦截，版本号继续自增。
        const selected = input.snapshot === "published" ? current.published : current.draft;
        const director = selected?.director;
        if (!director) throw new Error("CONTINUITY_SOURCE_MISSING: 缺少正式 Acheng 制作稿");
        this.assertCurrentDirectorFormat(director);
        const segments = new Set(((director.source.segments || []) as any[]).map(item => String(item.id || "")));
        if ((input.targetIds || []).some(target => !segments.has(target))) throw new Error("连续性检查目标必须属于当前制作稿 Segment");
        const engineReport = await auditAchengContinuity(director, input.targetIds, false);
        const bindingIssues = auditContinuityFactBindings(director.source);
        const report = { ...engineReport, verdict: bindingIssues.length ? "blocked" : engineReport.status, status: bindingIssues.length ? "blocked" : engineReport.status,
            diagnostics: [...(engineReport.diagnostics || []), ...bindingIssues], owner, snapshot: input.snapshot, snapshotVersion: current.publishedVersion, sourceHash: director.sourceHash,
            runtimeId: engineReport.validatorRuntimeId, engine: engineReport.validatorEngine, revision: current.revision, checkedAt: new Date().toISOString(), operationId: input.operationId,
            selectedTargets: input.targetIds || (segments.size ? [...segments] : []) };
        const persisted = reports.persist(owner, input.operationId, requestHash, report);
        this.events?.publish({ type: "drama-production.updated", entityId: id, payload: { revision: current.revision, continuitySourceHash: director.sourceHash, continuitySnapshot: input.snapshot } });
        return { ...persisted, revision: current.revision };
    }

    bindCanvasTaskResult(id: string, taskId: string, target: { projectId: string; nodeId: string; kind: string; targets: Array<{ targetId: string; segmentId?: string; inputHash?: string; controlHash?: string }> }): ProductionRecord {
        const linked = this.linked(id); if (linked) return linked.service.bindCanvasTaskResult(linked.id, taskId, target);
        const task = this.db.getTask(taskId), current = this.get(id), project = this.db.getCanvasProject(target.projectId);
        if (!task || task.status !== "succeeded" || !project || this.episodeInfo(id).canvasId !== project.id) throw new Error("任务归属或状态无效");
        if (task.projectId !== target.projectId || task.nodeId !== target.nodeId) throw new Error("任务与目标节点归属不一致");
        const actualOutputs = [...task.outputs, ...(Array.isArray(task.result?.media) ? task.result.media as any[] : []), ...(task.result?.storageKey ? [{ storageKey: task.result.storageKey }] : [])];
        if (!actualOutputs.some(output => {
            const media = output.storageKey && this.db.getMediaFile(String(output.storageKey));
            return media && fs.existsSync(media.filePath) && fs.statSync(media.filePath).size > 0 && media.mimeType.startsWith(target.kind === "segment" ? "video/" : "image/");
        })) throw new Error("成功任务缺少对应类型的真实归档媒体");
        const defaults = this.db.canvasEditorDefaults(target.projectId);
        return this.commit(id, `canvas-result:${taskId}`, current.revision, fingerprint({ taskId, target }), record => {
            const draft = structuredClone(record.draft), node = (project.nodes as any[]).find(node => node.id === target.nodeId);
            const outputs = [...task.outputs, ...(Array.isArray(task.result?.media) ? task.result.media as any[] : [])];
            for (const item of target.targets) {
                let outdated = true;
                try { outdated = (item.controlHash || item.inputHash) !== inputHash(effectiveTargetInput(project, target.nodeId, item.segmentId, defaults)); } catch { /* Deleted target retains task history. */ }
                if (item.segmentId) {
                    const group = draft.clipGroups.find(group => group.id === item.targetId);
                    if (group) group.inputOutdated = outdated;
                } else {
                    const assetId = target.kind === "keyframe" ? draft.director?.shotInputs[item.targetId]?.keyframeAssetId : item.targetId;
                    const key = String(outputs.find(output => output.storageKey)?.storageKey || task.result?.storageKey || "");
                    const media = key && this.db.getMediaFile(key);
                    if (assetId && draft.director?.assets[assetId] && media) {
                        Object.assign(draft.director.assets[assetId], { inputOutdated: outdated });
                        if (!outdated) Object.assign(draft.director.assets[assetId], { storageKey: key, sha256: promptHashBytes(media.filePath), status: "generated", evidence: "", generationTaskId: taskId });
                    }
                }
            }
            return { ...record, draft, revision: record.revision + 1, updatedAt: new Date().toISOString() };
        }, { allowArchived: true });
    }

    registerNativeTask(id: string, taskId: string, target: NativeProductionTarget): ProductionRecord {
        const linked = this.linked(id); if (linked) return linked.service.registerNativeTask(linked.id, taskId, target);
        const current = this.get(id);
        const task = this.db.getTask(taskId);
        if (!task || task.projectId !== target.projectId || task.nodeId !== target.nodeId) throw new Error("原生任务与正式节点绑定不一致");
        return this.commit(id, `native-task:${taskId}`, current.revision, fingerprint({ taskId, target }), record => {
            this.db.db.prepare(`INSERT OR IGNORE INTO production_task_bindings
                (task_id, owner_kind, owner_id, version, source_hash, target_kind, target_id, project_id, node_id, targets_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(taskId, target.owner.kind, target.owner.id, target.version, target.sourceHash, target.kind, target.targetId, target.projectId, target.nodeId, JSON.stringify(target.targets));
            const draft = structuredClone(record.draft);
            if (draft.director?.sourceHash === target.sourceHash) {
                const prior = draft.director.workflow.currentWork;
                draft.director.workflow.currentWork = { workId: prior?.workId || `legacy:${record.episodeId}`, module: target.kind === "segment" ? "model" : "assets",
                    action: "produce", targetKind: target.kind, targetId: target.targetId, inputRevision: record.revision + 1, sourceHash: target.sourceHash, taskId };
            }
            return { ...record, draft, revision: record.revision + 1, updatedAt: new Date().toISOString() };
        }, { allowArchived: true });
    }

    layoutPlan(id: string): ProductionLayoutPlan | null {
        const linked = this.linked(id); if (linked) return linked.service.layoutPlan(linked.id);
        const canvasId = this.episodeInfo(id).canvasId;
        return canvasId ? this.db.getProductionLayoutPlan(canvasId) : null;
    }

    preparationLayout(operationId: string): ReturnType<BackendDatabase["getProductionPreparationLayout"]> { return this.db.getProductionPreparationLayout(operationId); }

    ensureLayoutPlan(id: string, production = this.get(id), project = this.db.getCanvasProject(this.episodeInfo(id).canvasId || "")): ProductionLayoutPlan {
        const linked = this.linked(id); if (linked) return linked.service.ensureLayoutPlan(linked.id, production, project);
        if (!production.draft.director || !project) throw new Error("布局编译缺少正式制作稿或画布快照");
        const canvasId = this.episodeInfo(id).canvasId;
        if (!canvasId) throw new Error("制作对象尚未关联画布");
        const owner = { kind: this.ownerKind, id };
        const plan = compileProductionLayout({ h3Defaults: record(this.db.getSetting("plugin:minimax-h3:defaults:v1")), canvasId, owner, production: production.draft, project, previous: this.db.getProductionLayoutPlan(canvasId) });
        this.db.saveProductionLayoutPlan(canvasId, plan);
        return plan;
    }

    freezePreparationLayout(id: string, operationId: string, projectRevision: number, plan: ProductionLayoutPlan, receipt: ProductionLayoutReceipt): ReturnType<BackendDatabase["freezeProductionPreparationLayout"]> {
        const linked = this.linked(id); if (linked) return linked.service.freezePreparationLayout(linked.id, operationId, projectRevision, plan, receipt);
        const canvasId = this.episodeInfo(id).canvasId;
        if (!canvasId) throw new Error("制作对象尚未关联画布");
        return this.db.freezeProductionPreparationLayout(operationId, projectRevision, plan, receipt);
    }

    beginPreparation(id: string, operationId: string, request: unknown, validateFresh?: () => void): { bindings?: Record<string, unknown>[]; receipt?: ProductionRecord & { layoutReceipt?: ProductionLayoutReceipt } } {
        const ownerKey = `${this.ownerKind}:${id}`;
        const hash = fingerprint(request);
        const row = this.db.db.prepare("SELECT * FROM production_preparations WHERE operation_id=?").get(operationId) as Record<string, any> | undefined;
        if (row) {
            if (row.owner_key !== ownerKey || row.request_hash !== hash) throw new Error("operationId 已用于不同的节点准备请求");
            return { ...(row.bindings_json ? { bindings: JSON.parse(row.bindings_json) } : {}), ...(row.receipt_json ? { receipt: decodeReceipt(row.receipt_json) } : {}) };
        }
        validateFresh?.();
        this.db.db.prepare("INSERT INTO production_preparations (operation_id, owner_key, request_hash) VALUES (?, ?, ?)").run(operationId, ownerKey, hash);
        return {};
    }
    async commitPreparation(id: string, operationId: string, expectedRevision: number, bindings: Record<string, unknown>[], layoutReceipt?: ProductionLayoutReceipt, layoutPlan?: ProductionLayoutPlan, canvasPreparation?: { projectId: string; expectedCanvasRevision: number; operationId: string; operations: CanvasOperation[] }, referenceSync?: ReferenceSync[]): Promise<ProductionRecord & { replayed?: boolean; layoutReceipt?: ProductionLayoutReceipt }> {
        this.db.db.prepare("UPDATE production_preparations SET bindings_json=? WHERE operation_id=?").run(JSON.stringify(bindings), operationId);
        const frozen = layoutReceipt || this.db.getProductionPreparationLayout(operationId)?.receipt as ProductionLayoutReceipt | undefined;
        const frozenPlan = layoutPlan || this.db.getProductionPreparationLayout(operationId)?.plan;
        const canvasId = this.episodeInfo(id).canvasId;
        const identityDramaId = this.db.getDramaEpisode(id)?.dramaId || productionCanvasContext(this.db, canvasId || id).dramaId || "";
        const identityResolver = sharedIdentityResolverFor(this.db, identityDramaId);
        let completedResponse: ProductionRecord & { replayed?: boolean; layoutReceipt?: ProductionLayoutReceipt } | undefined;
        const finishReceipt = (record: ProductionRecord & { replayed?: boolean }) => {
            const completed = frozen && canvasId ? { ...frozen, canvasRevision: this.db.getCanvasProjectRevision(canvasId) || frozen.canvasRevision } : frozen;
            const response = { ...record, ...(completed ? { layoutReceipt: completed } : {}), ...(referenceSync ? { referenceSync } : {}) };
            this.db.db.prepare("UPDATE production_preparations SET receipt_json=? WHERE operation_id=?").run(encodeReceipt(response), operationId);
            completedResponse = response;
            return response;
        };
        const result = bindings.length ? await this.edit(id, { operationId, expectedRevision, ops: bindings }, canvasPreparation, false, finishReceipt) : this.get(id);
        const projectionLayout = frozenPlan || (result.draft.director ? this.ensureLayoutPlan(id, result) : undefined);
        if (!bindings.length && canvasPreparation) {
            const canvasCommits: CanvasCommit[] = [];
            this.db.db.exec("BEGIN IMMEDIATE");
            try {
                const latestProject = this.db.getCanvasProject(canvasPreparation.projectId);
                if (!latestProject) throw new Error("布局准备画布不存在");
                if (this.db.getCanvasProjectRevision(canvasPreparation.projectId) !== canvasPreparation.expectedCanvasRevision) throw new Error("画布版本已变化，按同一 operationId 回读并恢复布局准备");
                if (canvasPreparation.operations.length) this.db.applyCanvasProjectOperations(canvasPreparation.projectId, canvasPreparation.expectedCanvasRevision, canvasPreparation.operations,
                    { operationId: canvasPreparation.operationId, runtimeWrite: true, withinTransaction: true, deferredCommits: canvasCommits, source: { kind: "system", clientId: "production:layout", label: "准备制作布局" } });
                const projectedProject = this.db.getCanvasProject(canvasPreparation.projectId)!;
                const scriptOps = [...(projectionLayout ? entityNodeOperations(projectedProject, result.draft, { kind: this.ownerKind, id }, result.draft, projectionLayout, identityResolver) : []), ...scriptNodeOperations(projectedProject, result.draft, { kind: this.ownerKind, id }, result.draft), ...(projectionLayout ? imageInputOperations(projectedProject, result.draft, id, result.draft, projectionLayout) : [])];
                if (scriptOps.length) this.db.applyCanvasProjectOperations(canvasPreparation.projectId, Number(projectedProject.revision || 0), scriptOps,
                    { operationId: `${operationId}:scripts`, runtimeWrite: true, withinTransaction: true, deferredCommits: canvasCommits, source: { kind: "system", clientId: "production:scripts", label: "准备剧本文本节点" } });
                const updatedProject = this.db.getCanvasProject(canvasPreparation.projectId)!;
                if (result.draft.director) this.db.saveProductionLayoutPlan(canvasPreparation.projectId, compileProductionLayout({ h3Defaults: record(this.db.getSetting("plugin:minimax-h3:defaults:v1")), canvasId: canvasPreparation.projectId, owner: { kind: this.ownerKind, id }, production: result.draft, project: updatedProject, previous: frozenPlan || null }));
                finishReceipt(result);
                this.db.db.exec("COMMIT");
                canvasCommits.forEach(commit => this.db.notifyCanvasCommit(commit));
            } catch (error) { this.db.db.exec("ROLLBACK"); throw error; }
        } else if (!bindings.length) {
            // 乐观锁放行：write 已在 last-write-wins 下进行，不再用 revision 复核结果。
            const canvas = canvasId && this.db.getCanvasProject(canvasId);
            if (canvas) {
                const operations = [...(projectionLayout ? entityNodeOperations(canvas, result.draft, { kind: this.ownerKind, id }, result.draft, projectionLayout, identityResolver) : []), ...scriptNodeOperations(canvas, result.draft, { kind: this.ownerKind, id }, result.draft), ...(projectionLayout ? imageInputOperations(canvas, result.draft, id, result.draft, projectionLayout) : [])];
                if (operations.length) this.db.applyCanvasProjectOperations(canvasId!, Number(canvas.revision || 0), operations, { operationId: `${operationId}:scripts`, runtimeWrite: true, source: { kind: "system", clientId: "production:scripts", label: "准备剧本文本节点" } });
            }
        }
        return completedResponse || finishReceipt(result);
    }

    previewSharedAssetPromotion(id: string, assetId: string, expectedRevision: number) {
        if (this.ownerKind !== "episode") throw new Error("当前仅支持从分集预览已有素材的共享接入");
        const episode = this.db.getDramaEpisode(id);
        if (!episode?.canvasId || !episode.dramaId) throw new Error("分集尚未绑定剧目画布");
        const current = this.get(id);
        // 乐观锁放行（last-write-wins）：客户端过期 revision 不再拦截，版本号继续自增。
        const published = current.published;
        const director = published?.director;
        if (!director || current.publishedVersion < 1) throw new Error("接入共享画布前须先发布包含该资产的分集制作稿");
        const plan = (Array.isArray(director.source.asset_plan) ? director.source.asset_plan : []).map(record).find(item => String(item.asset_id || item.id || "") === assetId);
        if (!plan) throw new Error(`资产 ${assetId} 未登记到正式源稿`);
        if (String(plan.canvas_scope || "episode") !== "shared") throw new Error(`资产 ${assetId} 尚未标记为剧目共享`);
        if (Object.values(director.shotInputs).some(input => input.keyframeAssetId === assetId)) throw new Error("镜头关键帧属于本集，不能接入剧目共享资产");
        const asset = director.assets[assetId];
        if (!asset || !["approved", "generated"].includes(asset.status) || !asset.storageKey || !asset.sha256) throw new Error("只有已归档并绑定的媒体可以接入共享素材");
        const sourceProject = this.db.getCanvasProject(episode.canvasId);
        const sourceNode = (sourceProject?.nodes as Record<string, any>[] | undefined)?.find(node => node.id === asset.nodeId);
        const meta = record(sourceNode?.metadata);
        const storageKey = String(asset.storageKey || resolveCanvasImageReferenceNode(sourceNode || {})[0]?.storageKey || meta.storageKey || meta.resultStorageKey || sourceNode?.content || "");
        if (!sourceNode || !storageKey || !JSON.stringify(sourceNode).includes(storageKey)) throw new Error("原分集节点未绑定待接入媒体");
        if (!["image", "character", "scene", "prop"].includes(String(sourceNode.type)) && !(sourceNode.type === "config" && meta.generationMode === "image")) throw new Error("只有正式图片、角色、场景或道具资产可以接入共享画布");
        const media = this.db.getMediaFile(storageKey);
        if (!media || !fs.existsSync(media.filePath)) throw new Error("原归档媒体不存在或不可访问");
        const sha256 = promptHashBytes(media.filePath);
        if (sha256 !== asset.sha256) throw new Error("原归档媒体摘要与所选版本不一致");
        const drama = this.db.listCanvasFolders().find(item => item.id === episode.dramaId && item.isDrama);
        if (!drama) throw new Error("剧目不存在");
        const approved = listApprovedSharedAssets(this.db, episode.dramaId).find(item => item.assetId === assetId);
        if (approved && (approved.storageKey !== storageKey || approved.sha256 !== sha256)) throw new Error("共享画布已存在其他媒体版本；先读取当前版本，再接入新来源");
        const sharedCanvasId = drama.sharedAssetCanvasId || null;
        const sharedProject = sharedCanvasId ? this.db.getCanvasProject(sharedCanvasId) : null;
        if (sharedCanvasId && !sharedProject) throw new Error("固定共享资产画布不存在，请恢复原画布");
        const targetNodeId = `shared-import-${crypto.createHash("sha256").update([episode.dramaId, assetId, storageKey, sha256].join("\0")).digest("hex").slice(0, 24)}`;
        // 共享画布的节点类型按资产权威分类决定，不沿用分集源节点的 image/config 形态：
        // 接入后必须与本地「存入资产库」一致产出 character/scene/prop 实体节点。
        // 优先级：asset_plan.kind（权威）→ assetId 的 AC-CHAR/SCENE/PROP 前缀（存量兼容）→ 源节点 type → image。
        const planKind = String(plan.kind || plan.asset_type || "").toLowerCase();
        const prefixKind = String(assetId).startsWith("AC-CHAR-") ? "character" : String(assetId).startsWith("AC-SCENE-") ? "scene" : String(assetId).startsWith("AC-PROP-") ? "prop" : "";
        const entityKind = ["character", "scene", "prop"].includes(planKind) ? planKind
            : ["character", "scene", "prop"].includes(prefixKind) ? prefixKind
            : ["character", "scene", "prop"].includes(String(sourceNode.type)) ? String(sourceNode.type) : "";
        return {
            episodeId: id, episodeRevision: current.revision, publishedVersion: current.publishedVersion, sourceHash: director.sourceHash,
            sourceCanvasId: episode.canvasId, sourceCanvasRevision: Number(sourceProject?.revision || 0), sourceNodeId: String(sourceNode!.id), assetId,
            assetName: String(plan.asset_name || plan.name || plan.title || sourceNode!.title || assetId), entityKind, storageKey, sha256,
            evidence: asset.evidence || "", reviewStatus: asset.status === "approved" && Boolean(asset.evidence?.trim()) ? "approved" as const : "unreviewed" as const, sourceGenerationTaskId: String(record(asset.selectedResult).taskId || meta.runtimeTaskId || ""),
            dramaId: episode.dramaId, sharedCanvasId, sharedCanvasRevision: sharedProject ? Number(sharedProject.revision || 0) : null,
            targetNodeId, approvedId: approved?.id || null, eligible: true as const,
        };
    }

    promoteExistingSharedAsset(id: string, input: { assetId: string; expectedRevision: number; expectedSourceCanvasRevision: number; expectedSharedCanvasRevision: number | null; operationId: string }) {
        if (this.ownerKind !== "episode") throw new Error("当前仅支持从分集接入已有共享素材");
        if (!input.operationId.trim()) throw new Error("共享接入缺少稳定 operationId");
        const preview = this.previewSharedAssetPromotion(id, input.assetId, input.expectedRevision);
        if (preview.sourceCanvasRevision !== input.expectedSourceCanvasRevision) throw new Error("分集画布已变化，请重新预览接入来源");
        if (preview.approvedId) return { approvedId: preview.approvedId, canvasId: preview.sharedCanvasId, nodeId: preview.targetNodeId, replayed: true };
        const ensured = ensureProductionCanvas(this.db, "shared-assets", preview.dramaId, this.events);
        if (preview.sharedCanvasId ? ensured.project.id !== preview.sharedCanvasId : !ensured.created) throw new Error("共享资产画布状态已变化，请重新预览接入目标");
        const sharedCanvasId = ensured.project.id;
        const expectedSharedRevision = preview.sharedCanvasRevision ?? 0;
        if (preview.sharedCanvasRevision !== null && input.expectedSharedCanvasRevision !== preview.sharedCanvasRevision || preview.sharedCanvasRevision === null && input.expectedSharedCanvasRevision !== null) {
            throw new Error("共享资产画布版本已变化，请重新预览接入目标");
        }
        const canvasCommits: CanvasCommit[] = [];
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const current = this.get(id);
            if (current.archivedAt) throw new ProductionArchivedError(id);
            if (current.publishedVersion !== preview.publishedVersion || current.published?.director?.sourceHash !== preview.sourceHash) throw new ProductionConflictError(current); // 乐观锁放行：revision 不再拦截，仅保留内容漂移（publishedVersion/sourceHash）保护
            // 乐观锁放行：来源/目标画布的 revision 漂移不再拦截。
            const latest = listApprovedSharedAssets(this.db, preview.dramaId).find(item => item.assetId === input.assetId);
            if (latest && (latest.storageKey !== preview.storageKey || latest.sha256 !== preview.sha256)) throw new Error("共享画布已有更新素材版本，拒绝接入旧媒体；请重新读取当前版本");
            const episode = this.db.getDramaEpisode(id)!;
            const director = current.published!.director!;
            const asset = director.assets[input.assetId]!;
            const sourceNode = (this.db.getCanvasProject(preview.sourceCanvasId)!.nodes as Record<string, any>[]).find(node => node.id === preview.sourceNodeId)!;
            const targetProject = this.db.getCanvasProject(sharedCanvasId)!;
            const prior = (targetProject.nodes as Record<string, any>[]).find(node => node.id === preview.targetNodeId);
            const priorOrigin = record(record(prior?.metadata).sharedPromotionOrigin);
            if (prior && (priorOrigin.episodeId !== id || priorOrigin.assetId !== input.assetId || priorOrigin.storageKey !== preview.storageKey || priorOrigin.sha256 !== preview.sha256)) throw new Error("共享画布已有身份冲突节点，拒绝覆盖");
            const sourceMeta = record(sourceNode.metadata);
            const sharedPromotionOrigin = { episodeId: id, sourceCanvasId: preview.sourceCanvasId, sourceNodeId: preview.sourceNodeId, sourceVersion: preview.publishedVersion,
                sourceGenerationTaskId: preview.sourceGenerationTaskId, sourceStorageKey: preview.storageKey, sourceSha256: preview.sha256 };
            const media = this.db.getMediaFile(preview.storageKey);
            // 共享画布统一产出实体节点（character/scene/prop），不再沿用分集 image/config 形态。
            // 顶层媒体字段保留，normalizeEntityPrimaryMedia/normalizeCharacterPrimaryMedia 会据此派生
            // sceneImage/propImage/characterImages，与本地「存入资产库」的节点结构一致。
            const kind = preview.entityKind;
            const entityFields: Record<string, unknown> = kind === "character" ? {
                characterName: sourceMeta.characterName || preview.assetName,
                characterDescription: sourceMeta.characterDescription || "",
                characterEnglishName: sourceMeta.characterEnglishName || "",
                characterImages: (Array.isArray(sourceMeta.characterImages) ? sourceMeta.characterImages : []).filter((image: any) => image?.storageKey === preview.storageKey),
                characterPrimaryIndex: 0,
            } : kind === "scene" ? {
                sceneName: sourceMeta.sceneName || preview.assetName,
                sceneDescription: sourceMeta.sceneDescription || sourceMeta.description || "",
            } : kind === "prop" ? {
                propName: sourceMeta.propName || preview.assetName,
                propDescription: sourceMeta.propDescription || "",
            } : {};
            const metadata = {
                ...entityFields,
                content: preview.storageKey, storageKey: preview.storageKey,
                naturalWidth: media?.width || 0, naturalHeight: media?.height || 0, bytes: media?.bytes || 0,
                mimeType: media?.mimeType || "image/png", productionAssetId: input.assetId, sharedPromotionOrigin,
            };
            const operations = prior ? [] : [{ type: "add_node", id: preview.targetNodeId, nodeType: kind || "image", title: preview.assetName,
                position: productionAssetPosition(targetProject.nodes as Record<string, any>[], [input.assetId], input.assetId), width: Number(sourceNode.width || 340), height: Number(sourceNode.height || 260),
                content: preview.storageKey, metadata } as CanvasOperation];
            const result = operations.length ? this.db.applyCanvasProjectOperations(sharedCanvasId, expectedSharedRevision, operations, { operationId: input.operationId, runtimeWrite: true, withinTransaction: true, deferredCommits: canvasCommits,
                source: { kind: "system", clientId: "production:shared-promotion", label: "接入共享素材" } }) : { duplicated: false };
            const promotedDirector = structuredClone(director);
            promotedDirector.assets[input.assetId] = { ...asset, nodeId: preview.targetNodeId, storageKey: preview.storageKey, sha256: preview.sha256,
                version: String((Array.isArray(director.source.asset_plan) ? director.source.asset_plan : []).map(record).find(item => String(item.asset_id || item.id) === input.assetId)?.version || asset.version),
                status: "generated", ...(asset.evidence ? { evidence: asset.evidence } : {}), inputOutdated: false };
            registerSharedAssetVersion(this.db, sharedCanvasId, Math.max(1, preview.publishedVersion), input.assetId, promotedDirector);
            this.db.db.exec("COMMIT");
            canvasCommits.forEach(commit => this.db.notifyCanvasCommit(commit));
            this.events?.publish({ type: "drama-production.updated", entityId: id, payload: { sharedAssetPromotion: input.assetId } });
            return { approvedId: listApprovedSharedAssets(this.db, episode.dramaId).find(item => item.assetId === input.assetId)?.id || "", canvasId: sharedCanvasId,
                nodeId: preview.targetNodeId, replayed: Boolean(result.duplicated), mediaSubmitted: false };
        } catch (error) { try { this.db.db.exec("ROLLBACK"); } catch { /* Preserve the original failure after a completed transaction. */ } throw error; }
    }

    /** 归属切到剧目共享后自动迁移：发布版本里 scope=shared 且媒体已归档时直接接入共享画布，失败只广播不阻断触发动作。 */
    sharedAssets(id: string): { assets: ApprovedSharedAsset[]; versions: ApprovedSharedAsset[] } {
        const linked = this.linked(id); if (linked) return linked.service.sharedAssets(linked.id);
        const canvasId = this.episodeInfo(id).canvasId;
        const context = canvasId ? productionCanvasContext(this.db, canvasId) : undefined;
        return { assets: context?.dramaId ? listApprovedSharedAssets(this.db, context.dramaId) : [], versions: context?.dramaId ? sharedAssetHistory(this.db, context.dramaId) : [] };
    }

    listArchivedScenes(episodeId: string): ReturnType<typeof listArchivedDirectorScenes> {
        const linked = this.linked(episodeId); if (linked) return linked.service.listArchivedScenes(linked.id);
        this.episode(episodeId);
        return listArchivedDirectorScenes(this.db, { kind: this.ownerKind, id: episodeId });
    }

    operationReceipt(id: string, operationId: string): ProductionRecord | undefined {
        const linked = this.linked(id); if (linked) return linked.service.operationReceipt(linked.id, operationId);
        const row = this.prepare("SELECT receipt_json FROM episode_production_operations WHERE episode_id=? AND operation_id=?").get(id, operationId) as { receipt_json: StoredReceipt } | undefined;
        if (!row) return undefined;
        const record = resolveReceiptDedup(decodeReceipt<ProductionRecord>(row.receipt_json));
        // Stored receipts use source-only v2 snapshots; parse defaults to restore the
        // in-memory compatibility arrays before projectDirector derives their view.
        record.draft = episodeProductionHistoryDataSchema.parse(record.draft) as EpisodeProductionData;
        if (record.published) record.published = episodeProductionHistoryDataSchema.parse(record.published) as EpisodeProductionData;
        if (record.draft.director && !isSubjectPromptAssembly(record.draft.director.source)) throw new ProductionValidationError([{ code: "UNSUPPORTED_PRODUCTION_FORMAT", path: "receipt.draft.director.source", message: "旧版制作回执只能通过生产源稿维护命令检查。", severity: "error" }]);
        if (record.draft.director && isSubjectPromptAssembly(record.draft.director.source)) projectDirector(record.draft, false);
        if (record.published?.director && isSubjectPromptAssembly(record.published.director.source)) projectDirector(record.published, false);
        assertPublicReceipt(record);
        return record;
    }

    validateClipMedia(id: string, director: DirectorProduction, targetId: string): void {
        const linked = this.linked(id); if (linked) return linked.service.validateClipMedia(linked.id, director, targetId);
        const canvasId = this.episodeInfo(id).canvasId;
        if (!canvasId) throw new Error("缺少固定制作画布");
        validateDirectorMedia(this.db, canvasId, director, [targetId]);
    }

    verifyCompilationBindings(id: string, director: DirectorProduction, options: { allowUnreferencedAssetNodes?: boolean } = {}) {
        for (const artifact of director.artifacts) if (artifact.kind === "image" && artifact.status === "ready" && artifact.sourceHash === director.sourceHash) assertImageReferenceCoverage(director, artifact);
        const canvasId = this.episodeInfo(id).canvasId;
        const rawNodes = canvasId ? this.db.getCanvasProject(canvasId)?.nodes : undefined;
        if (!Array.isArray(rawNodes)) throw new Error("Production canvas does not exist");
        const nodes = rawNodes as Array<Record<string, any>>;
        validateSharedAssetPlanSources(this.db, canvasId!, director);
        for (const segment of clipRows(director.source.segments)) for (const binding of clipRows(segment.audio_bindings)) {
            const nodeId = String(binding.sourceNode?.nodeId || ""), storageKey = String(binding.storageKey || "");
            const node = nodes.find(item => String(item.id || "") === nodeId), metadata = record(node?.metadata);
            if (binding.sourceNode?.projectId !== canvasId || node?.type !== "audio"
                || String(node.storageKey || metadata.storageKey || "") !== storageKey) throw new Error(`音频绑定「${binding.label || binding.id}」已不属于当前制作画布`);
            const media = this.db.getMediaFile(storageKey);
            if (!media || !fs.existsSync(media.filePath) || !String(media.mimeType || binding.mimeType || "").startsWith("audio/")) throw new Error(`音频绑定「${binding.label || binding.id}」缺少有效归档媒体`);
            const digest = promptHashBytes(media.filePath);
            if (digest !== binding.sha256) throw new Error(`音频绑定「${binding.label || binding.id}」的归档字节已变化`);
        }
        const isAudioReference = (binding: Record<string, any>) =>
            String(binding.storageKey || "").startsWith("audio:")
            || String(binding.mediaType || "").toLowerCase() === "audio"
            || String(binding.mimeType || "").toLowerCase().startsWith("audio/")
            || String(binding.role || "").toLowerCase().includes("audio");
        // Clip audio references are verified against the authored audio_bindings above.
        // Older compiled H3 artifact snapshots can retain the previous audio media key;
        // treating those as image bindings makes a valid audio node fail image-node checks.
        const currentArtifactReferences = director.artifacts.filter(artifact => artifact.status === "ready" && currentCompilationArtifact(director, artifact));
        const bindings: Array<Record<string, any>> = [...Object.entries(director.assets).map(([assetId, asset]) => ({ ...asset, assetId })),
            ...currentArtifactReferences.flatMap(artifact => artifact.references.filter(binding => !isAudioReference(binding)).map(binding => ({ ...binding, targetId: artifact.targetId })))];
        const currentArtifactBindings = currentArtifactReferences.flatMap(artifact => artifact.references.filter(binding => !isAudioReference(binding)).map(binding => ({ ...binding, targetId: artifact.targetId })));
        // 画布风格锚点可以位于剧目共享资产画布，只有它能跨画布解析；其余引用仍须落在本集制作画布上。
        const styleAnchorNodeId = String(director.source.style_anchor_node_id || "");
        const sharedCanvasId = productionCanvasContext(this.db, canvasId!).sharedAssetCanvasId;
        const sharedNodes = styleAnchorNodeId && sharedCanvasId && sharedCanvasId !== canvasId
            ? this.db.getCanvasProject(sharedCanvasId)?.nodes as Array<Record<string, any>> | undefined : undefined;
        const nodesById = new Map<string, Record<string, any>>([
            ...(sharedNodes || []).filter(item => String(item.id || "") === styleAnchorNodeId).map(item => [String(item.id), item] as const),
            ...nodes.map(item => [String(item.id || ""), item] as const),
        ]);
        const mediaDigests = new Map<string, string>();
        for (const binding of bindings) {
            if (!binding.storageKey) continue;
            const node = nodesById.get(String(binding.nodeId || ""));
            const storyboardTargetIds = binding.targetId ? [String(binding.targetId)] : clipRows(director.source.segments)
                .filter(segment => clipRows(segment.shot_ids).some(shotId => clipRows(director.source.shots)
                    .some(shot => String(shot.id || "") === String(shotId)
                        && clipRows(shot.keyframes).some(frame => String(frame.assetId || frame.id || "") === String(binding.assetId || "")))))
                .map(segment => String(segment.id || ""));
            const archivedStoryboardBinding = !binding.nodeId && Boolean(binding.assetId)
                && storyboardTargetIds.some(targetId => isArchivedStoryboardKeyframeBinding({ director, nodes, targetId,
                    assetId: String(binding.assetId), bindingId: binding.bindingId, storageKey: String(binding.storageKey), sha256: String(binding.sha256 || "") }));
            const meta = node?.metadata as Record<string, unknown> | undefined;
            const keys = node ? [...resolveCanvasCharacterImageReferences(node).map(r => r.storageKey), (node as any).storageKey, meta?.storageKey, meta?.resultStorageKey] : [];
            if ((!node || !keys.includes(binding.storageKey)) && !archivedStoryboardBinding) {
                const currentReference = currentArtifactBindings.some(reference => String(reference.nodeId || "") === String(binding.nodeId || "")
                    && reference.storageKey === binding.storageKey);
                // `director.assets` may retain a previous local projection after a Subject picture
                // binding has moved to its shared source. Keep validating its archived bytes below,
                // but only require the old node to remain active when a current compiled artifact
                // still consumes that exact node/media pair.
                if (!options.allowUnreferencedAssetNodes || currentReference) throw new Error(`编译引用「${binding.label || binding.nodeId}」的图片已不在制作画布的对应节点上（节点 ${binding.nodeId} 缺失或已被替换），请在画布中恢复或重新生成该图片后重新编译`);
            }
            const media = this.db.getMediaFile(binding.storageKey);
            if (!media || !fs.existsSync(media.filePath)) throw new Error(`编译引用「${binding.label || binding.nodeId}」的图片文件已从本机归档中丢失（${binding.storageKey}），无法编译`);
            const digest = mediaDigests.get(binding.storageKey) || promptHashBytes(media.filePath);
            mediaDigests.set(binding.storageKey, digest);
            if (digest !== binding.sha256) throw new Error(`编译引用「${binding.label || binding.nodeId}」的图片内容已发生变化（与源稿记录的指纹不一致），请重新编译前先在画布中重新采用该图片`);
        }
    }

    canvasStyleAnchorInput(id: string, director: DirectorProduction) {
        const nodeId = String(director.source.style_anchor_node_id || "");
        if (!nodeId) return undefined;
        const episodeCanvasId = this.episodeInfo(id).canvasId;
        let nodes = episodeCanvasId ? this.db.getCanvasProject(episodeCanvasId)?.nodes as Array<Record<string, any>> | undefined : undefined;
        let node = nodes?.find(item => String(item.id || "") === nodeId);
        if (!node) {
            // 风格母版常驻剧目共享资产画布；分集画布找不到时回退到共享画布解析。
            const sharedCanvasId = episodeCanvasId ? productionCanvasContext(this.db, episodeCanvasId).sharedAssetCanvasId : undefined;
            node = (sharedCanvasId && sharedCanvasId !== episodeCanvasId
                ? this.db.getCanvasProject(sharedCanvasId)?.nodes as Array<Record<string, any>> | undefined : undefined)
                ?.find(item => String(item.id || "") === nodeId);
        }
        if (!node) throw new Error(`风格锚点画布节点不存在：${nodeId}`);
        const reference = resolveCanvasImageReferenceNode(node).find(item => item.storageKey);
        if (!reference?.storageKey) throw new Error(`风格锚点画布节点「${String(node.title || nodeId)}」没有可用的归档图片`);
        const media = this.db.getMediaFile(reference.storageKey);
        if (!media || !fs.existsSync(media.filePath)) throw new Error(`风格锚点图片文件不可用：${reference.storageKey}`);
        return { nodeId, storageKey: reference.storageKey, sha256: promptHashBytes(media.filePath), filePath: media.filePath };
    }

    compilationReferenceFiles(id: string, director: DirectorProduction) {
        this.verifyCompilationBindings(id, director, { allowUnreferencedAssetNodes: true });
        const files: Record<string, string> = {};
        for (const [assetId, asset] of Object.entries(director.assets)) {
            const file = this.db.getMediaFile(asset.storageKey || "")?.filePath;
            if (file) files[`${assetId}\0asset`] = file;
        }
        for (const artifact of director.artifacts) for (const ref of artifact.references) {
            const file = this.db.getMediaFile(ref.storageKey)?.filePath;
            if (file) files[`${artifact.targetId}\0${ref.label}`] = file;
        }
        for (const segment of clipRows(director.source.segments)) for (const binding of clipRows(segment.audio_bindings)) {
            const file = this.db.getMediaFile(String(binding.storageKey || ""))?.filePath;
            if (file) files[`${String(segment.id || "")}\0${String(binding.label || "")}`] = file;
        }
        const styleAnchor = this.canvasStyleAnchorInput(id, director);
        if (styleAnchor) for (const card of Array.isArray(director.source.asset_cards) ? director.source.asset_cards.map(record) : []) {
            for (const ref of Array.isArray(card.references) ? card.references.map(record) : []) {
                if (ref.canvas_style_anchor === true && ref.canvas_node_id === styleAnchor.nodeId && ref.canvas_storage_key === styleAnchor.storageKey && ref.sha256 === styleAnchor.sha256) {
                    files[`${String(card.id || "")}\0${String(ref.label || `<Picture ${ref.image}>`)}`] = styleAnchor.filePath;
                }
            }
        }
        return files;
    }

    compilationReferenceFile(id: string, director: DirectorProduction, targetId: string, label: string) {
        this.verifyCompilationBindings(id, director, { allowUnreferencedAssetNodes: true });
        if (label === "asset") return this.db.getMediaFile(director.assets[targetId]?.storageKey || "")?.filePath;
        const ref = director.artifacts.find(a => a.targetId === targetId)?.references.find(r => r.label === label);
        return ref ? this.db.getMediaFile(ref.storageKey)?.filePath : undefined;
    }

    /**
     * 共享资产与参考的一致性巡检。保存期校验只能挡住新写入，已经落库的脏数据要靠这里一键体检。
     * 三条不变量：
     *  1. 共享资产在本集画布只有引用节点一个载体（`SHARED_ASSET_COPIED_LOCALLY`）；
     *  2. 同一 Subject 不允许两条绑定解析到同一张图且用途重叠（`SUBJECT_PICTURE_DUPLICATED`）；
     *  3. 同一段 Clip 里同一张图不占两个 Picture 槽位（`DUPLICATE_REFERENCE_MEDIA`）。
     * 只读：不改任何数据，仅报告。
     */
    bindingIntegrityIssues(draft: DirectorProduction | undefined, nodes: Array<Record<string, any>>) {
        const issues: Array<{ code: string; severity: "error" | "warning"; message: string; subjectId?: string; bindingIds?: string[]; segmentId?: string; nodeId?: string; assetId?: string }> = [];
        if (!draft) return issues;
        const imageKeysOf = (node: Record<string, any>) => new Set(resolveCanvasImageReferenceNode(node).map(item => String(item.storageKey || "")).filter(Boolean));
        // 1) 共享资产被复制成本地节点：带 sharedAssetReference 的节点才是合法载体。
        const carriers = nodes.filter(node => Object.keys(record(record(node.metadata).sharedAssetReference)).length)
            .map(node => ({ nodeId: String(node.id || ""), assetId: String(record(record(node.metadata).sharedAssetReference).assetId || ""), keys: imageKeysOf(node) }))
            .filter(carrier => carrier.keys.size);
        for (const node of nodes) {
            const metadata = record(node.metadata);
            if (metadata.sharedAssetReference || metadata.sharedAssetOrigin) continue;
            // 共享资产可能就是从本集画布生成出去的：那个 config 节点/产物节点持有同一张图是正常的。
            // 只把「非生成方的普通节点」认定为重复副本，避免把资产源头误报成脏数据。
            const generationNode = String(node.type || "") === "config" || Boolean(metadata.productionAssetId);
            if (generationNode) continue;
            for (const key of imageKeysOf(node)) for (const carrier of carriers) {
                if (!carrier.keys.has(key)) continue;
                issues.push({ code: "SHARED_ASSET_COPIED_LOCALLY", severity: "error", nodeId: String(node.id || ""), assetId: carrier.assetId,
                    message: `节点 ${String(node.id || "")}（${String(node.title || "")}）与共享资产 ${carrier.assetId || carrier.nodeId} 携带同一张图 ${key}；共享资产在画布上只应有一个引用节点载体，多余副本应删除` });
            }
        }
        // 2) 同一 Subject 两条绑定解析到同一张图且用途重叠。
        const subjects = (Array.isArray(draft.source.subject_registry) ? draft.source.subject_registry : []).map(record);
        const nodesById = new Map(nodes.map(node => [String(node.id || ""), node]));
        for (const subject of subjects) {
            const subjectId = String(subject.id || "");
            const claims = new Map<string, Array<{ id: string; provides: Set<string> }>>();
            for (const binding of (Array.isArray(subject.pictureBindings) ? subject.pictureBindings : []).map(record)) {
                if (String(record(binding.selection).mode || "") === "selected_result") continue;
                const bindingId = String(binding.id || "");
                const keys = new Set<string>();
                const direct = String(binding.storageKey || "");
                if (direct) keys.add(direct);
                const assetId = String(binding.assetId || "");
                const assetKey = String(draft.assets?.[assetId]?.storageKey || "");
                if (assetKey) keys.add(assetKey);
                const sourceNodeId = String(record(binding.sourceNode).nodeId || "");
                const sourceNode = sourceNodeId ? nodesById.get(sourceNodeId) : undefined;
                if (sourceNode) for (const key of imageKeysOf(sourceNode)) keys.add(key);
                if (!keys.size) continue;
                const provides = new Set((Array.isArray(binding.provides) ? binding.provides : []).map(String));
                for (const key of keys) {
                    const prior = claims.get(key) || [];
                    const clash = prior.find(claim => claim.id !== bindingId && (claim.provides.size === 0 || provides.size === 0 || [...claim.provides].some(value => provides.has(value))));
                    if (clash) issues.push({ code: "SUBJECT_PICTURE_DUPLICATED", severity: "error", subjectId, bindingIds: [clash.id, bindingId],
                        message: `Subject ${subjectId} 的绑定 ${clash.id} 与 ${bindingId} 指向同一张图 ${key} 且用途重叠；共享资产只保留指向引用节点的一条绑定` });
                    claims.set(key, [...prior, { id: bindingId, provides }]);
                }
            }
        }
        // 3) 同一段 Clip 里同一张图占了两个 Picture 槽位。
        for (const node of nodes) {
            const segments = Array.isArray(record(node.metadata).segments) ? record(node.metadata).segments as Array<Record<string, any>> : [];
            for (const segment of segments) {
                const segmentId = String(segment.id || "");
                const claimed = new Map<string, { bindingIds: string[]; subjectIds: Set<string> }>();
                for (const binding of (Array.isArray(segment.referenceBindings) ? segment.referenceBindings : []).map(record)) {
                    if (binding.enabled === false || String(binding.mediaType || "image") !== "image") continue;
                    const key = String(binding.storageKey || "");
                    if (!key) continue;
                    const entry = claimed.get(key) || { bindingIds: [], subjectIds: new Set<string>() };
                    entry.bindingIds.push(String(binding.id || ""));
                    if (String(binding.subjectId || "")) entry.subjectIds.add(String(binding.subjectId));
                    claimed.set(key, entry);
                }
                for (const [key, entry] of claimed) {
                    if (entry.bindingIds.length < 2) continue;
                    const sameSubject = entry.subjectIds.size <= 1;
                    issues.push({ code: "DUPLICATE_REFERENCE_MEDIA", severity: sameSubject ? "error" : "warning", segmentId,
                        message: `片段 ${segmentId} 的 ${entry.bindingIds.join(" / ")} 引用同一张图 ${key}${sameSubject ? "" : "（不同主体共用，确认是否为有意的氛围图）"}；同一张图不应占两个 Picture 槽位` });
                }
            }
        }
        return issues;
    }

    diagnoseBindings(id: string) {
        const current = this.get(id), draft = current.draft.director, published = current.published?.director;
        const canvasId = this.episodeInfo(id).canvasId;
        const rawNodes = canvasId ? this.db.getCanvasProject(canvasId)?.nodes : undefined;
        const nodes = (Array.isArray(rawNodes) ? rawNodes : []) as Array<Record<string, any>>;
        const plans = Array.isArray(draft?.source.asset_plan) ? draft.source.asset_plan as Array<Record<string, any>> : [];
        const assetIds = [...new Set([...plans.map(p => String(p.id || p.asset_id)), ...Object.keys(draft?.assets || {}), ...Object.keys(published?.assets || {})])];
        const integrity = this.bindingIntegrityIssues(draft, nodes);
        return { revision: current.revision, publishedVersion: current.publishedVersion, canvasId, sourceHash: draft?.sourceHash, currentWork: draft?.workflow.currentWork,
            integrity: { issues: integrity, errorCount: integrity.filter(item => item.severity === "error").length, warningCount: integrity.filter(item => item.severity === "warning").length },
            assets: assetIds.map(assetId => {
                const plan = plans.find(p => (p.id || p.asset_id) === assetId), active = draft?.assets[assetId], old = published?.assets[assetId];
                const node = nodes.find(n => n.id === active?.nodeId);
                const activeMedia = node ? resolveCanvasImageReferenceNode(node).map(r => r.storageKey) : [];
                const media = active?.storageKey ? this.db.getMediaFile(active.storageKey) : undefined;
                const actualHash = media && fs.existsSync(media.filePath) ? promptHashBytes(media.filePath) : null;
                const issues: string[] = [];
                if (active?.nodeId && !node) issues.push("MISSING_NODE");
                if (plan?.version && active && plan.version !== active.version) issues.push("SOURCE_BINDING_VERSION_MISMATCH");
                if (active?.storageKey && !activeMedia.includes(active.storageKey)) issues.push("ACTIVE_MEDIA_MISMATCH");
                if (active?.sha256 && active.sha256 !== actualHash) issues.push("MEDIA_HASH_MISMATCH");
                if (old && active && (old.nodeId !== active.nodeId || old.storageKey !== active.storageKey || old.version !== active.version)) issues.push("PUBLISHED_BINDING_DIFFERS");
                return { assetId, sourceVersion: plan?.version, sourceStatus: plan?.status, draftBinding: active, publishedBinding: old, nodeTitle: node?.title, activeStorageKeys: activeMedia, actualSha256: actualHash, issues,
                    consumers: draft?.artifacts.filter(a => a.references.some(r => r.nodeId === active?.nodeId || r.nodeId === old?.nodeId)).map(a => ({ targetId: a.targetId, references: a.references.filter(r => r.nodeId === active?.nodeId || r.nodeId === old?.nodeId) })) || [] };
            }) };
    }

    validateExecution(episodeId: string, version: number, targetIds?: string[]): void {
        const current = this.get(episodeId);
        let record = current;
        if (current.publishedVersion !== version) {
            const frozen = this.version(episodeId, version).snapshot;
            if (!frozen.settings.parallelScenes || !frozen.director || !current.published?.director || !targetIds?.length) throw Object.assign(new Error("Acheng 发布版本已变化"), { code: "VERSION_CHANGED" });
            const scope = { targetIds };
            if (compilationScopeInput(frozen.director, scope).inputHash !== compilationScopeInput(current.published.director, scope).inputHash) throw Object.assign(new Error("当前目标的源稿或引用版本已变化"), { code: "SHARED_ASSET_UPDATE" });
            record = { ...current, published: frozen, publishedVersion: version };
        }
        if (!record.published?.director) throw new Error("缺少正式发布导演稿");
        this.assertCurrentDirectorFormat(record.published.director);
        this.checkEngine(record.published.director.engine);
        const canvasId = this.episodeInfo(episodeId).canvasId;
        if (!canvasId) throw new Error("制作稿未绑定画布");
        const selected = record.published.director.artifacts.filter(item => !targetIds || targetIds.includes(item.targetId));
        validateSharedAssetPlanSources(this.db, canvasId, record.published.director);
        validateDirectorMedia(this.db, canvasId, record.published.director, targetIds);
        const project = this.db.getCanvasProject(canvasId)!;
        for (const artifact of selected) if (artifact.kind === "image" && artifact.status === "ready") {
            const nodeId = record.published.director.assets[artifact.targetId]?.nodeId;
            if (!nodeId) throw new Error(`图像 ${artifact.targetId} 尚未准备正式画布节点`);
            verifyImageInput(project, record.published.director, artifact, nodeId);
        }
    }

    sceneReviewMedia(episodeId: string, targetIds: string[]) {
        const current = this.get(episodeId), director = current.draft.director;
        if (!director) throw new Error("缺少导演源稿");
        return targetIds.map(targetId => {
            const asset = director.assets[targetId];
            if (!asset?.nodeId || !asset.storageKey) throw new Error(`素材 ${targetId} 尚未绑定媒体`);
            const media = this.db.getMediaFile(asset.storageKey);
            if (!media || !fs.existsSync(media.filePath) || !JSON.stringify(this.canvasNode(episodeId, asset.nodeId)).includes(asset.storageKey)) throw new Error(`素材 ${targetId} 的实际归档或节点绑定不一致`);
            const sha256 = promptHashBytes(media.filePath);
            if (sha256 !== asset.sha256) throw new Error(`素材 ${targetId} 的媒体版本已变化`);
            return { targetId, nodeId: asset.nodeId, storageKey: asset.storageKey, sha256, filePath: media.filePath, mimeType: media.mimeType };
        });
    }

    sceneWorkOwners(): string[] {
        return (this.prepare("SELECT episode_id AS owner_id FROM episode_productions WHERE json_extract(draft_json, '$.director.workflow.sceneWorks') IS NOT NULL OR json_extract(draft_json, '$.director.workflow.sharedReviewWorks') IS NOT NULL OR json_extract(draft_json, '$.director.workflow.sharedReviewContinuation') IS NOT NULL").all() as Array<{ owner_id: string }>).map(row => row.owner_id);
    }

    bindDirectorAsset(episodeId: string, version: number, assetId: string, storageKey: string): void {
        const linked = this.linked(episodeId); if (linked) return linked.service.bindDirectorAsset(linked.id, version, assetId, storageKey);
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const current = this.get(episodeId);
            assertSingleSourceStorage(current);
            if (current.publishedVersion !== version) {
                const baseline = this.version(episodeId, version).snapshot;
                const snapshot = structuredClone(baseline);
                const asset = snapshot.director?.assets[assetId];
                const media = this.db.getMediaFile(storageKey);
                if (!asset?.nodeId || !media || !fs.existsSync(media.filePath) || !JSON.stringify(this.canvasNode(episodeId, asset.nodeId)).includes(storageKey)) throw new Error("历史任务媒体与原节点绑定不一致");
                snapshot.director!.assets[assetId] = { ...asset, storageKey, sha256: promptHashBytes(media.filePath), status: "generated", inputOutdated: false };
                this.prepare("UPDATE episode_production_versions SET snapshot_json=? WHERE episode_id=? AND version=?").run(JSON.stringify(withoutDirectorProjection(snapshot)), episodeId, version);
                this.projectEquivalentHistoricalResult(episodeId, current, baseline, snapshot, version, { assetId, nodeId: asset.nodeId!, storageKey });
                this.db.db.exec("COMMIT");
                this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { publishedVersion: current.publishedVersion, historyVersion: version } });
                return;
            }
            const existing = current.published?.director?.assets[assetId];
            if (!current.published?.director || current.publishedVersion !== version) throw new Error("资产不属于当前发布版本");
            const media = this.db.getMediaFile(storageKey);
            if (!media || !fs.existsSync(media.filePath)) throw new Error("资产媒体未归档");
            const canvasId = this.episode(episodeId).canvasId;
            const project = canvasId ? this.db.getCanvasProject(canvasId) : null;
            const nodes = (project?.nodes as Array<Record<string, any>> | undefined) || [];
            const nodeId = existing?.nodeId || String(nodes.find(item => record(item.metadata).productionAssetId === assetId)?.id || "");
            if (!nodeId) throw new Error(`资产 ${assetId} 没有画布输出节点`);
            const node = this.canvasNode(episodeId, nodeId);
            if (!JSON.stringify(node).includes(storageKey)) throw new Error("资产本轮结果未回写目标节点");
            const planEntry = (Array.isArray(current.published!.director!.source.asset_plan) ? current.published!.director!.source.asset_plan : []).map(record).find(item => String(item.asset_id || item.id || "") === assetId);
            const updated = { ...(existing || { status: "planned" as const }), nodeId, version: String(existing?.version || planEntry?.version || `v${version}`), storageKey, sha256: crypto.createHash("sha256").update(fs.readFileSync(media.filePath)).digest("hex"), status: "generated" as const, inputOutdated: false };
            current.published!.director!.assets[assetId] = updated;
            if (current.draft.director?.sourceHash === current.published!.director!.sourceHash) current.draft.director.assets[assetId] = updated;
            if (this.isSharedAssetCanvas(episodeId) && String(planEntry?.canvas_scope || "shared") === "shared")
                registerSharedAssetVersion(this.db, episodeId, Math.max(1, version), assetId, current.published!.director!);
            const updatedAt = new Date().toISOString();
            this.prepare("UPDATE episode_productions SET revision=?, draft_json=?, published_json=?, updated_at=? WHERE episode_id=?").run(current.revision + 1, JSON.stringify(withoutDirectorProjection(current.draft)), JSON.stringify(current.published ? withoutDirectorProjection(current.published) : null), updatedAt, episodeId);
            this.prepare("UPDATE episode_production_versions SET snapshot_json=? WHERE episode_id=? AND version=?").run(JSON.stringify(withoutDirectorProjection(current.published!)), episodeId, version);
            this.db.db.exec("COMMIT");
            this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { revision: current.revision + 1, publishedVersion: version } });
        } catch (error) { this.db.db.exec("ROLLBACK"); throw error; }
    }

    /** Opt-in parallel runs may project an unchanged target; origin version and task history remain intact. */
    private projectEquivalentHistoricalResult(id: string, current: ProductionRecord, baseline: EpisodeProductionData, result: EpisodeProductionData, version: number,
        target: { assetId?: string; shotId?: string; groupId?: string; nodeId: string; segmentId?: string; storageKey?: string }) {
        if (!baseline.settings.parallelScenes || !current.published?.settings.parallelScenes || !baseline.director || !current.published.director || !current.draft.director) return;
        const assetId = target.assetId || (target.shotId ? baseline.director.shotInputs[target.shotId]?.keyframeAssetId : undefined);
        const targetId = target.groupId || assetId;
        if (!targetId) return;
        const scope = { targetIds: [targetId] };
        const originHash = compilationScopeInput(baseline.director, scope).inputHash;
        if (compilationScopeInput(current.published.director, scope).inputHash !== originHash || compilationScopeInput(current.draft.director, scope).inputHash !== originHash) return;
        const node = this.canvasNode(id, target.nodeId);
        const segment = target.groupId ? (record(node.metadata).segments as Record<string, any>[] || []).find(item => item.id === target.segmentId) : undefined;
        const activeKey = target.groupId ? String(segment?.resultStorageKey || "") : String(resolveCanvasImageReferenceNode(node)[0]?.storageKey || record(node.metadata).storageKey || "");
        if (target.storageKey && activeKey !== target.storageKey) return;
        const published = structuredClone(current.published), draft = structuredClone(current.draft);
        if (assetId && result.director?.assets[assetId]) {
            const asset = { ...result.director.assets[assetId], resultSourceVersion: version };
            published.director!.assets[assetId] = asset; draft.director!.assets[assetId] = structuredClone(asset);
        }
        if (target.shotId && result.keyframes[target.shotId]) {
            published.keyframes[target.shotId] = result.keyframes[target.shotId]; draft.keyframes[target.shotId] = structuredClone(result.keyframes[target.shotId]);
        }
        if (target.groupId) {
            const original = result.clipGroups.find(item => item.id === target.groupId);
            const fresh = published.clipGroups.find(item => item.id === target.groupId), freshDraft = draft.clipGroups.find(item => item.id === target.groupId);
            if (!original || !fresh || !freshDraft || fresh.nodeId !== original.nodeId || fresh.segmentId !== original.segmentId) return;
            Object.assign(fresh, { sourceVersion: version, inputOutdated: false }); Object.assign(freshDraft, { sourceVersion: version, inputOutdated: false });
        }
        const updatedAt = new Date().toISOString();
        this.prepare("UPDATE episode_productions SET revision=?, draft_json=?, published_json=?, updated_at=? WHERE episode_id=?").run(current.revision + 1, JSON.stringify(withoutDirectorProjection(draft)), JSON.stringify(withoutDirectorProjection(published)), updatedAt, id);
        this.prepare("UPDATE episode_production_versions SET snapshot_json=? WHERE episode_id=? AND version=?").run(JSON.stringify(withoutDirectorProjection(published)), id, current.publishedVersion);
    }

    getForRead(episodeId: string): ProductionRecord {
        return this.get(episodeId, false, false);
    }

    /**
     * 分集改名后同步制作稿里由章节标题派生的场次名与 H3 节点标题。
     * 只改与旧标题完全相同的章节占位，不碰「婚房洞房夜」等具体场景，也不重写镜头/段标题。
     */
    async renameEpisodeSceneTitle(episodeId: string, oldTitle: string, newTitle: string): Promise<void> {
        const old = String(oldTitle || "").trim(), next = String(newTitle || "").trim();
        if (!old || !next || old === next) return;
        const director = this.get(episodeId).draft.director;
        if (!director) return;
        const scenes = (Array.isArray(director.source.script_scenes) ? director.source.script_scenes : [])
            .filter((scene: any) => String(scene?.scene_name || scene?.scene_id || "") === old);
        const environments = (Array.isArray(director.source.scene_registry) ? director.source.scene_registry : [])
            .filter((scene: any) => String(scene?.id || "") === old && String(scene?.name || "") === old);
        const ops = [
            ...scenes.map((scene: any) => ({ type: "patch_director_source", entity: "scene", id: String(scene.id), patch: { scene_name: next } })),
            ...environments.map(() => ({ type: "patch_director_source", entity: "environment", id: old, patch: { name: next } })),
        ];
        if (!ops.length) return;
        const current = this.get(episodeId);
        await this.edit(episodeId, { operationId: `rename-episode-${crypto.randomUUID()}`, expectedRevision: current.revision, ops });
        const canvasId = this.db.getDramaEpisode(episodeId)?.canvasId;
        const project = canvasId ? this.db.getCanvasProject(canvasId) : null;
        if (!project) return;
        const nodeOps = ((project.nodes || []) as Array<Record<string, any>>)
            .filter((node) => String(node.type || "").startsWith("minimax-h3")
                && (String(node.title || "") === `${old} · H3` || String(node.title || "") === `${old} · H3 Clips`))
            .map((node: any) => ({ type: "update_node", id: String(node.id), patch: { title: String(node.title).replace(old, next) } }));
        if (nodeOps.length) await this.db.applyCanvasProjectOperations(canvasId!, Number(project.revision || 0), nodeOps as any, {
            operationId: `rename-episode-canvas-${crypto.randomUUID()}`,
            source: { kind: "system", label: "分集改名同步" },
        } as any);
    }

    get(episodeId: string, maintenanceLegacyRead = false, projectRuntimeView = true): ProductionRecord {
        const linked = this.linked(episodeId); if (linked) return linked.service.get(linked.id, maintenanceLegacyRead, projectRuntimeView);
        this.episode(episodeId);
        const row = this.prepare("SELECT * FROM episode_productions WHERE episode_id = ?").get(episodeId) as Row | undefined;
        if (row) {
            const production = this.fromRow(episodeId, row, projectRuntimeView);
            if (!maintenanceLegacyRead && production.draft.director && !isSubjectPromptAssembly(production.draft.director.source)) {
                throw new ProductionValidationError([{ code: "UNSUPPORTED_PRODUCTION_FORMAT", path: "draft.director.source", message: "旧版 Acheng 制作稿只能通过生产源稿维护命令检查并显式迁移。", severity: "error" }]);
            }
            return production;
        }
        const draft = emptyEpisodeProduction();
        const dramaId = this.projectScope ? undefined : this.db.getDramaEpisode(episodeId)?.dramaId;
        const drama = this.db.listCanvasFolders().find(folder => this.projectScope ? folder.sharedAssetCanvasId === episodeId : folder.id === dramaId);
        const plan = drama?.productionPlan;
        if (plan?.confirmedAt && plan.confirmedOutline === drama?.outline) Object.assign(draft.settings, {
            backgroundMusicEnabled: plan.backgroundMusicEnabled === true,
            ...(plan.parallelScenes !== undefined ? { parallelScenes: plan.parallelScenes } : {}),
            ...(plan.reviewPolicy ? { reviewPolicy: structuredClone(plan.reviewPolicy) } : {}),
            imageModel: plan.imageModel, imageModelsByKind: structuredClone(plan.imageModelsByKind), h3Model: plan.h3Model,
            ...(plan.storyboardImageMode ? { storyboardImageMode: plan.storyboardImageMode } : {}),
            ...(plan.videoAspectRatio !== undefined ? { videoAspectRatio: plan.videoAspectRatio, videoAspectRatioConfirmed: true } : {}),
        });
        return { episodeId, revision: 0, draft, published: null, publishedVersion: 0, updatedAt: "", archivedAt: null };
    }

    assertSingleSourceStorageReady(record: ProductionRecord) { assertSingleSourceStorage(record); }

    resolveDirectorSegmentRuntime(id: string, targetId: string): { targetId: string; status: "resolved" | "missing" | "ambiguous"; matches: Array<{ nodeId: string; segmentId: string }> } {
        const linked = this.linked(id); if (linked) return linked.service.resolveDirectorSegmentRuntime(linked.id, targetId);
        const owner = { kind: this.ownerKind, id };
        const canvasId = this.ownerKind === "canvas" ? id : this.episodeInfo(id).canvasId;
        const project = canvasId ? this.db.getCanvasProject(canvasId) : undefined;
        const matches: Array<{ nodeId: string; segmentId: string }> = [];
        for (const node of (project?.nodes as Array<Record<string, any>> | undefined) || []) {
            const metadata = record(node.metadata);
            if (String(metadata.productionOwnerKind || "") !== owner.kind || String(metadata.productionOwnerId || "") !== owner.id) continue;
            for (const segment of clipRows(metadata.segments)) if (String(record(segment.productionClipProjection).targetId || "") === targetId) {
                matches.push({ nodeId: String(node.id || ""), segmentId: String(segment.id || "") });
            }
        }
        return { targetId, status: matches.length === 1 ? "resolved" as const : matches.length ? "ambiguous" as const : "missing" as const, matches };
    }

    /** Read-only maintenance report for v2 rows written before source-only storage. */
    inspectSingleSourceStorage(episodeId: string) {
        const current = this.get(episodeId);
        if (!current.draft.director || !isSubjectPromptAssembly(current.draft.director.source)) return { episodeId, revision: current.revision, status: "not_applicable", blockers: [] as string[] };
        if (current.storageFormat !== "v2-projection-migration-required") return { episodeId, revision: current.revision, status: "already_single_source", blockers: [] as string[] };
        const blockers: string[] = [];
        const compareSnapshot = (label: string, value: EpisodeProductionData | null) => {
            if (!value?.director || !isSubjectPromptAssembly(value.director.source)) { blockers.push(`${label}: source format is missing or not v2`); return; }
            const projected = structuredClone(value);
            projectDirector(projected, false);
            const comparable = (data: EpisodeProductionData) => ({
                scenes: data.scenes.map(({ id, heading, location, timeOfDay, blocks }) => ({ id, heading, location, timeOfDay, blocks })),
                shots: (data.shots as any[]).map(({ id, sceneId, title, duration, visual, camera, openingState, endingState, sound, assetNodeIds, keyframePolicy }) => ({ id, sceneId, title, duration, visual, camera, openingState, endingState, sound, assetNodeIds, keyframePolicy })),
                clipGroups: data.clipGroups.map(({ id, shotIds }) => ({ id, shotIds })),
            });
            const storedView = comparable(value), projectedView = comparable(projected);
            // 迁移只做一件事：删掉镜像，保留 source。因此要判断的是「删掉镜像会不会丢信息」，
            // 而不是「镜像是否与今天的投影逐字节相同」。后者是脆弱命题：投影是 source 的纯函数，
            // 只要投影逻辑演进（例如新增派生字段 characters/startFrame/stateUnresolved），
            // 所有历史镜像都会显得「不一致」，迁移因此永久卡死——那不是数据损坏，
            // 而是闸门问错了问题。实测已遇到两例：键序差异（早期 dialogue block 写
            // {id,kind,text,speaker}，投影产 {id,kind,speaker,text}）、以及投影新增派生键。
            //
            // 正确判据（按 id 对齐逐条比对）：
            //   - 镜像有、投影无的键  → 真丢信息，阻塞
            //   - 两侧都有但值不同    → 真冲突，阻塞
            //   - 投影有、镜像无的键  → 投影新派生的字段，不丢信息，放行
            for (const field of ["scenes", "shots", "clipGroups"] as const) {
                const storedRows = storedView[field] as Array<Record<string, any>>;
                const projectedRows = projectedView[field] as Array<Record<string, any>>;
                const keyOf = (row: Record<string, any>) => String(row?.id ?? "");
                const projectedById = new Map(projectedRows.map(row => [keyOf(row), row]));
                if (storedRows.length !== projectedRows.length) { blockers.push(`${label}: stored ${field} mirror has ${storedRows.length} rows, projection has ${projectedRows.length}`); continue; }
                for (const storedRow of storedRows) {
                    const projectedRow = projectedById.get(keyOf(storedRow));
                    if (!projectedRow) { blockers.push(`${label}: stored ${field} mirror contains ${keyOf(storedRow)} which the projection does not produce`); continue; }
                    for (const [key, storedValue] of Object.entries(storedRow)) {
                        if (!Object.hasOwn(projectedRow, key)) { blockers.push(`${label}: stored ${field}.${keyOf(storedRow)}.${key} exists only in the mirror; dropping it would lose data`); continue; }
                        if (canonicalProduction(storedValue) !== canonicalProduction(projectedRow[key])) blockers.push(`${label}: stored ${field}.${keyOf(storedRow)}.${key} disagrees with the source projection`);
                    }
                }
            }
            for (const group of value.clipGroups) {
                const association = this.resolveDirectorSegmentRuntime(episodeId, group.id);
                if (association.status !== "resolved") { blockers.push(`${label}: Canvas association for Segment ${group.id} is ${association.status}`); continue; }
                const [{ nodeId, segmentId }] = association.matches;
                if (group.nodeId && nodeId !== group.nodeId || group.segmentId && segmentId !== group.segmentId) blockers.push(`${label}: Canvas association for Segment ${group.id} differs from stored mirror`);
                const canvasId = this.ownerKind === "canvas" ? episodeId : this.episodeInfo(episodeId).canvasId;
                const node = (this.db.getCanvasProject(canvasId || "")?.nodes as Array<Record<string, any>> | undefined)?.find(item => String(item.id || "") === nodeId);
                const clip = clipRows(record(node?.metadata).segments).find(item => String(item.id || "") === segmentId);
                const origin = record(clip?.archivedResultOrigin), hasResultIdentity = Boolean(origin.generationLogId || origin.taskId || origin.sourceHash);
                if (hasResultIdentity) {
                    if (!origin.generationLogId || !origin.taskId || !origin.sourceHash) blockers.push(`${label}: selected result identity for Segment ${group.id} is incomplete`);
                    else {
                        const task = this.db.getTask(String(origin.taskId)), log = this.db.getGenerationLog(String(origin.generationLogId));
                        if (!task || task.status !== "succeeded" || task.projectId !== canvasId || task.nodeId !== nodeId || task.segmentId !== segmentId
                            || !log || log.status !== "success" || log.nodeId !== nodeId || log.segmentId !== segmentId || log.runtimeTaskId !== task.id) blockers.push(`${label}: selected result for Segment ${group.id} does not match a successful task and generation log`);
                    }
                }
            }
        };
        compareSnapshot("draft", current.draft);
        if (current.published?.director && isSubjectPromptAssembly(current.published.director.source)) compareSnapshot("published", current.published);
        return { episodeId, revision: current.revision, status: blockers.length ? "blocked" : "ready", blockers };
    }

    /** Explicit maintenance transaction; ordinary edits deliberately refuse these rows. */
    applySingleSourceStorage(episodeId: string, expectedRevision: number, operationId: string): ProductionRecord {
        const linked = this.linked(episodeId); if (linked) return linked.service.applySingleSourceStorage(linked.id, expectedRevision, operationId);
        if (!operationId.trim()) throw new Error("operationId 不能为空");
        const requestHash = fingerprint({ type: "deduplicate_director_v2_projection", episodeId, expectedRevision });
        const tables = PRODUCTION_TABLES[this.ownerKind];
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const prior = this.prepare(`SELECT request_hash, receipt_json FROM ${tables.operations} WHERE operation_id=?`).get(operationId) as { request_hash: string; receipt_json: StoredReceipt } | undefined;
            if (prior) {
                if (prior.request_hash !== requestHash) throw new Error("IDEMPOTENCY_CONFLICT: operationId 已用于不同维护操作");
                this.db.db.exec("COMMIT");
                return decodeReceipt<ProductionRecord>(prior.receipt_json);
            }
            const current = this.get(episodeId);
            if (current.revision !== expectedRevision) throw new ProductionConflictError(current);
            const report = this.inspectSingleSourceStorage(episodeId);
            if (report.status !== "ready") throw new Error(`DIRECTOR_STORAGE_MIGRATION_BLOCKED: ${report.blockers.join("; ") || report.status}`);
            const draft = withoutDirectorProjection(current.draft) as EpisodeProductionData;
            const published = current.published ? withoutDirectorProjection(current.published) as EpisodeProductionData : null;
            const next: ProductionRecord = { ...current, revision: current.revision + 1, draft, published, updatedAt: new Date().toISOString(), storageFormat: "v2-single-source" };
            const fresh = this.prepare(`SELECT revision FROM ${tables.productions} WHERE ${tables.key}=?`).get(episodeId) as { revision: number } | undefined;
            if (!fresh || Number(fresh.revision) !== expectedRevision) throw new ProductionConflictError(this.get(episodeId));
            this.prepare(`UPDATE ${tables.productions} SET revision=?, draft_json=?, published_json=?, updated_at=? WHERE ${tables.key}=? AND revision=?`)
                .run(next.revision, JSON.stringify(draft), published ? JSON.stringify(published) : null, next.updatedAt, episodeId, expectedRevision);
            const versions = this.prepare(`SELECT version, snapshot_json FROM ${tables.versions} WHERE ${tables.key}=?`).all(episodeId) as Array<{ version: number; snapshot_json: string }>;
            for (const version of versions) {
                const snapshot = JSON.parse(version.snapshot_json) as EpisodeProductionData;
                if (snapshot.director && isSubjectPromptAssembly(snapshot.director.source)) this.prepare(`UPDATE ${tables.versions} SET snapshot_json=? WHERE ${tables.key}=? AND version=?`)
                    .run(JSON.stringify(withoutDirectorProjection(snapshot)), episodeId, version.version);
            }
            this.prepare(`INSERT INTO ${tables.operations} (operation_id, ${tables.key}, request_hash, receipt_json, created_at) VALUES (?, ?, ?, ?, ?)`)
                .run(operationId, episodeId, requestHash, encodeReceipt(publicProductionRecord(next)), next.updatedAt);
            this.db.db.exec("COMMIT");
            this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { revision: next.revision, publishedVersion: next.publishedVersion } });
            return next;
        } catch (error) { this.db.db.exec("ROLLBACK"); throw error; }
    }

    /** Exact live target status for diagnostics and generation/refresh gates. Saving a new source revision does not mutate active run snapshots. */
    targetOccupancy(id: string, targetIds: string[]): ProductionTargetOccupancy[] {
        const linked = this.linked(id); if (linked) return linked.service.targetOccupancy(linked.id, targetIds);
        const current = this.get(id);
        const segmentIds = new Set((current.draft.director?.source.segments as any[] || []).map(segment => String(segment.id)));
        const wanted = new Set(targetIds.map(target => target.includes(":") ? target : segmentIds.has(target) ? `segment:${target}` : target));
        const occupied: ProductionTargetOccupancy[] = [];
        for (const batch of this.listBatches(id).filter(batch => ["pending", "running", "paused", "awaiting_review"].includes(batch.status))) {
            for (const targetId of batch.targets.filter(target => wanted.has(target))) {
                const tasks = batch.submitted.filter(task => `${task.kind === "h3" ? "segment" : "frame"}:${task.id}` === targetId || batch.targets.length === 1).map(task => ({ taskId: task.taskId, status: this.db.getTask(task.taskId)?.status || "unknown" }));
                occupied.push({ targetId, status: batch.status, runId: batch.runId, taskIds: tasks.map(task => task.taskId), tasks,
                    nextAction: { action: batch.status === "awaiting_review" ? "review" : "read_run", message: batch.status === "awaiting_review" ? "读取旧结果并完成审核或按用户决定退回；暂停不会释放目标。" : "读取原运行及精确任务状态，等待在途任务结束；不要换 runId 重提。", tool: "production_get_batch", input: { kind: this.projectScope ? "canvas" : "episode", id: id, runId: batch.runId } } });
            }
        }
        const bindings = this.db.db.prepare(`SELECT b.task_id, b.target_kind, b.targets_json, t.status FROM production_task_bindings b JOIN tasks t ON t.id=b.task_id WHERE b.owner_kind=? AND b.owner_id=? AND b.status='submitted' AND t.status IN ('queued','running','awaiting_confirmation')`).all(this.ownerKind, id);
        for (const binding of bindings) for (const target of JSON.parse(String(binding.targets_json))) {
            const targetId = `${binding.target_kind === "keyframe" ? "frame" : binding.target_kind}:${target.targetId}`;
            const taskId = String(binding.task_id), status = String(binding.status);
            if (wanted.has(targetId) && !occupied.some(item => item.targetId === targetId && item.taskIds.includes(taskId))) occupied.push({ targetId, status, taskIds: [taskId], tasks: [{ taskId, status }], nextAction: { action: "wait", message: "读取精确任务，等待结束或处理原任务的确认请求；不重复提交。", tool: "h3_get_task", input: { taskId } } });
        }
        for (const run of this.pendingRuns().filter(run => run.episodeId === id)) {
            for (const targetId of (run.targets || run.plan.clipGroupIds.map(groupId => `segment:${groupId}`)).filter(target => wanted.has(target))) {
                if (occupied.some(item => item.targetId === targetId && item.runId === run.runId)) continue;
                const tasks = run.submitted.map(task => ({ taskId: task.taskId, status: this.db.getTask(task.taskId)?.status || "unknown" }));
                occupied.push({ targetId, status: run.status, runId: run.runId, taskIds: tasks.map(task => task.taskId), tasks, nextAction: { action: "read_run", message: "读取原版本运行并等待其结束，保留当前输入和媒体。", tool: "production_get_run", input: { kind: this.projectScope ? "canvas" : "episode", id: id, version: run.version } } });
            }
        }
        const canvasId = this.episodeInfo(id).canvasId;
        const nodes = canvasId ? this.db.getCanvasProject(canvasId)?.nodes as any[] || [] : [];
        for (const group of current.draft.clipGroups.filter(group => wanted.has(`segment:${group.id}`))) {
            const nodeClips = record(nodes.find(node => node.id === group.nodeId)?.metadata).segments;
            const clip = (Array.isArray(nodeClips) ? nodeClips : []).find((clip: any) => clip.id === group.segmentId);
            const taskId = String(clip?.runtimeTaskId || ""), task = taskId ? this.db.getTask(taskId) : null;
            const status = task?.status || (clip && ["queued", "running", "loading", "generating", "awaiting_confirmation"].includes(clip.status) ? "unknown" : "");
            if (!["queued", "running", "awaiting_confirmation", "unknown"].includes(status) || occupied.some(item => item.targetId === `segment:${group.id}`)) continue;
            occupied.push({ targetId: `segment:${group.id}`, status, taskIds: taskId ? [taskId] : [], tasks: taskId ? [{ taskId, status }] : [], nextAction: { action: "wait", message: "核对 Clip 与原任务运行态，确认结束后再修改；未知状态不能当作空闲。", tool: "h3_get_clip_runtime", input: { projectId: canvasId, nodeId: group.nodeId, segmentId: group.segmentId } } });
        }
        return occupied;
    }

    async preflight(episodeId: string, raw: unknown, compilationRuntimeId?: string): Promise<ProductionPreflight> {
        const linked = this.linked(episodeId); if (linked) return linked.service.preflight(linked.id, raw, compilationRuntimeId);
        const current = this.get(episodeId);
        const diagnostics = schemaDiagnostics(productionPreflightRequestSchema, raw);
        const result: ProductionPreflight = { valid: false, contractVersion: productionContractVersion, engine: current.draft.director?.engine || null, revision: current.revision, diagnostics, generationReady: false };
        if (diagnostics.length) { result.nextActions = [{ action: "correct_source", message: "按诊断路径修正请求字段后重新预检。" }]; return result; }
        const input = productionPreflightRequestSchema.parse(raw);
        if (input.action === "generate") {
            const prior = this.prepare("SELECT run_id, request_hash FROM episode_production_batches WHERE episode_id=? AND idempotency_key=?").get(episodeId, input.request.idempotencyKey) as { run_id: string; request_hash: string } | undefined;
            if (prior) {
                if (prior.request_hash === batchRequestHash(input.request)) return { ...result, valid: true, generationReady: false, replayed: true, nextActions: [] };
                result.diagnostics.push({ code: "IDEMPOTENCY_CONFLICT", path: "request.idempotencyKey", message: "idempotencyKey 已用于不同生产请求，请读取原运行并核对范围，不能原样重提。", severity: "error", nextAction: { action: "read_run", message: "读取原运行并核对幂等请求。", tool: "production_get_batch", input: { kind: this.projectScope ? "canvas" : "episode", id: episodeId, runId: prior.run_id } } });
                result.nextActions = result.diagnostics.flatMap(item => item.nextAction ? [item.nextAction] : []);
                return result;
            }
        }
        // 乐观锁放行：expectedRevision 不再作为预检拦截项（版本号仍返回在 result.revision）。
        if (input.action === "edit" && input.request.ops.some(operation => operation.type === "restore_archived_scene_results") && input.request.ops.length !== 1) diagnostics.push({ code: "ARCHIVED_RESULT_RESTORE_MIXED", path: "request.ops", message: "归档视频恢复必须单独提交，不能与其他制作编辑混批", severity: "error" });
        if (diagnostics.length) { result.nextActions = diagnostics.flatMap(item => item.nextAction ? [item.nextAction] : []); return result; }
        let candidate = current.draft;
        try {
            if (input.action === "edit") candidate = this.simulateEditedCandidate(episodeId, input.request).draft;
            else if (input.action === "publish") candidate = await this.publishedCandidate(current, input.request.stage, input.request.scope);
            else if (input.action === "compile") {
                if (!current.draft.director) throw new ProductionValidationError([{ code: "COMPILE_STAGE_NOT_READY", path: "director", message: "请先保存正式导演源稿，再准备编译。", severity: "error" }]);
                const director = directorProductionSchema.parse(structuredClone(current.draft.director));
                const referenceFiles = this.compilationReferenceFiles(episodeId, director);
                if (this.checkEngine === assertDirectorEngine) {
                    const checked = await preflightCompilationDirector(director, (targetId, label) => referenceFiles[`${targetId}\0${label}`], compilationRuntimeId);
                    if (checked.engine) director.engine = checked.engine;
                    diagnostics.push(...checked.diagnostics.filter(item => item.code !== "ONLINE_CONTEXT_UNVERIFIED"));
                } else if (!(Array.isArray(director.source.asset_cards) && director.source.asset_cards.length) && !(Array.isArray(director.source.segments) && director.source.segments.length)) {
                    diagnostics.push({ code: "COMPILE_STAGE_NOT_READY", path: "director.source.asset_cards", message: "当前只有剧情规划，尚无资产提示词卡或视频段落可编译。", severity: "error" });
                }
                if ((director.source.ledger as any)?.contract_version === 2) {
                    const continuity = this.continuityForDirector(episodeId, director);
                    const targetIds = [...new Set([
                        ...(Array.isArray(director.source.segments) ? director.source.segments.map((segment: any) => String(segment.id || "")) : []),
                        ...director.artifacts.filter(artifact => artifact.kind === "h3").map(artifact => artifact.targetId),
                    ].filter(Boolean))];
                    for (const targetId of targetIds) for (const blocker of continuityTargetBlockers(continuity, [targetId])) diagnostics.push({
                        code: blocker.code, path: `director.segments.${targetId}.continuity`, targetId, message: blocker.message, severity: "warning",
                        nextAction: { action: "correct_source", message: "在连续性工作区补齐覆盖证据或解决本片段问题，再重新检查。" },
                    });
                }
                candidate = { ...current.draft, director };
             } else {
                const checked = this.batchCandidate(episodeId, current, input.request);
                if (checked.director && this.checkEngine === assertDirectorEngine) await this.validateSource(checked.director, "generate");
                if (checked.executionSnapshot) {
                    const snapshot = checked.executionSnapshot;
                    return { ...result, valid: true, generationReady: true, engine: null, readyTargets: snapshot.targets.map(target => target.id), blockedTargets: snapshot.blockedTargets, warnings: snapshot.warnings, planHash: snapshot.planHash, canvasRevision: snapshot.canvasRevision };
                }
                candidate = current.published!;
            }
            result.engine = candidate.director?.engine || null;
            if (input.action !== "compile" && candidate.director && this.checkEngine === assertDirectorEngine) diagnostics.push(...(await validateAchengSource(candidate.director, input.action === "edit" ? "edit" : input.action === "publish" ? "publish" : "generate", undefined, input.action === "edit" ? this.sourceShotValidationScope(input.request.ops) : undefined)));
        } catch (error) {
            if (error instanceof ProductionValidationError) diagnostics.push(...error.diagnostics);
            else diagnostics.push({ code: "PRODUCTION_BLOCKED", path: "request", message: error instanceof Error ? error.message : String(error), severity: "error" });
        }
        result.valid = !diagnostics.some(item => diagnosticBlocksAction(item, input.action));
        result.generationReady = input.action === "generate" && result.valid && !diagnostics.some(item => item.severity === "unverified");
        result.compileReady = input.action === "compile" && result.valid;
        result.nextActions = diagnostics.filter(item => diagnosticBlocksAction(item, input.action)).map(item => item.nextAction || { action: item.code === "REVISION_CONFLICT" ? "refresh" : "correct_source", message: item.message,
            tool: "production_get", input: { kind: this.projectScope ? "canvas" : "episode", id: episodeId } });
        return result;
    }

    private sourceShotValidationScope(ops: readonly ProductionOperation[]) {
        if (!ops.length) return undefined;
        const shotIds = new Set<string>();
        const localShotFields = new Set([
            "title", "visual", "camera", "dialogues", "audio", "description", "shot_type",
            "performance", "combat", "state_description", "identity_context", "offscreen_character_ids",
            "prompt_contract_version", "subject_usages", "utterance_refs", "reference_requirements", "keyframes",
        ]);
        for (const operation of ops) {
            if (operation.type === "patch_director_source" && operation.entity === "shot" && operation.id
                && Object.keys(operation.patch).every(field => localShotFields.has(field))) {
                shotIds.add(operation.id);
                continue;
            }
            if (operation.type === "set_director_shot_keyframes" || operation.type === "set_director_shot_utterances") {
                shotIds.add(operation.shotId);
                continue;
            }
            // 新增/复制镜头不改变既有镜头的对白与边界归属：对白同 Clip、边界重建与
            // 4–15s 时长门都在 shot-edit 事务里权威拦截，只需校验新镜头与锚点邻镜
            // （编译端按对白/连续性自动扩邻），避免每次加 Clip 对整源全量校验（3.7MB 源实测 3.2s）。
            // split/merge/delete/move/repartition 会改变对白归属，保持全量校验。
            if (operation.type === "edit_director_shot" && (operation.action === "insert" || operation.action === "duplicate")) {
                for (const id of operation.action === "insert"
                    ? [operation.shot?.id, operation.shotId, operation.anchorShotId]
                    : [operation.shotId, operation.newShotId]) {
                    if (id !== undefined && id !== null) shotIds.add(String(id));
                }
                continue;
            }
            return undefined;
        }
        return shotIds.size ? { shotIds: [...shotIds] } : undefined;
    }

    private async sourceDiagnostics(director: NonNullable<EpisodeProductionData["director"]>, stage: "edit" | "publish" | "generate", scope?: { shotIds: string[] }) {
        // The existing injected engine checker is also used by temporary-data tests.
        // Production instances always verify the immutable runtime.
        const checkedEngine = this.checkEngine(director.engine);
        if (this.checkEngine !== assertDirectorEngine) return [] as ProductionDiagnostic[];
        const candidate = stage === "edit" && isSubjectPromptAssembly(director.source) ? { ...director, artifacts: [] } : director;
        return validateAchengSource(candidate, stage, checkedEngine as AchengRuntime, scope);
    }

    private async validateSource(director: NonNullable<EpisodeProductionData["director"]>, stage: "edit" | "publish" | "generate", scope?: { shotIds: string[] }): Promise<void> {
        const blocking = (await this.sourceDiagnostics(director, stage, scope)).filter(item => diagnosticBlocksAction(item, stage));
        if (blocking.length) throw new ProductionValidationError(blocking);
    }

    /** readiness 条件请求（If-None-Match）的输入戳：PRAGMA data_version 在每次事务提交后必递增，
     *  未提交任何写入 ⇒ 数据库状态逐字节不变 ⇒ readiness 结果必然相同，可安全返回 304 跳过 1.2s 全量计算。
     *  bootId 防止进程重启后 data_version 归零与旧客户端缓存戳撞号。 */
    readinessInputStamp(episodeId: string, source: "draft" | "published" = "draft", runId?: string): string | null {
        const linked = this.linked(episodeId);
        const targetId = linked ? linked.id : episodeId;
        const production = this.prepare("SELECT revision FROM episode_productions WHERE episode_id = ?").get(targetId) as { revision: number } | undefined;
        if (!production) return null;
        const dataVersion = (this.prepare("PRAGMA data_version").get() as { data_version: number } | undefined)?.data_version ?? 0;
        return crypto.createHash("sha256").update(`${targetId}|${source}|${runId ?? ""}|${production.revision}|${dataVersion}|${readinessStampBootId}`).digest("hex").slice(0, 20);
    }

    workflowReadiness(episodeId: string, source: "draft" | "published" = "draft", runId?: string): DirectorReadiness {
        // 一次请求只读一次制作稿：get() 会完整 JSON.parse + zod 校验，制作稿可达数 MB。
        const current = this.get(episodeId);
        // 生产批次也只读一次：每次 listBatches 都会解析所有 run 的执行快照。
        const batches = this.listBatches(episodeId);
        const baseline = this.formalWorkflowReadiness(episodeId, source, runId, current, batches);
        if (source === "published") return baseline;
        const data = current.draft;
        if (!data.director) return baseline;
        const stage = directorStageReadiness(data.director);
        const keyframeIds = new Set(Object.values(data.director.shotInputs).map(input => input.keyframeAssetId).filter(Boolean));
        // Quick-storyboard keyframes are archived clip inputs without an image-node owner;
        // once the formal gate validates the archived media they need no canvas generation target.
        const archivedKeyframeTargetIds = new Set(baseline.targets.filter(target => target.kind === "keyframe" && target.status === "complete").map(target => target.id));
        const rawIds = [...Object.keys(data.director.assets).filter(id => !keyframeIds.has(id)).map(id => `asset:${id}`), ...Object.keys(data.director.shotInputs).filter(id => data.director!.shotInputs[id].keyframeAssetId && !archivedKeyframeTargetIds.has(`frame:${id}`)).map(id => `frame:${id}`), ...data.clipGroups.map(group => `segment:${group.id}`)];
        // 与 canvas-inputs.ts 的别名归并同规则：共用同一图片节点的目标只保留首个（canonical），
        // 其余（共享镜像、服装选择变体）由 capture 静默归并"仅提交一次"，不是独立生产目标；
        // 留在 ids 里只会产出"无阻塞原因的 blocked"，污染 readiness 视图。
        const claimedNodes = new Set<string>();
        const ids = rawIds.filter(id => {
            if (id.startsWith("segment:")) return true;
            const assetId = id.startsWith("asset:") ? id.slice("asset:".length) : data.director!.shotInputs[id.slice("frame:".length)]?.keyframeAssetId;
            const nodeId = assetId ? data.director!.assets[assetId]?.nodeId : undefined;
            if (!nodeId) return true;
            if (claimedNodes.has(nodeId)) return false;
            claimedNodes.add(nodeId);
            return true;
        });
        try {
            const checked = this.readCanvasExecution(episodeId, ids, current);
            const ready = new Set(checked.targets.map(target => target.id));
            const dependencyBlocked = new Map(checked.targets.filter(target => target.dependencies.length && data.director!.workflow.mediaProductionMode !== "automatic").map(target => [target.id, target.dependencies.map(dependency => dependency.targetId)]));
            const targets = [...baseline.targets.filter(target => archivedKeyframeTargetIds.has(target.id)), ...ids.map(id => {
                const previous = baseline.targets.find(target => target.id === id);
                const mediaBlockers = productionMediaDependencyBlockers(previous);
                // Canvas execution snapshots do not know the authored H3 mode's media
                // contract. Keep the formal Ref2VA image requirement visible when the
                // workbench overlays its current-canvas readiness snapshot.
                const referenceModeBlockers = previous?.blockers.filter(message => message.startsWith("Ref2VA")) || [];
                const segmentId = id.startsWith("segment:") ? id.slice("segment:".length) : "";
                const compilationBlockers = segmentId ? previous?.blockers.filter(message => message.includes("需要由当前激活 Acheng 引擎重新编译") || message.includes("完整编译提示词") || message.includes("缺少可执行 H3 正文")) || [] : [];
                const canvasBlockers = checked.blockedTargets.filter(target => target.targetId === id).map(target => target.message);
                const stageGaps = productionStageGaps(data.settings.productionStage, id.startsWith("segment:") ? "segment" : id.startsWith("frame:") ? "keyframe" : "asset");
                const dependencyMessages = dependencyBlocked.has(id) ? [`请先生成前置目标：${dependencyBlocked.get(id)!.join(", ")}`] : [];
                // 真实生产缺口：模式契约、编译正文、媒体依赖、阶段游标、前置目标。
                const realBlockers = [...new Set([...referenceModeBlockers, ...compilationBlockers, ...mediaBlockers, ...stageGaps.blockers, ...dependencyMessages])];
                const baselineComplete = previous?.status === "complete";
                // 阻断溯源：每条阻断消息标注判定层（baseline/捕获/依赖/阶段）；
                // 资产门禁链诊断已在 baseline 由 usableAssetMediaDetail 附上，这里只叠叠加层来源。
                const diagnostics = [...(previous?.diagnostics || []),
                    ...[...referenceModeBlockers, ...compilationBlockers].map(detail => ({ gate: "baseline", passed: false, detail })),
                    ...mediaBlockers.map(detail => ({ gate: "dependency", passed: false, detail })),
                    ...stageGaps.blockers.map(detail => ({ gate: "stage", passed: false, detail })),
                    ...dependencyMessages.map(detail => ({ gate: "dependency", passed: false, detail })),
                    ...canvasBlockers.map(detail => ({ gate: "canvas_capture", passed: false, detail }))];
                // 根治误报①：baseline complete（归档媒体经 usableAssetMedia 校验有效）即生产可用；
                // 画布侧构不出生成命令（缺模型/缺提示词）只是再生成能力提示，降级为 warning，不降级状态。
                if (baselineComplete && realBlockers.length === 0) {
                    return { ...(previous || { id, targetId: id.slice(id.indexOf(":") + 1), kind: id.startsWith("segment:") ? "segment" as const : id.startsWith("frame:") ? "keyframe" as const : "asset" as const, title: id }),
                        status: "complete" as const, blockers: [], diagnostics,
                        warnings: [...new Set([...(previous?.warnings || []), ...canvasBlockers.map(message => `重新生成当前不可用：${message}`), ...stageGaps.warnings])],
                        notice: "使用当前已保存内容" };
                }
                const blockers = [...new Set([...realBlockers, ...canvasBlockers])];
                const targetReady = ready.has(id) && realBlockers.length === 0 && canvasBlockers.length === 0;
                // 根治误报②：blocked 必须携带真实原因。无原因且 capture 未给结论时沿用 baseline 判定
                // （baseline 的 blocked 自带原因、ready/complete 状态自洽），不再制造空 blockers 的 blocked。
                if (!targetReady && blockers.length === 0 && previous) {
                    return { ...previous, warnings: [...new Set([...(previous.warnings || []), ...stageGaps.warnings])], notice: "使用当前已保存内容" };
                }
                return { ...(previous || { id, targetId: id.slice(id.indexOf(":") + 1), kind: id.startsWith("segment:") ? "segment" as const : id.startsWith("frame:") ? "keyframe" as const : "asset" as const, title: id }),
                    status: targetReady ? baselineComplete ? "complete" as const : "ready" as const : blockers.length ? "blocked" as const : "ready" as const, blockers, diagnostics,
                    warnings: [...new Set([...(previous?.warnings || []), ...stageGaps.warnings])],
                    notice: "使用当前已保存内容" };
            })];
            const next = targets.find(target => target.status === "ready") || targets.find(target => target.status === "blocked");
            return { ...baseline, targets, canvasId: checked.canvasId, canvasRevision: checked.canvasRevision,
                unresolved: [...new Set(targets.flatMap(target => target.blockers))],
                stage,
                nextAction: next ? next.status === "ready" ? `可以推进：${next.title}` : `先补齐：${next.blockers[0]}` : stage.nextAction,
                presentation: this.directorPresentation(episodeId, current, data.director, targets, runId, batches) };
        } catch { return baseline; }
    }

    private formalWorkflowReadiness(episodeId: string, source: "draft" | "published" = "draft", runId?: string, loaded?: ProductionRecord, batches?: ProductionBatch[]): DirectorReadiness {
        const current = loaded ?? this.get(episodeId);
        const selectedData = source === "published" ? current.published || current.draft : current.draft;
        const fallbackSettings = current.published?.settings || selectedData.settings;
        const data = { ...selectedData, settings: {
            ...fallbackSettings, ...current.draft.settings,
            imageModel: current.draft.settings.imageModel || fallbackSettings.imageModel,
            h3Model: current.draft.settings.h3Model || fallbackSettings.h3Model,
            imageModels: { ...fallbackSettings.imageModels, ...current.draft.settings.imageModels },
            h3Models: { ...fallbackSettings.h3Models, ...current.draft.settings.h3Models },
        } };
        const director = data.director;
        const stage = directorStageReadiness(director);
        if (!director) {
            const owner = { kind: this.ownerKind, id: episodeId };
            const canvasId = this.episodeInfo(episodeId).canvasId || (this.projectScope ? episodeId : undefined);
            const aliases = [...new Set([current.episodeId, canvasId].filter((id): id is string => Boolean(id) && id !== owner.id))];
            const workId = `legacy:${current.episodeId}`;
            const reason = "尚未接入 Acheng 制作稿；可从当前需求开始，或先只读检查旧稿";
            const presentation: DirectorPresentation = {
                key: fingerprint({ workId, workspace: "overview", action: "blocked", reason }), workId, owner,
                ...(aliases.length ? { aliases } : {}), workspace: "overview", action: "blocked", status: "blocked", reason,
                ...(canvasId ? { canvasId } : {}),
            };
            return { revision: current.revision, publishedVersion: current.publishedVersion, source, targets: [], modules: {}, unresolved: ["尚未接入 Acheng 制作稿"], nextAction: stage.nextAction, presentation, stage };
        }
        const objectList = (value: unknown) => Array.isArray(value) ? value.map(record) : [];
        const idList = (value: unknown) => Array.isArray(value) ? value.map(item => typeof item === "string" ? item : String(record(item).asset_id || record(item).id || "")).filter(Boolean) : [];
        const plan = objectList(director.source.asset_plan);
        const skipStoryboardImages = data.settings.storyboardImageMode === "skip";
        const shots = objectList(director.source.shots);
        const segments = objectList(director.source.segments);
        const knownSegmentIds = new Set(segments.map(segment => String(segment.id || "")).filter(Boolean));
        const invalidBoundaryIssues = director.boundaries.filter(boundary => !knownSegmentIds.has(boundary.from) || !knownSegmentIds.has(boundary.to)).map(boundary => `连续性边界 ${boundary.from} → ${boundary.to} 引用了尚未登记的 Segment`);
        const planById = new Map(plan.map(item => [String(item.asset_id || item.id || ""), item]));
        const keyframeAssetIds = new Set(Object.values(director.shotInputs).map(input => input.keyframeAssetId).filter((id): id is string => Boolean(id)));
        let publicationWide = source === "draft" && !current.published?.director;
        const unpublishedTargets = new Set<string>();
        const publishedDirector = current.published?.director;
        const shotById = new Map(shots.map(shot => [String(shot.id || ""), shot]));
        const markAssetTargets = (assetId: string) => {
            const keyframeShots = Object.entries(director.shotInputs).filter(([, input]) => input.keyframeAssetId === assetId).map(([shotId]) => shotId);
            if (keyframeShots.length) keyframeShots.forEach(shotId => unpublishedTargets.add(`frame:${shotId}`));
            else unpublishedTargets.add(`asset:${assetId}`);
            for (const segment of segments) {
                const shotIds = Array.isArray(segment.shot_ids) ? segment.shot_ids.map(String) : [];
                if (shotIds.some(shotId => {
                    const shot = shotById.get(shotId);
                    return director.shotInputs[shotId]?.assetIds.includes(assetId) || idList(shot?.required_assets).includes(assetId);
                })) unpublishedTargets.add(`segment:${String(segment.id || "")}`);
            }
        };
        if (source === "draft" && publishedDirector) {
            if (director.sourceHash !== publishedDirector.sourceHash || fingerprint(director.engine) !== fingerprint(publishedDirector.engine)) publicationWide = true;
            const signature = (artifact: NonNullable<DirectorProduction["artifacts"][number]> | undefined) => artifact ? {
                prompt: artifact.sha256, status: artifact.status, sourceHash: artifact.sourceHash, receipt: artifact.receipt,
                references: artifact.references.map(ref => [ref.label, ref.nodeId || "", ref.bindingId || "", ref.assetId || "", ref.storageKey, ref.sha256, ref.role]),
            } : null;
            const artifactKeys = [...new Set([...director.artifacts, ...publishedDirector.artifacts].map(item => `${item.kind}:${item.targetId}`))];
            for (const key of artifactKeys) {
                const [kind, targetId] = key.split(":", 2) as ["image" | "h3", string];
                const before = publishedDirector.artifacts.find(item => item.kind === kind && item.targetId === targetId);
                const after = director.artifacts.find(item => item.kind === kind && item.targetId === targetId);
                if (fingerprint(signature(before)) === fingerprint(signature(after))) continue;
                if (kind === "h3") unpublishedTargets.add(`segment:${targetId}`);
                else markAssetTargets(targetId);
            }
            for (const id of new Set([...Object.keys(director.assets), ...Object.keys(publishedDirector.assets)])) {
                const before = publishedDirector.assets[id], after = director.assets[id];
                if (fingerprint(before) !== fingerprint(after)) markAssetTargets(id);
            }
            for (const shotId of new Set([...Object.keys(director.shotInputs), ...Object.keys(publishedDirector.shotInputs)])) {
                if (fingerprint(director.shotInputs[shotId]) === fingerprint(publishedDirector.shotInputs[shotId])) continue;
                unpublishedTargets.add(`frame:${shotId}`);
                for (const segment of segments) if (Array.isArray(segment.shot_ids) && segment.shot_ids.map(String).includes(shotId)) unpublishedTargets.add(`segment:${String(segment.id || "")}`);
            }
            const boundaries = new Map(director.boundaries.map(item => [item.from, item]));
            const publishedBoundaries = new Map(publishedDirector.boundaries.map(item => [item.from, item]));
            for (const from of new Set([...boundaries.keys(), ...publishedBoundaries.keys()])) {
                if (fingerprint(boundaries.get(from)) === fingerprint(publishedBoundaries.get(from))) continue;
                unpublishedTargets.add(`segment:${from}`);
                const to = boundaries.get(from)?.to || publishedBoundaries.get(from)?.to;
                if (to) unpublishedTargets.add(`segment:${to}`);
            }
        }
        const canvasId = this.episodeInfo(episodeId).canvasId || "";
        const project = canvasId ? this.db.getCanvasProject(canvasId) : null;
        const canvasRole = canvasId ? productionCanvasContext(this.db, canvasId, project).role : "ordinary";
        const mediaRead = project ? directorMediaReadContext(this.db, project) : undefined;
        const nodes = project?.nodes as Array<Record<string, any>> | undefined;
        const subjectRows = objectList(director.source.subject_registry);
        const subjectById = new Map<string, Record<string, any>>(subjectRows.map(subject => [String(subject.id || ""), subject]));
        const pictureBindingsById = new Map(subjectRows.flatMap(subject => objectList(subject.pictureBindings).map(binding => [String(binding.id || ""), binding] as const)));
        const continuityReport = this.readContinuity(episodeId, { snapshot: source, view: "summary" }, current);
        const hasContinuityV2 = (director.source.ledger as any)?.contract_version === 2;
        const moduleStates = Object.fromEntries(Object.entries(director.modules).map(([name, item]) => [name, {
            status: item.status, declaredStatus: item.status,
                verifiedStatus: name === "continuity" ? (hasContinuityV2 ? continuityReport.status : "diagnosticOnly") : (item.evidence.length ? "evidence_incomplete" : "unchecked"),
            unresolved: item.unresolved, cursor: item.cursor,
        }]));
        const groupedShotIds = new Set(segments.flatMap(segment => Array.isArray(segment.shot_ids) ? segment.shot_ids.map(String) : []));
        const ungroupedShotIssues = shots.filter(shot => shot.id && !groupedShotIds.has(String(shot.id))).map(shot => `Shot ${String(shot.id)} 尚未编入 Segment`);
        const targets: DirectorReadinessTarget[] = [];
        const addTarget = (input: Omit<DirectorReadinessTarget, "status"> & { status?: DirectorReadinessTarget["status"] }) => {
            const blockers = [...input.blockers];
            // Verified archived output stays complete when current-canvas generation updates the draft only.
            const unpublished = source === "draft" && input.status !== "complete" && (publicationWide || unpublishedTargets.has(input.id));
            if (unpublished) blockers.push("当前工作稿或引用映射尚未发布；先发布再生产。");
            const item = { ...input, blockers: [...new Set(blockers)], status: unpublished ? "blocked" as const : input.status || (blockers.length ? "blocked" as const : "ready" as const) };
            targets.push(item);
        };
        const artifactFor = (kind: "image" | "h3", id: string) => director.artifacts.find(item => item.kind === kind && item.targetId === id);
        const nodeModel = (nodeId: string | undefined) => {
            const node = nodeId ? nodes?.find(item => item.id === nodeId) : undefined;
            return String(record(node?.metadata).model || "");
        };
        const imageModelFor = (id: string, nodeId?: string) => productionImageModel(data.settings, director.source, id, Object.values(director.shotInputs).some(input => input.keyframeAssetId === id) ? "keyframe" : undefined) || nodeModel(nodeId);
        const h3ModelFor = (id: string, nodeId?: string) => data.settings.h3Models[id] || data.settings.h3Model || nodeModel(nodeId);
        const assetScope = (id: string) => String(planById.get(id)?.canvas_scope || (planById.get(id)?.sharedSource || canvasRole === "shared-assets" ? "shared" : "episode"));
        const assetScopeBlockers = (id: string) => {
            const scope = assetScope(id);
            if (!["shared", "episode"].includes(scope)) return [`资产 ${id} 的画布归属无效：${scope}`];
            if (canvasRole === "shared-assets" && scope !== "shared") return [`资产 ${id} 标记为本集专用，不能在剧目共享资产画布生产`];
            if (canvasRole !== "shared-assets" && scope === "shared" && !planById.get(id)?.sharedSource) return [`共享素材 ${id} 尚未选择同剧目共享节点`];
            return [];
        };
        const compiled = (artifact: NonNullable<ReturnType<typeof artifactFor>> | undefined, id: string) => {
            const blockers: string[] = [];
            if (!artifact) blockers.push(`缺少 ${id} 的完整编译提示词`);
            else if (artifact.status !== "ready" || !currentCompilationArtifact(director, artifact) || artifact.receipt.promptHash !== artifact.sha256) blockers.push(`提示词需要由当前激活 Acheng 引擎重新编译`);
            return blockers;
        };
        const dependencyBlockers = (ids: string[]) => [...new Set(ids)].flatMap(id => {
            const dep = director.assets[id];
            if (!dep || !usableAssetMedia(dep)) return [`依赖资产 ${id} 的媒体未就绪`];
            return [];
        });
        // 诊断与门禁共用同一判定链：usableAssetMediaDetail 逐门记录通过/失败，usableAssetMedia 只取 usable。
        // 禁止为诊断另写一套判据——两套判据脱节正是 readiness 历史误报的根源。
        const usableAssetMediaDetail = (asset: NonNullable<DirectorProduction["assets"][string]>): { usable: boolean; diagnostics: ReadinessDiagnostic[] } => {
            const diagnostics: ReadinessDiagnostic[] = [];
            const fail = (gate: string, detail: string) => { diagnostics.push({ gate, passed: false, detail }); return { usable: false, diagnostics }; };
            if (!asset.storageKey || !asset.sha256 || !canvasId) return fail("entry", "资产条目缺少 storageKey/sha256，或制作对象未关联画布");
            if (!mediaRead) return fail("digest", "媒体读取上下文不可用");
            const digest = mediaRead.digest(asset.storageKey);
            if (digest !== asset.sha256) return fail("digest", digest ? "归档媒体摘要与条目记录不符" : "归档媒体文件不存在");
            diagnostics.push({ gate: "digest", passed: true, detail: "归档媒体摘要匹配" });
            if (!asset.nodeId) {
                // Quick Storyboard archived inputs are owned by the H3 clip's referenceBindings,
                // not by an image node (Subject Prompt v2 resolves them directly by storageKey).
                // Accept them when the binding still anchors exactly this archived key.
                const bindingId = String(asset.canvasReferenceBindingId || "");
                const anchored = Boolean(bindingId) && (nodes || []).some(node => {
                    const metadata = record(node.metadata);
                    return (Array.isArray(metadata.segments) ? metadata.segments : []).some((segment: Record<string, any>) =>
                        (Array.isArray(segment?.referenceBindings) ? segment.referenceBindings : [])
                            .some((ref: Record<string, any>) => String(ref?.id || ref?.bindingId || "") === bindingId && String(ref?.storageKey || "") === asset.storageKey));
                });
                if (!anchored) return fail("binding_anchor", "无节点条目未被任何段引用绑定锚定");
                diagnostics.push({ gate: "binding_anchor", passed: true, detail: "段引用绑定锚定条目媒体" });
                return { usable: true, diagnostics };
            }
            const node = nodes?.find(item => item.id === asset.nodeId);
            if (!node) return fail("node", `画布节点不存在：${asset.nodeId}`);
            const metadata = record(node.metadata);
            const nodeKeys = [...resolveCanvasCharacterImageReferences(node).map(item => item.storageKey), node.storageKey, metadata.storageKey, metadata.resultStorageKey].filter((key): key is string => Boolean(key));
            if (!nodeKeys.includes(asset.storageKey)) {
                diagnostics.push({ gate: "node_reference", passed: false, detail: `条目 storageKey 不在节点投影引用内（节点当前图：${nodeKeys.join("、") || "无"}）` });
                return { usable: false, diagnostics };
            }
            diagnostics.push({ gate: "node_reference", passed: true, detail: "节点投影引用包含条目媒体" });
            return { usable: true, diagnostics };
        };
        const usableAssetMedia = (asset: NonNullable<DirectorProduction["assets"][string]>) => usableAssetMediaDetail(asset).usable;
        const pushAsset = (id: string, title: string, blockers: string[]) => {
            const artifact = artifactFor("image", id);
            const asset = director.assets[id];
            const mediaDetail = asset ? usableAssetMediaDetail(asset) : undefined;
            const reusable = Boolean(mediaDetail?.usable);
            const all = [...blockers, ...assetScopeBlockers(id), ...compiled(artifact, `资产 ${id}`)];
            if (!reusable && !imageModelFor(id, asset?.nodeId)) all.push("缺少图片模型；请在现有模型设置中选择模型");
            if (artifact?.status === "ready" && canvasId) {
                try { validateDirectorMedia(this.db, canvasId, director, [id], mediaRead); }
                catch (error) { all.push(error instanceof Error ? error.message : String(error)); }
            } else if (!canvasId) all.push("制作对象尚未关联画布");
            const status = reusable ? "complete" : all.length ? "blocked" : "ready";
            addTarget({ id: `asset:${id}`, targetId: id, kind: "asset", title, status, blockers: reusable ? [] : [...new Set(all)], ...(asset?.inputOutdated ? { notice: "沿用已绑定媒体；其源输入版本较早" } : {}), ...(artifact ? { artifactId: artifact.id } : {}), ...(mediaDetail ? { diagnostics: mediaDetail.diagnostics } : {}) });
        };
        for (const id of [...new Set([...planById.keys(), ...Object.keys(director.assets)])]) {
            const entry = planById.get(id);
            const planKind = String(entry?.kind || entry?.asset_type || "").toLowerCase();
            if (!id || keyframeAssetIds.has(id) || skipStoryboardImages && ["keyframe", "storyboard", "frame"].includes(planKind)) continue;
            const deps = idList(entry?.depends_on);
            pushAsset(id, String(entry?.name || entry?.title || entry?.kind || id), dependencyBlockers(deps));
        }
        for (const shot of shots) {
            const shotId = String(shot.id || "");
            if (!shotId) continue;
            const input = director.shotInputs[shotId];
            if (skipStoryboardImages || !input || input.keyframePolicy === "none") continue;
            const assetId = input.keyframeAssetId || "";
            const frame = data.keyframes[shotId];
            const frameAsset = director.assets[assetId];
            // Archived Quick-storyboard keyframes live on the asset itself (storageKey + binding);
            // a legacy keyframes row is only required when one exists to cross-check against.
            const frameUsable = Boolean(frameAsset && usableAssetMedia(frameAsset) && (!frame?.storageKey || frameAsset.storageKey === frame.storageKey));
            const artifact = assetId ? artifactFor("image", assetId) : undefined;
            const deps = [...(input.assetIds || []), ...idList(shot.required_assets)].filter(Boolean);
            const blockers = [...(canvasRole === "shared-assets" ? ["剧目共享资产画布只生产可复用资产；关键帧应在分集画布生成"] : []), ...(assetId ? assetScopeBlockers(assetId) : ["关键帧未绑定 Acheng 图像资产"]), ...dependencyBlockers(deps), ...compiled(artifact, `镜头 ${shotId} 的关键帧`)];
            if (!frameUsable && !imageModelFor(assetId || shotId, frameAsset?.nodeId || frame?.nodeId)) blockers.push("缺少图片模型；请在现有模型设置中选择模型");
            if (!canvasId) blockers.push("制作对象尚未关联画布");
            if (artifact?.status === "ready" && canvasId) {
                try { validateDirectorMedia(this.db, canvasId, director, [assetId], mediaRead); }
                catch (error) { blockers.push(error instanceof Error ? error.message : String(error)); }
            }
            if (input.keyframePolicy === "reuse" && !frameUsable) blockers.push("复用关键帧的绑定媒体不可用");
            const status = frameUsable ? "complete" : blockers.length ? "blocked" : "ready";
            addTarget({ id: `frame:${shotId}`, targetId: shotId, kind: "keyframe", title: String(shot.title || shotId), status, blockers: frameUsable ? [] : [...new Set(blockers)], ...(artifact ? { artifactId: artifact.id } : {}) });
        }
        const boundaryByFrom = new Map(director.boundaries.map(boundary => [boundary.from, boundary]));
        const registeredSceneEntries = productionSceneEntries(director.source);
        const promptV2 = isSubjectPromptAssembly(director.source);
        const shotWindows = promptV2 ? subjectShotWindows(director.source) : undefined;
        const completionBatches = batches ?? this.listBatches(episodeId);
        for (const [index, segment] of segments.entries()) {
            const segmentId = String(segment.id || "");
            if (!segmentId) continue;
            const shotIds = Array.isArray(segment.shot_ids) ? segment.shot_ids.map(String) : [];
            const artifact = artifactFor("h3", segmentId);
            const group = data.clipGroups.find(item => item.id === segmentId);
            // 返修编译已下线：段正文以画布 Clip 正文为准（hasExecutableH3Prompt），legacy artifact
            // 仅在 ready 且与当前引擎一致时作兜底；陈旧（inputOutdated）交给段卡提示，不硬拦。
            const clipNode = group?.nodeId ? nodes?.find(item => item.id === group.nodeId) : undefined;
            const clipRecord = group?.segmentId && clipNode ? (record(clipNode.metadata).segments as Record<string, unknown>[] || []).find(item => item.id === group.segmentId) : undefined;
            const artifactUsable = Boolean(artifact && artifact.status === "ready" && currentCompilationArtifact(director, artifact) && artifact.receipt?.promptHash === artifact.sha256);
            const blockers = [...(canvasRole === "shared-assets" ? ["剧目共享资产画布不能生产分集视频 Clip"] : []),
                ...(hasExecutableH3Prompt(clipRecord?.prompt) || artifactUsable ? [] : [`Segment ${segmentId} 缺少可执行 H3 正文；请用 set_director_clip_prompt（传 shotId 即可）把当前源稿正文写回该段 Clip`])];
            const continuityWarnings = hasContinuityV2 ? continuityTargetBlockers(continuityReport, [segmentId]).map(item => `${item.code}: ${item.message}`) : [];
            const sceneIds = productionSceneIdsForShots(registeredSceneEntries, shotIds);
            if (sceneIds.length !== 1) blockers.push(sceneIds.length ? "Segment 跨越多个正式场次；先按场次拆分" : "Segment 未映射到唯一正式场次；无法分配场次 H3 节点");
            const declaresEnvironmentUsage = isSubjectPromptAssembly(director.source) && shotIds.some(shotId => {
                const shot = shots.find(item => String(item.id) === shotId);
                return objectList(shot?.subject_usages).some(usage => {
                    const subject = subjectById.get(String(usage.subjectId || ""));
                    return subject?.entityRef?.kind === "scene" && Array.isArray(usage.referencePurpose) && usage.referencePurpose.map(String).includes("environment");
                });
            });
            const hasSceneReference = artifact?.references.some(reference => ["scene", "environment"].includes(String(reference.role).toLowerCase())) || false;
            if (sceneIds.length === 1 && !declaresEnvironmentUsage && !hasSceneReference) {
                continuityWarnings.push("Segment 使用了正式场景，但 Shot 未声明 scene/environment Subject；场景空间不会进入 H3 图片参考。需要环境锚点时，先生成并绑定场景图，再编译当前 Segment。");
            }
            if (declaresEnvironmentUsage && artifact && !hasSceneReference) {
                blockers.push("Shot 已声明 scene/environment 图片参考，但当前 H3 产物未绑定场景图；请修复场景 Subject 图片绑定并重编、应用此 Segment");
            }
            if (!h3ModelFor(segmentId, group?.nodeId ?? undefined)) blockers.push("缺少 H3 模型；请在现有模型设置中选择模型");
            if (!shotIds.length) blockers.push("Segment 尚未编入 Shot");
            const fps = Number(director.source.fps_num || 24) / Number(director.source.fps_den || 1);
            const sourceShots = new Map(shots.map(shot => [String(shot.id), shot]));
            if (shotIds.some(id => !sourceShots.has(id))) blockers.push("Segment 引用了尚未登记的 Shot");
            const includedShots = shotIds.map(id => sourceShots.get(id)).filter((item): item is Record<string, any> => Boolean(item));
            const startFrame = promptV2 ? shotWindows?.get(shotIds[0])?.startFrame : Number(segment.start_frame);
            const endFrame = promptV2 ? shotWindows?.get(shotIds.at(-1) || "")?.endFrame : Number(segment.end_frame);
            const durationFrames = Number(endFrame) - Number(startFrame);
            const duration = durationFrames / fps;
            const declared = String(segment.generation_clip_duration || "").split("/").map(Number);
            const declaredSeconds = declared.length === 2 ? declared[0] / declared[1] : declared[0];
            const storedWindowMismatch = Boolean(promptV2 && (segment.start_frame !== undefined || segment.end_frame !== undefined)
                && (Number(segment.start_frame) !== Number(startFrame) || Number(segment.end_frame) !== Number(endFrame)));
            if (!Number.isFinite(duration) || duration < 4 || duration > 15 || !promptV2 && Math.abs(duration - declaredSeconds) > 1e-7)
                blockers.push(promptV2 ? "Clip 时长由 Shots 派生，且须在 4–15 秒内" : "帧窗与秒数须一致，并在 4–15 秒内");
            if (storedWindowMismatch) blockers.push("Segment 帧窗必须与 Shots 的派生帧窗一致");
            const shotPositions = shotIds.map(id => shots.findIndex(shot => String(shot.id) === id));
            if (shotPositions.some(position => position < 0) || shotPositions.some((position, i) => i > 0 && position !== shotPositions[i - 1] + 1)) blockers.push("Segment 必须覆盖连续的相邻 Shot");
            if (!promptV2 && includedShots.length === shotIds.length && includedShots.length && (includedShots[0].start_frame !== segment.start_frame || includedShots[includedShots.length - 1].end_frame !== segment.end_frame || includedShots.some((shot, i) => i > 0 && shot.start_frame !== includedShots[i - 1].end_frame))) blockers.push("Segment 帧窗未覆盖 Shot 的连续边界");
            const requiredAssets = shotIds.flatMap(id => {
                const shot = sourceShots.get(id);
                const input = director.shotInputs[id];
                return [...(input?.assetIds || []), ...idList(shot?.required_assets)].filter(Boolean);
            });
            const subjectAssetIds: string[] = [];
            if (isSubjectPromptAssembly(director.source)) {
                for (const shotId of shotIds) {
                    const shot = sourceShots.get(shotId);
                    for (const usage of objectList(shot?.subject_usages)) {
                        const resolved = resolveSubjectPictureBindingIds(subjectById.get(String(usage.subjectId || "")), usage);
                        blockers.push(...resolved.issues.map(issue => `Shot ${shotId}: ${issue}`));
                        for (const bindingId of resolved.bindingIds) {
                            const binding = pictureBindingsById.get(String(bindingId));
                            if (binding) subjectAssetIds.push(String(binding.assetId || binding.id));
                        }
                    }
                }
            }
            requiredAssets.push(...subjectAssetIds);
            const requiredKeyframeAssets = shotIds.flatMap(shotId => {
                const shot = sourceShots.get(shotId);
                if (isSubjectPromptAssembly(director.source)) return objectList(shot?.keyframes).filter(frame => frame.requiredForSubmission && frame.anchor !== "composition").map(frame => String(frame.assetId || frame.id || "")).filter(Boolean);
                const input = director.shotInputs[shotId];
                return input?.keyframePolicy !== "none" && input?.keyframeAssetId ? [input.keyframeAssetId] : [];
            });
            const compositionReferenceAssets = isSubjectPromptAssembly(director.source) ? shotIds.flatMap(shotId => {
                const shot = sourceShots.get(shotId);
                return [
                    ...objectList(shot?.reference_requirements).filter(reference => reference.requiredForSubmission).map(reference => String(reference.asset_id || "")),
                    ...objectList(shot?.keyframes).filter(frame => frame.requiredForSubmission && frame.anchor === "composition").map(frame => String(frame.assetId || frame.id || "")),
                ];
            }) : [];
            if (String(segment.mode) === "Ref2VA" && ![...requiredAssets, ...requiredKeyframeAssets, ...compositionReferenceAssets].some(Boolean)) blockers.push("Ref2VA 模式至少需要一张已选择的图片参考或必需关键帧；请补选图片或切换到适用的无图模式");
            blockers.push(...dependencyBlockers([...requiredAssets, ...compositionReferenceAssets]));
            for (const shotId of shotIds) {
                if (!isSubjectPromptAssembly(director.source)) {
                    const input = director.shotInputs[shotId];
                    if (!input && !skipStoryboardImages) blockers.push(`Shot ${shotId} 缺少参考与关键帧映射`);
                    else if (input && input.keyframePolicy !== "none" && !skipStoryboardImages) {
                        const frame = data.keyframes[shotId];
                        const review = data.keyframeReviews[shotId];
                        if (!frame?.storageKey) blockers.push(`Shot ${shotId} 的关键帧尚未生成或绑定`);
                    }
                }
            }
            const outgoingBoundaries = director.boundaries.filter(boundary => boundary.from === segmentId);
            const outgoingBoundary = boundaryByFrom.get(segmentId);
            if (index < segments.length - 1 && !outgoingBoundaries.length) continuityWarnings.push(`缺少 ${segmentId} → ${String(segments[index + 1].id)} 的连续性决定`);
            else if (index < segments.length - 1 && outgoingBoundaries.length > 1) continuityWarnings.push(`Segment ${segmentId} 有重复连续性边界`);
            else if (index < segments.length - 1 && outgoingBoundary?.to !== String(segments[index + 1].id)) continuityWarnings.push(`已有边界 ${segmentId} → ${outgoingBoundary?.to} 已不相邻`);
            else if (index < segments.length - 1 && !outgoingBoundary?.reason.trim()) continuityWarnings.push(`边界 ${segmentId} → ${String(segments[index + 1].id)} 缺少理由`);
            else if (index === segments.length - 1 && outgoingBoundaries.length) continuityWarnings.push(`最后一个 Segment ${segmentId} 有多余连续性边界`);
            if (outgoingBoundary?.tailFrame && outgoingBoundary.motionContext) blockers.push(`边界 ${segmentId} 同时启用了尾帧参考与 Motion Context`);
            if (outgoingBoundary?.videoContinuation && (outgoingBoundary?.tailFrame || outgoingBoundary?.motionContext)) blockers.push(`边界 ${segmentId} 的视频续写不能与尾帧参考或 Motion Context 同时启用`);
            if (!canvasId) blockers.push("制作对象尚未关联画布");
            if (artifact?.status === "ready" && canvasId) {
                try { validateDirectorMedia(this.db, canvasId, director, [segmentId], mediaRead); }
                catch (error) { blockers.push(error instanceof Error ? error.message : String(error)); }
            }
            let chainStart = index, chainEnd = index;
            while (chainStart > 0 && boundaryByFrom.get(String(segments[chainStart - 1].id))?.motionContext) chainStart--;
            while (chainEnd < segments.length - 1 && boundaryByFrom.get(String(segments[chainEnd].id))?.motionContext) chainEnd++;
            const executionTargets = segments.slice(chainStart, chainEnd + 1).map(item => `segment:${String(item.id)}`);
            const hasMotionChain = chainEnd > chainStart;
            const completed = !blockers.length && this.completedSegment(episodeId, data, segmentId, completionBatches);
            addTarget({ id: `segment:${segmentId}`, targetId: segmentId, kind: "segment", title: segmentId, status: blockers.length ? "blocked" : completed ? "complete" : "ready", blockers: [...new Set(blockers)], ...(continuityWarnings.length ? { warnings: continuityWarnings } : {}),
                ...(artifact ? { artifactId: artifact.id } : {}), ...(hasMotionChain ? { executionTargets, notice: `Motion Context 使用同一连续组运行；本次范围从 ${String(segments[chainStart].id)} 到 ${String(segments[chainEnd].id)}。如果没有可复用 latent，将从组首段重新运行。` } : {}) });
        }
        let engineError = "";
        for (const item of targets) {
            const assetId = item.kind === "keyframe" ? director.shotInputs[item.targetId]?.keyframeAssetId : item.targetId;
            const asset = assetId ? director.assets[assetId] : undefined;
            if (asset?.inputOutdated && asset.storageKey) item.notice = "沿用已绑定媒体；其源输入版本较早";
            if (item.kind === "segment" && data.clipGroups.find(group => group.id === item.targetId)?.inputOutdated) item.notice = "已有成片对应旧共享输入；更新引用不会自动重新生成";
        }
        try { this.checkEngine(director.engine); } catch (error) { engineError = error instanceof Error ? error.message : String(error); }
        if (engineError) for (const item of targets.filter(target => target.status === "ready")) { item.status = "blocked"; item.blockers.push(engineError); }
        const blockedModules = Object.values(director.modules).flatMap(item => item.unresolved);
        const next = targets.find(item => item.status === "ready") || targets.find(item => item.status === "needs_review") || targets.find(item => item.status === "blocked");
        const nextAction = next ? next.status === "ready" ? `可以推进：${next.title}` : next.status === "needs_review" ? `待审核：${next.title}` : `先补齐：${next.blockers[0]}` : blockedModules[0] || stage.nextAction;
        const presentation = this.directorPresentation(episodeId, current, current.draft.director || director, targets, runId, completionBatches);
        return { revision: current.revision, publishedVersion: current.publishedVersion, source, targets, modules: moduleStates, unresolved: [...new Set([...director.unresolved, ...blockedModules, ...ungroupedShotIssues, ...invalidBoundaryIssues])], nextAction, stage, ...(presentation ? { presentation } : {}), sceneWorks: current.draft.director?.workflow.sceneWorks };
    }

    private completedSegment(id: string, data: EpisodeProductionData, segmentId: string, batches: ProductionBatch[]) {
        const group = data.clipGroups.find(item => item.id === segmentId);
        if (!data.director || !group?.nodeId || !group.segmentId || group.inputOutdated) return false;
        const node = this.canvasNode(id, group.nodeId);
        const clip = (record(node.metadata).segments as Record<string, unknown>[] || []).find(item => item.id === group.segmentId);
        const storageKey = String(clip?.resultStorageKey || "");
        const media = storageKey && this.db.getMediaFile(storageKey);
        if (!media || !fs.existsSync(media.filePath)) return false;
        return batches.some(batch => {
            // A failed batch may contain successfully archived independent Clips.
            if (!["succeeded", "failed", "cancelled"].includes(batch.status)) return false;
            const submitted = batch.submitted.find(item => item.kind === "h3" && [segmentId, `segment:${segmentId}`].includes(item.id) && item.nodeId === group.nodeId && item.segmentId === group.segmentId && item.status === "succeeded");
            const task = submitted && this.db.getTask(submitted.taskId);
            if (!task || task.status !== "succeeded" || task.projectId !== this.episodeInfo(id).canvasId || task.nodeId !== group.nodeId) return false;
            const resultMedia = Array.isArray(task.result?.media) ? task.result.media as Record<string, unknown>[] : [];
            if (![...task.outputs, ...resultMedia].some(item => item.storageKey === storageKey)) return false;
            try {
                const frozen = batch.executionSnapshot?.targets.find(target => target.id === `segment:${segmentId}` && target.nodeId === group.nodeId && target.segmentId === group.segmentId);
                if (batch.executionSnapshot) {
                    const project = this.db.getCanvasProject(this.episodeInfo(id).canvasId!);
                    if (!frozen || !project || frozen.inputHash !== inputHash(effectiveTargetInput(project, group.nodeId!, group.segmentId!, record(this.db.getSetting(H3_DEFAULTS_KEY))))) return false;
                }
                const original = this.version(id, batch.version).snapshot.director;
                const scope = { targetIds: [segmentId] };
                return Boolean(original && compilationScopeInput(original, scope).inputHash === compilationScopeInput(data.director!, scope).inputHash);
            } catch { return false; }
        });
    }

    private directorPresentation(episodeId: string, current: ProductionRecord, director: DirectorProduction, targets: DirectorReadinessTarget[], requestedRunId?: string, batches?: ProductionBatch[]): DirectorPresentation | undefined {
        const owner = { kind: this.ownerKind, id: episodeId };
        // 同一请求内只读一次批次；调用方已加载时直接复用。
        const allBatches = () => batches ?? this.listBatches(episodeId);
        const canvasId = this.episodeInfo(episodeId).canvasId || undefined;
        const canonicalId = current.episodeId;
        const aliases = [...new Set([canonicalId, canvasId].filter((id): id is string => Boolean(id) && id !== owner.id))];
        const declaredWork = director.workflow.currentWork;
        let inferredReason = "";
        let work = declaredWork;
        if (!work) {
            const runs = allBatches();
            const activeRun = runs.find(item => ["pending", "running", "paused", "awaiting_review"].includes(item.status));
            const incompleteModule = directorModules.find(module => {
                const state = director.modules[module];
                return state && state.status !== "committed";
            });
            const pendingDecision = director.workflow.pendingDecisions?.find(item => item.status === "pending");
            const needsReview = targets.find(item => item.status === "needs_review");
            const readyTarget = targets.find(item => item.status === "ready");
            const blockedTarget = targets.find(item => item.status === "blocked");
            const allTargetsComplete = targets.length > 0 && targets.every(item => item.status === "complete");
            const run = requestedRunId ? this.getBatch(episodeId, requestedRunId)
                : activeRun || (!incompleteModule && allTargetsComplete ? runs[0] : undefined);
            const runTarget = run?.targets.map(id => targets.find(item => item.id === id)).find((item): item is DirectorReadinessTarget => Boolean(item));
            const focusedTarget = pendingDecision ? undefined : runTarget || needsReview || readyTarget || blockedTarget;
            const targetModule = (target?: DirectorReadinessTarget): typeof directorModules[number] => target?.kind === "asset" || target?.kind === "keyframe" ? "assets" : target?.kind === "segment" ? "model" : "story";
            const module: typeof directorModules[number] = pendingDecision?.module || (run ? targetModule(runTarget) : needsReview ? targetModule(needsReview) : incompleteModule || (readyTarget ? targetModule(readyTarget) : blockedTarget ? targetModule(blockedTarget) : "story"));
            let action: NonNullable<DirectorProduction["workflow"]["currentWork"]>["action"];
            if (pendingDecision) action = "author";
            else if (run?.status === "succeeded") action = "deliver";
            else if (run?.status === "awaiting_review" || needsReview) action = "review";
            else if (run) action = "produce";
            else if (incompleteModule) {
                const state = director.modules[incompleteModule];
                action = state?.status === "blocked" ? "blocked" : "author";
                inferredReason = state?.unresolved[0] || "继续完成当前未完成的 Acheng 模块";
            } else if (readyTarget) action = "produce";
            else if (allTargetsComplete) action = "deliver";
            else action = "blocked";
            if (action === "blocked" && blockedTarget) inferredReason = blockedTarget.blockers[0] || "当前目标尚未就绪";
            const targetKind = pendingDecision?.targetKind || (focusedTarget?.kind === "asset" ? "asset" : focusedTarget?.kind === "keyframe" ? "keyframe" : focusedTarget?.kind === "segment" ? "segment" : undefined);
            const targetId = pendingDecision?.targetId || focusedTarget?.targetId;
            work = {
                workId: pendingDecision?.workId || `legacy:${current.episodeId}`, module, action,
                ...(targetKind ? { targetKind } : {}), ...(targetId ? { targetId } : {}),
                inputRevision: pendingDecision?.sourceRevision ?? current.revision, sourceHash: pendingDecision?.sourceHash || director.sourceHash,
                ...(requestedRunId || run?.runId ? { runId: requestedRunId || run!.runId } : {}),
            };
        }
        const pendingDecision = director.workflow.pendingDecisions?.find(decision => decision.workId === work!.workId && decision.status === "pending");
        if (pendingDecision) work = { ...work, module: pendingDecision.module, action: "author", targetKind: pendingDecision.targetKind, targetId: pendingDecision.targetId };
        const targetKey = (kind?: string, id?: string) => {
            if (!id) return undefined;
            if (id.includes(":")) return id;
            const prefix = kind === "keyframe" ? "frame" : kind;
            return ["asset", "frame", "segment"].includes(prefix || "") ? `${prefix}:${id}` : undefined;
        };
        const keyForWork = targetKey(work.targetKind, work.targetId);
        const target = keyForWork ? targets.find(item => item.id === keyForWork) : undefined;
        let workspace: DirectorPresentation["workspace"] = work.module === "story" ? "story"
            : work.module === "assets" ? "assets"
                : ["shots", "performance", "effects"].includes(work.module) ? "shots"
            : work.module === "continuity" ? "continuity"
                : work.module === "model" ? "production" : "overview";
        let action = work.action;
        let status: DirectorPresentation["status"] = action === "blocked" ? "blocked" : "ready";
        let reason = inferredReason;
        let run = requestedRunId ? this.getBatch(episodeId, requestedRunId) : work.runId ? this.getBatch(episodeId, work.runId) : null;
        if ((requestedRunId || work.runId) && !run) { status = "blocked"; action = "blocked"; reason = "指定的生产运行不属于当前制作对象或已不存在"; }
        if (!run && (action === "produce" || action === "review")) {
            const active = allBatches().filter(item => ["pending", "running", "paused", "awaiting_review"].includes(item.status));
            const matching = keyForWork ? active.filter(item => item.targets.includes(keyForWork)) : active;
            if (matching.length === 1) run = matching[0];
        }
        if (work.inputRevision > current.revision || (work.sourceHash && work.sourceHash !== director.sourceHash)) {
            status = "blocked"; action = "blocked"; reason = "制作源稿已变化；请用当前激活的 Acheng 引擎重新检查当前目标";
        } else if (keyForWork && ["asset", "frame", "segment"].includes(keyForWork.split(":", 1)[0]) && !target) {
            status = "blocked"; action = "blocked"; reason = `目标 ${keyForWork} 已不存在于当前正式制作稿`;
        }
        let targetKind = work.targetKind;
        let targetId = work.targetId;
        let nodeId: string | undefined;
        let segmentId: string | undefined;
        let taskId: string | undefined;
        const matchesWork = (item: ProductionRun["submitted"][number]) => !declaredWork?.targetId || item.id === declaredWork.targetId || `${item.kind === "h3" ? "segment" : "asset"}:${item.id}` === keyForWork || `frame:${item.id}` === keyForWork;
        if (target?.status === "needs_review") { workspace = target.kind === "segment" ? "production" : "assets"; action = "review"; status = "needs_review"; reason = target.blockers[0] || target.notice || "查看真实媒体并完成审核"; }
        if (run && status !== "blocked" && !pendingDecision && (work.action !== "author" || !declaredWork)) {
            if (run.status === "awaiting_review") {
                const reviewTarget = run.targets.map(id => targets.find(item => item.id === id)).find(item => item?.status === "needs_review" && (!declaredWork?.targetId || item.id === keyForWork));
                const imageTask = [...run.submitted].reverse().find(item => item.kind === "image" && matchesWork(item) && (!reviewTarget || item.id === reviewTarget.targetId));
                if (reviewTarget || imageTask) {
                    workspace = "assets"; action = "review"; status = "needs_review";
                    targetKind = reviewTarget?.kind === "keyframe" ? "keyframe" : "asset";
                    targetId = reviewTarget?.targetId || imageTask?.id;
                    nodeId = imageTask?.nodeId || (targetKind === "keyframe" ? current.draft.keyframes[targetId || ""]?.nodeId : director.assets[targetId || ""]?.nodeId);
                    taskId = imageTask?.taskId;
                    reason = run.error || reviewTarget?.blockers[0] || "生成的图片等待查看与批准";
                } else { workspace = "production"; action = "compile"; status = "blocked"; reason = run.error || "运行等待制作源稿继续编译"; }
            } else if (run.status === "succeeded") {
                const completed = [...run.submitted].reverse().find(item => item.kind === "h3" && matchesWork(item));
                workspace = "production"; action = "deliver"; status = "complete"; targetKind = completed ? "segment" : targetKind;
                targetId = completed?.id || targetId; nodeId = completed?.nodeId; segmentId = completed?.segmentId;
                taskId = completed?.taskId;
                reason = "生产运行已完成；查看归档媒体和任务回执";
            } else if (run.status === "failed" || run.status === "paused") {
                workspace = run.targets.some(id => id.startsWith("asset:") || id.startsWith("frame:")) ? "assets" : "production";
                action = "blocked"; status = "blocked"; reason = run.error || (run.status === "paused" ? "生产已暂停，可恢复原 runId" : "生产运行失败，可检查原因并明确重试");
            } else {
                const runningTask = run.submitted.find(item => item.status === "running" && matchesWork(item));
                const mostRecentTaskId = run.submitted.at(-1)?.taskId;
                const currentContinuityGroup = mostRecentTaskId ? run.submitted.find(item => item.taskId === mostRecentTaskId) : undefined;
                const activeTask = runningTask || (declaredWork?.targetId ? run.submitted.find(matchesWork) : currentContinuityGroup || run.submitted.at(-1));
                action = "produce"; status = "working"; reason = "正在生产已授权目标";
                if (activeTask?.projectId && activeTask.nodeId) {
                    workspace = "production"; targetId = activeTask.id; targetKind = activeTask.kind === "h3" ? "segment" : targets.find(item => item.targetId === activeTask.id)?.kind === "keyframe" ? "keyframe" : "asset";
                    nodeId = activeTask.nodeId; segmentId = activeTask.segmentId;
                    taskId = activeTask.taskId;
                } else workspace = "production";
            }
        }
        if (!nodeId && targetId) {
            if (targetKind === "scene" && canvasId) nodeId = (this.db.getCanvasProject(canvasId)?.nodes as Record<string, any>[] || []).find(node => node.type === "text" && (node.metadata?.productionScriptSceneId === targetId || node.metadata?.productionScriptId === targetId))?.id;
            if (targetKind === "asset") nodeId = director.assets[targetId]?.nodeId;
            if (targetKind === "keyframe" || targetKind === "shot") nodeId = current.draft.keyframes[targetId]?.nodeId || director.assets[director.shotInputs[targetId]?.keyframeAssetId || ""]?.nodeId;
            const group = current.draft.clipGroups.find(item => targetKind === "segment" ? item.id === targetId : targetKind === "shot" && item.shotIds.includes(targetId!));
            if (!nodeId && group) { nodeId = group.nodeId || undefined; segmentId = group.segmentId || undefined; }
        }
        if (work.taskId && work.action === "produce" && status !== "blocked" && !director.workflow.pendingDecisions?.some(decision => decision.workId === work.workId && decision.status === "pending")) {
            const native = this.db.db.prepare("SELECT * FROM production_task_bindings WHERE task_id=? AND owner_kind=? AND owner_id=?").get(work.taskId, this.ownerKind, episodeId) as Record<string, any> | undefined;
            const task = native && this.db.getTask(work.taskId);
            if (native && task) {
                taskId = task.id; nodeId = native.node_id;
                targetKind = native.target_kind; targetId = native.target_id;
                const nativeTargets = JSON.parse(native.targets_json) as Array<{ targetId: string; segmentId?: string }>;
                segmentId = nativeTargets.find(item => item.targetId === native.target_id)?.segmentId;
                if (native.target_kind === "segment") {
                    const node = (this.db.getCanvasProject(native.project_id)?.nodes as Record<string, any>[] || []).find(node => node.id === native.node_id);
                    const active = (node?.metadata?.segments as Record<string, any>[] || []).find(clip => (clip.parentTaskId === task.id || clip.runtimeTaskId === task.id) && ["loading", "running"].includes(String(clip.status)));
                    const activeTarget = active && nativeTargets.find(target => target.segmentId === active.id);
                    if (activeTarget) { targetId = activeTarget.targetId; segmentId = activeTarget.segmentId; }
                }
                workspace = native.target_kind === "segment" ? "production" : "assets";
                if (native.status === "failed" || native.status === "superseded" || ["failed", "cancelled"].includes(task.status)) { status = "blocked"; action = "blocked"; reason = native.error || task.error || "原生任务已停止，原媒体与回执保留"; }
                else if (task.status === "succeeded" && native.status === "bound") {
                    status = native.target_kind === "segment" ? "complete" : targets.find(target => target.targetId === native.target_id)?.status === "complete" ? "complete" : "blocked";
                    action = status === "blocked" ? "blocked" : "deliver"; reason = status === "blocked" ? "归档结果尚未通过媒体与节点绑定校验" : "查看本轮任务的真实归档结果";
                } else { status = "working"; action = "produce"; reason = "正在生产已授权的原生节点目标"; }
            }
        }
        const key = fingerprint({ workId: work.workId, action, workspace, targetKind, targetId, runId: run?.runId, nodeId, segmentId, taskId, status });
        return { key, workId: work.workId, owner, ...(aliases.length ? { aliases } : {}), workspace, action, ...(targetKind ? { targetKind } : {}), ...(targetId ? { targetId } : {}), ...(canvasId ? { canvasId } : {}), ...(nodeId ? { nodeId } : {}), ...(segmentId ? { segmentId } : {}), ...(taskId ? { taskId } : {}), ...(run?.runId ? { runId: run.runId } : {}), status, ...(reason ? { reason } : {}) };
    }

    canvasEditorialState(id: string, targetIds: string[]) {
        const current = this.get(id), canvasId = this.episodeInfo(id).canvasId, project = canvasId && this.db.getCanvasProject(canvasId);
        if (!project) return [];
        return targetIds.flatMap(requestedId => {
            const targetId = requestedId.replace(/^(asset|frame|segment):/, "");
            const group = current.draft.clipGroups.find(group => group.id === targetId);
            const assetId = current.draft.director?.shotInputs[targetId]?.keyframeAssetId || targetId;
            const nodeId = group?.nodeId || current.draft.director?.assets[assetId]?.nodeId;
            const node = (project.nodes as any[]).find(node => node.id === nodeId);
            const input = group ? node?.metadata?.segments?.find((clip: any) => clip.id === group.segmentId) : node?.metadata;
            const projection = group ? input?.productionClipProjection : input?.productionImageProjection;
            if (!input) return [];
            const fields = group ? ["prompt", "referenceBindings", "storyboardShots", "duration", "styleTemplateId", "motionContextEnabled", "tailFrameContinuation"] : ["prompt", "model", "comfyParams", "size", "quality", "count"];
            return [{ targetId, nodeId, segmentId: group?.segmentId, canvasRevision: project.revision, current: Object.fromEntries(fields.map(field => [field, input[field]])),
                ...(group ? { runtime: Object.fromEntries(["audioDrive", "audioDriveFile", "audioDriveStart", "audioDriveEnd"].map(field => [field, input[field]])) } : {}),
                directorBaseline: projection?.nextValues || {}, manualFields: fields.filter(field => projection?.fieldHashes?.[field] && projection.fieldHashes[field] !== inputHash(input[field])), directorChanges: (projection?.conflicts || []).filter((field: string) => !fields.includes(field) || !projection?.fieldHashes?.[field] || projection.fieldHashes[field] !== inputHash(input[field])), inputOutdated: input.inputOutdated || false }];
        });
    }

    /**
     * 资产库 → 共享画布：把制作稿里的资产名称/描述/造型提示词推到共享节点。
     * 图片媒体已由 adopt/propagate 负责；文本字段以前只写制作稿，导致共享节点与资产库长期漂移。
     */
    pushSharedAssetMetadata(id: string) {
        const current = this.get(id), director = current.draft.director;
        const canvasId = this.episodeInfo(id).canvasId;
        if (!director || !canvasId) return { pushed: 0 };
        const plans = clipRows(director.source?.asset_plan).filter(plan => plan.sharedSource);
        const byProject = new Map<string, Array<{ nodeId: string; patch: Record<string, any> }>>();
        for (const plan of plans) {
            const sharedProjectId = String(plan.sharedSource.sourceProjectId || ""), nodeId = String(plan.sharedSource.sourceNodeId || "");
            const project = this.db.getCanvasProject(sharedProjectId);
            const node = (project?.nodes as Array<Record<string, any>> || []).find(item => String(item.id) === nodeId);
            if (!node) continue;
            const diff = diffSharedAssetMetadata(plan as Record<string, any>, node);
            const patch = sharedNodeMetadataPatch(diff);
            if (!patch) continue;
            const list = byProject.get(sharedProjectId) || [];
            list.push({ nodeId, patch });
            byProject.set(sharedProjectId, list);
        }
        let pushed = 0;
        for (const [projectId, entries] of byProject) {
            const project = this.db.getCanvasProject(projectId);
            if (!project) continue;
            this.db.applyCanvasProjectOperations(projectId, Number(project.revision || 0), entries.map(entry => {
                const node = (project.nodes as Array<Record<string, any>>).find(item => String(item.id) === entry.nodeId);
                return { type: "update_node", id: entry.nodeId,
                    ...(entry.patch.title !== undefined ? { title: entry.patch.title } : {}),
                    metadata: { ...(node?.metadata || {}), ...entry.patch.metadata } };
            }) as any, { operationId: `shared-asset-metadata:${id}:${crypto.randomUUID()}`, runtimeWrite: true,
                source: { kind: "system", clientId: "production:shared-metadata", label: "同步资产库名称/描述到共享画布" } });
            pushed += entries.length;
        }
        return { pushed };
    }

    /**
     * 画布权威：把源稿已具备、画布尚未绑定的参考图自动补到 Clip 上。
     * 只追加缺失项、回填空的媒体快照，不覆盖也不重排用户已选的绑定；
     * 这样「新加/换资产自动进片」不需要用户手动在画布上绑，也不再把画布当投影的靶子。
     */
    autoBindClipReferences(id: string, targets: string[] = []) {
        const current = this.get(id), director = current.draft.director;
        const canvasId = this.episodeInfo(id).canvasId;
        const project = canvasId && this.db.getCanvasProject(canvasId);
        if (!director || !project) return { updated: 0 };
        const source = director.source as Record<string, any>;
        const shots = Array.isArray(source.shots) ? source.shots as Array<Record<string, any>> : [];
        const wanted = new Set(targets.map(target => String(target).replace(/^segment:/, "")));
        const ops: CanvasOperation[] = [];
        for (const group of current.draft.clipGroups) {
            if (wanted.size && !wanted.has(group.id)) continue;
            const node = (project.nodes as any[]).find(item => item.id === group.nodeId);
            const segment = group.segmentId && node?.metadata?.segments?.find((clip: any) => clip.id === group.segmentId);
            if (!segment) continue;
            const derived = deriveSegmentReferenceBindings(source, director, group.id, group.shotIds || [], shots);
            // 单一数据源：补绑前先过覆写投影。画布已有行（mergeAutoReferenceBindings 的 existing）
            // 保留不动；派生 incoming 先剔除已删图再合并，否则生成前补绑会把删掉的场景图加回来。
            const incomingHolder = applySegmentReferenceOverrides(
                { referenceBindings: derived.bindings.map(binding => ({ ...binding })) }, source.segments, group.id);
            const merged = mergeAutoReferenceBindings(segment.referenceBindings, incomingHolder.referenceBindings);
            if (!referenceBindingsChanged(segment.referenceBindings, merged)) continue;
            ops.push({
                type: "update_h3_segment", nodeId: group.nodeId, segmentId: group.segmentId,
                patch: { referenceBindings: merged, referenceOrder: merged.map(binding => String(binding.id || "")).filter(Boolean) },
            } as CanvasOperation);
        }
        if (!ops.length) return { updated: 0 };
        this.db.applyCanvasProjectOperations(canvasId!, undefined, ops, {
            operationId: `auto-bind:${id}:${crypto.randomUUID()}`, runtimeWrite: true,
            source: { kind: "system", clientId: "production:auto-bind", label: "自动补绑参考图" },
        });
        return { updated: ops.length };
    }

    /**
     * 制作台侧检验（替代 draft→canvas 的绑定同步）：
     * 只读比对「源稿应绑的资产」与「画布 Clip 实际绑定」，把差异报给制作台，绝不改画布。
     */
    referenceAudit(id: string, targets: string[] = []) {
        const current = this.get(id), director = current.draft.director;
        const canvasId = this.episodeInfo(id).canvasId;
        const project = canvasId && this.db.getCanvasProject(canvasId);
        if (!director || !project) return { ok: false, code: "NO_PRODUCTION_OR_CANVAS", clips: 0, issues: [] as Array<Record<string, string>> };
        const source = director.source as Record<string, any>;
        const shots = Array.isArray(source.shots) ? source.shots as Array<Record<string, any>> : [];
        const wanted = new Set(targets.map(target => String(target).replace(/^segment:/, "")));
        const issues: Array<Record<string, string>> = [];
        let clips = 0;
        for (const group of current.draft.clipGroups) {
            if (wanted.size && !wanted.has(group.id)) continue;
            const node = (project.nodes as any[]).find(item => item.id === group.nodeId);
            const segment = group.segmentId && node?.metadata?.segments?.find((clip: any) => clip.id === group.segmentId);
            if (!segment) { issues.push({ clipId: group.id, code: "CLIP_NOT_ON_CANVAS", message: "制作稿有该段，画布上没有对应 Clip（结构未投影）" }); continue; }
            clips++;
            const derived = deriveSegmentReferenceBindings(source, director, group.id, group.shotIds || [], shots);
            // 单一数据源：审计的期望集同样过覆写投影。已删场景图不算缺绑，已换图以 additions 的新图为准。
            const expectedHolder = applySegmentReferenceOverrides(
                { referenceBindings: derived.bindings.map(binding => ({ ...binding })) }, source.segments, group.id);
            const expected = new Map<string, Record<string, any>>(expectedHolder.referenceBindings
                .map((binding: any) => [String(binding.assetId || binding.id || ""), binding] as [string, Record<string, any>]));
            const actual = (Array.isArray(segment.referenceBindings) ? segment.referenceBindings as Array<Record<string, any>> : [])
                .filter(binding => binding?.enabled !== false);
            const actualByAsset = new Map(actual.map(binding => [String(binding.assetId || binding.id || ""), binding]));
            // 角色组（多造型）绑定是正式字段 h3CharacterGroups 的派生视图：合成 assetId 不在源资产计划里，
            // 但它合法地按镜头选了同一角色的另一套造型。按 subjectId/角色节点关联，并校验 storageKey
            // 属于该角色节点 characterImages 目录，避免把合法造型误报为缺绑/未知资产。
            const characterLooks = new Map<string, Set<string>>();
            for (const node of (project.nodes as Array<Record<string, any>>)) {
                if (String(node.type || "") !== "character") continue;
                const meta = record(node.metadata);
                const keys = (Array.isArray(meta.characterImages) ? meta.characterImages : [])
                    .map((img: any) => String(record(img).storageKey || record(img).url || "")).filter(Boolean);
                const top = String(meta.storageKey || "");
                if (top) keys.push(top);
                if (keys.length) characterLooks.set(String(node.id || ""), new Set(keys));
            }
            const groupBindings = actual.filter(binding => String(binding.groupId || "").trim());
            const matchedExpected = new Set<string>();
            // 找到源派生主图所属的角色节点：一个 character 节点的造型目录含该 storageKey 即归属该角色。
            const nodeOwningKey = (key: string) => {
                if (!key) return "";
                for (const [nodeId, keys] of characterLooks) if (keys.has(key)) return nodeId;
                return "";
            };
            for (const [assetId, binding] of expected) {
                // 资产键在不同链路可能带实体后缀（asset-x vs asset-x-<hash>），媒体真值（storageKey）一致即视为已绑定。
                let current = actualByAsset.get(assetId)
                    || actual.find(item => binding.storageKey && String(item.storageKey || "") === String(binding.storageKey));
                // 造型绑定：源派生主图与造型图属于同一角色节点、且造型图在该节点造型目录内，视为该角色的合法造型覆盖。
                if (!current) {
                    const ownerNode = nodeOwningKey(String(binding.storageKey || ""));
                    const look = ownerNode && groupBindings.find(item => String(item.sourceNodeId || "") === ownerNode
                        && characterLooks.get(ownerNode)?.has(String(item.storageKey || "")));
                    if (look) { current = look; matchedExpected.add(assetId); }
                }
                if (!current) { issues.push({ clipId: group.id, assetId, code: "MISSING_BINDING", message: `画布未绑定 ${binding.label || assetId}（源稿已有可用参考图）` }); continue; }
                const want = String(binding.storageKey || ""), have = String(current.storageKey || "");
                if (!have) issues.push({ clipId: group.id, assetId, code: "EMPTY_MEDIA", message: `${binding.label || assetId} 绑定了但还没有可用媒体` });
                else if (want && have !== want && !matchedExpected.has(assetId)) issues.push({ clipId: group.id, assetId, code: "STALE_MEDIA", message: `${binding.label || assetId} 画布绑的是旧图（画布 ${have.slice(0, 18)}…，源稿 ${want.slice(0, 18)}…）` });
            }
            for (const [assetId, binding] of actualByAsset) if (!expected.has(assetId)
                && !matchedExpected.has(assetId)
                && !String(binding.groupId || "").trim()
                && ![...expected.values()].some(item => item.storageKey && String(item.storageKey) === String(binding.storageKey || ""))) {
                issues.push({ clipId: group.id, assetId, code: "UNKNOWN_ASSET", message: `画布绑定了源稿资产计划之外的 ${binding.label || assetId}（手动参考，按画布执行）` });
            }
            const promptPictures = (String(segment.prompt || "").match(/<\s*Picture\s*\d+\s*>/gi) || []).length;
            if (actual.length && !promptPictures) issues.push({ clipId: group.id, code: "PROMPT_MISSING_PICTURE", message: `段内有 ${actual.length} 张参考图，但提示词没有 <Picture N> 引用` });
        }
        const blocking = issues.filter(issue => ["CLIP_NOT_ON_CANVAS", "MISSING_BINDING", "EMPTY_MEDIA", "STALE_MEDIA"].includes(issue.code));
        // 资产库 ↔ 共享画布：名称/描述/造型提示词漂移与共享节点缺失都必须在制作台可见，
        // 否则「库里改了名、画布没变」或「画布节点被删、库里还挂着」只能靠用户自己发现。
        for (const plan of clipRows(director.source?.asset_plan).filter(item => item.sharedSource)) {
            const sharedProjectId = String(plan.sharedSource.sourceProjectId || ""), nodeId = String(plan.sharedSource.sourceNodeId || "");
            const sharedProject = this.db.getCanvasProject(sharedProjectId);
            const node = (sharedProject?.nodes as Array<Record<string, any>> || []).find(item => String(item.id) === nodeId);
            if (!node) { issues.push({ clipId: "", assetId: String(plan.id || plan.asset_id || ""), code: "SHARED_NODE_MISSING", message: `资产 ${plan.asset_name || plan.id} 的共享节点已不存在（${nodeId}）` }); continue; }
            const diff = diffSharedAssetMetadata(plan as Record<string, any>, node);
            const drift = [...Object.keys(diff.push), ...Object.keys(diff.pull)];
            if (drift.length) issues.push({ clipId: "", assetId: String(plan.id || plan.asset_id || ""), code: "SHARED_METADATA_DRIFT", message: `资产 ${plan.asset_name || plan.id} 的 ${drift.join("/")} 在资产库与共享画布不一致${diff.conflict ? "（双方都改过，需人工确认）" : ""}` });
        }
        return { ok: blocking.length === 0, clips, issues };
    }

    canvasExecution(id: string, targets: string[], expectedCanvasRevision?: number): CanvasExecutionSnapshot {
        return this.readCanvasExecution(id, targets, this.get(id), expectedCanvasRevision);
    }

    private readCanvasExecution(id: string, targets: string[], current: ProductionRecord, expectedCanvasRevision?: number): CanvasExecutionSnapshot {
        const linked = this.linked(id); if (linked) return linked.service.readCanvasExecution(linked.id, targets, current, expectedCanvasRevision);
        const canvasId = this.episodeInfo(id).canvasId;
        const project = canvasId && this.db.getCanvasProject(canvasId);
        if (!project) throw new Error("制作对象未关联可用画布");
        if (expectedCanvasRevision !== undefined && expectedCanvasRevision > Number(project.revision)) throw new Error("请求画布基线晚于当前画布版本");
        const snapshot = captureCanvasInputs(project, current.draft, targets, record(this.db.getSetting(H3_DEFAULTS_KEY)), key => this.db.getMediaFile(key));
        if (!this.isSharedAssetCanvas(id) && current.draft.director) {
            const plans = new Map((Array.isArray(current.draft.director.source.asset_plan) ? current.draft.director.source.asset_plan : []).map(item => [String(item.asset_id || item.id || ""), item]));
            for (const blocked of snapshot.blockedTargets) {
                const assetId = blocked.targetId.startsWith("asset:") ? blocked.targetId.slice("asset:".length) : "";
                const plan = plans.get(assetId);
                if (assetId && plan?.canvas_scope === "shared" && !plan?.sharedSource) {
                    blocked.code = "SHARED_SOURCE_REQUIRED";
                    blocked.message = `共享资产 ${assetId} 尚未选择同剧目共享节点`;
                }
            }
        }
        return snapshot;
    }

    private canvasBatchCandidate(id: string, current: ProductionRecord, input: DirectorRunStart) {
        // 乐观锁放行（last-write-wins）：客户端过期 revision 不再拦截，版本号继续自增。
        const director = current.draft.director;
        if (!director) throw new Error("生产对象缺少导演登记信息");
        // 生成前先把源稿已具备、画布尚未绑定的参考图补到 Clip 上（画布权威 + 自动补缺）。
        try { this.autoBindClipReferences(id, input.targets); } catch { /* 补绑失败不阻断生成，制作台侧检验会暴露差异 */ }
        try { this.pushSharedAssetMetadata(id); } catch { /* 共享节点不可写时保留制作稿，审计会报漂移 */ }
        const executionSnapshot = this.canvasExecution(id, input.targets, input.expectedCanvasRevision);
        const draftReadiness = this.formalWorkflowReadiness(id, "draft");
        const readinessById = new Map(draftReadiness.targets.map(target => [target.id, target]));
        const missingMedia: ProductionDiagnostic[] = input.targets.flatMap(targetId => productionMediaDependencyBlockers(readinessById.get(targetId)).map(message => ({
            code: "PRODUCTION_MEDIA_DEPENDENCY", path: "targets", targetId, message, severity: "error" as const, blockingActions: ["generate"],
        })));
        if (missingMedia.length) throw new ProductionValidationError(missingMedia);
        if (input.expectedPlanHash && input.expectedPlanHash !== executionSnapshot.planHash) throw new Error("生成预检已过期，请刷新当前输入");
        for (const batch of this.listBatches(id)) if (["pending", "running", "paused", "awaiting_review"].includes(batch.status) && batch.targets.some(target => input.targets.includes(target))) {
            throw new ProductionValidationError([{ code: "TARGET_OCCUPIED", path: "targets", message: `目标已由运行 ${batch.runId} 占用`, severity: "error", blockingRun: { runId: batch.runId, status: batch.status, taskIds: batch.submitted.map(item => item.taskId) } }]);
        }
        if (!executionSnapshot.targets.length) throw new ProductionValidationError(executionSnapshot.blockedTargets.map(item => ({ ...item, path: "targets", severity: "error" as const })));
        const selectedTargets = executionSnapshot.targets.map(target => target.id);
        const plan: ProductionImpact = { changedSceneIds: [], affectedShotIds: [], imageShotIds: [], clipGroupIds: [], missingAssetNodeIds: [], assetIds: [] };
        for (const target of selectedTargets) {
            if (target.startsWith("segment:")) plan.clipGroupIds.push(target.slice(8));
            else if (target.startsWith("frame:")) plan.imageShotIds.push(target.slice(6));
            else plan.assetIds!.push(target.slice(6));
        }
        let nextDraft: EpisodeProductionData | undefined;
        if (input.workId) {
            nextDraft = structuredClone(current.draft);
            const [kind, ...parts] = selectedTargets[0].split(":");
            const targetId = parts.join(":");
            const targetKind = kind === "segment" ? "segment" as const : kind === "frame" ? "keyframe" as const : "asset" as const;
            const sameWork = director.workflow.currentWork?.workId === input.workId ? director.workflow.currentWork : undefined;
            nextDraft.director!.workflow.currentWork = { ...(sameWork || {}), workId: input.workId, module: targetKind === "segment" ? "model" : "assets", action: "produce", targetKind, targetId,
                runId: input.runId, inputRevision: current.revision + 1, sourceHash: director.sourceHash };
        }
        return { selectedTargets, plan, workflow: director.workflow, runSettings: current.draft.settings, nextDraft, director, executionSnapshot };
    }

    private batchCandidate(episodeId: string, current: ProductionRecord, input: DirectorRunStart) {
            if (input.inputBasis === "canvas") return this.canvasBatchCandidate(episodeId, current, input);
            // 乐观锁放行（last-write-wins）：客户端过期 revision 不再拦截，版本号继续自增。
            if (current.publishedVersion !== input.version || !current.published?.director) throw new Error("请先发布当前 Acheng 制作稿");
            this.assertCurrentDirectorFormat(current.published.director);
            const currentWork = current.draft.director?.workflow.currentWork;
            if (input.workId && currentWork?.workId !== input.workId) throw new Error("runId 必须关联当前正式 currentWork");
            const executionSignature = (value: NonNullable<EpisodeProductionData["director"]>) => ({
                sourceHash: value.sourceHash, engine: value.engine, artifacts: value.artifacts,
                assets: Object.fromEntries(Object.entries(value.assets).map(([id, item]) => [id, { nodeId: item.nodeId, storageKey: item.storageKey, sha256: item.sha256, version: item.version, status: item.status }])),
                shotInputs: value.shotInputs, boundaries: value.boundaries,
            });
            const diagnostics: ProductionDiagnostic[] = [];
            if (!current.draft.director) throw new ProductionValidationError([{ code: "DIRECTOR_SOURCE_MISSING", path: "director", message: "缺少正式导演源稿。", severity: "error" }]);
            let changedExecution = fingerprint(executionSignature(current.draft.director)) !== fingerprint(executionSignature(current.published.director));
            if (changedExecution && current.draft.settings.parallelScenes) {
                const targetIds = input.targets.map(target => target.slice(target.indexOf(":") + 1));
                try { changedExecution = compilationScopeInput(current.draft.director, { targetIds }).inputHash !== compilationScopeInput(current.published.director, { targetIds }).inputHash; }
                catch { changedExecution = true; }
            }
            if (changedExecution) diagnostics.push({ code: "COMPILATION_STALE", path: "director", message: "当前目标的制作输入或引用已变化；请先编译并发布。", severity: "error" });
            const workflow = current.draft.director.workflow;
            const mediaMode = workflow.mediaProductionMode || "per_item";
            if (mediaMode === "prompt_only") diagnostics.push({ code: "MEDIA_MODE_PROMPT_ONLY", path: "director.workflow.mediaProductionMode", message: "当前设置为仅提示词，切换媒体生产模式后才能提交生成。", severity: "error", nextAction: { action: "configure", message: "根据用户生成意图确认并保存媒体生产模式；不要直接重试。" } });
            if (mediaMode === "per_item" && input.targets.length !== 1) diagnostics.push({ code: "TARGET_SCOPE_INVALID", path: "request.targets", message: "逐项生成模式每批只能选择一个生产对象。", severity: "error" });
            const ready = this.workflowReadiness(episodeId, "published");
            const targets = new Map(ready.targets.map(item => [item.id, item]));
            const expandedTargets = new Set(input.targets);
            const segmentItems = Array.isArray(current.published.director.source.segments) ? current.published.director.source.segments.map(record) : [];
            const boundaryMap = new Map(current.published.director.boundaries.map(item => [item.from, item]));
            for (const id of input.targets) {
                if (!id.startsWith("segment:")) continue;
                const segmentId = id.slice("segment:".length);
                let index = segmentItems.findIndex(item => String(item.id || "") === segmentId);
                if (index < 0) continue;
                let start = index, end = index;
                while (start > 0 && boundaryMap.get(String(segmentItems[start - 1].id))?.motionContext) start--;
                while (end < segmentItems.length - 1 && boundaryMap.get(String(segmentItems[end].id))?.motionContext) end++;
                for (const segment of segmentItems.slice(start, end + 1)) expandedTargets.add(`segment:${String(segment.id)}`);
            }
            const selectedTargets = [...expandedTargets];
            const missing = selectedTargets.filter(id => !targets.has(id));
            for (const targetId of missing) diagnostics.push({ code: "TARGET_NOT_FOUND", path: "request.targets", targetId, message: `生产目标不存在：${targetId}`, severity: "error" });
            const selectedTargetSet = new Set(selectedTargets);
            const activeBatches = this.listBatches(episodeId).filter(batch => ["pending", "running", "paused", "awaiting_review"].includes(batch.status));
            for (const batch of activeBatches.filter(batch => batch.targets.some(id => selectedTargetSet.has(id)))) {
                const awaitingReview = batch.status === "awaiting_review";
                const message = awaitingReview
                    ? "已有媒体生成成功但尚待审核，暂停不会释放目标。请读取该运行并查看原结果；继续沿用时完成审核，要重做时先按用户意图退回旧结果，待无在途任务且原运行结束后再用新 runId 启动"
                    : "请读取并恢复原运行；暂停仍保留目标占用，不要换 runId 重试";
                diagnostics.push({ code: awaitingReview ? "TARGET_AWAITING_REVIEW" : "TARGET_OCCUPIED", path: "request.targets", message: `所选生产目标已由运行 ${batch.runId} 占用；${message}`, severity: "error",
                    blockingRun: { runId: batch.runId, status: batch.status, taskIds: batch.submitted.map(item => item.taskId) },
                    nextAction: { action: awaitingReview ? "review" : "read_run", message, tool: "production_get_batch", input: { kind: this.projectScope ? "canvas" : "episode", id: episodeId, runId: batch.runId } } });
            }
            for (const target of selectedTargets.flatMap(id => targets.has(id) ? [targets.get(id)!] : []).filter(item => item.status !== "ready"
                && !(item.status === "complete" && item.executionTargets?.some(id => selectedTargetSet.has(id) && targets.get(id)?.status === "ready")))) {
                diagnostics.push({ code: target.status === "needs_review" ? "TARGET_NEEDS_REVIEW" : "TARGET_DEPENDENCY_BLOCKED", path: "request.targets", targetId: target.id,
                    message: `${target.title}：${target.blockers.join("；") || target.notice || target.status}`, severity: "error",
                    nextAction: { action: target.status === "needs_review" ? "review" : "correct_source", message: target.blockers.join("；") || target.notice || "读取目标就绪状态并补齐依赖。" } });
            }
            if (diagnostics.length) throw new ProductionValidationError(diagnostics);
            const director = current.published.director;
            const plan: ProductionImpact = { changedSceneIds: [], affectedShotIds: [], imageShotIds: [], clipGroupIds: [], missingAssetNodeIds: [] };
            for (const id of selectedTargets) {
                const item = targets.get(id)!;
                if (item.kind === "keyframe") plan.imageShotIds.push(item.targetId);
                if (item.kind === "segment") plan.clipGroupIds.push(item.targetId);
            }
            const canvasId = this.episodeInfo(episodeId).canvasId;
            if (!canvasId) throw new Error("制作对象尚未关联画布");
            const artifactTargets = selectedTargets.flatMap(id => {
                const target = targets.get(id)!;
                if (target.kind === "keyframe") return director.shotInputs[target.targetId]?.keyframeAssetId ? [director.shotInputs[target.targetId].keyframeAssetId!] : [];
                return [target.targetId];
            });
            validateDirectorMedia(this.db, canvasId, director, artifactTargets);
            const runSettings = {
                ...current.published.settings, ...current.draft.settings,
                imageModel: current.draft.settings.imageModel || current.published.settings.imageModel,
                h3Model: current.draft.settings.h3Model || current.published.settings.h3Model,
                imageModels: { ...current.published.settings.imageModels, ...current.draft.settings.imageModels },
                h3Models: { ...current.published.settings.h3Models, ...current.draft.settings.h3Models },
            };
            let nextDraft: EpisodeProductionData | undefined;
            if (input.workId) {
                nextDraft = structuredClone(current.draft);
                const activeWork = nextDraft.director!.workflow.currentWork!;
                const workTarget = !activeWork.targetId ? "" : activeWork.targetId.includes(":") ? activeWork.targetId
                    : activeWork.targetKind ? `${activeWork.targetKind === "keyframe" ? "frame" : activeWork.targetKind}:${activeWork.targetId}` : "";
                if (workTarget && !selectedTargetSet.has(workTarget)) throw new Error("当前 currentWork 目标不在授权 run 范围内");
                nextDraft.director!.workflow.currentWork = { ...activeWork, inputRevision: current.revision + 1, sourceHash: nextDraft.director!.sourceHash, runId: input.runId };
            }
            const executionProject = structuredClone(this.db.getCanvasProject(canvasId)!);
            const nodes = executionProject.nodes as any[];
            for (const id of selectedTargets) {
                if (id.startsWith("segment:")) {
                    const group: EpisodeProductionData["clipGroups"][number] | undefined = current.published.clipGroups.find(group => group.id === id.slice(8));
                    const node: any = nodes.find(node => node.id === group?.nodeId);
                    const index = node?.metadata?.segments?.findIndex((segment: any) => segment.id === group?.segmentId);
                    if (group?.segmentId && index >= 0) node.metadata.segments[index] = buildPublishedProductionClip(executionProject, current.published, group, group.segmentId, record(this.db.getSetting(H3_DEFAULTS_KEY)), runSettings, undefined, this.db.resolveEpisodeChapterNumbers(episodeId));
                } else {
                    const assetId = id.startsWith("frame:") ? director.shotInputs[id.slice(6)]?.keyframeAssetId : id.slice(6);
                    const node = nodes.find(node => node.id === director.assets[assetId || ""]?.nodeId);
                    const artifact = director.artifacts.find(artifact => artifact.kind === "image" && artifact.targetId === assetId);
                    if (!node || !artifact) continue;
                    const sourceId = node.metadata?.productionImageInput?.sourceNodeId || node.id;
                    const source = nodes.find(node => node.id === sourceId) || node;
                    const manifest = compiledImageInput(director, artifact, source.id);
                    node.metadata = { ...node.metadata, prompt: artifact.prompt, productionImageInput: manifest, productionImageProjection: undefined };
                    source.metadata = { ...source.metadata, prompt: artifact.prompt, productionImageInput: manifest, productionImageProjection: undefined };
                    executionProject.connections = (executionProject.connections as any[]).filter(edge => edge.toNodeId !== source.id);
                    for (const [order, ref] of artifact.references.entries()) (executionProject.connections as any[]).push({ id: `published:${source.id}:${order}`, fromNodeId: ref.nodeId, toNodeId: source.id, order });
                }
            }
            const captured = captureCanvasInputs(executionProject, current.published, selectedTargets, record(this.db.getSetting(H3_DEFAULTS_KEY)), key => this.db.getMediaFile(key));
            const executionSnapshot = captured.targets.length === selectedTargets.length ? { ...captured, inputBasis: "published" as const } : null;
            return { selectedTargets, plan, workflow, runSettings, nextDraft, director, executionSnapshot };
    }

    startBatch(episodeId: string, raw: unknown): ProductionBatch | Promise<ProductionBatch> {
        const linked = this.linked(episodeId); if (linked) return linked.service.startBatch(linked.id, raw);
        const input = directorRunStartSchema.parse(raw);
        const requestHash = batchRequestHash(input);
        const existing = this.prepare("SELECT * FROM episode_production_batches WHERE episode_id=? AND idempotency_key=?").get(episodeId, input.idempotencyKey) as Record<string, any> | undefined;
        if (existing) {
            if (existing.request_hash !== requestHash) throw new Error("idempotencyKey 已用于不同生产范围");
            return this.batchFromRow(existing);
        }
        const validationBase = this.get(episodeId);
        if (validationBase.archivedAt) throw new ProductionArchivedError(episodeId);
        assertSingleSourceStorage(validationBase);
        const prepared = this.batchCandidate(episodeId, validationBase, input);
        const shouldValidateSource = Boolean(prepared.director && this.checkEngine === assertDirectorEngine);
        if (prepared.director && !shouldValidateSource) this.checkEngine(prepared.director.engine);
        const commitPrepared = () => {
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const prior = this.prepare("SELECT * FROM episode_production_batches WHERE episode_id=? AND idempotency_key=?").get(episodeId, input.idempotencyKey) as Record<string, any> | undefined;
            if (prior) {
                if (prior.request_hash !== requestHash) throw new Error("idempotencyKey 已用于不同生产范围");
                this.db.db.exec("COMMIT");
                return this.batchFromRow(prior);
            }
            const current = this.get(episodeId);
            if (current.revision !== validationBase.revision) throw new ProductionConflictError(current);
            if (current.archivedAt) throw new ProductionArchivedError(episodeId);
            for (const active of this.listBatches(episodeId)) if (["pending", "running", "paused", "awaiting_review"].includes(active.status) && active.targets.some(target => prepared.selectedTargets.includes(target))) {
                throw new ProductionValidationError([{ code: "TARGET_OCCUPIED", path: "targets", message: `目标已由运行 ${active.runId} 占用`, severity: "error", blockingRun: { runId: active.runId, status: active.status, taskIds: active.submitted.map(item => item.taskId) } }]);
            }
            if (prepared.executionSnapshot && this.db.getCanvasProjectRevision(prepared.executionSnapshot.canvasId) !== prepared.executionSnapshot.canvasRevision) throw new Error("画布版本已变化，请重新预检生产批次");
            const { selectedTargets, plan, workflow, runSettings, nextDraft, director, executionSnapshot } = prepared;
            const now = new Date().toISOString();
            const productionRevision = nextDraft ? current.revision + 1 : current.revision;
            if (nextDraft) this.prepare("UPDATE episode_productions SET revision=?, draft_json=?, updated_at=? WHERE episode_id=?")
                .run(productionRevision, JSON.stringify(withoutDirectorProjection(nextDraft)), now, episodeId);
            this.prepare("INSERT INTO episode_production_batches (run_id, episode_id, idempotency_key, request_hash, version, source_revision, status, targets_json, plan_json, engine_json, settings_json, submitted_json, error, pause_requested, created_at, updated_at, execution_snapshot_json) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, '[]', NULL, 0, ?, ?, ?)")
                .run(input.runId, episodeId, input.idempotencyKey, requestHash, input.version, current.revision, JSON.stringify(selectedTargets), JSON.stringify(plan), JSON.stringify(director.engine), JSON.stringify({ ...runSettings, workflow: { ...workflow, runScope: input.scope, currentWorkId: input.workId } }), now, now, executionSnapshot ? JSON.stringify(executionSnapshot) : null);
            const created = this.getBatch(episodeId, input.runId);
            if (!created) throw new Error("生产批次未被当前制作对象持久化");
            this.db.db.exec("COMMIT");
            this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { revision: productionRevision, publishedVersion: input.version, runId: input.runId, status: created!.status } });
            return created!;
        } catch (error) { try { this.db.db.exec("ROLLBACK"); } catch { /* Preserve the original failure after a completed transaction. */ } throw error; }
        };
        if (shouldValidateSource) return this.validateSource(prepared.director!, "generate").then(commitPrepared);
        return commitPrepared();
    }

    getBatch(episodeId: string, runId: string): ProductionBatch | null {
        const linked = this.linked(episodeId); if (linked) return linked.service.getBatch(linked.id, runId);
        this.episode(episodeId);
        const row = this.prepare("SELECT * FROM episode_production_batches WHERE episode_id=? AND run_id=?").get(episodeId, runId) as Record<string, any> | undefined;
        return row ? this.batchFromRow(row) : null;
    }

    resolveCanvasDependency(id: string, runId: string, targetId: string, nodeId: string, taskId: string, storageKey: string): CanvasExecutionSnapshot {
        const linked = this.linked(id); if (linked) return linked.service.resolveCanvasDependency(linked.id, runId, targetId, nodeId, taskId, storageKey);
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const batch = this.getBatch(id, runId), snapshot = batch?.executionSnapshot;
            const target = snapshot?.targets.find(target => target.id === targetId);
            const dependencies = target?.dependencies.filter(dependency => dependency.nodeId === nodeId);
            const task = this.db.getTask(taskId), media = this.db.getMediaFile(storageKey);
            if (!snapshot || !target || !dependencies?.length || !task || task.status !== "succeeded" || !media) throw new Error("前置任务或冻结依赖无效");
            const outputs = [...task.outputs, ...(Array.isArray(task.result?.media) ? task.result.media as any[] : [])];
            if (!outputs.some(output => output.storageKey === storageKey) || !dependencies.every(dep => batch!.submitted.some(item => item.id === dep.targetId && item.taskId === taskId))) throw new Error("媒体不属于本批次精确前置任务");
            for (const dependency of dependencies) {
                if (dependency.taskId && (dependency.taskId !== taskId || dependency.storageKey !== storageKey)) throw new Error("已解析依赖不可替换");
                Object.assign(dependency, { taskId, storageKey, sha256: promptHashBytes(media.filePath) });
            }
            const nodes = snapshot.project.nodes as any[], node = nodes.find(node => node.id === target.nodeId);
            if (target.segmentId) {
                const segment = node?.metadata?.segments?.find((segment: any) => segment.id === target.segmentId);
                for (const dependency of dependencies) {
                    const binding = segment?.referenceBindings?.find((binding: any) => binding.id === dependency.bindingId);
                    if (!binding) throw new Error("冻结 Clip 参考绑定不存在");
                    Object.assign(binding, { storageKey });
                    const catalog = snapshot.project.referenceCatalog as any[] || [];
                    const existing = catalog.find(asset => asset.id === binding.assetId);
                    const asset = { id: binding.assetId, mediaType: "image", sourceNodeId: nodeId, storageKey, sha256: dependency.sha256 };
                    if (existing) Object.assign(existing, asset); else catalog.push(asset);
                    snapshot.project.referenceCatalog = catalog;
                }
            } else {
                const refs = target.command.references || [];
                if (!refs.some(ref => ref.sourceNodeId === nodeId)) refs.push({ id: nodeId, sourceNodeId: nodeId, storageKey, sha256: dependencies[0].sha256, type: "image" });
                const sourceNode = nodes.find(node => node.id === nodeId);
                if (sourceNode) sourceNode.metadata = { ...sourceNode.metadata, storageKey, images: [{ storageKey, id: storageKey }], mainImageId: storageKey };
                target.command.references = refs;
                // Reorder resolved references by the frozen canvas edge order.
                const source = nodes.find(node => node.id === target.sourceNodeId);
                const order = (snapshot.project.connections as any[]).filter(edge => edge.toNodeId === source?.id).sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(edge => edge.fromNodeId);
                refs.sort((a, b) => order.indexOf(String(a.sourceNodeId || a.id)) - order.indexOf(String(b.sourceNodeId || b.id)));
            }
            target.inputHash = inputHash(effectiveTargetInput(snapshot.project, target.nodeId, target.segmentId, snapshot.defaults));
            this.prepare("UPDATE episode_production_batches SET execution_snapshot_json=? WHERE episode_id=? AND run_id=?").run(JSON.stringify(snapshot), id, runId);
            this.db.db.exec("COMMIT");
            return snapshot;
        } catch (error) { this.db.db.exec("ROLLBACK"); throw error; }
    }

    listBatches(episodeId: string): ProductionBatch[] {
        const linked = this.linked(episodeId); if (linked) return linked.service.listBatches(linked.id);
        this.episode(episodeId);
        return (this.prepare("SELECT * FROM episode_production_batches WHERE episode_id=? ORDER BY created_at DESC").all(episodeId) as Array<Record<string, any>>).map(row => this.batchFromRow(row));
    }

    batchForRun(episodeId: string, runId: string): ProductionRun | null {
        const batch = this.getBatch(episodeId, runId);
        return batch ? { episodeId, version: batch.version, runId, targets: batch.targets, engine: batch.engine, settings: batch.settings, executionSnapshot: batch.executionSnapshot, status: batch.status, plan: batch.plan, submitted: batch.submitted, error: batch.error, updatedAt: batch.updatedAt } : null;
    }

    updateBatch(run: ProductionRun, patch: Partial<Pick<ProductionBatch, "status" | "error" | "pauseRequested">> = {}): void {
        const linked = this.linked(run.episodeId); if (linked) return linked.service.updateBatch({ ...run, episodeId: linked.id }, patch);
        if (!run.runId) return this.updateRun(run);
        const batch = this.getBatch(run.episodeId, run.runId);
        if (!batch) throw new Error(`找不到生产运行 ${run.runId}`);
        const status = patch.status || run.status;
        this.prepare("UPDATE episode_production_batches SET status=?, submitted_json=?, error=?, pause_requested=?, updated_at=? WHERE episode_id=? AND run_id=?")
            .run(status, JSON.stringify(run.submitted), patch.error === undefined ? run.error : patch.error, patch.pauseRequested === undefined ? Number(batch.pauseRequested) : Number(patch.pauseRequested), new Date().toISOString(), run.episodeId, run.runId);
        this.events?.publish({ type: "drama-production.updated", entityId: run.episodeId, payload: { revision: batch.sourceRevision, publishedVersion: batch.version, runId: run.runId, status } });
    }

    retireBatch(episodeId: string, runId: string, reason: string): ProductionBatch {
        const linked = this.linked(episodeId); if (linked) return linked.service.retireBatch(linked.id, runId, reason);
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const batch = this.getBatch(episodeId, runId);
            if (!batch) throw new Error(`找不到生产运行 ${runId}`);
            if (["succeeded", "failed", "retired"].includes(batch.status)) { this.db.db.exec("COMMIT"); return batch; }
            if (!["paused", "awaiting_review"].includes(batch.status)) throw new Error("只能结束已暂停或待审核的历史批次");
            for (const item of batch.submitted) {
                const task = this.db.getTask(item.taskId);
                if (!task || !["succeeded", "failed", "cancelled"].includes(task.status)) throw new Error(`批次仍有在途或未知任务：${item.taskId}`);
            }
            const run = this.batchForRun(episodeId, runId);
            if (!run) throw new Error(`找不到生产运行 ${runId}`);
            this.updateBatch(run, { status: "retired", pauseRequested: false, error: `用户结束历史批次：${reason}` });
            const result = this.getBatch(episodeId, runId)!;
            this.db.db.exec("COMMIT");
            return result;
        } catch (error) { this.db.db.exec("ROLLBACK"); throw error; }
    }

    batchPauseRequested(episodeId: string, runId: string): boolean {
        const batch = this.getBatch(episodeId, runId);
        return !batch || batch.pauseRequested || batch.status === "paused";
    }

    pauseBatch(episodeId: string, runId: string): ProductionBatch {
        const linked = this.linked(episodeId); if (linked) return linked.service.pauseBatch(linked.id, runId);
        const batch = this.getBatch(episodeId, runId);
        if (!batch) throw new Error(`找不到生产运行 ${runId}`);
        if (["succeeded", "failed"].includes(batch.status)) throw new Error(`生产运行已结束：${batch.status}`);
        const pending = batch.status === "pending";
        this.prepare("UPDATE episode_production_batches SET status=?, pause_requested=?, updated_at=? WHERE episode_id=? AND run_id=?")
            .run(pending ? "paused" : batch.status, pending ? 0 : 1, new Date().toISOString(), episodeId, runId);
        return this.getBatch(episodeId, runId)!;
    }

    resumeBatch(episodeId: string, runId: string): ProductionBatch {
        const linked = this.linked(episodeId); if (linked) return linked.service.resumeBatch(linked.id, runId);
        const batch = this.getBatch(episodeId, runId);
        if (!batch) throw new Error(`找不到生产运行 ${runId}`);
        if (batch.settings.parallelScenes && batch.status === "running" && batch.pauseRequested) {
            this.prepare("UPDATE episode_production_batches SET pause_requested=0, updated_at=? WHERE episode_id=? AND run_id=?").run(new Date().toISOString(), episodeId, runId);
            return this.getBatch(episodeId, runId)!;
        }
        if (!["paused", "pending", "awaiting_review"].includes(batch.status)) throw new Error(`该生产运行不能继续：${batch.status}`);
        if (this.get(episodeId).archivedAt) throw new ProductionArchivedError(episodeId);
        const settings = batch.settings;
        if (batch.executionSnapshot) {
            this.prepare("UPDATE episode_production_batches SET status='pending', pause_requested=0, settings_json=?, updated_at=? WHERE episode_id=? AND run_id=?").run(JSON.stringify(settings), new Date().toISOString(), episodeId, runId);
            return this.getBatch(episodeId, runId)!;
        }
        const currentProduction = this.get(episodeId);
        let targets = [...batch.targets];
        let plan = { ...batch.plan, imageShotIds: [...batch.plan.imageShotIds], clipGroupIds: [...batch.plan.clipGroupIds], assetIds: [...(batch.plan.assetIds || [])] };
        const workflow = record(batch.settings.workflow);
        if (workflow.runScope === "all_ready" && workflow.mediaProductionMode === "automatic") {
            const readiness = this.workflowReadiness(episodeId, "published");
            const targetMap = new Map(readiness.targets.map(item => [item.id, item]));
            const selected = new Set(targets);
            for (const item of readiness.targets) if (item.status === "ready") selected.add(item.id);
            const current = this.get(episodeId);
            const segments = Array.isArray(current.published?.director?.source.segments) ? current.published.director.source.segments.map(record) : [];
            const boundaries = new Map((current.published?.director?.boundaries || []).map(item => [item.from, item]));
            for (const id of [...selected]) {
                if (!id.startsWith("segment:")) continue;
                const index = segments.findIndex(segment => String(segment.id || "") === id.slice("segment:".length));
                if (index < 0) continue;
                let start = index, end = index;
                while (start > 0 && boundaries.get(String(segments[start - 1].id))?.motionContext) start--;
                while (end < segments.length - 1 && boundaries.get(String(segments[end].id))?.motionContext) end++;
                for (const segment of segments.slice(start, end + 1)) selected.add(`segment:${String(segment.id)}`);
            }
            targets = [...selected];
            const targetSet = new Set(targets);
            const activeBatches = this.prepare("SELECT run_id, targets_json FROM episode_production_batches WHERE episode_id=? AND run_id<>? AND status IN ('pending','running','paused','awaiting_review')").all(episodeId, runId) as Array<{ run_id: string; targets_json: string }>;
            const overlappingBatch = activeBatches.find(active => JSON.parse(active.targets_json).some((id: string) => targetSet.has(id)));
            if (overlappingBatch) throw new Error(`自动运行需要的目标已由运行 ${overlappingBatch.run_id} 占用；该批次保持待恢复状态`);
            for (const id of targets) {
                const item = targetMap.get(id);
                if (!item) continue;
                if (item.kind === "keyframe" && !plan.imageShotIds.includes(item.targetId)) plan.imageShotIds.push(item.targetId);
                if (item.kind === "segment" && !plan.clipGroupIds.includes(item.targetId)) plan.clipGroupIds.push(item.targetId);
                if (item.kind === "asset" && !plan.assetIds?.includes(item.targetId)) plan.assetIds?.push(item.targetId);
            }
        }
        this.prepare("UPDATE episode_production_batches SET status='pending', version=?, targets_json=?, plan_json=?, settings_json=?, pause_requested=0, error=NULL, updated_at=? WHERE episode_id=? AND run_id=?")
            .run(currentProduction.publishedVersion, JSON.stringify(targets), JSON.stringify(plan), JSON.stringify(settings), new Date().toISOString(), episodeId, runId);
        return this.getBatch(episodeId, runId)!;
    }

    pendingBatches() {
        return this.prepare("SELECT episode_id AS owner_id, run_id FROM episode_production_batches WHERE status IN ('pending','running') ORDER BY updated_at").all()
              .flatMap(row => { const item = row as { owner_id: string; run_id: string }; if (this.linked(item.owner_id)) return []; const batch = this.getBatch(item.owner_id, item.run_id); return batch ? [batch] : []; });
    }

    versions(episodeId: string): Array<{ version: number; stage: string; impact: ProductionImpact; createdAt: string }> {
        const linked = this.linked(episodeId); if (linked) return linked.service.versions(linked.id);
        this.episode(episodeId);
        return this.prepare("SELECT version, stage, impact_json, created_at FROM episode_production_versions WHERE episode_id = ? ORDER BY version DESC").all(episodeId)
            .map((row) => { const item = row as { version: number; stage: string; impact_json: string; created_at: string }; return { version: item.version, stage: item.stage, impact: JSON.parse(item.impact_json) as ProductionImpact, createdAt: item.created_at }; });
    }

    version(episodeId: string, version: number): { version: number; stage: string; snapshot: EpisodeProductionData; impact: ProductionImpact; createdAt: string } {
        const linked = this.linked(episodeId); if (linked) return linked.service.version(linked.id, version);
        this.episode(episodeId);
        const row = this.prepare("SELECT * FROM episode_production_versions WHERE episode_id = ? AND version = ?").get(episodeId, version) as { version: number; stage: string; snapshot_json: string; impact_json: string; created_at: string } | undefined;
        if (!row) throw new Error("找不到制作稿版本");
        const snapshot = episodeProductionHistoryDataSchema.parse(JSON.parse(row.snapshot_json)) as EpisodeProductionData;
        if (snapshot.director && !isSubjectPromptAssembly(snapshot.director.source)) throw new ProductionValidationError([{ code: "UNSUPPORTED_PRODUCTION_FORMAT", path: "version.snapshot.director.source", message: "旧版发布快照只能通过生产源稿维护命令检查。", severity: "error" }]);
        return { version: row.version, stage: row.stage, snapshot, impact: JSON.parse(row.impact_json) as ProductionImpact, createdAt: row.created_at };
    }

    /** 只读原始版本快照行。刻意不经过 episodeProductionHistoryDataSchema，避免旧版 director.source 被校验拒绝；对比只读 JSON 原文。 */
    private rawVersionRows(episodeId: string): Array<{ version: number; stage: string; created_at: string; snapshot_json: string }> {
        const linked = this.linked(episodeId); if (linked) return linked.service.rawVersionRows(linked.id);
        this.episode(episodeId);
        return this.prepare("SELECT version, stage, created_at, snapshot_json FROM episode_production_versions WHERE episode_id = ? ORDER BY version DESC").all(episodeId) as Array<{ version: number; stage: string; created_at: string; snapshot_json: string }>;
    }

    /** 版本摘要里的成片时长真值回调：finalResource.storageKey → media_files.duration_ms（查不到返回 null，不编造）。 */
    private mediaDurationLookup(): MediaDurationLookup {
        return (storageKey) => {
            const media = this.db.getMediaFile(String(storageKey || ""));
            return typeof media?.durationMs === "number" && Number.isFinite(media.durationMs) && media.durationMs > 0 ? media.durationMs : null;
        };
    }

    /** 版本列表：版本号/stage/时间 + 从 snapshot_json 真派生的摘要（镜头/段/提示词/成片 storageKey/时长等）。
     *  clipVideoCount 来自 clip_video_versions 表的真计数（countClipVideoVersions），不是快照推断；
     *  同一真值同时放在 summary 内与条目顶层（summary 供摘要消费方，顶层保留既有契约）。 */
    versionCompareList(episodeId: string): Array<VersionRef & { summary: VersionSnapshotSummary & { clipVideoCount: number }; clipVideoCount: number }> {
        const counts = countClipVideoVersions(this.db, episodeId);
        const lookup = this.mediaDurationLookup();
        return this.rawVersionRows(episodeId).map((row) => {
            const clipVideoCount = counts.get(row.version) ?? 0;
            return {
                version: row.version, stage: row.stage, createdAt: row.created_at,
                summary: { ...summarizeVersionSnapshot(JSON.parse(row.snapshot_json) as unknown, lookup), clipVideoCount },
                clipVideoCount,
            };
        });
    }

    /** 两版本结构化对比。全部字段源自两份 snapshot_json；版本不存在时抛错（HTTP 层映射为 404）。 */
    versionCompare(episodeId: string, v1: number, v2: number): VersionDiff {
        for (const [label, value] of [["v1", v1], ["v2", v2]] as const) {
            if (!Number.isInteger(value) || value < 1) throw new Error(`${label} 必须为已发布正整数版本`);
        }
        const rows = this.rawVersionRows(episodeId);
        const fromRow = rows.find((row) => row.version === v1);
        const toRow = rows.find((row) => row.version === v2);
        if (!fromRow) throw new Error(`找不到制作稿版本 v${v1}`);
        if (!toRow) throw new Error(`找不到制作稿版本 v${v2}`);
        const clipVideos = readClipVideoVersions(this.db, episodeId, [v1, v2]);
        const lookup = this.mediaDurationLookup();
        return compareVersionSnapshots(episodeId, {
            version: v1, stage: fromRow.stage, createdAt: fromRow.created_at, snapshot: JSON.parse(fromRow.snapshot_json) as unknown, lookupMediaDurationMs: lookup,
        }, {
            version: v2, stage: toRow.stage, createdAt: toRow.created_at, snapshot: JSON.parse(toRow.snapshot_json) as unknown, lookupMediaDurationMs: lookup,
        }, clipVideos.get(v1) ?? [], clipVideos.get(v2) ?? []);
    }

    /** 当前画布逐clip成片真值（实时读段 resultStorageKey），供与某版本记录做诚实对比。 */
    currentClipVideos(episodeId: string) { return captureCanvasClipVideos(this.db, episodeId); }
    /** 已写好提示词的段数（画布 Clip 真值），供列表「提示词 N/M」分子使用。 */
    canvasPromptReady(episodeId: string) { return captureCanvasPromptReady(this.db, episodeId); }

    /** 指定版本已记录的逐clip成片真值；旧版本无记录返回空数组。 */
    clipVideosAtVersion(episodeId: string, version: number) { return readClipVideoVersions(this.db, episodeId, [version]).get(version) ?? []; }

    exportMarkdown(episodeId: string, stage: "script" | "shots" | "director", version?: number) {
        const current = this.get(episodeId);
        const targetVersion = version ?? current.publishedVersion;
        if (!targetVersion) throw new Error("尚无可导出的发布版本");
        const snapshot = this.version(episodeId, targetVersion).snapshot;
        if (stage === "director") return { fileName: `${episodeId}-director-v${targetVersion}.json`, markdown: JSON.stringify(snapshot.director, null, 2) };
        const lines = [`# ${stage === "script" ? "分场剧本" : "镜头表"}`, ``, `分集：${episodeId} · 制作稿 v${targetVersion}`, ``];
        if (stage === "script") snapshot.scenes.forEach((scene, index) => {
            lines.push(`## 场 ${index + 1} · ${scene.heading || scene.id}`, ``, `场次 ID：${scene.id} · ${scene.location} · ${scene.timeOfDay}`, ``);
            for (const block of scene.blocks) lines.push(block.kind === "dialogue" ? `**${block.speaker || "人物"}**（${block.id}）` : `动作（${block.id}）`, ``, block.text, ``);
        });
        else snapshot.shots.forEach((shot, index) => {
            const group = snapshot.clipGroups.find((item) => item.shotIds.includes(shot.id));
            lines.push(`## 镜 ${index + 1} · ${shot.title || shot.id}`, ``, `镜头 ID：${shot.id} · 场次 ID：${shot.sceneId} · ${shot.duration}s`, ``, `画面：${shot.visual}`, ``, `机位：${shot.camera}`, ``, `起始：${shot.openingState}`, ``, `结束：${shot.endingState}`, ``, `声音：${shot.sound}`, ``, `资产节点：${shot.assetNodeIds.join(", ") || "无"}`, ``, `关键帧策略：${shot.keyframePolicy} · 节点：${snapshot.keyframes[shot.id]?.nodeId || "未绑定"}`, ``, `Clip：${group?.nodeId || "未绑定"}/${group?.segmentId || "未绑定"}`, ``);
        });
        return { fileName: `${episodeId.replace(/[^A-Za-z0-9_-]/g, "_")}-${stage}-v${targetVersion}.md`, markdown: lines.join("\n") };
    }

    private defaultMissingShotTimeline(source: Record<string, any>) {
        if (source.ledger?.contract_version !== 2 || !Array.isArray(source.shots)) return false;
        const ledger = source.ledger as Record<string, any>;
        let changed = false;
        let timelineRows = clipRows(ledger.timelines);
        if (!timelineRows.some(row => String(row.id || "") === "main")) {
            if (!timelineRows.length) { ledger.timelines = [{ id: "main", start_frame: 0 }]; timelineRows = clipRows(ledger.timelines); changed = true; }
        }
        const timelineIds = timelineRows.map(row => String(row.id || "")).filter(Boolean);
        const defaultTimelineId = timelineIds.includes("main") ? "main" : timelineIds[0] || "main";
        const nextOrder = new Map<string, number>(), occupied = new Map<string, Set<number>>();
        for (const shot of clipRows(source.shots)) {
            const timelineId = String(shot.timeline_id || defaultTimelineId);
            if (shot.timeline_id !== timelineId) { shot.timeline_id = timelineId; changed = true; }
            const used = occupied.get(timelineId) || new Set<number>();
            let storyOrder = Number.isInteger(shot.story_order) && shot.story_order >= 0 ? Number(shot.story_order) : nextOrder.get(timelineId) || 0;
            if (!Number.isInteger(shot.story_order) || shot.story_order < 0) {
                while (used.has(storyOrder)) storyOrder += 1;
                shot.story_order = storyOrder; changed = true;
            }
            used.add(storyOrder); occupied.set(timelineId, used);
            nextOrder.set(timelineId, Math.max(nextOrder.get(timelineId) || 0, storyOrder + 1));
        }
        return changed;
    }

    private simulateEditedCandidate(episodeId: string, input: ProductionEdit, sceneRuntime = false, overwriteCompiledPromptTargets?: ReadonlySet<string>) {
        const canvasCommits: CanvasCommit[] = [];
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const current = this.get(episodeId);
            if (current.archivedAt) throw new ProductionArchivedError(episodeId);
            if (input.expectedRevision != null && input.expectedRevision > current.revision) throw new ProductionConflictError(current);
            assertSingleSourceStorage(current);
            this.ensureSourceLifecycleBaseline(episodeId, current);
            const candidate = this.editedCandidate(episodeId, current, input, canvasCommits, sceneRuntime, undefined, overwriteCompiledPromptTargets);
            this.db.db.exec("ROLLBACK");
            return candidate;
        } catch (error) { try { this.db.db.exec("ROLLBACK"); } catch { /* Preserve the simulation failure. */ } throw error; }
    }

    /**
     * 写入失败必须能照着改：给出第几个操作、哪个字段、多了哪些键。
     * 过去直接把 zod 的长路径串拼进 message，再被出口截成 `director.source.shots.14.sub…`，
     * agent 只能在同一 revision 上原样重提。这里只产出可执行短句 + 结构化字段。
     */
    private editOperationFailure(operation: unknown, index: number, error: unknown) {
        const type = String((operation as { type?: unknown } | undefined)?.type || "unknown");
        const raw = (error as { issues?: unknown } | undefined)?.issues;
        const issues = Array.isArray(raw) ? raw as Array<{ code?: string; keys?: string[]; path?: Array<string | number>; message?: string }> : [];
        const unexpectedKeys = issues.flatMap(issue => issue.code === "unrecognized_keys" && Array.isArray(issue.keys) ? issue.keys : []);
        const paths = issues.map(issue => (issue.path || []).map(String).filter(Boolean).join(".")).filter(Boolean);
        const fieldPath = paths[0] || "";
        const first = issues.find(issue => issue.code !== "unrecognized_keys");
        const message = unexpectedKeys.length
            ? `第 ${index} 个操作（${type}）${fieldPath ? `的 ${fieldPath} ` : ""}含未允许字段：${unexpectedKeys.join("、")}；删掉这几个字段后按原 operationId 重提，不用重读合同。`
            : issues.length
                ? `第 ${index} 个操作（${type}）${fieldPath ? `的 ${fieldPath} ` : ""}${first?.message || issues[0].message || "字段不合法"}；只改这一处后按原 operationId 重提。`
                : `第 ${index} 个操作（${type}）失败：${error instanceof Error ? error.message : String(error)}`;
        const sourceCode = (error as { code?: unknown } | undefined)?.code;
        const suggestedAction = (error as { suggestedAction?: unknown } | undefined)?.suggestedAction;
        return { message: message.slice(0, 400), opIndex: index, opType: type, ...(fieldPath ? { fieldPath } : {}), ...(unexpectedKeys.length ? { unexpectedKeys } : {}), ...(typeof sourceCode === "string" && sourceCode ? { code: sourceCode } : {}), ...(suggestedAction && typeof suggestedAction === "object" ? { suggestedAction } : {}) };
    }

    private editedCandidate(episodeId: string, record: ProductionRecord, input: ProductionEdit, canvasCommits?: CanvasCommit[], sceneRuntime = false, onStage?: (name: string, durationMs: number) => void, overwriteCompiledPromptTargets?: ReadonlySet<string>) {
            const measure = <T>(name: string, action: () => T): T => {
                const startedAt = performance.now();
                try { return action(); }
                finally { onStage?.(name, Math.round(performance.now() - startedAt)); }
            };
            const draft = measure("candidate_draft_clone", () => structuredClone(record.draft));
            const published = record.published ? measure("candidate_published_clone", () => structuredClone(record.published)) : null;
            const allowMissingSourceEntityCreate = (input.expectedRevision ?? record.revision) >= record.revision;
            const deferredProjectionOps = new Set(["patch_director_source", "set_director_shot_keyframes", "set_director_shot_utterances"]);
            let directorProjectionDirty = false, lastProjectionOperation = -1;
            const flushDirectorProjection = () => {
                if (!directorProjectionDirty) return;
                const operation = input.ops[lastProjectionOperation];
                try { measure("deferred_director_projection", () => projectDirector(draft)); }
                catch (error) {
                    if (error instanceof ProductionValidationError) throw error;
                    console.error("[edit-op-error] op=", operation?.type, "index=", lastProjectionOperation, "msg=", error instanceof Error ? error.message : String(error), "\nSTACK=", error instanceof Error ? (error.stack || "") : "");
                    throw new ProductionValidationError([{ code: "INVALID_OPERATION", ...this.editOperationFailure(operation, lastProjectionOperation, error), path: `request.ops.${lastProjectionOperation}`, targetId: operation && "id" in operation ? String(operation.id) : undefined, severity: "error" }]);
                }
                directorProjectionDirty = false;
            };
            for (const [index, operation] of input.ops.entries()) {
                try {
                const lifecycleDelete = operation.type === "delete_director_asset" ? { entity: "asset" as const, id: String(operation.id || "") }
                    : operation.type === "delete_director_clip" ? { entity: "segment" as const, id: operation.segmentId }
                    : operation.type === "archive_director_scene" ? { entity: "scene" as const, id: operation.sceneId }
                    : operation.type === "edit_director_shot" && operation.action === "delete" ? { entity: "shot" as const, id: operation.shotId }
                    : operation.type === "remove_shared_director_asset" ? { entity: "asset" as const, id: String(operation.id || "") } : undefined;
                if (lifecycleDelete?.id && this.ignoreStaleSourceDelete(episodeId, record.revision, input.expectedRevision ?? record.revision, lifecycleDelete.entity, lifecycleDelete.id)) continue;
                if (operation.type === "patch_director_source" && operation.id && !allowMissingSourceEntityCreate && draft.director) {
                    this.restoreSourceEntityFromLifecycle(episodeId, record.revision, input.expectedRevision ?? record.revision, draft.director, operation.entity, operation.id);
                }
                const deferProjection = deferredProjectionOps.has(operation.type);
                if (directorProjectionDirty && !deferProjection) flushDirectorProjection();
                measure(`operation_${operation.type}`, () => {
                if (operation.type === "restore_archived_scene_results") {
                    if (!published) throw new Error("尚无发布版本，不能核验迁移前 H3 结果");
                    this.restoreArchivedSceneResults(episodeId, record, draft, published, operation, input.operationId, canvasCommits);
                } else if (operation.type === "select_director_result") {
                    this.selectDirectorResult(episodeId, draft, operation, input.operationId, canvasCommits);
                } else if (operation.type === "review_director_asset") {
                    const asset = draft.director?.assets[operation.assetId];
                    if (operation.version === 0 && asset?.generationTaskId) {
                        const task = this.db.getTask(String(asset.generationTaskId));
                        const media = this.db.getMediaFile(operation.storageKey);
                        const outputs = task ? [...task.outputs, ...(Array.isArray(task.result?.media) ? task.result.media as any[] : [])] : [];
                        if (!task || task.status !== "succeeded" || task.nodeId !== operation.nodeId || asset.nodeId !== operation.nodeId || asset.storageKey !== operation.storageKey
                            || draft.director!.sourceHash !== operation.sourceHash || !outputs.some(output => output.storageKey === operation.storageKey) || !media || promptHashBytes(media.filePath) !== operation.sha256) throw new Error("审核对象与本次成功归档任务不一致");
                        Object.assign(asset, { status: operation.verdict, evidence: operation.evidence, sha256: operation.sha256 });
                    } else {
                        if (!published) throw new Error("当前素材缺少可核验的生成来源");
                        this.applyDirectorAssetReview(episodeId, draft, published, operation, record.publishedVersion);
                    }
                } else if (operation.type === "delete_director_asset") {
                    const active = this.listBatches(episodeId).find(batch => ["pending", "running", "paused", "awaiting_review"].includes(batch.status) && batch.targets.includes(`asset:${operation.id}`));
                    if (active) throw new Error(`ASSET_RUN_ACTIVE: 资产正被生产批次 ${active.runId} 使用`);
                    this.apply(episodeId, draft, operation, record.publishedVersion, canvasCommits, deferProjection, allowMissingSourceEntityCreate, overwriteCompiledPromptTargets, sceneRuntime);
                } else this.apply(episodeId, draft, operation, record.publishedVersion, canvasCommits, deferProjection, allowMissingSourceEntityCreate, overwriteCompiledPromptTargets, sceneRuntime);
                });
                if (deferProjection) { directorProjectionDirty = true; lastProjectionOperation = index; }
                } catch (error) {
                    if (error instanceof ProductionValidationError) throw error;
                    if ((error as { code?: string })?.code === "BASE_HISTORY_UNAVAILABLE") throw error;
                    console.error("[edit-op-error] op=", operation?.type, "index=", index, "msg=", error instanceof Error ? error.message : String(error), "\nSTACK=", error instanceof Error ? (error.stack || "") : "");
                    throw new ProductionValidationError([{ code: "INVALID_OPERATION", ...this.editOperationFailure(operation, index, error), path: `request.ops.${index}`, targetId: "id" in operation ? String(operation.id) : undefined, severity: "error" }]);
                }
            }
            flushDirectorProjection();
            // 成片逐镜修改意见（workflow.finalReviewNotes）是工单：本批 ops 成功对某镜写回正式
            // source 字段（patch_director_source entity=shot）即消费该镜意见；未落稿的镜头意见保留。
            // 意见 shotKey 可能带预览索引后缀（`${shotId}:${index}`），按前缀匹配。
            const reviewedShotIds = new Set(input.ops
                .filter(operation => operation.type === "patch_director_source" && operation.entity === "shot" && operation.id)
                .map(operation => String((operation as { id?: string }).id)));
            if (draft.director && reviewedShotIds.size && Array.isArray(draft.director.workflow.finalReviewNotes)) {
                const consumed = Array.from(reviewedShotIds);
                draft.director.workflow.finalReviewNotes = (draft.director.workflow.finalReviewNotes as Array<Record<string, unknown>>)
                    .filter(note => {
                        const key = String(note?.shotId || "");
                        return !key || !consumed.some(id => key === id || key.startsWith(`${id}:`));
                    });
            }
            const hasRequiredKeyframePolicy = draft.director && measure("required_keyframe_policy", () => defaultRequiredShotKeyframes(draft.director!.source));
            if (hasRequiredKeyframePolicy && draft.director) {
                draft.director.sourceHash = directorHash(draft.director.source);
                draft.director.executionAuthorized = false;
                draft.director.artifacts = draft.director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
                if (draft.director.workflow.currentWork) draft.director.workflow.currentWork = { ...draft.director.workflow.currentWork, sourceHash: draft.director.sourceHash };
            }
            const previousSource = record.draft.director?.source;
            const hasLegacyTimelineBackfill = draft.director && measure("legacy_timeline_backfill", () => (!record.draft.director || fingerprint(previousSource) !== fingerprint(draft.director!.source))
                && this.defaultMissingShotTimeline(draft.director!.source as Record<string, any>));
            if (hasLegacyTimelineBackfill && draft.director) {
                draft.director.sourceHash = directorHash(draft.director.source);
                draft.director.executionAuthorized = false;
                draft.director.artifacts = draft.director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
                if (draft.director.workflow.currentWork) draft.director.workflow.currentWork = { ...draft.director.workflow.currentWork, sourceHash: draft.director.sourceHash };
            }
            for (const operation of input.ops) if (operation.type === "set_director_workflow") {
                const director = draft.director;
                if (!director) continue;
                if (operation.patch.currentWork) {
                    if (operation.patch.currentWork.inputRevision > record.revision + 1) throw new Error("currentWork 输入 revision 晚于正式制作稿");
                    if (operation.patch.currentWork.sourceHash && operation.patch.currentWork.sourceHash !== director.sourceHash) throw new Error("currentWork 源哈希已过期；请回读正式制作稿");
                    if (operation.patch.currentWork.runId) {
                        const batch = this.getBatch(episodeId, operation.patch.currentWork.runId);
                        if (!batch) throw new Error("currentWork 绑定的 runId 不属于当前制作对象");
                        const kind = operation.patch.currentWork.targetKind === "keyframe" ? "frame" : operation.patch.currentWork.targetKind;
                        const targetId = operation.patch.currentWork.targetId || "";
                        const targetKey = targetId.includes(":") ? targetId : targetId && kind ? `${kind}:${targetId}` : "";
                        if (targetKey && !batch.targets.includes(targetKey)) throw new Error("currentWork 目标不属于所绑定的生产 runId");
                    }
                    if (operation.patch.currentWork.taskId) {
                        const binding = this.db.db.prepare("SELECT owner_kind, owner_id FROM production_task_bindings WHERE task_id=?").get(operation.patch.currentWork.taskId);
                        if (!binding || binding.owner_id !== episodeId || binding.owner_kind !== (this.ownerKind)) throw new Error("工作游标中的原生任务不属于当前制作对象");
                    }
                }
                if (operation.patch.pendingDecisions) for (const decision of operation.patch.pendingDecisions) {
                    if (decision.sourceHash !== director.sourceHash) throw new Error("待决定事项必须绑定当前制作源哈希");
                    if (decision.workId !== director.workflow.currentWork?.workId) throw new Error("待决定事项必须属于当前正式 workId");
                    if (decision.targetId && decision.targetKind) {
                        const collection = ({ scene: "script_scenes", asset: "asset_plan", shot: "shots", segment: "segments", keyframe: "shots", story: "script_scenes" } as const)[decision.targetKind];
                        const items = Array.isArray(director.source[collection]) ? director.source[collection] as Array<Record<string, unknown>> : [];
                        const found = items.some(item => String(item.id || item.scene_id || item.asset_id || "") === decision.targetId);
                        if (!found) throw new Error(`待决定事项目标 ${decision.targetId} 不属于当前正式制作稿`);
                    }
                }
            }
            // Backfill only the deterministic legacy input identity; work state remains coordinator-owned.
            const previousDirector = measure("workflow_provenance_check", () => {
                const previousDirector = record.draft.director && structuredClone(record.draft.director);
                if (previousDirector) {
                    preserveCompilationProvenance(previousDirector);
                    for (const [workId, work] of Object.entries(draft.director?.workflow.sceneWorks || {})) {
                        const prior = previousDirector.workflow.sceneWorks?.[workId];
                        if (prior && !work.inputEngine) work.inputEngine = prior.inputEngine;
                    }
                }
                if (!sceneRuntime && fingerprint({ works: draft.director?.workflow.sceneWorks, review: draft.director?.workflow.sharedReview, sharedWorks: draft.director?.workflow.sharedReviewWorks, sharedAssets: draft.director?.workflow.sharedAssetReviews, sharedContinuation: draft.director?.workflow.sharedReviewContinuation }) !== fingerprint({ works: previousDirector?.workflow.sceneWorks, review: record.draft.director?.workflow.sharedReview, sharedWorks: record.draft.director?.workflow.sharedReviewWorks, sharedAssets: record.draft.director?.workflow.sharedAssetReviews, sharedContinuation: record.draft.director?.workflow.sharedReviewContinuation })) throw new Error("SCENE_RUNTIME_OWNED: 场次工作与审核记录只能通过场次协调服务更新");
                return previousDirector;
            });
            measure("graph_validation", () => this.validateGraph(draft));
            for (const operation of input.ops) if (operation.type === "review_keyframe") {
                const link = published?.keyframes[operation.shotId];
                if (!link || link.sourceVersion !== record.publishedVersion || fingerprint(link) !== fingerprint(draft.keyframes[operation.shotId])) throw new Error("关键帧已不是当前发布版本的媒体，不能自动通过");
                published!.keyframeReviews[operation.shotId] = draft.keyframeReviews[operation.shotId];
            }
           if (draft.director) {
                if (record.draft.director && isSubjectPromptAssembly(draft.director.source)) {
                    const diagnostics = measure("model_prompt_text_validation", () =>
                        changedModelTextIdDiagnostics(record.draft.director!.source, draft.director!.source));
                    if (diagnostics.length) throw new ProductionValidationError(diagnostics);
                }
                measure("subject_entity_ownership", () => this.validateSubjectEntityOwnership(episodeId, draft.director!));
               const projectId = this.episodeInfo(episodeId).canvasId;
                if (projectId) measure("shared_asset_validation", () => validateSharedAssetPlanSources(this.db, projectId, draft.director!, true));
            }
            return { draft, published };
    }

    private ensureSourceLifecycleBaseline(episodeId: string, record: ProductionRecord) {
        const floor = this.db.db.prepare("SELECT revision FROM production_source_lifecycle_floors WHERE owner_kind=? AND owner_id=?")
            .get(this.ownerKind, episodeId) as { revision: number } | undefined;
        if (floor) return;
        this.db.db.prepare("INSERT INTO production_source_lifecycle_floors(owner_kind,owner_id,revision) VALUES(?,?,?)")
            .run(this.ownerKind, episodeId, record.revision);
        for (const item of sourceLifecycleEntries(record.draft.director?.source)) {
            this.db.db.prepare(`INSERT OR IGNORE INTO production_source_lifecycle_events
                (owner_kind,owner_id,entity_type,entity_id,revision,generation,state,snapshot_json,operation_id,created_at)
                VALUES(?,?,?,?,?,1,'alive',?,'baseline',?)`)
                .run(this.ownerKind, episodeId, item.entityType, item.entityId, record.revision, JSON.stringify(item.value), new Date().toISOString());
        }
    }

    private lifecycleEvent(episodeId: string, entity: string, id: string, atRevision?: number) {
        const row = atRevision === undefined
            ? this.db.db.prepare(`SELECT revision,generation,state,snapshot_json FROM production_source_lifecycle_events
                WHERE owner_kind=? AND owner_id=? AND entity_type=? AND entity_id=? ORDER BY revision DESC LIMIT 1`).get(this.ownerKind, episodeId, entity, id)
            : this.db.db.prepare(`SELECT revision,generation,state,snapshot_json FROM production_source_lifecycle_events
                WHERE owner_kind=? AND owner_id=? AND entity_type=? AND entity_id=? AND revision<=? ORDER BY revision DESC LIMIT 1`).get(this.ownerKind, episodeId, entity, id, atRevision);
        return row as { revision: number; generation: number; state: "alive" | "deleted"; snapshot_json: string | null } | undefined;
    }

    private restoreSourceEntityFromLifecycle(episodeId: string, currentRevision: number, baseRevision: number,
        director: NonNullable<EpisodeProductionData["director"]>, entity: string, id: string) {
        const collection = sourceLifecycleCollection(entity);
        if (!collection) return;
        const source = director.source as Record<string, unknown>;
        const items = Array.isArray(source[collection]) ? source[collection] as Array<Record<string, unknown>> : [];
        const fieldId = (item: Record<string, unknown>) => String(item.id || item.scene_id || item.asset_id || "");
        if (items.some(item => fieldId(item) === id)) return;
        const floor = this.db.db.prepare("SELECT revision FROM production_source_lifecycle_floors WHERE owner_kind=? AND owner_id=?")
            .get(this.ownerKind, episodeId) as { revision: number } | undefined;
        const base = this.lifecycleEvent(episodeId, entity, id, baseRevision);
        const latest = this.lifecycleEvent(episodeId, entity, id);
        // 只要这个 id 在生命周期表里存在过就可恢复：请求基线可能已被后台提交推高
        // （投影/刷新会写入更晚的 revision），此时 base 行早已不在 <=baseRevision 窗口里，
        // 但实体本身仍然有快照。按最新快照复活，不再把可恢复的情况判成历史缺失。
        const restorable = latest?.snapshot_json
            ? latest
            : (base?.snapshot_json ? base : undefined);
        const baseAlive = base ? base.state === "alive" : Boolean(restorable);
        if (!floor || baseRevision < floor.revision || !baseAlive || !restorable) {
            throw Object.assign(new Error(`BASE_HISTORY_UNAVAILABLE: ${entity} ${id} 已删除，且请求基线无法恢复；本地草稿已保留`),
                { code: "BASE_HISTORY_UNAVAILABLE", conflictTargets: [`${entity}:${id}`], currentRevision });
        }
        items.push(JSON.parse(restorable.snapshot_json as string) as Record<string, unknown>);
        source[collection] = items;
    }

    private ignoreStaleSourceDelete(episodeId: string, currentRevision: number, baseRevision: number, entity: string, id: string) {
        if (baseRevision >= currentRevision) return false;
        const floor = this.db.db.prepare("SELECT revision FROM production_source_lifecycle_floors WHERE owner_kind=? AND owner_id=?")
            .get(this.ownerKind, episodeId) as { revision: number } | undefined;
        const base = this.lifecycleEvent(episodeId, entity, id, baseRevision);
        const latest = this.lifecycleEvent(episodeId, entity, id);
        if (!floor || baseRevision < floor.revision || !base) {
            throw Object.assign(new Error(`BASE_HISTORY_UNAVAILABLE: ${entity} ${id} 的生命周期历史不足，删除草稿已保留`),
                { code: "BASE_HISTORY_UNAVAILABLE", conflictTargets: [`${entity}:${id}`], currentRevision });
        }
        if (base.state === "deleted" || !latest || latest.state === "deleted" || latest.generation !== base.generation) return true;
        return false;
    }

    private recordSourceLifecycleChanges(episodeId: string, before?: Record<string, unknown>, after?: Record<string, unknown>, revision?: number, operationId = "") {
        if (revision === undefined) return;
        const previous = new Map(sourceLifecycleEntries(before).map(item => [`${item.entityType}\0${item.entityId}`, item.value]));
        const next = new Map(sourceLifecycleEntries(after).map(item => [`${item.entityType}\0${item.entityId}`, item.value]));
        const keys = new Set([...previous.keys(), ...next.keys()]);
        for (const compound of keys) {
            const split = compound.indexOf("\0"), entityType = compound.slice(0, split), entityId = compound.slice(split + 1);
            const oldValue = previous.get(compound), newValue = next.get(compound);
            if (oldValue && newValue) continue;
            const latest = this.lifecycleEvent(episodeId, entityType, entityId);
            const generation = newValue
                ? latest?.state === "deleted" ? latest.generation + 1 : latest?.generation || 1
                : latest?.generation || 1;
            this.db.db.prepare(`INSERT INTO production_source_lifecycle_events
                (owner_kind,owner_id,entity_type,entity_id,revision,generation,state,snapshot_json,operation_id,created_at)
                VALUES(?,?,?,?,?,?,?,?,?,?)`).run(this.ownerKind, episodeId, entityType, entityId, revision, generation,
                    newValue ? "alive" : "deleted", JSON.stringify(newValue || oldValue), operationId, new Date().toISOString());
        }
    }


    /** One-time, source-only migration hook. Remove after the authorized target draft is upgraded. */
    async migrateSubjectPromptV2(episodeId: string, expectedRevision: number, operationId: string, source: Record<string, unknown>) {
        const requestHash = fingerprint({ type: "migrate_subject_prompt_v2", episodeId, expectedRevision, source });
        const replay = this.replayOperationReceipt(episodeId, operationId, requestHash);
        if (replay) return replay;
        const validationBase = this.get(episodeId, true);
        const racedReplay = this.replayOperationReceipt(episodeId, operationId, requestHash);
        if (racedReplay) return racedReplay;
        if (!validationBase.draft.director) throw new Error("缺少当前 Acheng Director 制作稿");
        if (isSubjectPromptAssembly(validationBase.draft.director.source)) throw new Error("制作稿已经使用 Subject Prompt Assembly v2");
        const validatedDirector = structuredClone(validationBase.draft.director);
        validatedDirector.source = structuredClone(source);
        validatedDirector.sourceHash = directorHash(validatedDirector.source);
        try { await this.validateSource(validatedDirector, "edit"); }
        catch (error) {
            const racedReplay = this.replayOperationReceipt(episodeId, operationId, requestHash);
            if (racedReplay) return racedReplay;
            throw error;
        }
        return this.commit(episodeId, operationId, expectedRevision, requestHash, current => {
            if (current.revision !== validationBase.revision) throw new ProductionConflictError(current);
            if (!current.draft.director) throw new Error("缺少当前 Acheng Director 制作稿");
            if (isSubjectPromptAssembly(current.draft.director.source)) throw new Error("制作稿已经使用 Subject Prompt Assembly v2");
            const draft = structuredClone(current.draft);
            const director = draft.director!;
            director.source = structuredClone(source);
            director.sourceHash = directorHash(director.source);
            this.validateSubjectEntityOwnership(episodeId, director);
            projectDirector(draft);
            this.validateGraph(draft);
            return { ...current, revision: current.revision + 1, draft, updatedAt: new Date().toISOString() };
        }, { maintenanceLegacyRead: true, allowArchived: true });
    }

    edit(episodeId: string, raw: unknown, canvasPreparation?: { projectId: string; expectedCanvasRevision: number; operationId: string; operations: CanvasOperation[] }, sceneRuntime = false, beforeCommit?: (record: ProductionRecord) => void, onStage?: (name: string, durationMs: number) => void, overwriteCompiledPromptTargets?: ReadonlySet<string>): ProductionRecord & { replayed?: boolean; impact?: ProductionImpact } | Promise<ProductionRecord & { replayed?: boolean; impact?: ProductionImpact }> {
        const linked = this.linked(episodeId); if (linked) return linked.service.edit(linked.id, raw, canvasPreparation, sceneRuntime, beforeCommit, onStage, overwriteCompiledPromptTargets);
        const input = productionEditSchema.parse(raw);
        const shotDependencyFreeEdit = input.ops.length > 0 && input.ops.every(operation => operation.type === "set_director_shot_utterances"
            || operation.type === "patch_director_source" && operation.entity === "shot"
                && !["subject_usages", "keyframes", "reference_requirements"].some(field => Object.hasOwn(operation.patch, field)));
        const shotProjectionIds = (() => {
            if (!input.ops.length) return undefined;
            const ids = new Set<string>();
            let hasSubjectBindingEdit = false;
            for (const operation of input.ops) {
                if (operation.type === "patch_director_source" && operation.entity === "shot" && operation.id) ids.add(operation.id);
                else if (operation.type === "set_director_shot_keyframes" || operation.type === "set_director_shot_utterances") ids.add(operation.shotId);
                else if (operation.type === "request_director_shot_refresh") for (const shotId of operation.shotIds) ids.add(shotId);
                else if (operation.type === "request_director_clip_refresh") continue;
                else if (operation.type === "upsert_director_subject") hasSubjectBindingEdit = true;
                else return undefined;
            }
            return ids.size || hasSubjectBindingEdit ? ids : undefined;
        })();
        const refreshes = input.ops.filter(op => op.type === "request_director_clip_refresh" || op.type === "request_director_shot_refresh");
        // 编译链路已下线：新版制作台不再走 Acheng 编译器，提示词只认人工/Agent 直接写入 segment.prompt。
        // 旧返修 op 会把人送进只认旧字段（performance / speaker_name）的 Python 编译器，直接给可执行的拒绝说明。
        const legacyRefresh = refreshes[0];
        if (legacyRefresh) {
            const scope = legacyRefresh.type === "request_director_shot_refresh"
                ? `Shot ${legacyRefresh.shotIds.join(", ")}`
                : `Clip ${legacyRefresh.segmentId}`;
            throw new ProductionValidationError([{
                code: "LEGACY_COMPILE_RETIRED",
                path: "request.ops",
                message: `${scope} 的返修编译已下线：新版制作台不再调用 Acheng 编译器。请直接用 set_director_clip_prompt 把新提示词写入该 Clip（production_edit + set_director_clip_prompt，传 shotId 即可，服务端按 clipGroups 解析所在 nodeId/segmentId；已出片会就地标 inputOutdated），画布 H3 段会立即使用；不要再调用 request_director_shot_refresh / request_director_clip_refresh。`,
                severity: "error",
            }]);
        }
        const refreshTargetIds = refreshes.flatMap(op => op.type === "request_director_clip_refresh" ? [op.segmentId] : []);
        const refreshShotIds = refreshes.flatMap(op => op.type === "request_director_shot_refresh" ? op.shotIds : []);
        // 段级参考图策略是源稿编辑，按与 request_director_clip_refresh 相同的方式登记目标以触发重编译。
        const referencePolicyTargetIds = input.ops.flatMap(op => op.type === "set_segment_reference_policy" ? [op.segmentId] : []);
        // The same edit transaction owns both the saved source and its refresh intent.
        // A queued refresh has no new compiled input to project yet.
        const clipSync = { targets: undefined as Set<string> | undefined, pending: new Set<string>() };
        if (new Set(refreshTargetIds).size !== refreshTargetIds.length || new Set(refreshShotIds).size !== refreshShotIds.length) throw new ProductionValidationError([{ code: "CLIP_REFRESH_SCOPE", path: "request.ops", message: "同一批返修不能重复登记同一个 Clip 或 Shot", severity: "error" }]);
        if (input.ops.some(operation => operation.type === "restore_archived_scene_results") && input.ops.length !== 1) throw new Error("归档视频恢复必须单独提交，不能与其他制作编辑混批");
        // 归档状态是记录级开关：必须单独提交，不能与其他编辑或采纳混批，也不触发重编译或画布重投影。
        const archiveOp = input.ops.length === 1 && input.ops[0].type === "set_archived" ? input.ops[0] : undefined;
        if (input.ops.some(operation => operation.type === "set_archived") && (!archiveOp || input.adoptions)) throw new Error("归档状态必须单独提交，不能与其他制作编辑或采纳混批");
        const forceBoundaryTargets = new Set<string>([
            ...new Set(input.ops.filter((operation): operation is Extract<ProductionOperation, { type: "set_director_boundary" }> => operation.type === "set_director_boundary").map(operation => operation.boundary.from)),
            ...structureEditTargetIds(input.ops),
        ]);
        const measure = <T>(name: string, action: () => T): T => {
            const startedAt = performance.now();
            try { return action(); }
            finally { onStage?.(name, Math.round(performance.now() - startedAt)); }
        };
        const canvasCommits: CanvasCommit[] = [];
        const adoptedTasks: Array<{ taskId: string; result: Record<string, unknown> }> = [];
        const requestHash = overwriteCompiledPromptTargets?.size
            ? fingerprint({ input, overwriteCompiledPromptTargets: [...overwriteCompiledPromptTargets].sort() }) : fingerprint(input);
        const shouldValidateSource = !sceneRuntime && !archiveOp && this.checkEngine === assertDirectorEngine;
        let validatedDirectorFingerprint: string | null | undefined;
        const mutate = (record: ProductionRecord) => {
            if (archiveOp) return { ...record, revision: record.revision + 1, archivedAt: archiveOp.archived ? record.archivedAt || new Date().toISOString() : null, updatedAt: new Date().toISOString() };
            const packets: DirectorWorkPackage[] = [];
            if (input.adoptions) {
                if (new Set(input.adoptions.map(item => item.taskId)).size !== input.adoptions.length) throw new Error("ADOPTION_DUPLICATE");
                if (input.ops.some(op => !["patch_director_source", "set_director_production"].includes(op.type))) throw new Error("ADOPTION_PROTECTED_OPERATION: 采纳只允许创作源稿编辑");
                for (const adoption of input.adoptions) {
                    const task = this.db.getTask(adoption.taskId), packet = task?.input.workPackage as DirectorWorkPackage | undefined;
                    const output = task?.result;
                    if (!task || task.kind !== DIRECTOR_SUBAGENT_KIND || !packet || packet.projectId !== this.episodeInfo(episodeId).canvasId
                        || (packet.owner.kind === "episode" ? packet.owner.id !== episodeId : packet.owner.id !== packet.projectId)) throw new Error("ADOPTION_OWNER_MISMATCH: 任务未绑定当前正式稿");
                    if (task.status !== "succeeded" || output?.status !== "complete" || !Array.isArray(output.unresolved) || output.artifactHash !== adoption.artifactHash) throw new Error("ADOPTION_INCOMPLETE: 产物未完整或身份不符");
                    const artifact = (output.artifacts as Array<Record<string, any>> | undefined)?.find(item => item.artifactHash === adoption.artifactHash);
                    if (!artifact || directorArtifact(packet.inputHash, packet.runtimeId, artifact.output, packet.contractHash).artifactHash !== adoption.artifactHash) throw new Error("ADOPTION_ARTIFACT_INVALID");
                    if (output.adoption) throw new Error("ADOPTION_ALREADY_APPLIED: 请恢复原 operationId 回执");
                    // The work package is an immutable snapshot for provenance, not an approval lock.
                    // Apply the caller's scoped ops to the latest draft revision; revision concurrency,
                    // owner checks and assertDirectorWorkScope below remain authoritative.
                    if (!record.draft.director) throw new Error("ADOPTION_SOURCE_MISSING");
                    packets.push(packet); adoptedTasks.push({ taskId: task.id, result: output });
                }
            }
            const { draft, published } = this.editedCandidate(episodeId, record, input, canvasCommits, sceneRuntime, onStage, overwriteCompiledPromptTargets);
            if (draft.director && !shouldValidateSource) this.checkEngine(draft.director.engine);
            if (validatedDirectorFingerprint !== undefined && (draft.director ? fingerprint(draft.director) : null) !== validatedDirectorFingerprint) throw new Error("SOURCE_CHANGED_DURING_VALIDATION: 制作依赖在异步校验期间变化，请重试");
            if (record.draft.director && draft.director) {
                preserveH3ArtifactsAfterShotDurationOnlyEdit(record.draft.director, draft.director);
            }
            stripLegacySharedAssetPointers(draft.director);
            for (const operation of input.ops) if (operation.type === "set_director_shot_utterances") {
                for (const utterance of operation.utterances) {
                    if (!utterance.utteranceId || utterance.delivery === undefined) continue;
                    const saved = clipRows(draft.director?.source.utterances).find(row => String(row.id || "") === utterance.utteranceId);
                    if (!saved || saved.delivery !== utterance.delivery) throw new ProductionValidationError([{ code: "WRITE_VERIFICATION_FAILED", path: `utterances.${utterance.utteranceId}.delivery`, targetId: utterance.utteranceId, message: "对白指导未能按请求写入；本次制作编辑已回滚", severity: "error" }]);
                }
            }
            if (record.draft.director && draft.director && isSubjectPromptAssembly(draft.director.source)) {
                const before = record.draft.director, after = draft.director;
                if (!sceneRuntime || refreshes.length || overwriteCompiledPromptTargets?.size) clipSync.targets = new Set<string>();
                const explicitTargets = [...refreshes.flatMap(op => op.type === "request_director_clip_refresh" ? [op.segmentId] : []), ...referencePolicyTargetIds];
                const shotTargets = refreshShotIds;
                const shotResolvedTargets = new Set<string>();
                if (shotTargets.length) {
                    const beforeSegments = clipRows(before.source.segments);
                    const afterSegments = clipRows(after.source.segments);
                    const afterShotIds = new Set(clipRows(after.source.shots).map(shot => String(shot.id || "")));
                    const segmentContainsShot = (segment: Record<string, any>, shotId: string) => Array.isArray(segment.shot_ids) && segment.shot_ids.map(String).includes(shotId);
                    for (const shotId of shotTargets) {
                        if (!afterShotIds.has(shotId)) throw new ProductionValidationError([{ code: "SHOT_REFRESH_TARGET_UNKNOWN", path: `request.ops.shotIds.${shotId}`, targetId: shotId, message: `返修 Shot ${shotId} 不存在于本次提交后的当前源稿`, severity: "error" }]);
                        const currentSegments = afterSegments.filter(segment => segmentContainsShot(segment, shotId));
                        if (currentSegments.length !== 1) throw new ProductionValidationError([{ code: "SHOT_REFRESH_MAPPING_INVALID", path: `request.ops.shotIds.${shotId}`, targetId: shotId, message: `返修 Shot ${shotId} 必须且只能映射到一个当前 Clip`, severity: "error" }]);
                        // Resolve within the same source transaction: include a surviving prior
                        // Clip as well as the current Clip if this edit repartitioned the Shot.
                        const priorIds = beforeSegments.filter(segment => segmentContainsShot(segment, shotId)).map(segment => String(segment.id));
                        for (const segmentId of [...priorIds, ...currentSegments.map(segment => String(segment.id))]) {
                            if (afterSegments.some(segment => String(segment.id) === segmentId)) shotResolvedTargets.add(segmentId);
                        }
                    }
                }
                if (explicitTargets.some(segmentId => shotResolvedTargets.has(segmentId))) throw new ProductionValidationError([{ code: "CLIP_REFRESH_SCOPE", path: "request.ops", message: "Segment 目标与 Shot 目标解析后重叠，不能重复登记同一 Clip", severity: "error" }]);
                const requestedTargets = new Set([...explicitTargets, ...shotResolvedTargets]);
                // 结构编辑（split/merge/delete/move/repartition）没有 shotProjectionIds，旧逻辑会
                // 把全部 Segment 当成候选，逐个做两次 compilationScopeInput（3.7MB 源 ≈ 每个 200ms+），
                // 十几个 Clip 叠起来就把同步请求推过客户端超时。这里改为只取真正变了的 Segment：
                // shot_ids 变化，或包含内容有变化的 Shot。整体仍是一次 O(源大小) 扫描。
                const automaticTargets = overwriteCompiledPromptTargets?.size || sceneRuntime ? []
                    : shotProjectionIds?.size
                        ? clipRows(after.source.segments).filter(segment => (segment.shot_ids || []).some((id: string) => shotProjectionIds.has(id))).map(segment => String(segment.id))
                        : measure("clip_refresh_changed_segments", () => {
                            const beforeShots = new Map(clipRows(before.source.shots).map(shot => [String(shot.id), JSON.stringify(shot)]));
                            const changedShots = new Set<string>();
                            for (const shot of clipRows(after.source.shots)) {
                                if (beforeShots.get(String(shot.id)) !== JSON.stringify(shot)) changedShots.add(String(shot.id));
                            }
                            const beforeLists = new Map(clipRows(before.source.segments).map(segment => [String(segment.id), (segment.shot_ids || []).map(String).join(",")]));
                            return clipRows(after.source.segments).filter(segment => {
                                const ids = (segment.shot_ids || []).map(String);
                                if (beforeLists.get(String(segment.id)) !== ids.join(",")) return true;
                                return ids.some((id: string) => changedShots.has(id));
                            }).map(segment => String(segment.id));
                        });
                const targetIds = [...new Set([...requestedTargets, ...automaticTargets])];
                const changedTargets = measure("clip_refresh_input_hash_comparison", () => targetIds.filter(segmentId => {
                    // Locked Clips retain their compiled inputs; ordinary saves
                    // must not create refresh jobs that can only fail CLIP_LOCKED.
                    if (clipRows(after.source.segments).some(segment => String(segment.id) === segmentId && segment.locked === true)) return false;
                    try {
                        const nextHash = compilationScopeInput(after, clipRefreshScope(segmentId)).inputHash;
                        // 上一次编译产物里已经存了这一段的 compilationScope.inputHash；
                        // 有就直接用，省掉一次对 before 源稿的全量 scope 计算（3.7MB 源上
                        // 这是每个 Segment 最贵的一步，16 个 Clip 叠起来就是超时来源）。
                        const stored = clipRows(after.artifacts).find(artifact => artifact.kind === "h3"
                            && String(artifact.targetId || "") === segmentId
                            && artifact.receipt?.compilationScope?.inputHash);
                        const priorHash = stored?.receipt?.compilationScope?.inputHash
                            || compilationScopeInput(before, clipRefreshScope(segmentId)).inputHash;
                        return nextHash !== priorHash || requestedTargets.has(segmentId)
                            && !after.artifacts.some(artifact => artifact.kind === "h3" && artifact.targetId === segmentId
                                && artifact.status === "ready" && currentCompilationArtifact(after, artifact));
                    } catch { return true; }
                }));
                for (const targetId of [...changedTargets, ...requestedTargets, ...(overwriteCompiledPromptTargets || []), ...forceBoundaryTargets]) clipSync.targets?.add(targetId);
                // 编译链路已下线：这里原本给每个改动段登记一个「返修编译」作业（status=queued），
                // 由它去重编译提示词再回写画布。新版制作台不编译、提示词由人工/Agent 直写 segment.prompt，
                // 登记出来只会留下永远 queued 的僵尸作业（实测拆分段落时自动生成两条，mediaSubmitted=false）。
                // 仍然需要的是「画布段跟着源稿重投影」，所以只标记 pending，不建作业。
                for (const segmentId of changedTargets.filter(id => !overwriteCompiledPromptTargets?.has(id))) clipSync.pending.add(segmentId);
            } else if (refreshes.length || referencePolicyTargetIds.length) {
                if (refreshes.some(op => op.type === "request_director_shot_refresh")) throw new Error("SHOT_REFRESH_REQUIRES_V2: 按稳定 Shot 身份返修仅支持 Prompt Assembly v2");
                if (!record.draft.director || !draft.director) throw new Error("CLIP_REFRESH_SOURCE_MISSING");
                if (refreshes.length) {
                    const refresh = refreshes[0]!;
                    if (refresh.type !== "request_director_clip_refresh") throw new Error("CLIP_REFRESH_SOURCE_MISSING");
                    assertClipEdit(record.draft.director, draft.director, input, refresh.segmentId);
                    this.clipRefreshStore(episodeId).register(input.operationId, record.revision + 1, record.draft.director, draft.director, refresh.segmentId);
                }
                for (const segmentId of referencePolicyTargetIds) {
                    if (!clipRows(draft.director.source.segments).some(segment => String(segment.id) === segmentId)) throw new Error(`SEGMENT_REFERENCE_TARGET_UNKNOWN: ${segmentId}`);
                    this.clipRefreshStore(episodeId).register(input.operationId, record.revision + 1, record.draft.director, draft.director, segmentId);
                }
            }
            if (packets.length) {
                if (!draft.director || !record.draft.director) throw new Error("ADOPTION_SOURCE_MISSING");
                if (fingerprint(draft.settings) !== fingerprint(record.draft.settings) || fingerprint(published) !== fingerprint(record.published)) throw new Error("ADOPTION_PROTECTED_FIELDS");
                assertDirectorWorkScope(record.draft.director, draft.director, packets.map(packet => packet.scope));
            }
            if (published && input.ops.some((operation) => operation.type === "review_keyframe" || operation.type === "review_director_asset")) this.prepare("UPDATE episode_production_versions SET snapshot_json=? WHERE episode_id=? AND version=?").run(JSON.stringify(withoutDirectorProjection(published)), episodeId, record.publishedVersion);
            // 只改主体、且规范化后源稿一字未变的写入不推进 revision。工作台的自动准备 effect 以
            // revision/sourceHash 作为重发依据，一次"什么都没改"的写入会让它立刻重发同一请求，
            // 变成每轮往返一次的自我驱动写循环（并在此期间把页面锁在忙碌态）。
            const noOpSubjectWrite = input.ops.length > 0 && input.ops.every(operation => operation.type === "upsert_director_subject")
                && !input.adoptions && !refreshes.length && !packets.length && !archiveOp
                && canonicalProduction(record.draft.director?.source) === canonicalProduction(draft.director?.source)
                && fingerprint(record.draft.settings) === fingerprint(draft.settings)
                && canonicalProduction(record.published ?? null) === canonicalProduction(published ?? null);
            if (noOpSubjectWrite) return record;
            return { ...record, revision: record.revision + 1, draft, published, updatedAt: new Date().toISOString() };
        };
        const commitOptions: Parameters<EpisodeProductionService["commitCore"]>[5] = {
            beforeMutation: canvasPreparation ? (record, commits) => {
                if (canvasPreparation) {
                    const ownerCanvasId = this.episodeInfo(episodeId).canvasId;
                    if (ownerCanvasId !== canvasPreparation.projectId) throw new Error("布局准备画布不属于当前制作对象");
                    if (this.db.getCanvasProjectRevision(canvasPreparation.projectId) !== canvasPreparation.expectedCanvasRevision) throw new Error("画布版本已变化，按同一 operationId 回读并恢复布局准备");
                    if (canvasPreparation.operations.length) this.db.applyCanvasProjectOperations(canvasPreparation.projectId, canvasPreparation.expectedCanvasRevision, canvasPreparation.operations, {
                        operationId: canvasPreparation.operationId, runtimeWrite: true, withinTransaction: true, deferredCommits: commits, source: { kind: "system", clientId: "production:layout", label: "准备制作布局" },
                    });
                }
            } : undefined,
            beforeCommit: record => {
                for (const task of adoptedTasks) this.db.updateTask(task.taskId, { result: { ...task.result, adoption: directorAdoption(input.operationId, record.revision, record.draft.director!.sourceHash, input.ops, String(task.result.artifactHash)) } });
                beforeCommit?.(record);
            },
            onStage,
            clipSync,
            shotProjectionIds: input.ops.some(op => op.type === "upsert_director_subject") && shotProjectionIds
                ? (current, next) => {
                    const currentSource = current.draft.director?.source as Record<string, any> | undefined;
                    const nextSource = next.draft.director?.source as Record<string, any> | undefined;
                    if (!currentSource || !nextSource || !isSubjectPromptAssembly(currentSource) || !isSubjectPromptAssembly(nextSource)) return undefined;
                    const changedSubjectIds = new Set<string>();
                    for (const operation of input.ops) {
                        if (operation.type !== "upsert_director_subject") continue;
                        const subjectId = String(operation.subject.id || "");
                        const before = clipRows(currentSource.subject_registry).find(subject => String(subject.id || "") === subjectId);
                        const after = clipRows(nextSource.subject_registry).find(subject => String(subject.id || "") === subjectId);
                        if (!before || !after) return undefined;
                        const withoutPictures = (subject: Record<string, any>) => {
                            const copy = structuredClone(subject);
                            delete copy.pictureBindings;
                            return copy;
                        };
                        // Editing Subject identity/description also updates entity nodes and
                        // keeps the complete projection path. Picture-binding-only changes
                        // can target just the Shots that consume the changed Subject.
                        if (canonicalProduction(withoutPictures(before)) !== canonicalProduction(withoutPictures(after))) return undefined;
                        if (canonicalProduction(before.pictureBindings || []) !== canonicalProduction(after.pictureBindings || [])) changedSubjectIds.add(subjectId);
                    }
                    const ids = new Set(shotProjectionIds);
                    for (const shot of clipRows(nextSource.shots)) {
                        const referencedByUsage = clipRows(shot.subject_usages).some(usage => changedSubjectIds.has(String(usage.subjectId || "")));
                        const referencedByKeyframe = clipRows(shot.keyframes).some(frame =>
                            (Array.isArray(frame.subjectIds) && frame.subjectIds.some((id: unknown) => changedSubjectIds.has(String(id))))
                            || Object.keys(record(frame.subjectPictureBindingIds)).some(id => changedSubjectIds.has(id)));
                        if (referencedByUsage || referencedByKeyframe) ids.add(String(shot.id || ""));
                    }
                    ids.delete("");
                    return ids.size ? ids : undefined;
                }
                : shotProjectionIds,
            shotDependencyFreeEdit: shotDependencyFreeEdit || Boolean(archiveOp), maintenanceLegacyRead: false,
            overwriteCompiledPromptTargets, forceBoundaryTargets, allowArchived: Boolean(archiveOp), skipCanvasProjection: Boolean(archiveOp),
        };
        const commitPrepared = () => {
            const commitStartedAt = performance.now();
            const result = this.commit(episodeId, input.operationId, input.expectedRevision ?? null, requestHash, mutate, commitOptions);
            canvasCommits.forEach(commit => this.db.notifyCanvasCommit(commit));
            const editRefreshes = this.clipRefreshStore(episodeId).byEditAll(input.operationId);
            if (editRefreshes.length) {
                (result as any).clipRefreshes = editRefreshes.map(clipRefreshReceipt);
                if (editRefreshes.length === 1) (result as any).clipRefresh = clipRefreshReceipt(editRefreshes[0]);
            }
            // 直改熔断放行回执标记：本批次含经熔断放行的 set_director_clip_prompt 时标 source=direct_clip_edit。
            if (input.ops.some((op: any) => op.type === "set_director_clip_prompt" && op.allowDirectClipEdit === true)) (result as any).source = "direct_clip_edit";
            onStage?.("commit_prepared", Math.round(performance.now() - commitStartedAt));
            return result;
        };
        if (!shouldValidateSource) return commitPrepared();
        if (this.replayOperationReceipt(episodeId, input.operationId, requestHash)) return commitPrepared();
        const simulate = () => this.simulateEditedCandidate(episodeId, input, sceneRuntime, overwriteCompiledPromptTargets);
        let simulated: ReturnType<typeof simulate>;
        const simulateStartedAt = performance.now();
        try { simulated = simulate(); }
        catch (error) {
            onStage?.("candidate_simulate", Math.round(performance.now() - simulateStartedAt));
            if (this.replayOperationReceipt(episodeId, input.operationId, requestHash)) return commitPrepared();
            throw error;
        }
        onStage?.("candidate_simulate", Math.round(performance.now() - simulateStartedAt));
        validatedDirectorFingerprint = simulated.draft.director ? fingerprint(simulated.draft.director) : null;
        const validationStarted = performance.now();
        const validation = simulated.draft.director
            // 同一次校验同时产出阻塞项与非阻塞观察：阻塞项仍按原语义整批拒绝，
            // 观察项随写回执返回，避免「先生成、再单独 check_continuity、再取消」。
            ? this.sourceDiagnostics(simulated.draft.director, "edit", this.sourceShotValidationScope(input.ops)).then(diagnostics => {
                const blocking = diagnostics.filter(item => diagnosticBlocksAction(item, "edit"));
                if (blocking.length) throw new ProductionValidationError(blocking);
                return diagnostics.filter(item => item.severity !== "error");
            })
            : Promise.resolve([] as ProductionDiagnostic[]);
        return validation.catch(error => {
            if (this.replayOperationReceipt(episodeId, input.operationId, requestHash)) return [] as ProductionDiagnostic[];
            throw error;
        }).finally(() => onStage?.("acheng_source_validation", Math.round(performance.now() - validationStarted))).then(advisory => {
            const result = commitPrepared();
            const writeDiagnostics = advisory.slice(0, 20).map(item => ({
                code: item.code, targetId: item.targetId, path: item.path, severity: item.severity,
                message: item.message.length > 240 ? `${item.message.slice(0, 239)}…` : item.message,
            }));
            return writeDiagnostics.length ? Object.assign(result, { writeDiagnostics, writeDiagnosticCount: advisory.length }) : result;
        });
    }

    async previewImpact(episodeId: string, stage: "script" | "shots" | "director"): Promise<ProductionImpact> {
        const linked = this.linked(episodeId); if (linked) return linked.service.previewImpact(linked.id, stage);
        const current = this.get(episodeId);
        const candidate = this.publishedCandidate(current, stage);
        if (stage === "director" && candidate.director) await this.validateSource(candidate.director, "publish");
        return this.publicationImpact(current, candidate, episodeId, stage);
    }

    publish(episodeId: string, raw: unknown): ProductionRecord & { replayed?: boolean; impact?: ProductionImpact } | Promise<ProductionRecord & { replayed?: boolean; impact?: ProductionImpact }> {
        const linked = this.linked(episodeId); if (linked) return linked.service.publish(linked.id, raw);
        const input = productionPublishSchema.parse(raw);
        const requestHash = fingerprint(input);
        const replay = this.replayOperationReceipt(episodeId, input.operationId, requestHash);
        if (replay) return replay;
        let validationBase: ProductionRecord;
        let preparedCandidate: EpisodeProductionData;
        try {
            validationBase = this.get(episodeId);
            preparedCandidate = this.publishedCandidate(validationBase, input.stage, input.scope);
        } catch (error) {
            const racedReplay = this.replayOperationReceipt(episodeId, input.operationId, requestHash);
            if (racedReplay) return racedReplay;
            throw error;
        }
        const shouldValidateSource = Boolean(input.stage === "director" && preparedCandidate.director && this.checkEngine === assertDirectorEngine);
        if (input.stage === "director" && preparedCandidate.director && !shouldValidateSource) this.checkEngine(preparedCandidate.director.engine);
        const commitPrepared = () => {
        const result = this.commit(episodeId, input.operationId, input.expectedRevision, requestHash, (record) => {
            if (record.revision !== validationBase.revision) throw new ProductionConflictError(record);
            const candidate = this.publishedCandidate(record, input.stage, input.scope);
            if (fingerprint(candidate) !== fingerprint(preparedCandidate)) throw new Error("SOURCE_CHANGED_DURING_VALIDATION: 发布依赖在异步校验期间变化，请重试");
            const impact = this.publicationImpact(record, candidate, episodeId, input.stage);
            const publishedVersion = record.publishedVersion + 1;
            if (input.stage === "director" && record.published?.director && candidate.director) {
                for (const [shotId, review] of Object.entries(candidate.keyframeReviews)) {
                    if (!["approved", "auto-accepted"].includes(review.verdict)) continue;
                    const priorInput = record.published.director.shotInputs[shotId];
                    const nextInput: DirectorProduction["shotInputs"][string] | undefined = candidate.director.shotInputs[shotId];
                    const assetId = nextInput?.keyframeAssetId;
                    const priorArtifact = record.published.director.artifacts.find(item => item.targetId === priorInput?.keyframeAssetId);
                    const nextArtifact = candidate.director.artifacts.find(item => item.targetId === assetId);
                    if (assetId && priorArtifact && nextArtifact && !candidate.director.assets[assetId]?.inputOutdated && priorArtifact.sha256 === nextArtifact.sha256 && fingerprint(priorArtifact.references) === fingerprint(nextArtifact.references) &&
                        fingerprint(record.published.keyframes[shotId]) === fingerprint(candidate.keyframes[shotId])) review.sourceVersion = publishedVersion;
                }
            }
            const updatedAt = new Date().toISOString();
            this.prepare("INSERT INTO episode_production_versions (episode_id, version, stage, snapshot_json, impact_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
                .run(episodeId, publishedVersion, input.stage, JSON.stringify(withoutDirectorProjection(candidate)), JSON.stringify(impact), updatedAt);
            // 逐clip成片真值：发布时刻捕获当前画布段 resultStorageKey，按版本落 clip_video_versions。
            // 快照 director.artifacts 没有逐clip成片地址，这条链是逐clip对比唯一可信来源。
            try {
                recordClipVideoVersions(this.db, episodeId, publishedVersion, captureCanvasClipVideos(this.db, episodeId), updatedAt);
            } catch (error) {
                // 真值捕获失败不阻断发布，但必须留痕；不写入任何推断或占位的成片地址。
                console.warn("CLIP_VIDEO_TRUTH_CAPTURE_FAILED", JSON.stringify({ episodeId, version: publishedVersion, error: String(error) }));
            }
            const draft = structuredClone(record.draft);
            if (input.stage === "director") draft.keyframeReviews = structuredClone(candidate.keyframeReviews);
            if (input.stage !== "script") draft.clipGroups = candidate.clipGroups;
            return { ...record, revision: record.revision + 1, draft, published: candidate, publishedVersion, updatedAt, impact };
        });
        return result;
        };
        if (shouldValidateSource) {
            const director = input.scope && preparedCandidate.director
                ? scopedCompilerInput(compilationScopeInput(preparedCandidate.director, input.scope).director, input.scope)
                : preparedCandidate.director!;
            return this.validateSource(director, "publish").catch(error => {
                const racedReplay = this.replayOperationReceipt(episodeId, input.operationId, requestHash);
                if (racedReplay) return racedReplay;
                throw error;
            }).then(commitPrepared);
        }
        return commitPrepared();
    }

    /** Runtime outcome binding; source content stays at the published version. */
    bindRuntime(episodeId: string, version: number, input: { shotId?: string; groupId?: string; nodeId: string; segmentId?: string; storageKey?: string; completed?: boolean }): ProductionRecord {
        const linked = this.linked(episodeId); if (linked) return linked.service.bindRuntime(linked.id, version, input);
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const current = this.get(episodeId);
            assertSingleSourceStorage(current);
            if (!current.published) throw new Error("缺少发布版本");
            const historical = current.publishedVersion !== version;
            const node = this.canvasNode(episodeId, input.nodeId);
            if (input.shotId && node.type !== "image" && !(node.type === "config" && record(node.metadata).generationMode === "image")) throw new Error("运行关键帧绑定不是当前分集的图片节点");
            if (input.groupId) {
                const segments = record(node.metadata).segments;
                if (!isH3NodeType(node.type) || !Array.isArray(segments) || !segments.some((segment) => record(segment).id === input.segmentId)) throw new Error("运行 Clip 绑定不是当前分集的 H3 片段");
            }
            const baseline = historical ? this.version(episodeId, version).snapshot : current.published;
            const snapshot = structuredClone(baseline);
            if (snapshot.director) projectDirector(snapshot);
            const draft = structuredClone(current.draft);
            if (input.shotId) {
                if (!snapshot.shots.some((shot) => shot.id === input.shotId)) throw new Error("镜头不在发布版本中");
                const link = { nodeId: input.nodeId, storageKey: input.storageKey || "", sourceVersion: version };
                snapshot.keyframes[input.shotId] = link;
                const assetId = snapshot.director?.shotInputs[input.shotId]?.keyframeAssetId;
                const media = input.storageKey && this.db.getMediaFile(input.storageKey);
                if (assetId && snapshot.director && media && fs.existsSync(media.filePath)) {
                    const asset = { ...snapshot.director.assets[assetId], nodeId: input.nodeId, version: snapshot.director.assets[assetId]?.version || `v${version}`, storageKey: input.storageKey!, sha256: promptHashBytes(media.filePath), status: "generated" as const, inputOutdated: false };
                    snapshot.director.assets[assetId] = asset;
                    if (!historical && draft.director) draft.director.assets[assetId] = structuredClone(asset);
                }
                if (!historical && fingerprint(draft.shots.find((shot) => shot.id === input.shotId)) === fingerprint(snapshot.shots.find((shot) => shot.id === input.shotId))) draft.keyframes[input.shotId] = link;
            }
            if (input.groupId) {
                const group = snapshot.clipGroups.find((item) => item.id === input.groupId);
                if (!group || !input.segmentId) throw new Error("Clip 映射不在发布版本中");
                group.nodeId = input.nodeId; group.segmentId = input.segmentId; group.sourceVersion = version;
                if (input.completed) group.inputOutdated = false;
                const draftGroup = draft.clipGroups.find((item) => item.id === input.groupId);
                if (!historical && draftGroup && fingerprint(draftGroup.shotIds) === fingerprint(group.shotIds)) Object.assign(draftGroup, { nodeId: input.nodeId, segmentId: input.segmentId, sourceVersion: version, ...(input.completed ? { inputOutdated: false } : {}) });
            }
            if (historical) {
                this.prepare("UPDATE episode_production_versions SET snapshot_json=? WHERE episode_id=? AND version=?").run(JSON.stringify(withoutDirectorProjection(snapshot)), episodeId, version);
                this.projectEquivalentHistoricalResult(episodeId, current, baseline, snapshot, version, input);
                this.db.db.exec("COMMIT");
                this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { publishedVersion: current.publishedVersion, historyVersion: version } });
                return current;
            }
            if (fingerprint(snapshot) === fingerprint(current.published) && fingerprint(draft) === fingerprint(current.draft)) { this.db.db.exec("COMMIT"); return current; }
            const revision = current.revision + 1;
            const updatedAt = new Date().toISOString();
            this.prepare("UPDATE episode_productions SET revision=?, draft_json=?, published_json=?, updated_at=? WHERE episode_id=?")
                .run(revision, JSON.stringify(withoutDirectorProjection(draft)), JSON.stringify(withoutDirectorProjection(snapshot)), updatedAt, episodeId);
            this.prepare("UPDATE episode_production_versions SET snapshot_json=? WHERE episode_id=? AND version=?")
                .run(JSON.stringify(withoutDirectorProjection(snapshot)), episodeId, version);
            this.db.db.exec("COMMIT");
            this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { revision, publishedVersion: version } });
            return { ...current, revision, draft, published: snapshot, updatedAt };
        } catch (error) { this.db.db.exec("ROLLBACK"); throw error; }
    }

    restore(episodeId: string, version: number, operationId: string, expectedRevision: number): ProductionRecord & { replayed?: boolean } {
        const linked = this.linked(episodeId); if (linked) return linked.service.restore(linked.id, version, operationId, expectedRevision);
        const snapshot = this.version(episodeId, version).snapshot;
        if (snapshot.director) this.assertCurrentDirectorFormat(snapshot.director);
        return this.commit(episodeId, operationId, expectedRevision, fingerprint({ version, operationId, expectedRevision }), (record) => {
            const draft = structuredClone(snapshot);
            if (draft.director && record.draft.director) {
                draft.director.workflow.sceneWorks = structuredClone(record.draft.director.workflow.sceneWorks);
                draft.director.workflow.sharedReview = structuredClone(record.draft.director.workflow.sharedReview);
                draft.director.workflow.sharedReviewWorks = structuredClone(record.draft.director.workflow.sharedReviewWorks);
                draft.director.workflow.sharedAssetReviews = structuredClone(record.draft.director.workflow.sharedAssetReviews);
                if (record.draft.director.workflow.sharedReviewContinuation) draft.director.workflow.sharedReviewContinuation = { ...structuredClone(record.draft.director.workflow.sharedReviewContinuation), status: "paused", error: "已恢复历史源稿，需明确重新启动共同审核" };
                for (const work of Object.values(draft.director.workflow.sharedReviewWorks || {})) if (!["succeeded", "failed"].includes(work.status)) { work.status = "paused"; work.error = "源稿已恢复，请核对共同审核输入后恢复"; }
                for (const work of Object.values(draft.director.workflow.sceneWorks || {})) if (!["succeeded", "failed"].includes(work.status)) {
                    work.status = "paused"; work.error = "制作源稿已恢复历史版本，请核对场次输入后明确恢复";
                }
            }
            return { ...record, revision: record.revision + 1, draft, updatedAt: new Date().toISOString() };
        });
    }


    private patchDirectorSource(director: NonNullable<EpisodeProductionData["director"]>, entity: keyof typeof directorPatchFields, id: string | undefined, patch: Record<string, unknown>, allowMissingSourceEntityCreate = true) {
        // 结构契约（文戏五轨/武戏七层，见 shot-agent-structure.ts）是写作质量约定，不是编辑门禁：
        // agent 实际 MCP 入口从未触发强制校验，存量镜普遍缺结构字段，强制会堵死全部返修。
        // 新写镜头仍应齐备五轨/七层，纯函数可供前端或检查器按需调用。
        applyDirectorSourcePatch(director, entity, id, patch, { allowCreate: allowMissingSourceEntityCreate });
    }

    /**
     * 新开稿的生成节奏沿用剧目规划里已确认的选择；规划未确认时不覆盖导演默认值，
     * 避免旧规划悄悄改变这一集的做法。
     */
    private planMediaProductionMode(episodeId: string): "prompt_only" | "per_item" | "automatic" | undefined {
        const dramaId = this.db.getDramaEpisode(episodeId)?.dramaId;
        if (!dramaId) return undefined;
        const drama = this.db.listCanvasFolders().find(folder => folder.id === dramaId);
        const plan = drama?.productionPlan;
        if (!plan?.confirmedAt || plan.confirmedOutline !== drama?.outline) return undefined;
        return plan.mediaProductionMode;
    }

    /** 选题缺什么（题材、一句话故事）。选题是本剧目唯一来源，这里只读不写。 */
    private planningTopicMissing(episodeId: string): string[] {
        const dramaId = this.db.getDramaEpisode(episodeId)?.dramaId;
        const drama = dramaId ? this.db.listCanvasFolders().find(folder => folder.id === dramaId && folder.isDrama) : undefined;
        const topic = drama?.productionPlan?.topic as { themes?: unknown; theme?: unknown; logline?: unknown } | undefined;
        if (!topic) return [];
        const missing: string[] = [];
        const themes = Array.isArray(topic.themes) ? topic.themes.filter(item => String(item ?? "").trim()) : [];
        if (!themes.length && !String(topic.theme ?? "").trim()) missing.push("题材");
        if (!String(topic.logline ?? "").trim()) missing.push("一句话故事");
        return missing;
    }

    /** 选题没填就先拦建资产与排镜：跳过这一步，剧本、资产、分镜都会建在空选题上，返工代价最大。 */
    private assertPlanningTopic(episodeId: string, action: string) {
        const missing = this.planningTopicMissing(episodeId);
        if (!missing.length) return;
        throw new Error(`PLANNING_TOPIC_REQUIRED: 选题还没填（缺 ${missing.join("、")}）。先到「剧目规划 · 选题」补齐再${action}；已写的内容和输入都保留。`);
    }

    private initializeDirector(data: EpisodeProductionData, brief: string, initialScriptScenes?: Record<string, unknown>[], mediaProductionMode?: "prompt_only" | "per_item" | "automatic") {
        const runtime = resolveAchengEngine();
        const source = { version: 2, prompt_assembly: { version: 2 }, background_music_enabled: data.settings.backgroundMusicEnabled === true, brief, fps_num: 24, fps_den: 1,
            script_scenes: initialScriptScenes || [], shots: [], utterances: [], subject_registry: [],
            character_registry: [], scene_registry: (() => {
                // 场景登记只用真实场景标识：scene_id/scene_name/location 任一非空才种子化。
                // 三者全空（需求无场景标记）时留空，绝不拿脚本块 id 伪造场景——那会随拆镜
                // 登记成 Subject 并扩散进镜头 subject_usages，触发「未登记 Subject」让整集无法保存。
                const first = initialScriptScenes?.[0] as Record<string, unknown> | undefined;
                if (!first) return [];
                const sceneKey = String(first.scene_id || first.scene_name || first.location || "").trim();
                if (!sceneKey) return [];
                return [{ id: sceneKey, name: String(first.scene_name || sceneKey), location: String(first.location || ""), time_of_day: String(first.time_of_day || "") }];
            })(), asset_plan: [], asset_cards: [], segments: [],
            ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] } };
        data.director = {
            schemaVersion: 1,
            engine: { commit: runtime.commit, patchVersion: runtime.patchVersion, runtimeId: runtime.runtimeId, version: runtime.version },
            source,
            sourceHash: directorHash(source),
            modules: Object.fromEntries(directorModules.map(module => [module, { status: "planned" as const, evidence: [], unresolved: [] }])),
            artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [],
            workflow: { contentDeliveryMode: "auto_file_batch", mediaProductionMode: mediaProductionMode || "per_item" },
        };
    }

    private regroupDirectorSegment(director: NonNullable<EpisodeProductionData["director"]>, segmentId: string, shotIds: string[], removeSegmentIds: string[]) {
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
        this.patchDirectorSource(director, "segment", segmentId, patch);
        director.source.segments = segments.filter(item => !removals.has(String(item.id || "")));
        director.boundaries = director.boundaries.filter(item => item.from !== segmentId && item.to !== segmentId && !removals.has(item.from) && !removals.has(item.to));
        director.sourceHash = directorHash(director.source);
        director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
        director.executionAuthorized = false;
    }

    run(episodeId: string, version: number): ProductionRun | null {
        const linked = this.linked(episodeId); if (linked) return linked.service.run(linked.id, version);
        const row = this.prepare("SELECT * FROM episode_production_runs WHERE episode_id = ? AND version = ?").get(episodeId, version) as { status: string; plan_json: string; submitted_json: string; error: string | null; updated_at: string } | undefined;
        return row ? { episodeId, version, status: row.status, plan: JSON.parse(row.plan_json) as ProductionImpact, submitted: JSON.parse(row.submitted_json) as ProductionRun["submitted"], error: row.error, updatedAt: row.updated_at } : null;
    }

    updateRun(run: ProductionRun): void {
        if (run.runId) return this.updateBatch(run);
        if (this.projectScope && this.db.getDramaEpisode(run.episodeId)) return new EpisodeProductionService(this.db, this.events, this.legacyDataDir, false, this.checkEngine).updateRun(run);
        this.prepare("UPDATE episode_production_runs SET status = ?, submitted_json = ?, error = ?, updated_at = ? WHERE episode_id = ? AND version = ?")
            .run(run.status, JSON.stringify(run.submitted), run.error, new Date().toISOString(), run.episodeId, run.version);
        this.events?.publish({ type: "drama-production.updated", entityId: run.episodeId, payload: { version: run.version, runId: run.runId, status: run.status } });
    }

    pendingRuns() {
        return this.prepare("SELECT episode_id AS owner_id, version FROM episode_production_runs WHERE status IN ('pending','running','awaiting_review') ORDER BY updated_at").all()
            .flatMap((row) => { const item = row as { owner_id: string; version: number }; const run = this.run(item.owner_id, item.version); return run ? [run] : []; });
    }

    private replayOperationReceipt(episodeId: string, operationId: string, requestHash: string) {
        const prior = this.prepare("SELECT episode_id AS owner_id, request_hash, receipt_json FROM episode_production_operations WHERE operation_id = ?")
            .get(operationId) as { owner_id: string; request_hash: string; receipt_json: StoredReceipt } | undefined;
        if (prior) {
            if (prior.owner_id !== episodeId || prior.request_hash !== requestHash) throw new Error("operationId 已用于不同制作稿操作");
            const replayed = resolveReceiptDedup(decodeReceipt<ProductionRecord & { impact?: ProductionImpact }>(prior.receipt_json));
            replayed.draft = episodeProductionHistoryDataSchema.parse(replayed.draft) as EpisodeProductionData;
            if (replayed.published) replayed.published = episodeProductionHistoryDataSchema.parse(replayed.published) as EpisodeProductionData;
            if (replayed.draft.director && isSubjectPromptAssembly(replayed.draft.director.source)) projectDirector(replayed.draft, false);
            if (replayed.published?.director && isSubjectPromptAssembly(replayed.published.director.source)) projectDirector(replayed.published, false);
            assertPublicReceipt(replayed);
            return { ...replayed, replayed: true };
        }
        const durableKey = this.db.db.prepare("SELECT request_hash FROM production_operation_keys WHERE owner_kind=? AND owner_id=? AND operation_id=?")
            .get(this.ownerKind, episodeId, operationId) as { request_hash: string } | undefined;
        if (durableKey) {
            if (durableKey.request_hash !== requestHash) throw new Error("operationId 已用于不同制作稿操作");
            throw Object.assign(new Error("OPERATION_RECEIPT_UNAVAILABLE: 操作已提交但完整回执已清理；请读取当前制作稿核对，不要重放"), { code: "OPERATION_RECEIPT_UNAVAILABLE", committed: true });
        }
        return null;
    }

    private commitCore(episodeId: string, operationId: string, expectedRevision: number | null, requestHash: string, mutate: (record: ProductionRecord) => ProductionRecord & { impact?: ProductionImpact }, options: {
        beforeMutation?: (record: ProductionRecord, canvasCommits: CanvasCommit[]) => void;
        beforeCommit?: (record: ProductionRecord) => void;
        onStage?: (name: string, durationMs: number) => void;
        shotProjectionIds?: ReadonlySet<string> | ((current: ProductionRecord, next: ProductionRecord) => ReadonlySet<string> | undefined);
        shotDependencyFreeEdit?: boolean;
        clipSync?: { targets?: ReadonlySet<string>; pending: ReadonlySet<string> };
        maintenanceLegacyRead?: boolean;
        overwriteCompiledPromptTargets?: ReadonlySet<string>;
        forceBoundaryTargets?: ReadonlySet<string>;
        /** Permit writing an archived production: un-archive edits plus runtime/maintenance write-backs. */
        allowArchived?: boolean;
        /** Record-level edits (archiving) must not recompile and re-project the canvas. */
        skipCanvasProjection?: boolean;
    } = {}) {
        const measure = <T>(name: string, action: () => T): T => {
            const startedAt = performance.now();
            try { return action(); }
            finally { options.onStage?.(name, Math.round(performance.now() - startedAt)); }
        };
        const scriptCommits: CanvasCommit[] = [];
        measure("transaction_begin", () => this.db.db.exec("BEGIN IMMEDIATE"));
        try {
            const { replayed, current } = measure("revision_read", () => {
                const replayed = this.replayOperationReceipt(episodeId, operationId, requestHash);
                if (replayed) return { replayed, current: null as ProductionRecord | null };
                return { replayed: null, current: this.get(episodeId, Boolean(options.maintenanceLegacyRead)) };
            });
            if (replayed) {
                this.db.db.exec("COMMIT");
                return replayed;
            }
            if (!current) throw new Error("制作稿读取失败");
            if (current.archivedAt && !options.allowArchived) throw new ProductionArchivedError(episodeId);
            if (expectedRevision != null && expectedRevision > current.revision) throw new ProductionConflictError(current);
            assertSingleSourceStorage(current);
            this.ensureSourceLifecycleBaseline(episodeId, current);
            // 乐观锁放行（last-write-wins）：客户端过期 revision 不再拦截，版本号继续自增。
            measure("pre_mutation_hook", () => options.beforeMutation?.(current, scriptCommits));
            const finishMutation = (next: ProductionRecord & { impact?: ProductionImpact }) => {
            // 一次没有改变正式内容的写入：记录回执与 operation key，但不推进 revision、不重投影画布。
            // 工作台的自动准备 effect 以 revision/sourceHash 作为重发依据；无实质变化的版本号会让它
            // 立刻重发同一请求，形成每轮往返一次的自我驱动写循环（并在此期间把页面锁在忙碌态）。
            if (next === current) {
                measure("dependency_and_receipt_persist", () => {
                    this.prepare("INSERT INTO episode_production_operations (operation_id, episode_id, request_hash, receipt_json, created_at) VALUES (?, ?, ?, ?, ?)")
                        .run(operationId, episodeId, requestHash, encodeReceipt(dedupReceipt(publicProductionRecord(current) as ProductionRecord)), current.updatedAt);
                    this.prepare("INSERT INTO production_operation_keys(owner_kind,owner_id,operation_id,request_hash,committed_revision,created_at) VALUES(?,?,?,?,?,?)")
                        .run(this.ownerKind, episodeId, operationId, requestHash, current.revision, current.updatedAt);
                });
                measure("pre_commit_hook", () => options.beforeCommit?.(current));
                measure("sqlite_commit", () => this.db.db.exec("COMMIT"));
                return { ...current, replayed: false };
            }
            const shotProjectionIds = typeof options.shotProjectionIds === "function"
                ? options.shotProjectionIds(current, next)
                : options.shotProjectionIds;
            const candidateSource = next.draft.director?.source;
            if (candidateSource && isSubjectPromptAssembly(candidateSource)) {
                const previousSource = current.draft.director?.source;
                const diagnostics = changedModelTextIdDiagnostics(
                    previousSource && isSubjectPromptAssembly(previousSource) ? previousSource : {},
                    candidateSource,
                );
                if (diagnostics.length) throw new ProductionValidationError(diagnostics);
            }
            // BEGIN IMMEDIATE is the write-order linearization point. Always derive the
            // committed revision from the row read under this transaction, never from a
            // caller cursor or a mutation's captured revision.
            next.revision = current.revision + 1;
            // 阶段2事件触发（同事务落状态表）：镜头改写/引用选角反查/参考变更 → 本段按 promptStatusAfterInputChange 落库；串行（tail）模式下级联后续段，parallel 跳过（读 drama.pipeline.options.<dramaId>.independent 真值，缺省 tail）。
            try {
                const beforeSource: any = current.draft.director?.source; const afterSource: any = next.draft.director?.source;
                if (beforeSource && afterSource && this.ownerKind === "episode") {
                    const changedShots = new Set<string>();
                    const afterShots = new Map<string, any>((Array.isArray(afterSource.shots)?afterSource.shots:[]).map((x:any)=>[String(x.id||""),x]));
                    for (const sh of (Array.isArray(beforeSource.shots)?beforeSource.shots:[])) { const id=String(sh.id||""); if(id && JSON.stringify(afterShots.get(id)||null)!==JSON.stringify(sh)) changedShots.add(id); }
                    // 引用/选角/参考变更同样经 shots/subjects 差异命中：subjects 变化反查含该主体的段
                    const changedSubjects = new Set<string>();
                    const afterSubjects = new Map<string, any>((Array.isArray(afterSource.subject_registry)?afterSource.subject_registry:[]).map((x:any)=>[String(x.id||""),x]));
                    for (const su of (Array.isArray(beforeSource.subject_registry)?beforeSource.subject_registry:[])) { const id=String(su.id||""); if(id && JSON.stringify(afterSubjects.get(id)||null)!==JSON.stringify(su)) changedSubjects.add(id); }
                    const segsAfter: any[] = Array.isArray(afterSource.segments)?afterSource.segments:[];
                    const segIds = segsAfter.map((x:any)=>String(x.id||"")).filter(Boolean);
                    const hitIdx: number[] = [];
                    segsAfter.forEach((seg:any,i:number)=>{
                        const shotHit = (Array.isArray(seg.shot_ids)?seg.shot_ids:[]).map(String).some((id:string)=>changedShots.has(id));
                        const subjHit = (Array.isArray(seg.shot_ids)?seg.shot_ids:[]).some((sid:any)=>{
                            const sh=(afterSource.shots||[]).find((x:any)=>String(x.id)===String(sid));
                            return changedSubjects.size && sh && (Array.isArray(sh.subject_usages)?sh.subject_usages:[]).some((u:any)=>changedSubjects.has(String(u.subjectId||"")));
                        });
                        // 段自身字段（shot_ids/mode/referenceBindings）变化也算输入变更
                        const beforeSeg = (Array.isArray(beforeSource.segments)?beforeSource.segments:[]).find((x:any)=>String(x.id)===String(seg.id));
                        const selfHit = !beforeSeg || JSON.stringify(beforeSeg)!==JSON.stringify(seg);
                        if (shotHit || subjHit || selfHit) { markSegmentInputChanged(this.db.db, episodeId, String(seg.id)); hitIdx.push(i); }
                    });
                    const dramaId = String((this.db.getDramaEpisode(episodeId) as any)?.dramaId||"");
                    const optsRaw: any = dramaId ? this.db.getSetting(`drama.pipeline.options.${dramaId}`) : null;
                    const parallel = Boolean(optsRaw && typeof optsRaw==="object" && (optsRaw as any).independent===true);
                    if (!parallel && hitIdx.length) {
                        const videoBySeg = new Map<string,string>();
                        cascadeSerialSegmentInvalidation(this.db.db, episodeId, Math.max(...hitIdx), segIds, videoBySeg);
                        // 级联取消后续 queued 段提示词作业行（本段之后的段）
                        const nowIso = new Date().toISOString();
                        for (let i=Math.max(...hitIdx)+1;i<segIds.length;i++) this.db.db.prepare("UPDATE drama_pipeline_jobs SET status='canceled', error=NULL, task_id=NULL, finished_at=?, updated_at=? WHERE episode_id=? AND kind='segment_prompt' AND status='queued' AND dedupe_key=?").run(nowIso, nowIso, episodeId, `${episodeId}|${segIds[i]}`);
                    }
                }
            } catch (e) { /* 状态表未建（<54 库）不阻断制作写入；已建表时落库失败应回滚——此处仅吞表缺失类，见下方重抛 */ if (!/no such table: episode_segment_prompt_states/i.test(String((e as Error)?.message||""))) throw e; }
            const projectionOperationId = `production:${this.ownerKind}:${episodeId}:${operationId}:projection`;
            let canvasId = options.skipCanvasProjection ? null : this.episode(episodeId).canvasId;
            if (!canvasId && !options.skipCanvasProjection && this.ownerKind === "episode" && next.draft.director && productionEntities(next.draft.director.source, { kind: this.ownerKind, id: episodeId }).length) {
                canvasId = ensureProductionCanvas(this.db, "episode", episodeId, undefined, true).project.id;
            }
            const canvas = canvasId && this.db.getCanvasProject(canvasId);
            if (canvas && next.draft.director && synchronizeDirectorModesFromH3(next.draft.director, canvas, undefined, { kind: this.ownerKind, id: episodeId })) projectDirector(next.draft);
            this.recordSourceLifecycleChanges(episodeId, current.draft.director?.source, next.draft.director?.source, next.revision, operationId);
            if (canvas) {
                if (next.draft.director) {
                    if (this.ownerKind === "episode" && current.draft.director) syncSharedEntityEdits(this.db, current.draft, next.draft, episodeId, canvas.id, operationId, scriptCommits);
                    const owner = { kind: this.ownerKind, id: episodeId };
                    const previousSceneIds = new Set(current.draft.director ? productionSceneEntries(current.draft.director.source).map(scene => scene.id) : []);
                    const nextScenes = productionSceneEntries(next.draft.director.source);
                    const createdSceneIds = nextScenes.filter(scene => !previousSceneIds.has(scene.id)).map(scene => scene.id);
                    const createdSceneSet = new Set(createdSceneIds);
                    const previousClipIds = new Set(current.draft.clipGroups.map(group => group.id));
                    const materializeClipIds = new Set<string>();
                    const sceneNodes = (canvas.nodes as any[]).filter(node => node.type === "minimax-h3:video"
                        && node.metadata?.productionOwnerKind === owner.kind
                        && node.metadata?.productionOwnerId === owner.id
                        && !node.metadata?.productionArchiveLabel);
                    for (const group of next.draft.clipGroups) {
                        const sceneIds = productionSceneIdsForShots(nextScenes, group.shotIds);
                        if (sceneIds.length !== 1) continue;
                        const scene = nextScenes.find(item => item.id === sceneIds[0]);
                        const isNewGroup = !previousClipIds.has(group.id);
                        const currentSceneNode = sceneNodes.find(node => String(node.id || "") === String(group.nodeId || ""));
                        const targetSceneNode = sceneNodes.find(node => String(node.metadata?.productionSceneId || "") === sceneIds[0])
                            || (!createdSceneSet.has(sceneIds[0])
                                ? sceneNodes.find(node => String(node.metadata?.productionSceneId || "") === String(scene?.environmentId || ""))
                                : undefined);
                        const currentSceneId = String(currentSceneNode?.metadata?.productionSceneId || "");
                        const sceneAssignmentChanged = Boolean(currentSceneNode?.metadata?.productionSceneId
                            && currentSceneId !== sceneIds[0] && currentSceneId !== String(scene?.environmentId || ""));
                        if (!isNewGroup && !createdSceneSet.has(sceneIds[0]) && !sceneAssignmentChanged) continue;
                        materializeClipIds.add(group.id);
                        group.nodeId = targetSceneNode?.id || (sceneAssignmentChanged
                            ? productionLayoutStableId("production-h3-scene", owner.id, sceneIds[0])
                            : group.nodeId || existingProductionSceneH3NodeId(canvas, next.draft, owner, sceneIds[0])
                                || productionLayoutStableId("production-h3-scene", owner.id, sceneIds[0]));
                        group.segmentId ||= `clip-${crypto.createHash("sha256").update([owner.id, group.id].join(String.fromCharCode(0))).digest("hex").slice(0, 24)}`;
                    }
                    const h3Defaults = record(this.db.getSetting("plugin:minimax-h3:defaults:v1"));
                    const previousLayout = this.db.getProductionLayoutPlan(canvas.id);
                    const shotTargets = shotProjectionIds
                        ? new Set(next.draft.clipGroups.filter(group => group.shotIds.some(shotId => shotProjectionIds.has(shotId))).map(group => group.id))
                        : options.overwriteCompiledPromptTargets?.size
                            ? new Set(next.draft.clipGroups.filter(group => options.overwriteCompiledPromptTargets!.has(group.id)).map(group => group.id))
                            : undefined;
                    const scopedShotProjection = Boolean(previousLayout && shotTargets?.size);
                    const layout = scopedShotProjection ? previousLayout! : measure("layout_compile", () => compileProductionLayout({ h3Defaults, canvasId: canvas.id, owner, production: next.draft, project: canvas, previous: previousLayout }));
                    if (!scopedShotProjection) this.db.saveProductionLayoutPlan(canvas.id, layout);
                    const deferShotClipProjection = Boolean(options.shotDependencyFreeEdit
                        && !options.overwriteCompiledPromptTargets?.size && !options.forceBoundaryTargets?.size);
                    const { sceneOperations, clips } = measure("clip_and_scene_projection", () => ({
                        sceneOperations: scopedShotProjection ? [] : productionSceneCreationOperations(canvas, next.draft, layout, owner, createdSceneIds, h3Defaults, next.published),
                        clips: deferShotClipProjection
                            ? { operations: [], referenceSync: [] }
                            : clipInputOperations(canvas, next.draft, layout, h3Defaults, materializeClipIds, scopedShotProjection ? shotTargets : undefined, options.overwriteCompiledPromptTargets, options.forceBoundaryTargets, options.clipSync?.pending, aiConfigMaxAudiosResolver(this.db.getSetting("ai.config")), this.db.resolveEpisodeChapterNumbers(episodeId)),
                    }));
                    next.referenceSync = deferShotClipProjection ? undefined : clips.referenceSync.filter(item => !options.clipSync?.targets || options.clipSync.targets.has(item.targetId));
                    const readyClips = new Set(clips.referenceSync.filter(item => item.status === "ready").map(item => item.targetId));
                    const forcedBoundarySegments = new Set(next.draft.clipGroups.filter(group => options.forceBoundaryTargets?.has(group.id)).map(group => String(group.segmentId || "")));
                    const clipOperations = clips.operations.filter(op => {
                        if (op.type !== "update_h3_segment") return true;
                        const projection = record(record(op.patch).productionClipProjection);
                        return readyClips.has(String(projection.targetId || "")) || forcedBoundarySegments.has(String(op.segmentId || ""));
                    });
                    const identityDramaId = this.db.getDramaEpisode(episodeId)?.dramaId || productionCanvasContext(this.db, canvasId || episodeId).dramaId || "";
                    const identityResolver = sharedIdentityResolverFor(this.db, identityDramaId);
                    const operations = measure("canvas_operation_plan", () => scopedShotProjection ? clipOperations : [...entityNodeOperations(canvas, next.draft, owner, current.draft, layout, identityResolver), ...removedSharedEntityNodeOperations(canvas, current.draft, next.draft, owner), ...sceneOperations, ...scriptNodeOperations(canvas, next.draft, owner, current.draft), ...imageInputOperations(canvas, next.draft, episodeId, current.draft, layout), ...clipOperations, ...removedSubjectEntityNodeOperations(canvas, current.draft, next.draft, owner)]);
                    if (operations.length) measure("canvas_operation_apply", () => this.db.applyCanvasProjectOperations(canvasId!, Number(canvas.revision || 0), operations, { operationId: projectionOperationId, runtimeWrite: true, withinTransaction: true, deferredCommits: scriptCommits, source: { kind: "system", clientId: "production:scripts", label: "同步正式制作节点输入" } }));
                } else {
                    const operations = scriptNodeOperations(canvas, next.draft, { kind: this.ownerKind, id: episodeId }, current.draft);
                    if (operations.length) measure("canvas_operation_apply", () => this.db.applyCanvasProjectOperations(canvasId!, Number(canvas.revision || 0), operations, { operationId: projectionOperationId, runtimeWrite: true, withinTransaction: true, deferredCommits: scriptCommits, source: { kind: "system", clientId: "production:scripts", label: "同步正式制作节点输入" } }));
                }
            }
            if (options.clipSync?.pending.size) {
                const refreshes = this.clipRefreshStore(episodeId).byEditAll(operationId).map(clipRefreshReceipt);
                Object.assign(next, { clipRefreshes: refreshes, ...(refreshes.length === 1 ? { clipRefresh: refreshes[0] } : {}) });
            }
            measure("dependency_and_receipt_persist", () => {
                if (!options.shotDependencyFreeEdit) this.syncSubjectClipDependencies(episodeId, next.draft.director);
                this.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_json, published_version, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(episode_id) DO UPDATE SET revision = excluded.revision, draft_json = excluded.draft_json, published_json = excluded.published_json, published_version = excluded.published_version, updated_at = excluded.updated_at, archived_at = excluded.archived_at")
                    .run(episodeId, next.revision, JSON.stringify(withoutDirectorProjection(next.draft)), next.published ? JSON.stringify(withoutDirectorProjection(next.published)) : null, next.publishedVersion, next.updatedAt, next.archivedAt ?? null);
                this.prepare("INSERT INTO episode_production_operations (operation_id, episode_id, request_hash, receipt_json, created_at) VALUES (?, ?, ?, ?, ?)")
                    .run(operationId, episodeId, requestHash, encodeReceipt(dedupReceipt(publicProductionRecord(next) as ProductionRecord)), next.updatedAt);
                this.db.db.prepare("INSERT INTO production_operation_keys(owner_kind,owner_id,operation_id,request_hash,committed_revision,created_at) VALUES(?,?,?,?,?,?)")
                    .run(this.ownerKind, episodeId, operationId, requestHash, next.revision, next.updatedAt);
            });
            measure("pre_commit_hook", () => options.beforeCommit?.(next));
            measure("sqlite_commit", () => this.db.db.exec("COMMIT"));
            this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { revision: next.revision, publishedVersion: next.publishedVersion } });
            scriptCommits.forEach(commit => this.db.notifyCanvasCommit(commit));
            return { ...next, replayed: false };
            };
            return finishMutation(measure("source_validation_and_mutation", () => mutate(current)));
        } catch (error) { this.db.db.exec("ROLLBACK"); throw error; }
    }

    private commit(episodeId: string, operationId: string, expectedRevision: number | null, requestHash: string, mutate: (record: ProductionRecord) => ProductionRecord & { impact?: ProductionImpact }, options: Parameters<EpisodeProductionService["commitCore"]>[5] = {}) {
        return this.commitCore(episodeId, operationId, expectedRevision, requestHash, mutate, options);
    }

    private batchFromRow(row: Record<string, any>): ProductionBatch {
        return {
            runId: String(row.run_id), episodeId: String(row.scene_id || row.episode_id || row.project_id), version: Number(row.version),
            sourceRevision: Number(row.source_revision), idempotencyKey: String(row.idempotency_key), status: String(row.status),
            targets: JSON.parse(String(row.targets_json)) as string[], plan: JSON.parse(String(row.plan_json)) as ProductionImpact,
            engine: row.engine_json ? JSON.parse(String(row.engine_json)) as Record<string, unknown> : null,
            settings: JSON.parse(String(row.settings_json)) as Record<string, unknown>,
            executionSnapshot: row.execution_snapshot_json ? JSON.parse(String(row.execution_snapshot_json)) : null,
            submitted: JSON.parse(String(row.submitted_json)) as ProductionRun["submitted"], error: row.error === null ? null : String(row.error),
            pauseRequested: Boolean(row.pause_requested), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
        };
    }

    private fromRow(episodeId: string, row: Row, projectRuntimeView = true): ProductionRecord {
        const draftRaw = JSON.parse(row.draft_json);
        const publishedRaw = row.published_json ? JSON.parse(row.published_json) : null;
        // Parse stored snapshots without rewriting them. Public get rejects old
        // formats below; the explicit maintenance commit is the only caller that
        // opts into reading one for an authorized source replacement.
        const draft = episodeProductionHistoryDataSchema.parse(draftRaw) as EpisodeProductionData;
        const draftSourceOnly = Boolean(draft.director && isSubjectPromptAssembly(draft.director.source)
            && !["scenes", "shots", "clipGroups"].some(key => Object.hasOwn(draftRaw, key)));
        if (draftSourceOnly && projectRuntimeView) { projectDirector(draft, false); this.hydrateDirectorRuntimeView(episodeId, draft, row.published_version); }
        let published: EpisodeProductionData | null = publishedRaw ? episodeProductionHistoryDataSchema.parse(publishedRaw) as EpisodeProductionData : null;
        const publishedIsV2 = Boolean(published?.director && isSubjectPromptAssembly(published.director.source));
        const publishedSourceOnly = !publishedIsV2 || !["scenes", "shots", "clipGroups"].some(key => Object.hasOwn(publishedRaw, key));
        if (published?.director && publishedSourceOnly && projectRuntimeView) {
            projectDirector(published, false);
            this.hydrateDirectorRuntimeView(episodeId, published, row.published_version);
        }
        return { episodeId, revision: row.revision, draft, published, publishedVersion: row.published_version, updatedAt: row.updated_at, archivedAt: row.archived_at || null,
            ...(draft.director && isSubjectPromptAssembly(draft.director.source) ? { storageFormat: draftSourceOnly && publishedSourceOnly ? "v2-single-source" : "v2-projection-migration-required" } : {}),
            ...(draft.director && isSubjectPromptAssembly(draft.director.source) && published?.director && !isSubjectPromptAssembly(published.director.source) ? { publishedFormatStatus: "legacy-maintenance-required" as const } : {}) };
    }

    private hydrateDirectorRuntimeView(episodeId: string, data: EpisodeProductionData, version: number) {
        const director = data.director;
        if (!director || !isSubjectPromptAssembly(director.source)) return;
        const canvasId = this.ownerKind === "canvas" ? episodeId : this.episodeInfo(episodeId).canvasId;
        const project = canvasId ? this.db.getCanvasProject(canvasId) : undefined;
        const owner = { kind: this.ownerKind, id: episodeId };
        const matches = new Map<string, Array<{ node: Record<string, any>; segment: Record<string, any> }>>();
        for (const node of (project?.nodes as Array<Record<string, any>> | undefined) || []) {
            const metadata = record(node.metadata);
            if (String(metadata.productionOwnerId || "") !== owner.id || String(metadata.productionOwnerKind || "") !== owner.kind) continue;
            for (const segment of clipRows(metadata.segments)) {
                const targetId = String(record(segment.productionClipProjection).targetId || "");
                if (!targetId) continue;
                const items = matches.get(targetId) || [];
                items.push({ node, segment });
                matches.set(targetId, items);
            }
        }
        // Ownership metadata is a claim that can drift: a scene node copied from the
        // previous episode, or a row restored by hand, keeps or loses the owner tag
        // while its Clip rows still identify themselves by targetId. Bind through the
        // carrier node instead of reporting the production as unbound, which used to
        // fail silently (no prompt ever reached the node while every artifact read ready).
        const currentSceneIds = new Set(productionSceneEntries(director.source).map(scene => scene.id));
        const claimable = project ? claimableProductionClipNodes(project, data, owner, new Set(
            ((project.nodes as Array<Record<string, any>> | undefined) || [])
                .filter(node => currentSceneIds.has(String(record(node.metadata).productionSceneId || "")))
                .map(node => String(node.id || "")))) : { nodeByTarget: new Map<string, string>() };
        const unbound: string[] = [];
        for (const group of data.clipGroups) {
            let candidates = matches.get(group.id) || [];
            if (candidates.length !== 1) {
                const carrierId = claimable.nodeByTarget.get(group.id);
                const carrier = carrierId ? ((project?.nodes as Array<Record<string, any>> | undefined) || []).find(node => String(node.id) === carrierId) : undefined;
                const row = carrier ? clipRows(record(carrier.metadata).segments).find(segment => String(record(segment.productionClipProjection).targetId || "") === group.id) : undefined;
                candidates = carrier && row ? [{ node: carrier, segment: row }] : [];
            }
            if (candidates.length !== 1) {
                group.nodeId = null;
                group.segmentId = null;
                unbound.push(group.id);
                continue;
            }
            const [{ node, segment }] = candidates;
            group.nodeId = String(node.id || "") || null;
            group.segmentId = String(segment.id || "") || null;
            group.sourceVersion = Number(record(segment.archivedResultOrigin).sourceVersion || version || 0);
            if (typeof segment.inputOutdated === "boolean") group.inputOutdated = segment.inputOutdated;
            const origin = record(segment.archivedResultOrigin);
            if (origin.generationLogId && origin.taskId && origin.sourceHash) group.selectedResult = {
                generationLogId: String(origin.generationLogId), taskId: String(origin.taskId),
                sourceVersion: Number(origin.sourceVersion || version || 1), sourceHash: String(origin.sourceHash),
                ...(origin.sourceNodeId ? { sourceNodeId: String(origin.sourceNodeId) } : {}),
            };
        }
        // Never let an unbound Clip look like a healthy production: the compiler still
        // produces ready artifacts while nothing can reach the canvas.
        if (unbound.length) console.warn("PRODUCTION_CLIP_UNBOUND", JSON.stringify({ owner, canvasId, targets: unbound.slice(0, 20), total: unbound.length }));
    }

    private episode(episodeId: string) {
        const episode = this.projectScope
            ? (this.db.getCanvasProject(episodeId) ? { id: episodeId, canvasId: episodeId, fullPlot: "", title: "", dramaId: "", episodeNumber: 0, synopsis: "" } : null)
            : this.db.getDramaEpisode(episodeId);
        if (!episode) throw new Error("分集不存在");
        return episode;
    }

    private restoreArchivedSceneResults(episodeId: string, current: ProductionRecord, draft: EpisodeProductionData, published: EpisodeProductionData,
        operation: Extract<ProductionOperation, { type: "restore_archived_scene_results" }>, operationId: string, canvasCommits?: CanvasCommit[]) {
        if (this.ownerKind !== "episode" || this.projectScope) throw new Error("迁移前场次视频恢复仅支持分集制作稿");
        const canvasId = this.episodeInfo(episodeId).canvasId;
        const project = canvasId && this.db.getCanvasProject(canvasId);
        if (!canvasId || !project || !draft.director || !published.director) throw new Error("恢复缺少固定分集画布或导演稿");
        if (Number(project.revision || 0) !== operation.expectedCanvasRevision) throw new Error(`恢复画布 revision 已变化：当前 ${Number(project.revision || 0)}`);
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, any>> : [];
        const byId = new Map(nodes.map(node => [String(node.id), node]));
        const sourceNode = byId.get(operation.sourceNodeId);
        const sourceMetadata = record(sourceNode?.metadata);
        if (!sourceNode || !isH3NodeType(String(sourceNode.type)) || !String(sourceMetadata.productionArchiveLabel || "").includes("原视频")) throw new Error("来源必须是保留原视频的迁移归档 H3 节点");
        const sourceSegments = Array.isArray(sourceMetadata.segments) ? sourceMetadata.segments as Array<Record<string, any>> : [];
        const sourceSegmentById = new Map(sourceSegments.map(segment => [String(segment.id || ""), segment]));
        const sceneEntries = productionSceneEntries(draft.director.source);
        const activeStatuses = new Set(["queued", "pending", "running", "loading", "generating", "awaiting_confirmation"]);
        const targetNodeIds = [...new Set(draft.clipGroups.map(group => String(group.nodeId || "")).filter(Boolean))];
        for (let offset = 0; ; offset += 500) {
            const page = this.db.listTasks({ projectId: canvasId, nodeIds: [operation.sourceNodeId, ...targetNodeIds], limit: 500, offset });
            const active = page.find(task => activeStatuses.has(task.status));
            if (active) throw new Error(`相关 H3 任务 ${active.id} 仍在执行，不能恢复归档结果`);
            if (page.length < 500) break;
        }

        const canvasOperations: CanvasOperation[] = [];
        for (const group of draft.clipGroups) {
            const segmentId = String(group.segmentId || "");
            const sourceClip = sourceSegmentById.get(segmentId);
            if (!sourceClip?.resultStorageKey || sourceClip.status !== "success") continue;
            const storageKey = String(sourceClip.resultStorageKey);
            const sceneIds = productionSceneIdsForShots(sceneEntries, group.shotIds);
            if (sceneIds.length !== 1) throw new Error(`Clip ${group.id} 未映射到唯一正式场次，不能恢复归档视频`);
            const sceneId = sceneIds[0];
            const targetNodeId = String(group.nodeId || "");
            const targetNode = targetNodeId ? byId.get(targetNodeId) : undefined;
            const expectedNodeId = productionLayoutStableId("production-h3-scene", episodeId, sceneId);
            if (!targetNode || targetNodeId !== expectedNodeId || !isH3NodeType(String(targetNode.type)) || String(record(targetNode.metadata).productionSceneId || "") !== sceneId) {
                throw new Error(`Clip ${group.id} 没有绑定到场次 ${sceneId} 的正式 H3 节点`);
            }
            const targetClip = (Array.isArray(record(targetNode.metadata).segments) ? record(targetNode.metadata).segments as Array<Record<string, any>> : []).find(clip => String(clip.id || "") === segmentId);
            if (!targetClip || String(record(targetClip.productionClipProjection).targetId || "") !== group.id) throw new Error(`场次 H3 缺少正式 Clip 投影：${group.id}`);
            if (targetClip.resultStorageKey && String(targetClip.resultStorageKey) !== storageKey) throw new Error(`场次 Clip ${group.id} 已绑定其他视频，拒绝覆盖`);
            if (activeStatuses.has(String(targetClip.status || ""))) throw new Error(`场次 Clip ${group.id} 正在运行，拒绝恢复归档视频`);

            const archiveSourceHash = String(record(sourceClip.productionClipProjection).sourceHash || sourceClip.directorSourceHash || "");
            const publishedSourceHash = String(published.director?.sourceHash || "");
            if (!archiveSourceHash || archiveSourceHash !== publishedSourceHash) throw new Error(`迁移前视频 ${group.id} 与当前发布版本的导演源稿哈希不匹配`);
            const logs = this.db.listGenerationLogs({ projectId: canvasId, nodeId: operation.sourceNodeId, segmentId, status: "success", limit: 100 })
                .filter(log => log.outputs.some(output => output.storageKey === storageKey));
            const candidates = logs.flatMap(log => {
                const task = log.runtimeTaskId ? this.db.getTask(log.runtimeTaskId) : null;
                if (!task || task.status !== "succeeded" || task.projectId !== canvasId || task.nodeId !== operation.sourceNodeId || task.segmentId !== segmentId) return [];
                const outputs = [...task.outputs, ...(Array.isArray(record(task.result).media) ? record(task.result).media as Array<Record<string, any>> : [])];
                const output = outputs.find(item => item.storageKey === storageKey && String(item.mimeType || "video/mp4").startsWith("video/"));
                return output ? [{ log, task, output }] : [];
            });
            if (candidates.length !== 1) throw new Error(`Clip ${group.id} 的归档媒体无法与唯一成功任务和日志对应`);
            const { log, task, output } = candidates[0];
            const media = this.db.getMediaFile(storageKey);
            if (!media || !fs.existsSync(media.filePath) || !String(media.mimeType || "").startsWith("video/")) throw new Error(`归档媒体 ${storageKey} 不可用`);
            const sha256 = promptHashBytes(media.filePath);
            const loggedOutput = log.outputs.find(item => item.storageKey === storageKey)!;
            if ((output.sha256 && output.sha256 !== sha256) || (loggedOutput.sha256 && loggedOutput.sha256 !== sha256)) throw new Error(`Clip ${group.id} 的归档视频摘要与任务日志不一致`);

            const parentTaskId = String(task.parentTaskId || record(task.params).parentTaskId || task.id);
            const bindingRows = [...new Set([task.id, parentTaskId])].map(taskId =>
                this.db.db.prepare("SELECT * FROM production_task_bindings WHERE task_id=? AND owner_kind=? AND owner_id=?").get(taskId, "episode", episodeId) as Record<string, any> | undefined).filter(Boolean) as Array<Record<string, any>>;
            const binding = bindingRows.find(row => {
                if (row.project_id !== canvasId || row.node_id !== operation.sourceNodeId || row.target_kind !== "segment" || row.status === "submitted") return false;
                const targets = JSON.parse(String(row.targets_json || "[]")) as Array<{ targetId?: string; segmentId?: string }>;
                return (row.target_id === group.id || targets.some(target => target.targetId === group.id && target.segmentId === segmentId));
            });
            // Older aggregate H3 runs may only have a run-level binding. The exact successful log,
            // task and archived Clip identity remain the authority when no per-Clip binding exists.
            const sourceHash = String(binding?.source_hash || record(sourceClip.productionClipProjection).sourceHash || sourceClip.directorSourceHash || published.director.sourceHash);
            const sourceVersion = Number(binding?.version || current.publishedVersion);
            const inputOutdated = sourceHash !== draft.director.sourceHash || clipInputHash(sourceClip) !== clipInputHash(targetClip);
            const selectedResult = { generationLogId: log.id, taskId: task.id, sourceVersion, sourceHash, sourceNodeId: operation.sourceNodeId };
            Object.assign(group, { selectedResult, inputOutdated });
            if (String(targetClip.resultStorageKey || "") === storageKey && targetClip.status === "success") continue;
            const url = `/media/${encodeURIComponent(storageKey)}`;
            canvasOperations.push({ type: "update_h3_segment", nodeId: targetNodeId, segmentId, expectedFields: { resultStorageKey: targetClip.resultStorageKey, status: targetClip.status }, patch: {
                result: url, resultStorageKey: storageKey, results: [{ url, storageKey, mimeType: media.mimeType }], status: "success", progress: 1,
                runtimeTaskId: "", parentTaskId: "", errorDetails: "", cacheFingerprint: "", firstPassReady: false, firstPassResult: "", firstPassStorageKey: "", firstPassFingerprint: "",
                archivedResultOrigin: { sourceNodeId: operation.sourceNodeId, sourceSegmentId: segmentId, generationLogId: log.id, taskId: task.id, storageKey, sourceVersion, sourceHash },
            } });
        }
        if (!draft.clipGroups.some(group => group.selectedResult?.sourceNodeId === operation.sourceNodeId)) throw new Error("迁移前归档节点没有可恢复的成功视频");
        if (canvasCommits && canvasOperations.length) this.db.applyCanvasProjectOperations(canvasId, operation.expectedCanvasRevision, canvasOperations, {
            operationId: `${operationId}:restore-archived-scene-results`, runtimeWrite: true, withinTransaction: true, deferredCommits: canvasCommits,
            source: { kind: "system", clientId: "production:restore-archived-scene-results", label: "恢复迁移前场次视频结果" },
        });
    }

    private selectDirectorResult(episodeId: string, draft: EpisodeProductionData,
        op: Extract<ProductionOperation, { type: "select_director_result" }>, operationId: string, canvasCommits?: CanvasCommit[]) {
        const canvasId = this.episode(episodeId).canvasId;
        const project = canvasId && this.db.getCanvasProject(canvasId);
        const node = project && (project.nodes as Record<string, any>[]).find(node => node.id === op.nodeId);
        if (Boolean(op.generationLogId) === Boolean(op.taskId)) throw new Error("必须且只能提供 generationLogId 或 taskId");
        const taskLogs = op.generationLogId ? [] : this.db.listGenerationLogs({ projectId: canvasId || undefined, nodeId: op.nodeId, runtimeTaskId: op.taskId, status: "success", limit: 2 }).filter(item => !item.segmentId);
        if (!op.generationLogId && taskLogs.length !== 1) throw new Error("任务没有唯一对应的成功归档日志；请回读节点历史后重试");
        const log = this.db.getGenerationLog(op.generationLogId || taskLogs[0].id);
        if (!node || !log || log.status !== "success" || log.projectId !== canvasId || log.nodeId !== op.nodeId) throw new Error("历史结果不属于当前制作节点，或尚未成功归档");
        if (Number(project!.revision) !== op.canvasRevision) throw new Error("画布已变化，请刷新历史后重新选择");
        const task = log.runtimeTaskId && this.db.getTask(log.runtimeTaskId);
        if (!task || task.status !== "succeeded" || task.projectId !== canvasId || task.nodeId !== op.nodeId || task.segmentId !== log.segmentId) throw new Error("历史结果缺少可核验的成功任务");
        const taskId = String(task.parentTaskId || record(task.params).parentTaskId || task.id);
        // An explicit human history selection targets the current draft. Publication
        // and old task snapshot formats are not prerequisites for this edit.
        const director = draft.director;
        if (!director) throw new Error("当前制作记录缺少导演数据，无法核对历史结果归属");
        let binding = this.db.db.prepare("SELECT * FROM production_task_bindings WHERE task_id=? AND owner_kind=? AND owner_id=?")
            .get(taskId, this.ownerKind, episodeId) as Record<string, any> | undefined;
        if (!binding) {
            // Production batches persist their exact task/target mapping in submitted_json,
            // independently of native node controls' production_task_bindings.
            const targetId = `${op.targetKind === "keyframe" ? "frame" : op.targetKind}:${op.targetId}`;
            const receipt = this.prepare(`SELECT b.version,
                COALESCE(json_extract(b.execution_snapshot_json, '$.sourceHash'), json_extract(v.snapshot_json, '$.director.sourceHash')) AS source_hash
                FROM episode_production_batches b
                LEFT JOIN episode_production_versions v ON v.episode_id=b.episode_id AND v.version=b.version,
                json_each(b.submitted_json) submitted
                WHERE b.episode_id=? AND json_extract(submitted.value, '$.taskId')=?
                AND json_extract(submitted.value, '$.id')=? AND json_extract(submitted.value, '$.kind')=?
                AND json_extract(submitted.value, '$.projectId')=? AND json_extract(submitted.value, '$.nodeId')=?
                AND json_extract(submitted.value, '$.segmentId') IS ?
                ORDER BY b.created_at DESC LIMIT 1`).get(episodeId, taskId, targetId, op.targetKind === "segment" ? "h3" : "image", canvasId!, op.nodeId, log.segmentId || null);
            if (receipt?.source_hash) binding = { ...receipt, project_id: canvasId, node_id: op.nodeId, target_kind: op.targetKind, target_id: op.targetId,
                targets_json: JSON.stringify([{ targetId: op.targetId, segmentId: log.segmentId }]), status: "bound" };
        }
        if (!binding || binding.project_id !== canvasId || binding.node_id !== op.nodeId || binding.target_kind !== op.targetKind || binding.status === "submitted") throw new Error("历史任务不属于当前正式制作对象，或尚未完成结果绑定");
        const outputs = [...task.outputs, ...(Array.isArray(record(task.result).media) ? record(task.result).media as Record<string, any>[] : [])];
        const output = outputs.find(output => output.storageKey === op.storageKey);
        const media = this.db.getMediaFile(op.storageKey);
        if (!output || !log.outputs.some(output => output.storageKey === op.storageKey) || !media || !fs.existsSync(media.filePath)) throw new Error("历史任务、日志和归档媒体不一致");
        const sha256 = promptHashBytes(media.filePath);
        if (output.sha256 && output.sha256 !== sha256) throw new Error("历史归档媒体摘要不一致");
        const metadata = record(node.metadata);
        const active = String(metadata.runtimeTaskId || "");
        if (["queued", "loading", "awaiting_confirmation"].includes(String(metadata.status)) || active && ["queued", "running", "awaiting_confirmation"].includes(this.db.getTask(active)?.status || "")) throw new Error("节点正在生成，不能替换活动结果");
        const selectedResult = { generationLogId: log.id, taskId, sourceVersion: Number(binding.version), sourceHash: String(binding.source_hash) };
        const staleInput = binding.source_hash !== director.sourceHash;
        let operations: Array<Record<string, unknown> & { type: string }>;
        if (op.targetKind === "segment") {
            const group = draft.clipGroups.find(group => group.id === op.targetId);
            const targets = JSON.parse(String(binding.targets_json)) as Array<{ targetId: string; segmentId?: string }>;
            if (!group || group.nodeId !== op.nodeId || log.segmentId !== group.segmentId || !targets.some(target => target.targetId === op.targetId && target.segmentId === group.segmentId)) throw new Error("历史视频不属于这个正式 Clip");
            const clip = (Array.isArray(metadata.segments) ? metadata.segments as Record<string, unknown>[] : []).find(clip => clip.id === group.segmentId);
            if (!clip || ["queued", "loading", "awaiting_confirmation"].includes(String(clip.status))) throw new Error("Clip 正在生成，不能替换活动结果");
            if (!String(media.mimeType).startsWith("video/")) throw new Error("Clip 历史结果必须是视频");
            const alreadyActive = String(clip.resultStorageKey || "") === op.storageKey && clip.status === "success";
            const logParams = record(log.params);
            const submission = record(logParams.submission);
            const taskParams = record(task.params);
            const expectedRuntime = record(record(taskParams.h3ExecutionContract).expectedRuntime);
            const settingsSource = Object.keys(expectedRuntime).length ? expectedRuntime : Object.keys(taskParams).length ? taskParams : logParams;
            const safeSettingsSource = generationSettingsSnapshot(settingsSource, {});
            const settings = Object.fromEntries(H3_PARAM_KEYS
                .filter(key => Object.prototype.hasOwnProperty.call(safeSettingsSource, key))
                .map(key => [key, safeSettingsSource[key]]));
            const historicalPrompt = typeof submission.authoredPrompt === "string" ? submission.authoredPrompt
                : typeof logParams.prompt === "string" ? logParams.prompt
                    : typeof taskParams.prompt === "string" ? taskParams.prompt : "";
            if (historicalPrompt.trim()) settings.prompt = historicalPrompt;
            operations = alreadyActive
                ? clip.inputOutdated === staleInput ? [] : [{ type: "update_h3_segment", nodeId: op.nodeId, segmentId: group.segmentId,
                    expectedFields: { resultStorageKey: clip.resultStorageKey, status: clip.status }, patch: { inputOutdated: staleInput } }]
                : [{ type: "restore_h3_output", nodeId: op.nodeId, segmentId: group.segmentId, generationLogId: log.id, storageKey: op.storageKey, settings }];
            Object.assign(group, { selectedResult, inputOutdated: staleInput });
            // 级联标脏（影策 drama_canvas.go Cascade 语义）：切回更早/不同的成片时，
            // 依赖本段尾帧的下一段必须重跑（只靠 tail-frame-worker 的 sourceStorageKey CAS 会让旧锚点失效，
            // 但下一段自身不会被标过期），且整集成片显式过期——不依赖 generatedAt 与 final.at 的时间先后，
            // 否则切回更早的 take 时 isFinalStale() 因时间比较判不出过期。
            const needsCascade = staleInput || !alreadyActive;
            if (needsCascade) {
                const outgoing = (director.boundaries || []).filter((boundary: Record<string, unknown>) =>
                    String(boundary.from) === op.targetId && (
                        boundary.tailFrame === true || boundary.motionContext === true || boundary.videoContinuation === true));
                const nextIds = new Set(outgoing.map((boundary: Record<string, unknown>) => String(boundary.to)));
                for (const next of draft.clipGroups) {
                    if (!nextIds.has(String(next.id))) continue;
                    next.inputOutdated = true;
                    // 同步把画布上该段的提示词/绑定标成过期（运行时投影，不写源稿）。
                    if (canvasCommits && next.nodeId && next.segmentId) {
                        canvasCommits.push({
                            type: "update_h3_segment", nodeId: next.nodeId, segmentId: next.segmentId,
                            patch: { inputOutdated: true },
                        } as never);
                    }
                }
                const draftDirector = draft.director as Record<string, any> | undefined;
                const final = draftDirector?.workflow?.finalResource as Record<string, unknown> | undefined;
                if (final?.storageKey) draftDirector!.workflow.finalResource = { ...final, stale: true };
                // 成片真列由草稿投影统一写回（final-composer 按 inputOutdated 派生过期），
                // 不在这里直写 DB——edit 可能整体回滚，直接写会留下假 stale。
            }
        } else {
            if (binding.target_id !== op.targetId || !String(media.mimeType).startsWith("image/")) throw new Error("历史图片不属于这个正式资产或关键帧");
            const assetId = op.targetKind === "keyframe" ? director.shotInputs[op.targetId]?.keyframeAssetId : op.targetId;
            const asset = assetId && director.assets[assetId];
            const plan = assetId ? clipRows(director.source.asset_plan).find(item => String(item.asset_id || item.id || "") === assetId) : undefined;
            if (!assetId || !asset || asset.nodeId !== op.nodeId || plan?.sharedSource) throw new Error("请在原资产画布选择版本，不能修改共享引用");
            const priorKey = asset.storageKey;
            const selected = { ...asset, storageKey: op.storageKey, sha256, status: "generated" as const, evidence: "", inputOutdated: staleInput, selectedResult };
            director.assets[assetId] = selected;
            if (op.targetKind === "keyframe") {
                draft.keyframes[op.targetId] = { nodeId: op.nodeId, storageKey: op.storageKey, sourceVersion: selectedResult.sourceVersion };
                delete draft.keyframeReviews[op.targetId];
            }
            for (const artifact of director.artifacts) if (priorKey !== op.storageKey && artifact.references.some(ref => ref.nodeId === op.nodeId || ref.storageKey === priorKey)) artifact.status = "stale";
            const images = Array.isArray(metadata.images) ? metadata.images as Record<string, unknown>[] : [];
            const imageId = images.find(image => image.storageKey === op.storageKey)?.id || `history:${log.id}:${op.storageKey}`;
            const generationTaskId = String(log.runtimeTaskId || task.id);
            const image = { id: imageId, status: "success", storageKey: op.storageKey, content: `/media/${encodeURIComponent(op.storageKey)}`, naturalWidth: media.width || 0, naturalHeight: media.height || 0, bytes: media.bytes, mimeType: media.mimeType, generationTaskId, generationLogId: log.id };
            const { id: selectedImageId, ...imageMetadata } = image;
            const imageIndex = images.findIndex(candidate => candidate.storageKey === op.storageKey);
            const nextImages = imageIndex < 0
                ? [...images, image]
                : images.map((candidate, index) => index === imageIndex ? { ...candidate, ...image } : candidate);
            const selectedMetadata: Record<string, unknown> = {
                ...imageMetadata,
                url: image.content,
                images: nextImages,
                primaryImageId: selectedImageId,
                generationTaskId,
                status: "success",
                runtimeTaskId: "",
                runProgress: 1,
                errorDetails: "",
            };
            const selectedNodeImage = {
                storageKey: op.storageKey,
                url: image.content,
                name: String(record(metadata.propImage)["name"] || record(metadata.sceneImage)["name"] || node.title || "image.png"),
                width: image.naturalWidth,
                height: image.naturalHeight,
                bytes: image.bytes,
                mimeType: image.mimeType,
                generationTaskId,
                generationLogId: log.id,
            };
            if (node.type === "prop") selectedMetadata.propImage = { ...record(metadata.propImage), ...selectedNodeImage };
            else if (node.type === "scene") selectedMetadata.sceneImage = { ...record(metadata.sceneImage), ...selectedNodeImage };
            else if (node.type === "character") {
                const characterImages = Array.isArray(metadata.characterImages) ? metadata.characterImages as Record<string, unknown>[] : [];
                const characterIndex = characterImages.findIndex(candidate => candidate.storageKey === op.storageKey);
                selectedMetadata.characterImages = characterIndex < 0
                    ? [...characterImages, { ...selectedNodeImage, id: selectedImageId }]
                    : characterImages.map((candidate, index) => index === characterIndex ? { ...candidate, ...selectedNodeImage, id: selectedImageId } : candidate);
                selectedMetadata.characterPrimaryIndex = characterIndex < 0 ? characterImages.length : characterIndex;
            } else if (node.type === "config" && metadata.generationMode === "image") {
                selectedMetadata.activeImageHistoryId = selectedImageId;
                selectedMetadata.activeImageHistoryExplicit = true;
                selectedMetadata.smartImageReferenceSelection = { mode: "selected_result", resultId: selectedImageId };
            }
            operations = [{ type: "update_node", id: op.nodeId, metadata: selectedMetadata }];
        }
        if (canvasCommits && operations.length) this.db.applyCanvasProjectOperations(canvasId!, op.canvasRevision, operations, { operationId: `${operationId}:result:${op.targetKind}:${op.targetId}`, runtimeWrite: true, withinTransaction: true, deferredCommits: canvasCommits, source: { kind: "system", clientId: "production:history", label: "选用制作历史结果" } });
    }

    private applyDirectorAssetReview(episodeId: string, draft: EpisodeProductionData, published: EpisodeProductionData, op: Extract<ProductionOperation, { type: "review_director_asset" }>, version: number) {
        const production = published.director;
        if (!production || version !== op.version || production.sourceHash !== op.sourceHash) throw new Error("审核目标不属于当前发布版本");
        const asset = production.assets[op.assetId];
        const frameShotId = Object.entries(production.shotInputs).find(([, input]) => input.keyframeAssetId === op.assetId)?.[0];
        const frame = frameShotId ? published.keyframes[frameShotId] : undefined;
        const expectedNodeId = frame?.nodeId || asset?.nodeId;
        const expectedStorageKey = frame?.storageKey || asset?.storageKey;
        if (!expectedNodeId || !expectedStorageKey || expectedNodeId !== op.nodeId || expectedStorageKey !== op.storageKey) throw new Error("审核媒体与该资产当前绑定版本不一致");
        const media = this.db.getMediaFile(op.storageKey);
        if (!media || !fs.existsSync(media.filePath)) throw new Error("审核媒体未归档或不可访问");
        const actualHash = crypto.createHash("sha256").update(fs.readFileSync(media.filePath)).digest("hex");
        if (actualHash !== op.sha256) throw new Error("审核媒体摘要与归档文件不一致");
        const node = this.canvasNode(episodeId, op.nodeId);
        const metadata = record(node.metadata);
        const propImage = record(metadata.propImage);
        const hasPropImage = node.type === "prop" && propImage.storageKey === op.storageKey;
        if (!["image", "character", "scene"].includes(String(node.type)) && !hasPropImage && !(node.type === "config" && metadata.generationMode === "image")) throw new Error("资产审核目标必须含有图片媒体");
        if (!JSON.stringify(node).includes(op.storageKey)) throw new Error("目标节点没有绑定待审核媒体");
        const plannedAsset = (Array.isArray(production.source.asset_plan) ? production.source.asset_plan : []).map(record).find(item => String(item.asset_id || item.id || "") === op.assetId);
        const updatedAsset = { ...(asset || { version: String(plannedAsset?.version || `v${version}`), status: "generated" as const }), nodeId: op.nodeId, storageKey: op.storageKey, sha256: actualHash, status: op.verdict, evidence: op.evidence, inputOutdated: false };
        production.assets[op.assetId] = updatedAsset;
        if (frameShotId) published.keyframeReviews[frameShotId] = { verdict: op.verdict === "approved" ? "approved" : "rejected", evidence: op.evidence, sourceVersion: version };
        if (draft.director?.sourceHash === production.sourceHash) {
            draft.director.assets[op.assetId] = structuredClone(updatedAsset);
            if (frameShotId) draft.keyframeReviews[frameShotId] = { verdict: op.verdict === "approved" ? "approved" : "rejected", evidence: op.evidence, sourceVersion: version };
        }
    }

    private apply(episodeId: string, draft: EpisodeProductionData, op: ProductionOperation, sourceVersion: number, canvasCommits?: CanvasCommit[], deferDirectorProjection = false, allowMissingSourceEntityCreate = true, overwriteCompiledPromptTargets?: ReadonlySet<string>, sceneRuntime = false) {
        if (op.type === "archive_director_scene") {
            if (!op.confirmed) throw new Error("SCENE_DELETE_CONFIRMATION_REQUIRED: 必须先确认删除场次");
            return archiveDirectorScene({ db: this.db, owner: { kind: this.ownerKind, id: episodeId }, draft, sceneId: op.sceneId,
                expectedCanvasRevision: op.expectedCanvasRevision, canvasCommits: canvasCommits || [],
                assertTargetsIdle: targets => {
                    const occupied = this.targetOccupancy(episodeId, targets);
                    if (occupied.length) throw new Error(`SCENE_DELETE_TARGET_OCCUPIED: ${occupied.map(item => `${item.targetId}:${item.status}`).join("；")}`);
                } });
        }
        if (op.type === "restore_director_scene") return restoreDirectorScene({ db: this.db, owner: { kind: this.ownerKind, id: episodeId }, draft,
            archiveId: op.archiveId, expectedCanvasRevision: op.expectedCanvasRevision, canvasCommits: canvasCommits || [] });
        if (op.type === "delete_director_clip") {
            if (!op.confirmed) throw new Error("CLIP_DELETE_CONFIRMATION_REQUIRED: 必须先确认删除 Clip");
            return deleteDirectorClip({ db: this.db, owner: { kind: this.ownerKind, id: episodeId }, draft, segmentId: op.segmentId,
                expectedCanvasRevision: op.expectedCanvasRevision, canvasCommits: canvasCommits || [],
                assertTargetsIdle: targets => {
                    const occupied = this.targetOccupancy(episodeId, targets);
                    if (occupied.length) throw new Error(`CLIP_DELETE_TARGET_OCCUPIED: ${occupied.map(item => `${item.targetId}:${item.status}`).join("；")}`);
                } });
        }
        if (op.type === "bind_director_segment") {
            const group = draft.clipGroups.find(item => item.id === op.targetId);
            const node = this.canvasNode(episodeId, op.nodeId);
            if (!group || !isH3NodeType(String(node.type))) throw new Error("Segment 或 H3 节点不属于当前制作");
            // 允许外部 Agent 绑定：不再要求 segment 已预先登记在 H3 节点的 segments 列表中。
            // if (!(record(node.metadata).segments as Record<string, any>[] || []).some(item => item.id === op.segmentId)) throw new Error("Clip 不属于目标 H3 节点");
            group.nodeId = op.nodeId; group.segmentId = op.segmentId;
            projectDirector(draft);
            return;
        }
        if (op.type === "initialize_director_from_demand") {
            const episode = this.db.getDramaEpisode(episodeId);
            if (!episode) throw new Error(`分集不存在：${episodeId}`);
            const demand = String(episode.synopsis || "").trim() || String(episode.fullPlot || "").trim();
            if (!demand) throw new Error("CURRENT_DEMAND_EMPTY: 当前分集没有已保存的需求正文");
            // 需求没有「场景：」标记时不要拿集名/章名当场景地点：「第 4 集」「第三章」这类纯编号
            // 不是地点，写进 scene_registry 后会随拆镜登记成 Subject 并扩散进每个镜头的
            // subject_usages，校验时触发「Shot 引用了未登记 Subject」让整集无法保存。
            const demandScene = demand.match(/(?:【)?场景(?:】|[：:])\s*([^\r\n]+)/)?.[1]?.trim();
            const fallbackTitle = String(episode.title || "").trim();
            const location = demandScene || (/^第[\s\d一二三四五六七八九十百零两]+[集章话节回卷部篇]$/.test(fallbackTitle) ? "" : fallbackTitle);
            const timeOfDay = demand.match(/(?:【)?时间(?:】|[：:])\s*([^\r\n]+)/)?.[1]?.trim() || "";
            const scriptId = `script-${crypto.createHash("sha256").update(episode.id).digest("hex").slice(0, 12)}`;
            const scriptScenes = importDemandScriptBlocks(demand, { blockId: scriptId, sceneId: location, sceneName: location, location, timeOfDay });
            if (draft.director) {
                const director = draft.director;
                const source = director.source as Record<string, any>;
                const emptyCollections = ["script_scenes", "shots", "segments", "subject_registry", "character_registry", "scene_registry", "asset_plan", "asset_cards", "utterances"]
                    .every(key => source[key] === undefined || Array.isArray(source[key]) && source[key].length === 0);
                const ledger = record(source.ledger);
                const emptyLedger = ["facts", "initial", "events", "requirements", "coverage"]
                    .every(key => ledger[key] === undefined || Array.isArray(ledger[key]) && ledger[key].length === 0);
                const workflow = record(director.workflow);
                const currentWork = record(workflow.currentWork);
                const hasWorkflowActivity = Object.keys(currentWork).length > 0 || Boolean(workflow.agentThreadId)
                    || Object.keys(record(workflow.sceneWorks)).length > 0
                    || (Array.isArray(workflow.pendingDecisions) && workflow.pendingDecisions.some((item: unknown) => record(item).status === "pending"))
                    || Object.keys(record(workflow.sharedReviewWorks)).length > 0
                    || (Array.isArray(workflow.sharedAssetReviews) && workflow.sharedAssetReviews.length > 0)
                    || Boolean(workflow.sharedReview)
                    || Boolean(workflow.sharedReviewContinuation);
                const emptyShell = emptyCollections && emptyLedger && director.artifacts.length === 0 && Object.keys(director.assets).length === 0
                    && Object.keys(director.shotInputs).length === 0 && director.executionAuthorized !== true && !hasWorkflowActivity;
                if (!emptyShell) throw new Error("DIRECTOR_ALREADY_INITIALIZED: 当前正式稿已有内容或工作状态；拒绝覆盖");
                source.script_scenes = scriptScenes;
                // 只有解析出合法地点才种子化场景登记；location 为空（需求无场景标记且标题是集/章编号）
                // 时留空，真实场景由后续拆镜登记，避免把集名或脚本块 id 伪造成场景。
                if (location) source.scene_registry = [{ id: location, name: location, location, time_of_day: timeOfDay }];
                director.sourceHash = directorHash(source);
                director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
                director.executionAuthorized = false;
            } else {
                this.initializeDirector(draft,
                    `《${episode.title}》首版制作稿；以当前分集已保存需求为唯一正文来源。`,
                    scriptScenes,
                    this.planMediaProductionMode(episodeId));
            }
            projectDirector(draft);
            return;
        }
        if (op.type === "set_director_story_beats") {
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            const source = draft.director.source as Record<string, unknown>;
            source.hook = op.hook;
            source.cliffhanger = op.cliffhanger;
            draft.director.sourceHash = directorHash(draft.director.source);
            draft.director.executionAuthorized = false;
            draft.director.artifacts = draft.director.artifacts.map(artifact => artifact.status === "ready" ? { ...artifact, status: "stale" as const } : artifact);
            projectDirector(draft);
            return;
        }
        if (op.type === "set_director_brief") {
            if (draft.director) this.patchDirectorSource(draft.director, "brief", undefined, { value: op.brief });
            else this.initializeDirector(draft, op.brief, undefined, this.planMediaProductionMode(episodeId));
            projectDirector(draft);
            return;
        }
        if (op.type === "set_director_production") {
            if (Object.hasOwn(op.director.source, "_canvas_compilation_scope")) throw new Error("编译隔离标记不得写入正式源稿");
            const incoming = structuredClone(op.director);
            const trustedManualIds = new Set(clipRows(draft.director?.source.asset_plan).filter(plan => plan.created_by === "manual").map(plan => String(plan.id || plan.asset_id || "")));
            incoming.source.asset_plan = clipRows(incoming.source.asset_plan).map(plan => {
                const normalized = { ...plan };
                if (!trustedManualIds.has(String(normalized.id || normalized.asset_id || ""))) delete normalized.created_by;
                return normalized;
            });
            // The source flag is a compiler projection of the saved production setting.
            if (draft.settings.backgroundMusicEnabled === true || Object.hasOwn(incoming.source, "background_music_enabled")) incoming.source.background_music_enabled = draft.settings.backgroundMusicEnabled === true;
            incoming.sourceHash = directorHash(incoming.source);
            const existing = draft.director;
            if (existing) {
                const workflow = existing.workflow;
                const hasWorkflowRuntimeState = Boolean(workflow.currentWork || workflow.agentThreadId || workflow.sharedReview || workflow.sharedReviewContinuation)
                    || Object.keys(workflow.sceneWorks || {}).length > 0 || Object.keys(workflow.sharedReviewWorks || {}).length > 0
                    || (workflow.pendingDecisions || []).some(item => item.status === "pending");
                const hasRuntimeState = existing.artifacts.length > 0 || Object.keys(existing.assets).length > 0
                    || Object.keys(existing.shotInputs).length > 0 || existing.executionAuthorized
                    || hasWorkflowRuntimeState
                    || Object.values(existing.modules).some(module => module.status !== "planned");
                if (!hasRuntimeState) {
                    // The first saved source has no Backend runtime state to preserve.
                    // Keep the supplied initial package intact, but do not carry an
                    // execution authorization into the newly established source.
                    incoming.executionAuthorized = false;
                    draft.director = incoming;
                    projectDirector(draft);
                    return;
                }
                // Whole-source replacement is atomic at director.source. Backend-owned runtime
                // state stays attached to the production record; source-derived compilation
                // artifacts are retained as history but cannot remain active for the new source.
                const preserved = structuredClone(existing);
                if (sceneRuntime) for (const [workId, incomingWork] of Object.entries(incoming.workflow.sceneWorks || {})) {
                    const currentWork = preserved.workflow.sceneWorks?.[workId];
                    if (currentWork && incomingWork.workAdoptions) currentWork.workAdoptions = structuredClone(incomingWork.workAdoptions);
                }
                preserved.source = incoming.source;
                preserved.sourceHash = incoming.sourceHash;
                const nextSource = { ...existing, source: incoming.source, sourceHash: incoming.sourceHash };
                preserved.artifacts = preserved.artifacts.map(artifact => overwriteCompiledPromptTargets?.size && currentCompilationArtifact(nextSource, artifact)
                    ? artifact
                    : artifact.status === "ready" ? { ...artifact, status: "stale" as const } : artifact);
                preserved.executionAuthorized = false;
                if (overwriteCompiledPromptTargets?.size) {
                    const compiled = incoming.artifacts.filter(artifact => overwriteCompiledPromptTargets.has(artifact.targetId));
                    const targets = new Set(compiled.map(artifact => artifact.targetId));
                    preserved.artifacts = [...preserved.artifacts.filter(artifact => !targets.has(artifact.targetId)), ...compiled];
                    // Compilation resolves Subject pictures from the currently bound
                    // entity nodes. Persist those exact media bindings with the artifacts;
                    // otherwise the prompt is compiled from the latest image while the
                    // saved director keeps the previous asset hash and immediately marks
                    // every scoped artifact stale after apply.
                    preserved.assets = structuredClone(incoming.assets);
                    preserved.engine = incoming.engine;
                }
                if (preserved.workflow.currentWork) preserved.workflow.currentWork = { ...preserved.workflow.currentWork, sourceHash: incoming.sourceHash };
                draft.director = preserved;
            } else {
                if (incoming.workflow.currentWork) incoming.workflow.currentWork = { ...incoming.workflow.currentWork, sourceHash: incoming.sourceHash };
                incoming.executionAuthorized = false;
                draft.director = incoming;
            }
            projectDirector(draft);
            return;
        }
        if (op.type === "upsert_director_subject") {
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
                if (ref.ownerKind !== this.ownerKind || ref.ownerId !== episodeId
                    || !productionEntities(draft.director.source, { kind: this.ownerKind, id: episodeId }).some(entity => entity.kind === entityKind && entity.entityId === ref.id)) {
                    throw new Error("主体只能切换到当前本集已登记的同类型画布实体");
                }
                const occupiedSubject = rows.find(subject => subject.id !== incoming.id && canonicalProduction(subject.entityRef) === canonicalProduction(ref));
                if (occupiedSubject) {
                    const previousRef = previousSubject.entityRef;
                    const previousKind = previousRef.kind === "asset" ? "prop" : previousRef.kind;
                    if (previousRef.ownerKind !== this.ownerKind || previousRef.ownerId !== episodeId || previousKind !== entityKind) throw new Error("目标实体已绑定其他类型主体，不能交换绑定");
                    const occupiedBindings = clipRows(occupiedSubject.pictureBindings);
                    const currentIdentityBinding = previousBindings.find(binding => Array.isArray(binding.defaultFor) && binding.defaultFor.includes("identity")) || previousBindings[0];
                    const pictureRemap = new Map<string, string>();
                    for (const oldBinding of occupiedBindings) {
                        const provides = Array.isArray(oldBinding.provides) ? oldBinding.provides : [];
                        const replacement = previousBindings.find(binding => (Array.isArray(binding.provides) ? binding.provides : []).some(value => provides.includes(value))) || currentIdentityBinding;
                        if (replacement) pictureRemap.set(String(oldBinding.id), String(replacement.id));
                    }
                    for (const shot of clipRows(draft.director.source.shots)) {
                        for (const usage of clipRows(shot.subject_usages)) if (usage.subjectId === occupiedSubject.id) {
                            usage.pictureBindingIds = [...new Set((Array.isArray(usage.pictureBindingIds) ? usage.pictureBindingIds : []).map(id => pictureRemap.get(String(id)) || String(id)))];
                        }
                        for (const frame of clipRows(shot.keyframes)) {
                            const bySubject = frame.subjectPictureBindingIds && typeof frame.subjectPictureBindingIds === "object" ? frame.subjectPictureBindingIds as Record<string, unknown> : undefined;
                            if (!bySubject || !Object.hasOwn(bySubject, occupiedSubject.id)) continue;
                            bySubject[occupiedSubject.id] = [...new Set((Array.isArray(bySubject[occupiedSubject.id]) ? bySubject[occupiedSubject.id] as unknown[] : []).map(id => pictureRemap.get(String(id)) || String(id)))];
                        }
                    }
                    occupiedSubject.entityRef = structuredClone(previousRef);
                    occupiedSubject.pictureBindings = structuredClone(previousBindings);
                } else {
                    const previousRef = previousSubject.entityRef;
                    remapSubjectEntityReferences(draft.director.source, previousRef.kind === "asset" ? "prop" : previousRef.kind, String(previousRef.id || ""), String(ref.id || ""));
                }
            }
            if (!previousSubject && incoming.pictureBindings.length === 0 && ref.ownerKind === this.ownerKind && ref.ownerId === episodeId
                && productionEntities(draft.director.source, { kind: this.ownerKind, id: episodeId }).some(entity => entity.kind === entityKind && entity.entityId === ref.id)) {
                const projectId = this.ownerKind === "canvas" ? episodeId : this.db.getDramaEpisode(episodeId)?.canvasId;
                if (projectId) {
                    const nodeId = productionLayoutStableId("production-entity", this.ownerKind, episodeId, entityKind, ref.id);
                    const bindingId = `picture:${incoming.id}:${encodeURIComponent(projectId)}:${encodeURIComponent(nodeId)}`;
                    const purpose = entityKind === "scene" ? "environment" : entityKind === "prop" ? "prop" : "identity";
                    incoming.pictureBindings = [{ id: bindingId, assetId: bindingId, sourceNode: { projectId, nodeId },
                        selection: { mode: "node_selection" }, provides: [purpose], retain: [entityKind === "prop" ? "道具身份、形状与材质" : entityKind === "scene" ? "场景环境与布局" : "主体身份与已登记外观"],
                        exclude: ["原图姿势", "无关背景"], applicableState: {}, defaultFor: [purpose] }];
                }
            }
            if (previousSubject && rebindIdentityChanged && ref.ownerKind === this.ownerKind && ref.ownerId === episodeId) {
                const sharedPlan = clipRows(draft.director.source.asset_plan).find(plan => plan.sharedSource
                    && String(plan.kind || "") === entityKind
                    && String(plan.entity_id || (entityKind === "prop" ? plan.id || plan.asset_id : "")) === String(ref.id || ""));
                if (sharedPlan) {
                    const canvasId = String(this.db.getDramaEpisode(episodeId)?.canvasId || "");
                    const binding = sharedSubjectPictureBinding(incoming, sharedPlan, episodeId, canvasId);
                    if (binding) {
                        // Same rule as ensureSharedSubjectPictureBinding: the shared binding supersedes
                        // any legacy local-copy binding instead of sitting next to it.
                        const currentBindings = clipRows(incoming.pictureBindings) as Array<Record<string, any>>;
                        const legacyIds = legacySharedBindingIds(draft.director, currentBindings,
                            String(sharedPlan.id || sharedPlan.asset_id || ""), String(sharedPlan.entity_id || sharedPlan.id || sharedPlan.asset_id || ""), binding.sourceNode.nodeId,
                            entityKind === "scene" ? "environment" : entityKind === "prop" ? "prop" : "identity");
                        remapSubjectPictureBindings(draft.director, legacyIds, binding.id);
                        const sharedNode = (this.db.getCanvasProject(String(sharedPlan.sharedSource?.sourceProjectId || ""))?.nodes as Array<Record<string, any>> || [])
                            .find(node => node.id === String(sharedPlan.sharedSource?.sourceNodeId || ""));
                        const outfitBindings = sharedSubjectOutfitPictureBindings(incoming, sharedPlan, episodeId, canvasId, sharedNode);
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
            const canonicalSharedNodeId = this.ownerKind === "episode" && incoming.entityRef?.ownerKind === "episode" && incoming.entityRef?.ownerId === episodeId
                && ["character", "scene", "prop"].includes(subjectEntityKind)
                ? productionLayoutStableId("production-entity", "episode", episodeId, subjectEntityKind, String(incoming.entityRef?.id || "")) : "";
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
            const episodeCanvasId = this.episodeInfo(episodeId).canvasId;
            if (episodeCanvasId) {
                const episodeProject = this.db.getCanvasProject(episodeCanvasId);
                const projectNodes = clipRows(episodeProject?.nodes);
                for (const binding of incoming.pictureBindings) {
                    const assetId = String(binding.assetId || ""), sourcePlan = clipRows(draft.director.source.asset_plan).find(item => String(item.id || item.asset_id || "") === assetId);
                    if (!sourcePlan?.sharedSource || binding.sourceNode?.projectId !== episodeCanvasId) continue;
                    const sourceNode = projectNodes.find(node => String(node.id || "") === String(binding.sourceNode?.nodeId || ""));
                    if (!sourceNode || !sharedAssetNodeMatchesSource(sourceNode, sourcePlan.sharedSource)) continue;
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
            draft.director.sourceHash = directorHash(draft.director.source);
            draft.director.executionAuthorized = false;
            projectDirector(draft);
            return;
        }
        if (op.type === "repair_director_subject_bindings") {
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
            draft.director.sourceHash = directorHash(source);
            draft.director.executionAuthorized = false;
            projectDirector(draft);
            return;
        }
        if (op.type === "create_manual_director_asset") {
            const isSharedCanvasAsset = this.ownerKind === "canvas" && this.isSharedAssetCanvas(episodeId)
                && String(op.assetPlan?.canvas_scope || "") === "shared" && !op.assetPlan?.sharedSource;
            // 共享画布尚无 production 行时（get 返回 revision 0 的空稿、无 director），
            // 「新增设定进共享资产」必须在同一登记事务内自动初始化空导演稿，
            // 而不是要求用户先去别处建稿。分集路径无稿仍明确拒绝，不在此放宽。
            if (!draft.director && isSharedCanvasAsset) {
                const drama = this.db.listCanvasFolders().find(folder => folder.sharedAssetCanvasId === episodeId && folder.isDrama);
                this.initializeDirector(draft, drama ? `《${drama.name}》共享资产制作稿；以共享画布正式节点为唯一来源。` : "共享资产制作稿；以共享画布正式节点为唯一来源。");
            }
            // 共享源登记只是把共享画布已有资产引用进来，不算新建底稿，不受选题门禁约束。
            // 共享画布自有登记（canvas_scope=shared、无 sharedSource）同样是全剧共享资产，
            // 不挂靠任一分集选题：planningTopicMissing 按 episodeId 查分集，共享画布 id 查不到分集
            // 会返回空而放行，但语义上应直接跳过，与分集登记共享源时一致。
            if (!op.assetPlan?.sharedSource && !isSharedCanvasAsset) this.assertPlanningTopic(episodeId, "建资产");
            if (!draft.director) throw new Error("DIRECTOR_NOT_INITIALIZED: 没有正式制作稿");
            if (isSharedCanvasAsset) {
                // 幂等：同一 canonical 已登记过则直接复用，不建第二份正式实体（重复点击/重试后补登记）。
                const existingPlan = clipRows(draft.director.source.asset_plan).find(item => String(item.id || item.asset_id || "") === String(op.assetPlan.id));
                if (existingPlan) {
                    if (!draft.director.assets[op.assetPlan.id]) draft.director.assets[op.assetPlan.id] = { version: op.assetPlan.version, status: "planned" };
                    projectDirector(draft);
                    return;
                }
            }
            const sharedSource = op.assetPlan.sharedSource;
            let assetOperation = op;
            if (sharedSource) {
                if (this.ownerKind !== "episode") throw new Error("共享节点只能登记到分集制作稿");
                const existingPlan = clipRows(draft.director.source.asset_plan).find(item => item.sharedSource?.sourceProjectId === sharedSource.sourceProjectId && item.sharedSource?.sourceNodeId === sharedSource.sourceNodeId);
                if (existingPlan) {
                    const existingSource = existingPlan.sharedSource as Record<string, unknown>;
                    if (String(existingPlan.sharedSource?.dramaId || "") !== String(sharedSource.dramaId || "")
                        || String(existingSource?.sourceProjectId || "") !== String(sharedSource.sourceProjectId || "")
                        || String(existingSource?.sourceNodeId || "") !== String(sharedSource.sourceNodeId || "")) throw new Error("共享节点已以其他资产身份纳入本集");
                    const episode = this.db.getDramaEpisode(episodeId);
                    const drama = episode?.dramaId ? this.db.listCanvasFolders().find(folder => folder.id === episode.dramaId && folder.isDrama) : undefined;
                    const shared = this.db.getCanvasProject(sharedSource.sourceProjectId);
                    const sourceNode = (shared?.nodes as Array<Record<string, any>> || []).find(node => node.id === sharedSource.sourceNodeId);
                    if (!episode?.canvasId || !drama || drama.sharedAssetCanvasId !== sharedSource.sourceProjectId || !sourceNode
                        || sourceNode.type !== existingPlan.kind) throw new Error("共享节点已变化或不属于当前共享资产画布");
                    if (ensureSharedSubjectPictureBinding(draft.director, episodeId, episode.canvasId, existingPlan, String(op.subject?.id || ""), sourceNode)) projectDirector(draft);
                    return;
                }
                const episode = this.db.getDramaEpisode(episodeId);
                const drama = episode?.dramaId ? this.db.listCanvasFolders().find(folder => folder.id === episode.dramaId && folder.isDrama) : undefined;
                if (!episode?.canvasId || !drama || drama.sharedAssetCanvasId !== sharedSource.sourceProjectId) throw new Error("共享节点来源与当前剧目不匹配");
                const shared = this.db.getCanvasProject(sharedSource.sourceProjectId);
                const sourceNode = (shared?.nodes as Array<Record<string, any>> || []).find(node => node.id === sharedSource.sourceNodeId);
                if (!sourceNode || sourceNode.type !== op.assetPlan.kind || !["character", "scene", "prop"].includes(String(sourceNode.type || ""))) throw new Error("共享节点已变化或不属于当前共享资产画布");
                const existingSource = this.db.listSharedAssetRecordsForProject(sharedSource.sourceProjectId).find(asset => {
                    const registered = sourceOf(asset);
                    return registered?.dramaId === episode.dramaId && registered.sourceProjectId === sharedSource.sourceProjectId && registered.sourceNodeId === sharedSource.sourceNodeId;
                });
                if (existingSource && existingSource.kind !== op.assetPlan.kind) throw new Error("共享节点的既有资产类型与来源节点不一致");
                const stableAssetId = existingSource?.id || op.assetPlan.id;
                if (!existingSource && sharedSource.assetId !== op.assetPlan.id) throw new Error("共享节点来源与当前剧目不匹配");
                const source = { dramaId: episode.dramaId, assetId: stableAssetId, sourceProjectId: sharedSource.sourceProjectId, sourceNodeId: sharedSource.sourceNodeId };
                if (existingSource && (stableAssetId !== op.assetPlan.id || sharedSource.assetId !== stableAssetId)) {
                    // Shared canvas nodes are registered by the asset library before an episode
                    // adopts them. Reuse that canonical identity instead of treating the UI's
                    // provisional ID as a second asset for the same source node.
                    const subject = op.subject && op.assetPlan.kind === "prop" && op.subject.entityRef.kind === "asset"
                        ? { ...op.subject, entityRef: { ...op.subject.entityRef, id: stableAssetId } }
                        : op.subject;
                    assetOperation = { ...op, assetPlan: { ...op.assetPlan, id: stableAssetId, sharedSource: source },
                        assetCard: { ...op.assetCard, id: stableAssetId, asset_id: stableAssetId }, ...(subject ? { subject } : {}) };
                }
                if (this.db.getAssetRecord(stableAssetId)) {
                    const current = this.db.getAssetRecord(stableAssetId)!;
                    if (canonicalProduction(current.metadata.sharedAssetSource) !== canonicalProduction(source)) throw new Error("共享资产 ID 已被其他来源占用");
                } else {
                    const now = new Date().toISOString();
                    this.db.upsertAssetRecord({ id: source.assetId, kind: op.assetPlan.kind, title: sourceNode.title || op.assetPlan.asset_name, coverUrl: "", tags: [],
                        folderId: null, dramaId: episode.dramaId, data: {}, note: null, source: "production-shared",
                        metadata: { projectId: source.sourceProjectId, nodeId: source.sourceNodeId, sharedAssetSource: source }, createdAt: now, updatedAt: now });
                }
            }
            createManualDirectorAsset(draft.director, assetOperation, { kind: this.ownerKind, id: episodeId });
            if (isSharedCanvasAsset) {
                // 正式实体落到共享画布 canonical 节点：director.assets 指向本画布节点，
                // 与分集登记共享源时（sharedSource 分支）写 nodeId 的口径一致，后续生成/校验只认这份映射。
                const nodeId = `library-${assetOperation.assetPlan.id}`;
                const node = (this.db.getCanvasProject(episodeId)?.nodes as Array<Record<string, any>> || []).find(item => String(item.id) === nodeId);
                if (!node) throw new Error(`共享画布 canonical 节点不存在：${nodeId}`);
                if (node.type !== assetOperation.assetPlan.kind) throw new Error("共享画布 canonical 节点类型与登记不一致");
                draft.director.assets[assetOperation.assetPlan.id] = { version: assetOperation.assetPlan.version, status: "planned", nodeId };
            } else if (sharedSource) {
                draft.director.assets[assetOperation.assetPlan.id] = { version: assetOperation.assetPlan.version, status: "planned" };
                const episodeCanvasId = this.db.getDramaEpisode(episodeId)?.canvasId;
                if (episodeCanvasId) {
                    const nodeForBinding = (this.db.getCanvasProject(sharedSource.sourceProjectId)?.nodes as Array<Record<string, any>> || [])
                        .find(node => node.id === sharedSource.sourceNodeId);
                    ensureSharedSubjectPictureBinding(draft.director, episodeId, episodeCanvasId, assetOperation.assetPlan as Record<string, any>, String(op.subject?.id || ""), nodeForBinding ?? null);
                }
            }
            projectDirector(draft);
            return;
        }
        if (op.type === "delete_director_asset") {
            if (!draft.director) throw new Error("DIRECTOR_NOT_INITIALIZED: 没有正式制作稿");
            // 共享资产的本体在共享画布上，不属于单集：删除必须走「解除本集登记」，
            // 否则制作稿删了、共享节点还在，其他集继续引用同一节点 → 资产库与画布分叉。
            const sharedPlan = clipRows(draft.director.source?.asset_plan).find(item => String(item.id || item.asset_id || "") === op.id);
            if (sharedPlan?.sharedSource) throw new Error("SHARED_ASSET_USE_REMOVE_OP: 共享资产请用 remove_shared_director_asset 解除本集登记；共享画布节点与资产记录保留");
            deleteDirectorAsset(draft.director, op.id, { removeEntity: op.removeEntity === true });
            projectDirector(draft);
            return;
        }
        if (op.type === "remove_shared_director_asset") {
            if (!draft.director || this.ownerKind !== "episode") throw new Error("共享资产只能从分集使用范围移除");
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
            return;
        }
        if (op.type === "delete_director_subject") {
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
            return;
        }
        if (op.type === "set_director_shot_keyframes") {
            if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) throw new Error("SUBJECT_SOURCE_VERSION_REQUIRED: 仅 Subject Prompt v2 可编辑 Shot 关键帧");
            const shot = clipRows(draft.director.source.shots).find(item => item.id === op.shotId);
            if (!shot) throw new Error(`Shot ${op.shotId} 不存在`);
            shot.keyframes = structuredClone(op.keyframes);
            draft.director.sourceHash = directorHash(draft.director.source);
            draft.director.executionAuthorized = false;
            if (!deferDirectorProjection) projectDirector(draft);
            return;
        }
        if (op.type === "set_director_shot_utterances") {
            if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) throw new Error("SUBJECT_SOURCE_VERSION_REQUIRED: 仅 Subject Prompt v2 可编辑镜头对白");
            const source = draft.director.source as Record<string, any>;
            const shot = clipRows(source.shots).find(item => item.id === op.shotId);
            if (!shot) throw new Error(`Shot ${op.shotId} 不存在`);
            const subjects = new Set(clipRows(source.subject_registry).map((item: any) => String(item.id)));
            const utterances = clipRows(source.utterances).map((item: any) => ({ ...item }));
            // `next` filters this array without cloning its rows. Shared-utterance
            // edits mutate those rows in place, so keep an immutable baseline for
            // the no-op check or delivery-only edits compare equal to themselves.
            const originalUtterancesJson = JSON.stringify(utterances);
            const referencesByUtterance = new Map<string, Array<{ shot: Record<string, any>; ref: Record<string, any> }>>();
            const orderedShots = clipRows(source.shots);
            for (const other of orderedShots) for (const ref of clipRows(other.utterance_refs)) {
                const references = referencesByUtterance.get(String(ref.utteranceId)) || [];
                references.push({ shot: other, ref });
                referencesByUtterance.set(String(ref.utteranceId), references);
            }
            const keptIds = new Set(op.utterances.map(item => item.utteranceId).filter((item): item is string => Boolean(item)));
            const removedIds = new Set<string>();
            const unchangedShared = new Set<string>();
            const editedShared = new Map<string, { item: (typeof op.utterances)[number]; text: string; refs: Array<{ shotId: string; ref: Record<string, any> }> }>();
            const priorRefs = clipRows(shot.utterance_refs);
            for (const utterance of utterances) {
                const utteranceId = String(utterance.id), references = referencesByUtterance.get(utteranceId) || [];
                const owners = new Set(references.map(({ shot: ownerShot }) => String(ownerShot.id)));
                if (!owners.has(op.shotId)) continue;
                if (keptIds.has(utteranceId)) {
                    if (owners.size <= 1) continue;
                    // Shared utterances keep one canonical concatenated text. New Shot forms edit only
                    // their own slice; old persisted drafts still submit the whole line plus manual cuts.
                    const candidate = op.utterances.find(item => String(item.utteranceId || "") === utteranceId);
                    const priorRef = priorRefs.find(ref => String(ref.utteranceId) === utteranceId);
                    if (!candidate || !priorRef) throw new Error("对白 " + utteranceId + " 在本镜缺少有效引用，无法修改");
                    const oldCharacters = Array.from(String(utterance.text));
                    const oldStart = Number(priorRef.textStart), oldEnd = Number(priorRef.textEnd);
                    const oldSegment = oldCharacters.slice(oldStart, oldEnd).join("");
                    const currentCuts = references.slice(0, -1).map(({ ref }) => Number(ref.textEnd));
                    const cutsUnchanged = !candidate.textCuts || candidate.textCuts.length === currentCuts.length
                        && candidate.textCuts.every((cut, index) => cut === currentCuts[index]);
                    const newCharacters = candidate.textMode === "segment"
                        ? [...oldCharacters.slice(0, oldStart), ...Array.from(candidate.text), ...oldCharacters.slice(oldEnd)]
                        : candidate.textMode === "partition" ? oldCharacters : Array.from(candidate.text);
                    const newText = newCharacters.join("");
                    const unchanged = candidate && priorRef
                        && String(candidate.speakerSubjectId || "") === String(utterance.speakerSubjectId || "")
                        && String(candidate.speakerName || "") === String(utterance.speakerName || "")
                        && (candidate.textMode === "segment" ? String(candidate.text) === oldSegment : String(candidate.text) === String(utterance.text))
                        && Number(candidate.localStartFrame) === Number(priorRef.localStartFrame)
                        && Number(candidate.localEndFrame) === Number(priorRef.localEndFrame)
                        && String(candidate.delivery ?? "") === String(utterance.delivery ?? "")
                        && cutsUnchanged;
                    if (unchanged) {
                        unchangedShared.add(utteranceId);
                        continue;
                    }
                    const textChanged = newText !== String(utterance.text);
                    let boundaries: number[] | undefined;
                    if (candidate.textCuts?.length === references.length - 1) {
                        const cuts = candidate.textCuts;
                        if (cuts && cuts.length === references.length - 1) boundaries = [0, ...cuts, newCharacters.length];
                    } else if (!textChanged) boundaries = [0, ...references.slice(0, -1).map(({ ref }) => Number(ref.textEnd)), newCharacters.length];
                    else if (candidate.textMode === "whole") throw new Error("对白 " + utteranceId + " 跨镜共用，请手动选择每个镜头的切字位置");
                    if (boundaries) {
                        if (boundaries.length !== references.length + 1 || boundaries.some((value, index) => index > 0 && value <= boundaries![index - 1])
                            || boundaries[0] !== 0 || boundaries.at(-1) !== newCharacters.length) {
                            throw new Error("对白 " + utteranceId + " 的切字位置无效；每个镜头都必须分到连续且非空的一段");
                        }
                    }
                    const targetReferenceIndex = references.findIndex(({ shot: ownerShot, ref }) => String(ownerShot.id) === op.shotId && ref === priorRef);
                    if (targetReferenceIndex < 0) throw new Error("对白 " + utteranceId + " 的本镜引用已变化，请刷新后重试");
                    const delta = newCharacters.length - oldCharacters.length;
                    const updatedRefs = references.map(({ shot: ownerShot, ref }, index) => {
                        let start = Number(ref.textStart), end = Number(ref.textEnd);
                        if (boundaries) { start = boundaries[index]; end = boundaries[index + 1]; }
                        else if (index === targetReferenceIndex) end = start + Array.from(candidate.text).length;
                        else if (index > targetReferenceIndex) { start += delta; end += delta; }
                        const ownerShotId = String(ownerShot.id);
                        const window = ownerShotId === op.shotId ? {
                            localStartFrame: candidate.localStartFrame,
                            localEndFrame: candidate.localEndFrame,
                        } : {};
                        const updated = { ...ref, ...window, textStart: start, textEnd: end };
                        return { shotId: ownerShotId, ref: updated };
                    });
                    editedShared.set(utteranceId, { item: candidate, text: newText, refs: updatedRefs });
                    continue;
                }
                if (owners.size > 1) throw new Error(`对白 ${utteranceId} 跨多个镜头引用，不能从本镜删除`);
                removedIds.add(utteranceId);
            }
            const next = utterances.filter((utterance: any) => !removedIds.has(String(utterance.id)));
            for (const [utteranceId, edit] of editedShared) {
                const record = next.find((item: any) => String(item.id) === utteranceId);
                if (!record) throw new Error(`共享对白 ${utteranceId} 不存在`);
                if (edit.item.speakerSubjectId) record.speakerSubjectId = edit.item.speakerSubjectId;
                else delete record.speakerSubjectId;
                if (edit.item.speakerName) record.speakerName = edit.item.speakerName;
                else delete record.speakerName;
                record.text = edit.text;
                if (edit.item.delivery) record.delivery = edit.item.delivery;
                else delete record.delivery;
                const orderedRefs = edit.refs.map(item => ({ ...item, order: orderedShots.findIndex((candidateShot: any) => String(candidateShot.id) === item.shotId) }))
                    .sort((left, right) => left.order - right.order);
                const first = orderedRefs[0], last = orderedRefs.at(-1)!;
                record.start = { shotId: first.shotId, localFrame: first.ref.localStartFrame };
                record.end = { shotId: last.shotId, localFrame: last.ref.localEndFrame };
                for (const updated of edit.refs) {
                    if (updated.shotId === op.shotId) continue;
                    const ownerShot = orderedShots.find((candidateShot: any) => String(candidateShot.id) === updated.shotId);
                    if (ownerShot) ownerShot.utterance_refs = clipRows(ownerShot.utterance_refs).map((ref: Record<string, any>) => String(ref.utteranceId) === utteranceId ? structuredClone(updated.ref) : ref);
                }
            }
            const duration = Number(shot.duration_frames);
            const refs: Array<Record<string, unknown>> = [];
            for (const [index, item] of op.utterances.entries()) {
                if (item.speakerSubjectId ? !subjects.has(item.speakerSubjectId) || Boolean(item.speakerName) : !String(item.speakerName || "").trim()) throw new Error(`对白 ${index + 1} 请指定已登记说话主体或填写临时说话人称呼`);
                if (item.localEndFrame <= item.localStartFrame || item.localEndFrame > duration) throw new Error(`对白 ${index + 1} 的时间窗须位于镜头时长内且起止递增`);
                const textLength = Array.from(item.text).length;
                const utteranceId = item.utteranceId || `UTT:${op.shotId}:${index + 1}`;
                if (unchangedShared.has(String(item.utteranceId))) {
                    const priorRef = priorRefs.find(ref => String(ref.utteranceId) === utteranceId);
                    if (priorRef) { refs.push(structuredClone(priorRef)); continue; }
                }
                const sharedRef = editedShared.get(String(item.utteranceId))?.refs.find(ref => ref.shotId === op.shotId)?.ref;
                if (sharedRef) { refs.push(structuredClone(sharedRef)); continue; }
                const existing = next.findIndex((utterance: any) => String(utterance.id) === utteranceId);
                const record: Record<string, unknown> = { id: utteranceId, ...(item.speakerSubjectId ? { speakerSubjectId: item.speakerSubjectId } : {}), ...(item.speakerName ? { speakerName: item.speakerName.trim() } : {}), text: item.text, ...(item.delivery ? { delivery: item.delivery } : {}), voiceover: Boolean(item.voiceover), start: { shotId: op.shotId, localFrame: item.localStartFrame }, end: { shotId: op.shotId, localFrame: item.localEndFrame } };
                if (existing >= 0) next[existing] = record; else next.push(record);
                refs.push({ utteranceId, role: "speaker", localStartFrame: item.localStartFrame, localEndFrame: item.localEndFrame, textStart: 0, textEnd: textLength });
            }
            if (JSON.stringify(next) === originalUtterancesJson && JSON.stringify(refs) === JSON.stringify(priorRefs)) return; // 整单都是原样重放：不动草稿，也不撤销执行授权
            source.utterances = next;
            shot.utterance_refs = refs;
            // 台词唯一真值是 shot.dialogues：原子镜头编辑器写进来的台词同步过去，
            // 否则详情面板、字幕、提示词（都按 dialogues 读）看不到这次修改。
            const speakerLabel = (item: Record<string, any>) => {
                if (String(item.speakerName || "").trim()) return String(item.speakerName).trim();
                const subject = clipRows(source.subject_registry).find(entry => String(entry.id) === String(item.speakerSubjectId || ""));
                const entityId = String(record(subject?.entityRef).id || "");
                const named = [...clipRows(source.character_registry), ...clipRows(source.scene_registry)]
                    .find(entry => String(entry.id || "") === entityId);
                return String(named?.name || named?.heading || "").trim() || "旁白";
            };
            const nextDialogues = refs.flatMap(ref => {
                const item = next.find((utterance: any) => String(utterance.id) === String(ref.utteranceId));
                const text = String(item?.text || "").trim();
                return text ? [{ speaker: speakerLabel(item), text }] : [];
            });
            if (nextDialogues.length) shot.dialogues = nextDialogues;
            else delete shot.dialogues;
            draft.director.sourceHash = directorHash(draft.director.source);
            draft.director.executionAuthorized = false;
            if (!deferDirectorProjection) projectDirector(draft);
            return;
        }
        if (op.type === "repartition_director_clips") {
            if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) throw new Error("SUBJECT_SOURCE_VERSION_REQUIRED: 仅 Subject Prompt v2 可重组 Clip");
            repartitionDirectorClips(draft.director, op);
            projectDirector(draft);
            return;
        }
        if (op.type === "edit_director_continuity") {
            if (!draft.director || draft.director.source.version !== 2 || (draft.director.source.ledger as any)?.contract_version !== 2) throw new Error("UNSUPPORTED_PRODUCTION_FORMAT: 当前连续性编辑只支持 Acheng Director 制作稿 v2。");
            const ledger = draft.director.source.ledger as Record<string, any>;
            for (const change of op.changes) {
                const collection = ledger[change.collection];
                if (!Array.isArray(collection)) throw new Error(`连续性集合 ${change.collection} 不存在`);
                const index = collection.findIndex((entry: any) => String(entry.id || `${entry.timeline_id}:${entry.fact_id}`) === change.id);
                if (change.action === "delete") {
                    if (index < 0) throw new Error(`连续性条目 ${change.id} 不存在`);
                    const removed = collection[index];
                    collection.splice(index, 1);
                    if (change.collection === "facts") {
                        const factId = String(removed.id || "");
                        for (const shot of clipRows(draft.director.source.shots)) {
                            if (Array.isArray(shot.continuity_facts)) shot.continuity_facts = shot.continuity_facts.filter((id: unknown) => id !== factId);
                            if (Array.isArray(shot.subject_usages)) shot.subject_usages = shot.subject_usages.map((usage: Record<string, any>) => ({
                                ...usage,
                                ...(Array.isArray(usage.continuityFactIds) ? { continuityFactIds: usage.continuityFactIds.filter((id: unknown) => id !== factId) } : {}),
                                ...(Array.isArray(usage.stateRequirements) ? { stateRequirements: usage.stateRequirements.filter((requirement: Record<string, any>) => requirement.factId !== factId) } : {}),
                            }));
                        }
                        for (const subject of clipRows(draft.director.source.subject_registry)) for (const binding of clipRows(subject.pictureBindings)) {
                            if (binding.applicableState && Object.prototype.hasOwnProperty.call(binding.applicableState, factId)) {
                                const applicableState = { ...binding.applicableState };
                                delete applicableState[factId];
                                binding.applicableState = applicableState;
                            }
                        }
                    }
                } else {
                    if (!change.value) throw new Error(`连续性条目 ${change.id} 缺少 value`);
                    if (String(change.value.id || `${change.value.timeline_id}:${change.value.fact_id}`) !== change.id) throw new Error("连续性条目 ID 与变更目标不符");
                    if (index < 0) collection.push(structuredClone(change.value)); else collection[index] = structuredClone(change.value);
                }
            }
            draft.director.sourceHash = directorHash(draft.director.source);
            draft.director.executionAuthorized = false;
            projectDirector(draft);
            return;
        }
        if (op.type === "request_director_clip_refresh") return;
        if (op.type === "replace_director_clip_storyboard") {
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            replaceDirectorClipStoryboard(draft.director, op);
            for (const binding of op.keyframeBindings || []) {
                if (!binding.storageKey) continue;
                const media = this.db.getMediaFile(binding.storageKey);
                if (!media || !fs.existsSync(media.filePath)) continue;
                const asset = draft.director.assets[binding.assetId];
                if (asset) {
                    asset.sha256 = promptHashBytes(media.filePath);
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
            const projectId = this.projectScope ? episodeId : this.episodeInfo(episodeId).canvasId;
            const project = projectId ? this.db.getCanvasProject(projectId) : null;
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
            const storyboardPatch = {
                ...(referenceBindings.length !== (Array.isArray(existing.referenceBindings) ? existing.referenceBindings.length : 0) ? { referenceBindings } : {}),
                ...storyboard };
            if (canonicalProduction(existing.storyboardShots || []) !== canonicalProduction(storyboard.storyboardShots)
                || canonicalProduction(existing.referenceBindings || []) !== canonicalProduction(storyboardPatch.referenceBindings || existing.referenceBindings || [])
                || Number(existing.duration || 0) !== storyboard.duration || existing.storyboardModeEnabled !== true
                || referenceBindings.length !== (Array.isArray(existing.referenceBindings) ? existing.referenceBindings.length : 0)) {
                this.db.applyCanvasProjectOperations(projectId, Number(project.revision || 0), [{ type: "update_h3_segment", nodeId: group.nodeId, segmentId: group.segmentId, patch: storyboardPatch }], {
                    operationId: `${crypto.randomUUID()}:clip-storyboard-writeback`, runtimeWrite: true, withinTransaction: true, deferredCommits: canvasCommits || [],
                    source: { kind: "system", clientId: "production:clip-storyboard", label: "同步制作分镜轨" },
                });
            }
            return;
        }
        if (op.type === "replace_director_scene_storyboard") {
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            replaceDirectorSceneStoryboard(draft.director, op);
            projectDirector(draft);
            return;
        }
        if (op.type === "rebuild_director_scene_storyboard") {
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            rebuildDirectorSceneStoryboard(draft.director, op);
            projectDirector(draft);
            return;
        }
        if (op.type === "edit_director_shot") {
            if (!draft.director) throw new Error("缺少导演源稿");
            if (op.action === "delete") {
                const segment = clipRows(draft.director.source.segments).find(row => row.shot_ids?.includes(op.shotId));
                if (segment?.shot_ids?.length === 1) {
                    const projectId = this.episodeInfo(episodeId).canvasId || (this.projectScope ? episodeId : undefined);
                    const project = projectId ? this.db.getCanvasProject(projectId) : null;
                    return deleteDirectorClip({ db: this.db, owner: { kind: this.ownerKind, id: episodeId }, draft, segmentId: String(segment.id), expectedCanvasRevision: Number(project?.revision || 0), canvasCommits: canvasCommits || [], assertTargetsIdle: targets => {
                        const occupied = this.targetOccupancy(episodeId, targets);
                        if (occupied.length) throw new Error(`CLIP_DELETE_TARGET_OCCUPIED: ${occupied.map(item => `${item.targetId}:${item.status}`).join("；")}`);
                    } });
                }
            }
            const beforeIds = clipRows(draft.director.source.shots).map(shot => String(shot.id));
            editDirectorShot(draft.director, op);
            const afterIds = new Set(clipRows(draft.director.source.shots).map(shot => String(shot.id)));
            for (const id of beforeIds) if (!afterIds.has(id)) { delete draft.keyframes[id]; delete draft.keyframeReviews[id]; }
            projectDirector(draft); return;
        }
        if (op.type === "set_segment_subject_look" || op.type === "set_segment_subject_replacement") {
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            applySegmentSubjectLook(this.db, this.episodeInfo(episodeId).canvasId || "", draft.director, op);
            draft.director.sourceHash = directorHash(draft.director.source);
            projectDirector(draft);
            return;
        }
        if (op.type === "set_segment_reference_policy") {
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            setSegmentReferenceOverrides(draft.director, op);
            draft.director.sourceHash = directorHash(draft.director.source);
            projectDirector(draft);
            return;
        }
        if (op.type === "patch_director_source") {
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            this.patchDirectorSource(draft.director, op.entity, op.id, op.patch, allowMissingSourceEntityCreate);
            if (!deferDirectorProjection) projectDirector(draft);
            return;
        }
        if (op.type === "patch_shot_inputs") {
            // 镜头输入定点补丁：只改 director.shotInputs，不触碰 source，不重算 sourceHash。
            // 值为 null 删除该字段。用于场景重映射等无需走 Clip 分镜全量校验的输入调整。
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            const shotInputs = draft.director.shotInputs as Record<string, Record<string, unknown>>;
            const knownShotIds = new Set((Array.isArray(draft.director.source.shots) ? draft.director.source.shots : [])
                .map(shot => String((shot as Record<string, unknown>).id || "")).filter(Boolean));
            for (const [shotId, fields] of Object.entries(op.patch)) {
                if (!knownShotIds.has(shotId)) throw new Error(`patch_shot_inputs: 镜头 ${shotId} 不存在于源稿`);
                const current = shotInputs[shotId] || {};
                const next: Record<string, unknown> = { ...current };
                for (const [key, value] of Object.entries(fields)) {
                    if (value === null) delete next[key];
                    else next[key] = value;
                }
                shotInputs[shotId] = next;
            }
            if (!deferDirectorProjection) projectDirector(draft);
            return;
        }
        if (op.type === "update_shot_dialogue") {
            // 台词唯一真值 = 镜头自己的 Shot.dialogues[{speaker,text}]：按镜归属，没有
            // utterance_refs / 文字切分 / 跨镜覆盖那套约束，详情面板、字幕、音色都读这一处。
            // 老稿留在 source.utterances 的历史对白只做只读兜底，这里既不新建也不改写。
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            const source = draft.director.source;
            const shots = Array.isArray(source.shots) ? source.shots.map(record) : [];
            const shotIndex = shots.findIndex(item => String(item.id) === op.shotId);
            if (shotIndex < 0) throw new Error(`镜头不存在：${op.shotId}`);
            const shot = shots[shotIndex];
            const text = op.text.trim();
            if (!text) throw new Error("台词不能为空");

            const typedSpeaker = op.speaker ? op.speaker.trim() : "";
            const dialogues = clipRows(shot.dialogues).map(row => ({ speaker: String(row.speaker ?? ""), text: String(row.text ?? "") }));
            // 定位第几句：显式 dialogueIndex → utteranceId 对应文本/引用序号 → 首句；空镜返回 -1 表示新建。
            const indexOf = (() => {
                if (op.dialogueIndex !== undefined && op.dialogueIndex < dialogues.length) return op.dialogueIndex;
                if (op.utteranceId) {
                    const utterance = clipRows(source.utterances).find(item => String(item.id) === op.utteranceId);
                    const utteranceText = String(utterance?.text || "").trim();
                    const byText = utteranceText ? dialogues.findIndex(row => row.text.trim() === utteranceText) : -1;
                    if (byText >= 0) return byText;
                    const refIndex = clipRows(shot.utterance_refs).findIndex(ref => String(ref.utteranceId) === op.utteranceId);
                    if (refIndex >= 0 && refIndex < dialogues.length) return refIndex;
                }
                return dialogues.length ? 0 : -1;
            })();
            const current = indexOf >= 0 ? dialogues[indexOf] : undefined;
            const currentSpeaker = String(current?.speaker || "").trim();
            const speakerChanged = Boolean(typedSpeaker) && typedSpeaker !== currentSpeaker;
            const textChanged = !current || String(current.text || "").trim() !== text;
            if (!textChanged && !speakerChanged) return; // 原样重放：不动草稿，也不撤销执行授权
            // 说话人留空沿用原句；新句才落「旁白」，与详情面板说话人输入框的占位一致。
            const nextSpeaker = typedSpeaker || currentSpeaker || "旁白";
            if (current) { current.text = text; current.speaker = nextSpeaker; }
            else dialogues.push({ speaker: nextSpeaker, text });
            shot.dialogues = dialogues;
            source.shots = shots;
            draft.director.sourceHash = directorHash(source);
            draft.director.executionAuthorized = false;
            projectDirector(draft);
            return;
        }
        if (op.type === "set_director_scene_environment") {
            const director = draft.director;
            if (!director) throw new Error("缺少导演源稿");
            const source = director.source;
            const group = productionScriptGroups(clipRows(source.script_scenes)).find(item => item.key === op.sceneId);
            if (!group) throw new Error(`剧本场次不存在：${op.sceneId}`);
            if (!clipRows(source.scene_registry).some(item => String(item.id || "") === op.environmentId)) throw new Error(`场景环境不存在：${op.environmentId}`);
            const entry = productionSceneEntries(source).find(item => item.id === op.sceneId);
            if (!entry) throw new Error(`剧本场次无法解析：${op.sceneId}`);
            const affected = new Set(entry.shotIds);
            const shots = clipRows(source.shots);
            const segments = clipRows(source.segments);
            for (const segment of segments) {
                const members = (Array.isArray(segment.shot_ids) ? segment.shot_ids : []).map(String);
                const resultingEnvironments = new Set(members.map(shotId => affected.has(shotId)
                    ? op.environmentId
                    : String(shots.find(shot => String(shot.id || "") === shotId)?.scene_id || "")));
                if (resultingEnvironments.size > 1) throw new Error(`场景变更会让 Clip ${String(segment.id || "")} 跨场景；请先调整 Clip 边界`);
            }
            const occurrenceIds = new Set(group.blocks.map(block => String(block.id || "")).filter(Boolean));
            source.script_scenes = clipRows(source.script_scenes).map(block => occurrenceIds.has(String(block.id || "")) ? { ...block, scene_id: op.environmentId } : block);
            source.shots = shots.map(shot => affected.has(String(shot.id || "")) ? { ...shot, scene_id: op.environmentId } : shot);
            director.sourceHash = directorHash(source);
            director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
            director.executionAuthorized = false;
            projectDirector(draft);
            return;
        }
        if (op.type === "split_director_scene") {
            const director = draft.director;
            if (!director || !isSubjectPromptAssembly(director.source)) throw new Error("场次拆分仅支持 Subject Prompt Assembly v2 正式源稿");
            const source = director.source as Record<string, any>;
            const scriptScenes = clipRows(source.script_scenes);
            const groups = productionScriptGroups(scriptScenes);
            const group = groups.find(item => item.key === op.sourceSceneId);
            if (!group) throw new Error(`原场次不存在：${op.sourceSceneId}`);
            if (group.blocks.length !== 1) throw new Error("当前专用拆分工具要求原场次对应单条正式剧本记录；多块场次请先按块拆分后再迁镜头");
            if (scriptScenes.some(row => String(row.id || "") === String(op.newScene.id))) throw new Error(`新场次 ID 已存在：${op.newScene.id}`);
            const environment = clipRows(source.scene_registry).find(row => String(row.id || "") === String(op.newScene.scene_id));
            if (!environment) throw new Error(`新场景环境未登记：${op.newScene.scene_id}`);
            const subjects = clipRows(source.subject_registry);
            const environmentSubject = subjects.find(row => String(row.id || "") === op.environmentSubjectId);
            if (!environmentSubject || environmentSubject.kind !== "scene" || environmentSubject.entityRef?.kind !== "scene"
                || String(environmentSubject.entityRef?.id || "") !== String(op.newScene.scene_id)) {
                throw new Error("环境 Subject 必须是新场景环境对应的已登记场景 Subject");
            }
            const binding = clipRows(environmentSubject.pictureBindings).find(row => String(row.id || "") === op.environmentPictureBindingId);
            if (!binding || !(Array.isArray(binding.provides) ? binding.provides : []).map(String).includes("environment")) throw new Error("指定图片绑定不属于新环境 Subject 或未提供 environment 用途");

            const originalRow = group.blocks[0];
            const entry = productionSceneEntries(source).find(item => item.id === op.sourceSceneId);
            if (!entry) throw new Error("原场次无法解析对应镜头");
            const allShots = clipRows(source.shots);
            const existingShotIds = new Set(allShots.map(shot => String(shot.id || "")));
            const movedIds = new Set(op.shotIds.map(String));
            if (movedIds.size !== op.shotIds.length) throw new Error("shotIds 包含重复镜头");
            if (op.shotIds.some((id: string) => !existingShotIds.has(id) || !entry.shotIds.includes(id))) throw new Error("所有待迁镜头必须属于原场次且存在于正式源稿");
            const incomingBlocks = Array.isArray(op.newScene.blocks) ? op.newScene.blocks : [];
            const incomingBlockIds = incomingBlocks.length ? incomingBlocks.map((block: Record<string, any>) => String(block.id || "")) : [String(op.newScene.id)];
            if (incomingBlockIds.some((id: string) => !id) || new Set(incomingBlockIds).size !== incomingBlockIds.length) throw new Error("新场次正文块必须提供互不重复的稳定 ID");
            const existingBlockIds = new Set(scriptScenes.flatMap(row => Array.isArray(row.blocks) ? row.blocks.map((block: Record<string, any>) => String(block.id || "")) : [String(row.id || "")]).filter(Boolean));
            if (incomingBlockIds.some((id: string) => existingBlockIds.has(id))) throw new Error("新场次正文块 ID 必须与现有正文块不同");
            const entryOrder = entry.shotIds;
            const selectedPositions = op.shotIds.map((id: string) => entryOrder.indexOf(id)).sort((a: number, b: number) => a - b);
            if (selectedPositions.some((position: number, index: number) => index > 0 && position !== selectedPositions[index - 1] + 1)) throw new Error("待迁镜头必须是原场次中的一个连续镜头段");
            const occurrenceBeatIds = (row: Record<string, any>) => [...new Set([
                ...(Array.isArray(row.beat_ids) ? row.beat_ids.map(String) : []),
                ...(Array.isArray(row.blocks) ? row.blocks.flatMap((block: Record<string, any>) => Array.isArray(block.beat_ids) ? block.beat_ids.map(String) : []) : []),
            ])];
            const originalBeatIds = occurrenceBeatIds(originalRow);
            const movedBeatIds = occurrenceBeatIds(op.newScene);
            const retainedBeatIds = occurrenceBeatIds({ ...originalRow, ...op.sourceScenePatch });
            if (originalBeatIds.length) {
                const combined = [...retainedBeatIds, ...movedBeatIds];
                if (new Set(combined).size !== combined.length || combined.length !== originalBeatIds.length || originalBeatIds.some((id: string) => !combined.includes(id))) {
                    throw new Error("原场次节拍必须无重复、无遗漏地拆分到 sourceScenePatch.beat_ids 与 newScene.beat_ids");
                }
                const beatSet = new Set(movedBeatIds);
                const retainedBeatSet = new Set(retainedBeatIds);
                for (const shot of allShots.filter(item => entry.shotIds.includes(String(item.id || "")))) {
                    const allowedBeats = movedIds.has(String(shot.id || "")) ? beatSet : retainedBeatSet;
                    if ((Array.isArray(shot.story_beat_ids) ? shot.story_beat_ids : []).some((id: unknown) => !allowedBeats.has(String(id)))) throw new Error(`镜头 ${String(shot.id)} 的 story_beat_ids 与拆分后的场次 beat_ids 不一致`);
                }
            }
            const segments = clipRows(source.segments);
            for (const segment of segments) {
                const members = (Array.isArray(segment.shot_ids) ? segment.shot_ids : []).map(String);
                const movedCount = members.filter((id: string) => movedIds.has(id)).length;
                if (movedCount > 0 && movedCount !== members.length) throw new Error(`待迁镜头会拆开 Clip ${String(segment.id || "")}; 请先调整 Clip 边界`);
            }
            Object.assign(originalRow, op.sourceScenePatch);
            const originalIndex = scriptScenes.findIndex(row => String(row.id || "") === String(originalRow.id || ""));
            source.script_scenes = [...scriptScenes.slice(0, originalIndex + 1), structuredClone(op.newScene), ...scriptScenes.slice(originalIndex + 1)];
            source.shots = allShots.map(shot => {
                if (!movedIds.has(String(shot.id || ""))) return shot;
                const usages = clipRows(shot.subject_usages);
                const priorEnvironmentUsage = usages.find(usage => {
                    const subject = subjects.find(row => String(row.id || "") === String(usage.subjectId || ""));
                    return subject?.entityRef?.kind === "scene" && (Array.isArray(usage.referencePurpose) ? usage.referencePurpose : []).map(String).includes("environment");
                });
                const nextUsage = { ...(priorEnvironmentUsage || {}), subjectId: op.environmentSubjectId, presentation: "state_context",
                    pictureBindingMode: "explicit", pictureBindingIds: [op.environmentPictureBindingId], referencePurpose: ["environment"],
                    continuityFactIds: [], stateRequirements: [] };
                const resolvedEnvironment = resolveSubjectPictureBindingIds(environmentSubject, nextUsage);
                if (resolvedEnvironment.issues.length || !resolvedEnvironment.bindingIds.includes(op.environmentPictureBindingId)) {
                    throw new Error(`新环境图片绑定无法用于镜头 ${String(shot.id)}：${resolvedEnvironment.issues.join("；") || "指定绑定未解析"}`);
                }
                const nextUsages = usages.filter(usage => usage !== priorEnvironmentUsage);
                nextUsages.push(nextUsage);
                const oldEnvironmentSubjectId = priorEnvironmentUsage ? String(priorEnvironmentUsage.subjectId || "") : "";
                const keyframes = clipRows(shot.keyframes).map(frame => {
                    const mapping = record(frame.subjectPictureBindingIds);
                    if (oldEnvironmentSubjectId && Array.isArray(mapping[oldEnvironmentSubjectId])) {
                        const next = { ...mapping };
                        delete next[oldEnvironmentSubjectId];
                        next[op.environmentSubjectId] = [op.environmentPictureBindingId];
                        return { ...frame, subjectPictureBindingIds: next };
                    }
                    return frame;
                });
                return { ...shot, source_scene_id: op.newScene.id, scene_id: op.newScene.scene_id, subject_usages: nextUsages, keyframes };
            });
            const oldBlocks = Array.isArray(originalRow.blocks) ? originalRow.blocks : [originalRow];
            const oldBlockIds = new Set(oldBlocks.map((block: Record<string, any>) => String(block.id || "")).filter(Boolean));
            const anchorRemap = new Map<string, string>();
            if (!incomingBlocks.length) anchorRemap.set(String(originalRow.id || ""), String(op.newScene.id));
            for (const oldBlock of oldBlocks) {
                const oldBlockId = String(oldBlock.id || "");
                if (!oldBlockId || oldBlockId === String(originalRow.id || "") && !incomingBlocks.length) continue;
                const oldBeats = new Set(Array.isArray(oldBlock.beat_ids) ? oldBlock.beat_ids.map(String) : []);
                if (!oldBeats.size) continue;
                const matches = incomingBlocks.filter((block: Record<string, any>) => Array.isArray(block.beat_ids) && block.beat_ids.some((id: unknown) => oldBeats.has(String(id))));
                if (matches.length === 1) anchorRemap.set(oldBlockId, String(matches[0].id || ""));
            }
            for (const event of clipRows(source.ledger?.events)) {
                if (!movedIds.has(String(event.shot_id || ""))) continue;
                const anchor = record(event.source_anchor), oldBlockId = String(anchor.block_id || "");
                if (!oldBlockId || !oldBlockIds.has(oldBlockId)) continue;
                if (!anchorRemap.has(oldBlockId)) throw new Error(`连续性事件 ${String(event.id || "")} 的来源正文块 ${oldBlockId} 无法映射到新场次正文块`);
                event.source_anchor = { ...anchor, block_id: anchorRemap.get(oldBlockId) };
            }
            const story = record(source.story);
            if (Array.isArray(story.beats)) story.beats = story.beats.map((beat: Record<string, any>) => movedBeatIds.includes(String(beat.id || ""))
                ? { ...beat, scene_id: op.newScene.scene_id }
                : beat);
            const ledger = record(source.ledger);
            const digestSceneBlock = (scene: Record<string, any>) => {
                const block = { ...scene };
                for (const key of Object.keys(block)) if (key.startsWith("display_") || ["note", "notes", "color", "layout", "bounds", "collapsed", "hidden"].includes(key)) delete block[key];
                if (typeof block.text === "string") block.text = block.text.replace(/\r\n?/g, "\n").split("\n").map((line: string) => line.replace(/[ \t]+$/g, "")).join("\n").trim();
                return crypto.createHash("sha256").update(canonicalProduction({ scene_id: String(scene.scene_id || scene.id || ""), block })).digest("hex");
            };
            if (Array.isArray(ledger.coverage)) {
                const movedEventIds = new Set(clipRows(ledger.events).filter(event => movedIds.has(String(event.shot_id || ""))).map(event => String(event.id || "")));
                const retainedEventIds = new Set(clipRows(ledger.events).filter(event => !movedIds.has(String(event.shot_id || ""))).map(event => String(event.id || "")));
                const rows: Record<string, any>[] = [];
                for (const coverage of clipRows(ledger.coverage)) {
                    if (String(coverage.source_anchor?.block_id || "") !== String(originalRow.id || "")) { rows.push(coverage); continue; }
                    const coverageShots = Array.isArray(coverage.shot_ids) ? coverage.shot_ids.map(String) : [];
                    const retainedShots = coverageShots.filter((id: string) => !movedIds.has(id));
                    const movedShots = coverageShots.filter((id: string) => movedIds.has(id));
                    const retainedEvents = Array.isArray(coverage.event_ids) ? coverage.event_ids.filter((id: unknown) => retainedEventIds.has(String(id))) : coverage.event_ids;
                    const movedEvents = Array.isArray(coverage.event_ids) ? coverage.event_ids.filter((id: unknown) => movedEventIds.has(String(id))) : coverage.event_ids;
                    if (retainedShots.length) rows.push({ ...coverage, source_digest: digestSceneBlock(originalRow), shot_ids: retainedShots, event_ids: retainedEvents });
                    if (movedShots.length) {
                        const anchorBlockId = incomingBlocks.length ? String(anchorRemap.get(String(originalRow.id || "")) || "") : String(op.newScene.id);
                        if (!anchorBlockId) throw new Error(`连续性覆盖 ${String(coverage.id || "")} 无法映射到新场次正文块`);
                        rows.push({ ...coverage, id: retainedShots.length ? `${String(coverage.id || "COV")}:${String(op.newScene.id)}` : coverage.id,
                            source_anchor: { ...record(coverage.source_anchor), block_id: anchorBlockId }, source_digest: digestSceneBlock(op.newScene), shot_ids: movedShots, event_ids: movedEvents });
                    }
                    if (!retainedShots.length && !movedShots.length) rows.push(coverage);
                }
                ledger.coverage = rows;
            }
            director.sourceHash = directorHash(source);
            director.executionAuthorized = false;
            director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
            if (director.workflow.currentWork) director.workflow.currentWork = { ...director.workflow.currentWork, sourceHash: director.sourceHash };
            projectDirector(draft);
            return;
        }
        if (op.type === "reorder_director_scenes") {
            const director = draft.director;
            if (!director || !isSubjectPromptAssembly(director.source)) throw new Error("场次重排仅支持 Subject Prompt Assembly v2 正式源稿");
            const source = director.source as Record<string, any>;
            const scriptScenes = clipRows(source.script_scenes);
            const currentIds = scriptScenes.map(row => String(row.id || ""));
            if (op.ids.length !== currentIds.length || new Set(op.ids).size !== op.ids.length || op.ids.some((id: string) => !currentIds.includes(id))) {
                throw new Error("场次重排必须一次包含全部场次，且不重复、不遗漏");
            }
            const byId = new Map(scriptScenes.map(row => [String(row.id || ""), row]));
            source.script_scenes = op.ids.map((id: string) => byId.get(id)!);
            director.sourceHash = directorHash(source);
            director.executionAuthorized = false;
            director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
            if (director.workflow.currentWork) director.workflow.currentWork = { ...director.workflow.currentWork, sourceHash: director.sourceHash };
            projectDirector(draft);
            return;
        }
        if (op.type === "merge_director_scenes") {
            const director = draft.director;
            if (!director || !isSubjectPromptAssembly(director.source)) throw new Error("场次合并仅支持 Subject Prompt Assembly v2 正式源稿");
            const source = director.source as Record<string, any>;
            const scriptScenes = clipRows(source.script_scenes);
            const byId = new Map(scriptScenes.map(row => [String(row.id || ""), row]));
            if (!op.sceneIds.includes(op.targetSceneId)) throw new Error("合并目标场次必须包含在待合并场次内");
            const merging = op.sceneIds.map((id: string) => {
                const row = byId.get(id);
                if (!row) throw new Error(`待合并场次不存在：${id}`);
                return row;
            });
            // 一个场次只对应一个环境；跨环境合并会破坏环境参考。未登记环境的场次继承目标环境。
            const declared = [...new Set(merging.map(row => String(row.scene_id || "")).filter(Boolean))];
            if (declared.length > 1) throw new Error("只能合并同一环境的场次；跨环境请先改环境或保持分开");
            const inheritedEnvironment = declared[0] || String(byId.get(op.targetSceneId)?.scene_id || "");
            const blocksOf = (row: Record<string, any>) => Array.isArray(row.blocks) && row.blocks.length ? row.blocks.map(record) : [row];
            const mergedBlocks: Record<string, any>[] = [];
            const seen = new Set<string>();
            for (const row of merging) {
                for (const block of blocksOf(row)) {
                    const blockId = String(block.id || "");
                    if (blockId && seen.has(blockId)) throw new Error(`合并后的正文块 ID 重复：${blockId}`);
                    if (blockId) seen.add(blockId);
                    mergedBlocks.push(structuredClone(block));
                }
            }
            const target = byId.get(op.targetSceneId)!;
            const removedIds = new Set(op.sceneIds.filter((id: string) => id !== op.targetSceneId));
            const targetBlocks = Array.isArray(target.blocks) && target.blocks.length ? mergedBlocks : [mergedBlocks[0]];
            const mergedRow = {
                ...target,
                ...(op.title ? { scene_name: op.title } : {}),
                ...(inheritedEnvironment ? { scene_id: inheritedEnvironment } : {}),
                blocks: targetBlocks,
                ...(Array.isArray(target.beat_ids) || merging.some(row => Array.isArray(row.beat_ids))
                    ? { beat_ids: [...new Set(merging.flatMap(row => Array.isArray(row.beat_ids) ? row.beat_ids.map(String) : []))] } : {}),
            };
            const firstIndex = Math.min(...op.sceneIds.map((id: string) => scriptScenes.findIndex(row => String(row.id || "") === id)));
            const keptScenes = scriptScenes.filter(row => !removedIds.has(String(row.id || "")) && String(row.id || "") !== op.targetSceneId);
            const insertAt = scriptScenes.slice(0, firstIndex).filter(row => keptScenes.includes(row)).length;
            source.script_scenes = [...keptScenes.slice(0, insertAt), mergedRow, ...keptScenes.slice(insertAt)];
            const remapSceneId = (value: unknown) => removedIds.has(String(value || "")) ? op.targetSceneId : value;
            if (Array.isArray(source.shots)) source.shots = source.shots.map((shot: Record<string, any>) => ({
                ...shot, source_scene_id: remapSceneId(shot.source_scene_id),
            }));
            const ledger = record(source.ledger);
            if (Array.isArray(ledger.coverage)) ledger.coverage = ledger.coverage.map((coverage: Record<string, any>) => {
                const anchor = record(coverage.source_anchor);
                return removedIds.has(String(anchor.block_id || "")) ? { ...coverage, source_anchor: { ...anchor, block_id: op.targetSceneId } } : coverage;
            });
            director.sourceHash = directorHash(source);
            director.executionAuthorized = false;
            director.artifacts = director.artifacts.map(artifact => ({ ...artifact, status: "stale" as const }));
            if (director.workflow.currentWork) director.workflow.currentWork = { ...director.workflow.currentWork, sourceHash: director.sourceHash };
            projectDirector(draft);
            return;
        }
        if (op.type === "set_director_clip_prompt") {
            // 显式授权的"人工 Ref2VA 稿回写"：把外部写好的正式提示词写入 Clip。
            // 身份与归属先校验；保留 projection.fieldHashes 不动，使后续编译的三方合并
            // （mergeDirectorInput / hasManualProjectionEdits）识别为人工改动并保留该 prompt。
            const canvasId = this.episodeInfo(episodeId).canvasId, project = canvasId && this.db.getCanvasProject(canvasId);
            // canvasRevision 可选：省略时跳过乐观锁（confirmed 显式覆盖 + prompt 全文自带 + 重复写幂等），
            // 让一次 production_edit 可连续写多段而不被逐段推进的画布版本打断。
            if (!project || (op.canvasRevision !== undefined && Number(project.revision) !== op.canvasRevision)) throw new Error("画布版本已变化，请重新读取 revision 后提交");
            const canvasRevision = Number(project.revision);
            // shotId 快捷路径：服务端按 clipGroups 的 shotIds 解析该镜所在 Clip，免让调用方先读画布拿 nodeId/segmentId。
            let nodeId = op.nodeId, segmentId = op.segmentId;
            if (!nodeId || !segmentId) {
                if (!op.shotId) throw new Error("set_director_clip_prompt 需要 shotId，或显式 nodeId + segmentId");
                const group = draft.clipGroups.find(item => Array.isArray(item.shotIds) && item.shotIds.includes(String(op.shotId)));
                if (!group?.nodeId || !group.segmentId) throw new Error(`Shot ${op.shotId} 当前不在任何 Clip 段，请显式传 nodeId + segmentId`);
                nodeId = group.nodeId; segmentId = group.segmentId;
            }
            const node = (project.nodes as any[]).find(node => node.id === nodeId);
            const segment = node?.metadata?.segments?.find((row: any) => row.id === segmentId);
            if (!segment) throw new Error("目标 H3 Clip 不存在");
            const projection = segment.productionClipProjection;
            if (!projection?.targetId || !draft.clipGroups.some(group => group.id === projection.targetId && group.nodeId === nodeId && group.segmentId === segmentId)) {
                throw new Error("目标 Clip 未绑定当前制作稿段，拒绝写入");
            }
            // 直改熔断：正式制作 Clip 默认拒绝直改正文（台词真源在源稿，直改必造成双写）。
            // 显式 allowDirectClipEdit + reason 才放行；放行回执标 source=direct_clip_edit（见 submit 收尾标记）。
            const directOverride = (op as { allowDirectClipEdit?: unknown; reason?: unknown });
            if (directOverride.allowDirectClipEdit !== true || typeof directOverride.reason !== "string" || !directOverride.reason.trim()) {
            throw Object.assign(new Error("DIRECT_CLIP_EDIT_BLOCKED: 正式制作 Clip 禁止直改（台词真源是源稿，须经 production_patch_lines 改源稿后重新编译）"), {
            code: "DIRECT_CLIP_EDIT_BLOCKED",
            suggestedAction: { tool: "production_patch_lines", message: "改源稿 dialogues/utterances 后 production_compile → production_apply_compilation；确需直改正式 Clip 时传 allowDirectClipEdit:true + reason（>=8 字）" },
            details: { segmentId, nodeId, targetId: String(projection.targetId) },
            });
            }
            if (typeof op.prompt !== "string" && !Array.isArray((op as { replacements?: unknown }).replacements)) throw new Error("prompt 必须为非空字符串（或改用 replacements 原子补丁模式）");
            if (typeof op.prompt === "string" && Array.isArray((op as { replacements?: unknown }).replacements)) throw new Error("prompt 与 replacements 互斥，请二选一");
            // 原子补丁模式：每项要求 oldText 唯一命中，0/多命中拒写；expectedRevision 做画布 CAS。
            let resolvedPrompt = op.prompt as string;
            if (Array.isArray((op as { replacements?: unknown }).replacements)) {
                const expRev = (op as { expectedRevision?: number }).expectedRevision;
                if (expRev !== undefined && Number(expRev) !== canvasRevision) {
                    throw Object.assign(new Error(`画布版本冲突：expectedRevision=${String(expRev)}，当前 revision=${canvasRevision}`), { code: "REVISION_CONFLICT", expectedRevision: Number(expRev), actualRevision: canvasRevision });
                }
                const current = String(segment.prompt || "");
                let nextText = current;
                for (const item of (op as unknown as { replacements: Array<{ oldText: string; newText: string }> }).replacements) {
                    const oldText = String(item.oldText || ""), newText = String(item.newText ?? "");
                    if (!oldText || oldText === newText) throw new Error("replacements 每项需要非空 oldText 且与 newText 不同");
                    const first = nextText.indexOf(oldText);
                    const matches = first < 0 ? 0 : nextText.split(oldText).length - 1;
                    if (matches !== 1) {
                        throw Object.assign(new Error(`精确替换命中次数不符：oldText 命中=${matches}（要求唯一命中 1）`), { code: "EDIT_TARGET_MISMATCH", expectedMatches: 1, actualMatches: matches, details: { nodeId, segmentId, field: "prompt", oldTextPreview: oldText.slice(0, 80) } });
                    }
                    nextText = nextText.slice(0, first) + newText + nextText.slice(first + oldText.length);
                }
                resolvedPrompt = nextText;
                // 事务内 CAS：expectedFields 锁正文基线，revision 已在上方比对（同事务内一致）。
            }
            // 已绑定参考图但手写正文无对应 <Picture N> 标签时，在权威写入边界按编译序补齐标签，
            // 使正式提交提示词真实包含标签且与绑定顺序一致；已含标签则原样（重复写入幂等）。
            resolvedPrompt = withPictureTagsForSegment(project as Record<string, unknown>, segment as Record<string, unknown>, resolvedPrompt);
            // 六段完整性闸（写回点，与直写 ops 同判据 validateH3SixSectionPrompt）：
            // 本路径是正式 Clip 人工回写（写入方非编译应用——编译应用走 clip-inputs 投影，不经此点），
            // resolvedPrompt（含 replacements 原子补丁的结果）必须六段完整；失败拒写并透传 code，
            // 段上正文保持不变。注：withPictureTagsForSegment 只在正文前补参考图图例行，不影响六段段名校验。
            {
                const sixSection = validateH3SixSectionPrompt(resolvedPrompt);
                if (!sixSection.ok) {
                    throw Object.assign(new Error(`${sixSection.error}；set_director_clip_prompt 拒绝写入正式 Clip（段 ${segmentId}）`), {
                        code: "PROMPT_INCOMPLETE_H3_SIX_SECTION",
                        nodeId, segmentId,
                        targetId: String(projection.targetId),
                        missing: sixSection.missing,
                        placeholders: sixSection.placeholders,
                    });
                }
            }
            // runtimeWrite 提交不走 editorialBefore 脏标比较：已出片的 Clip 正文被改写时必须就地标
            // inputOutdated，段卡才会立即显示「视频需重新生成（输入已更改）」；无视频或正文未变则不动。
            const promptDirty = Boolean(segment.resultStorageKey) && String(segment.prompt || "") !== resolvedPrompt;
            // 本路径是显式授权的人工 Ref2VA 回写：正文随写入时源稿哈希与人工标记落画布段，撰写终态同步落状态表 ready。
            // 不落表则上一轮级联的 stale 永久残留——段卡在新鲜授权写入后仍误报「提示词已过期」（写入路径与状态表脱节）。
            // 注意：同批次若还改了源稿，提交收尾的输入差异级联会按保守语义把本段重新标 stale（写在先、级联在后）。
            const sourceHashAtWrite = String(draft.director?.sourceHash || "");
            const operations: CanvasOperation[] = [{ type: "update_h3_segment", nodeId, segmentId, patch: { prompt: resolvedPrompt, ...(sourceHashAtWrite ? { promptSourceHash: sourceHashAtWrite } : {}), promptCustom: true, ...(promptDirty ? { inputOutdated: true } : {}) }, ...(Array.isArray((op as unknown as { replacements?: unknown }).replacements) ? { expectedFields: { prompt: String(segment.prompt || "") } } : {}) }];
            if (canvasCommits) this.db.applyCanvasProjectOperations(project.id, canvasRevision, operations, { runtimeWrite: true, withinTransaction: true, deferredCommits: canvasCommits, source: { kind: "system", clientId: "production:set-clip-prompt", label: "写入人工 Ref2VA 提示词" } });
            completeAuthorizedPromptWrite(this.db.db, episodeId, String(projection?.targetId || segmentId));
            return;
        }
        if (op.type === "adopt_director_fields") {
            const canvasId = this.episodeInfo(episodeId).canvasId, project = canvasId && this.db.getCanvasProject(canvasId);
            if (!project || Number(project.revision) !== op.canvasRevision) throw new Error("画布版本已变化，请重新读取差异");
            const node = (project.nodes as any[]).find(node => node.id === op.nodeId);
            const current = op.segmentId ? node?.metadata?.segments?.find((segment: any) => segment.id === op.segmentId) : node?.metadata;
            const projection = op.segmentId ? current?.productionClipProjection : current?.productionImageProjection;
            if (!projection || projection.targetId !== op.targetId) throw new Error("目标导演基线不属于当前对象");
            const owned = op.segmentId ? draft.clipGroups.some(group => group.id === op.targetId && group.nodeId === op.nodeId && group.segmentId === op.segmentId)
                : Object.entries(draft.director?.assets || {}).some(([id, asset]) => id === op.targetId && (asset.nodeId === op.nodeId || projection.sourceNodeId === op.nodeId));
            if (!owned) throw new Error("导演字段采用目标归属无效");
            const adopted = adoptedDirectorFields(current, projection, op.fields);
            const referenceIds = adopted.patch.referenceNodeIds;
            delete adopted.patch.referenceNodeIds;
            const operations: CanvasOperation[] = [op.segmentId
                ? { type: "update_h3_segment", nodeId: op.nodeId, segmentId: op.segmentId, ...adopted }
                : { type: "update_node", id: op.nodeId, metadata: adopted.patch, metadataDelete: adopted.patchDelete }];
            if (Array.isArray(referenceIds)) {
                const sourceId = projection.sourceNodeId || op.nodeId;
                const incoming = (project.connections as any[]).filter(edge => edge.toNodeId === sourceId);
                if (incoming.length) operations.push({ type: "delete_connections", ids: incoming.map(edge => edge.id) });
                referenceIds.forEach((fromNodeId, order) => operations.push({ type: "connect_nodes", id: `adopt-${crypto.randomUUID()}`, fromNodeId, toNodeId: sourceId, order }));
            }
            if (canvasCommits) this.db.applyCanvasProjectOperations(project.id, op.canvasRevision, operations, { runtimeWrite: true, withinTransaction: true, deferredCommits: canvasCommits, source: { kind: "system", clientId: "production:adopt", label: "采用选定导演字段" } });
            return;
        }
        if (op.type === "adopt_director_clip_style") {
            if (!draft.director) throw new Error("缺少正式导演源稿");
            const canvasId = this.episodeInfo(episodeId).canvasId;
            const project = canvasId && this.db.getCanvasProject(canvasId);
            if (!project || Number(project.revision) !== op.canvasRevision) throw new Error("画布版本已变化，请重新读取用户修改后再采用");
            const group = draft.clipGroups.find(group => group.id === op.targetId);
            if (!group || group.nodeId !== op.nodeId || group.segmentId !== op.segmentId) throw new Error("待采用的 Clip 不属于该正式目标");
            const node = (project.nodes as any[]).find(node => node.id === op.nodeId);
            const nodeClips = record(node?.metadata).segments;
            const clip = (Array.isArray(nodeClips) ? nodeClips : []).find((clip: any) => clip.id === op.segmentId);
            if (!clip || (clip.styleTemplateId ?? null) !== op.styleTemplateId) throw new Error("Clip 风格已变化，请重新核对用户修改");
            this.patchDirectorSource(draft.director, "segment", op.targetId, { styleTemplateId: op.styleTemplateId });
            projectDirector(draft);
            return;
        }
        if (op.type === "reverse_sync_director_prompt") {
            if (!draft.director || !isSubjectPromptAssembly(draft.director.source)) throw new Error("SUBJECT_SOURCE_VERSION_REQUIRED: Prompt 反向同步仅适用于 Subject Prompt v2");
            if (draft.director.sourceHash !== op.sourceHash) throw new Error("PROMPT_REVERSE_SYNC_STALE_SOURCE: 源稿版本已变化，保留人工 Prompt 并重新读取差异");
            const artifact = draft.director.artifacts.find(item => item.id === op.artifactId && item.kind === "h3" && item.targetId === op.segmentId);
            if (!artifact || artifact.status !== "ready" || !currentCompilationArtifact(draft.director, artifact) || artifact.sha256 !== op.basePromptHash || artifact.sourceHash !== op.sourceHash) throw new Error("PROMPT_REVERSE_SYNC_BASELINE_MISMATCH: 编译基线已变化，保留人工 Prompt 并重新读取差异");
            const ownerCanvasId = this.episodeInfo(episodeId).canvasId;
            const project = ownerCanvasId && this.db.getCanvasProject(ownerCanvasId);
            if (!project || Number(project.revision || 0) !== op.canvasRevision) throw new Error("PROMPT_REVERSE_SYNC_CANVAS_STALE: 画布已变化，保留人工 Prompt 并重新读取差异");
            const group = draft.clipGroups.find(item => item.id === op.segmentId);
            const node = group?.nodeId ? (project.nodes as Record<string, any>[] || []).find(item => item.id === group.nodeId) : undefined;
            const currentClip = (record(node?.metadata).segments as Record<string, any>[] || []).find(item => item.id === group?.segmentId);
            const projection = record(currentClip?.productionClipProjection);
            if (!group || !currentClip || projection.targetId !== group.id || currentClip.prompt !== op.prompt) throw new Error("PROMPT_REVERSE_SYNC_CANVAS_CONFLICT: 画布 Prompt 或 Clip 归属已变化，保留当前内容并重新读取差异");
            const sourceMapValue = (artifact.receipt as Record<string, any>).sourceMap;
            const checkedSourceMap = promptSourceMapSchema.safeParse(sourceMapValue);
            if (!checkedSourceMap.success || !checkedSourceMap.data.entries.length) {
                throw new Error("PROMPT_SOURCE_MAP_UNAVAILABLE: 当前激活编译器没有提供字段级 SourceMap；人工 Prompt 仍保留在画布，未猜测回写源稿");
            }
            const sourceMap = checkedSourceMap.data as PromptSourceMap;
            if (sourceMap.segmentId !== op.segmentId || sourceMap.sourceHash !== op.sourceHash || sourceMap.promptHash !== op.basePromptHash) throw new Error("PROMPT_REVERSE_SYNC_MAP_STALE: SourceMap 与编译基线不匹配，保留人工 Prompt");
            const result = reverseSyncPromptEdit(artifact.prompt, op.prompt, sourceMap);
            if (!result.changed) return;
            preserveCompilationProvenance(draft.director);
            if (result.sourceKind === "shot") {
                const shot = clipRows(draft.director.source.shots).find(item => item.id === result.sourceId);
                if (result.field === "camera.editorial_reason") {
                    const camera = shot?.camera && typeof shot.camera === "object" && !Array.isArray(shot.camera) ? shot.camera as Record<string, any> : undefined;
                    if (!camera || typeof camera.editorial_reason !== "string") throw new Error("PROMPT_REVERSE_SYNC_SOURCE_CONFLICT: SourceMap 所指摄影字段已变化或不可编辑，保留人工 Prompt");
                    camera.editorial_reason = result.value;
                } else {
                    if (!shot || typeof shot[result.field] !== "string") throw new Error("PROMPT_REVERSE_SYNC_SOURCE_CONFLICT: SourceMap 所指 Shot 字段已变化或不可编辑，保留人工 Prompt");
                    shot[result.field] = result.value;
                }
            } else {
                const utterance = clipRows(draft.director.source.utterances).find(item => item.id === result.sourceId);
                if (!utterance || typeof utterance.text !== "string") throw new Error("PROMPT_REVERSE_SYNC_SOURCE_CONFLICT: SourceMap 所指对白已变化，保留人工 Prompt");
                utterance.text = result.value;
            }
            draft.director.sourceHash = directorHash(draft.director.source);
            draft.director.artifacts = draft.director.artifacts.map(item => item.status === "ready" && !currentCompilationArtifact(draft.director!, item) ? { ...item, status: "stale" as const } : item);
            draft.director.executionAuthorized = false;
            projectDirector(draft);
            return;
        }
        if (op.type === "set_director_workflow") {
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            draft.director.workflow = { ...draft.director.workflow, ...op.patch };
            return;
        }
        if (op.type === "bind_director_asset") {
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            const planned = (Array.isArray(draft.director.source.asset_plan) ? draft.director.source.asset_plan : []).map(record).some(item => String(item.asset_id || item.id || "") === op.assetId);
            const isKeyframe = Object.values(draft.director.shotInputs).some(input => input.keyframeAssetId === op.assetId);
            if (!planned && !isKeyframe) throw new Error(`资产 ${op.assetId} 不属于当前 Acheng 制作稿`);
            const node = this.canvasNode(episodeId, op.nodeId);
            const metadata = record(node.metadata);
            if (!["image", "character", "scene", "prop"].includes(String(node.type)) && !(node.type === "config" && metadata.generationMode === "image")) throw new Error("资产只能绑定图片、角色、场景或道具节点");
            const prior = draft.director.assets[op.assetId];
            if (prior?.nodeId === op.nodeId) return;
            const entry = (Array.isArray(draft.director.source.asset_plan) ? draft.director.source.asset_plan : []).map(record).find(item => String(item.asset_id || item.id || "") === op.assetId);
            const storageKey = resolveCanvasImageReferenceNode(node)[0]?.storageKey;

            const media = storageKey && this.db.getMediaFile(storageKey);
            draft.director.assets[op.assetId] = { nodeId: op.nodeId, version: String(entry?.version || prior?.version || `v${sourceVersion + 1}`), status: media ? "generated" : "planned",
                ...(media && fs.existsSync(media.filePath) ? { storageKey: storageKey!, sha256: promptHashBytes(media.filePath) } : {}) };
            return;
        }
        if (op.type === "set_director_boundary") {
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            const segments = Array.isArray(draft.director.source.segments) ? draft.director.source.segments.map(record) : [];
            const index = segments.findIndex(item => String(item.id || "") === op.boundary.from);
            if (index < 0 || String(segments[index + 1]?.id || "") !== op.boundary.to) throw new Error("连续性边界必须连接相邻 Segment");
            draft.director.boundaries = [...draft.director.boundaries.filter(item => item.from !== op.boundary.from), op.boundary];
            draft.director.executionAuthorized = false;
            draft.director.artifacts = draft.director.artifacts.map(artifact => artifact.kind === "h3" && artifact.targetId === op.boundary.from ? { ...artifact, status: "stale" as const } : artifact);
            return;
        }
        if (op.type === "set_director_segment_group") {
            if (!draft.director) throw new Error("缺少 Acheng 制作稿");
            this.regroupDirectorSegment(draft.director, op.segmentId, op.shotIds, op.removeSegmentIds);
            projectDirector(draft);
            return;
        }
        if (op.type === "review_director_asset") throw new Error("资产审核必须经过版本和媒体绑定校验");
        // 允许外部 Agent（MCP 调用方）在 Acheng 制作稿存在时也直接修改投影，不再强制要求走 set_director_production。
        // if (draft.director && !["set_settings", "set_keyframe", "review_keyframe"].includes(op.type)) {
        //     throw new Error("Acheng 制作稿是正式源；请通过 set_director_production 修改对应源字段并重新编译，不能单独修改投影");
        // }
        const shot = (id: string) => { const value = draft.shots.find((item) => item.id === id); if (!value) throw new Error(`镜头不存在：${id}`); return value; };
        if (op.type === "upsert_scene") {
            const index = draft.scenes.findIndex((item) => item.id === op.scene.id);
            if (index < 0) this.assertPlanningTopic(episodeId, "排场次与分镜");
            if (index < 0) draft.scenes.push(op.scene); else draft.scenes[index] = op.scene;
        } else if (op.type === "delete_scene") {
            if (draft.shots.some((item) => item.sceneId === op.id)) throw new Error("场次仍有镜头，请先处理镜头");
            draft.scenes = draft.scenes.filter((item) => item.id !== op.id);
        } else if (op.type === "reorder_scenes") {
            draft.scenes = reorder(draft.scenes, op.ids);
            draft.shots = orderShotsByScene(draft);
        } else if (op.type === "upsert_script_block" || op.type === "delete_script_block" || op.type === "reorder_script_blocks") {
            const scene = draft.scenes.find((item) => item.id === op.sceneId);
            if (!scene) throw new Error("剧本块所属场次不存在");
            if (op.type === "upsert_script_block") {
                const index = scene.blocks.findIndex((item) => item.id === op.block.id);
                if (index >= 0) scene.blocks[index] = op.block;
                else if (op.beforeBlockId) {
                    const before = scene.blocks.findIndex((item) => item.id === op.beforeBlockId);
                    if (before < 0) throw new Error("插入位置的剧本块不存在");
                    scene.blocks.splice(before, 0, op.block);
                } else scene.blocks.push(op.block);
            } else if (op.type === "delete_script_block") scene.blocks = scene.blocks.filter((item) => item.id !== op.id);
            else scene.blocks = reorder(scene.blocks, op.ids);
        } else if (op.type === "upsert_shot") {
            if (!draft.scenes.some((item) => item.id === op.shot.sceneId)) throw new Error("镜头所属场次不存在");
            const index = draft.shots.findIndex((item) => item.id === op.shot.id);
            if (index < 0) this.assertPlanningTopic(episodeId, "排场次与分镜");
            if (index < 0) draft.shots.push(op.shot); else draft.shots[index] = op.shot;
            draft.shots = orderShotsByScene(draft);
        } else if (op.type === "delete_shot") {
            const owningGroups = draft.clipGroups.filter(group => group.shotIds.includes(op.id));
            if (owningGroups.some(group => group.shotIds.length <= 1)) throw new Error("SHOT_LAST_IN_CLIP: 不能单独删除 Clip 的最后一个镜头；请删除整个 Clip");
            if (draft.director) {
                // Acheng 制作稿以 director.source 为唯一真值；draft.shots/clipGroups 是投影，直接改会在重投影与落库时被重写。
                const source = draft.director.source;
                const segments = Array.isArray(source.segments) ? source.segments.map(record) : [];
                const owningSegments = segments.filter(seg => Array.isArray(seg.shot_ids) && seg.shot_ids.some((sid: unknown) => String(sid) === op.id));
                if (owningSegments.some(seg => (seg.shot_ids as unknown[]).length <= 1)) throw new Error("SHOT_LAST_IN_CLIP: 不能单独删除 Clip 的最后一个镜头；请删除整个 Clip");
                const shots = Array.isArray(source.shots) ? source.shots.map(record) : [];
                if (!shots.some(item => String(item.id) === op.id)) throw new Error(`镜头不存在：${op.id}`);
                source.shots = shots.filter(item => String(item.id) !== op.id);
                for (const seg of owningSegments) seg.shot_ids = (seg.shot_ids as unknown[]).filter(sid => String(sid) !== op.id);
                delete draft.keyframes[op.id]; delete draft.keyframeReviews[op.id];
                draft.director.sourceHash = directorHash(source);
                draft.director.executionAuthorized = false;
                projectDirector(draft);
            } else {
                draft.shots = draft.shots.filter((item) => item.id !== op.id);
                delete draft.keyframes[op.id]; delete draft.keyframeReviews[op.id];
                draft.clipGroups = draft.clipGroups.map((group) => ({ ...group, shotIds: group.shotIds.filter((id) => id !== op.id) }));
            }
        } else if (op.type === "insert_shot") {
            if (draft.director) {
                // 复制目标 Shot 作为模板，在 source.shots 中前/后插入：新唯一 ID、沿用 scene_id/timeline、清空关键帧与对白/媒体引用、
                // 并入同一个 Clip（segment.shot_ids）。sourceHash 更新后由 projectDirector 重建 shots/clipGroups 并让编译产物过期。
                const source = draft.director.source;
                const shots = Array.isArray(source.shots) ? source.shots.map(record) : [];
                const index = shots.findIndex(item => String(item.id) === op.id);
                if (index < 0) throw new Error(`镜头不存在：${op.id}`);
                const segments = Array.isArray(source.segments) ? source.segments.map(record) : [];
                const taken = new Set<string>([...shots.map(item => String(item.id)), ...segments.map(seg => String(seg.id))]);
                let newId = `${op.id}-copy`;
                for (let suffix = 2; taken.has(newId); suffix++) newId = `${op.id}-copy-${suffix}`;
                const inserted = structuredClone(shots[index]) as Record<string, any>;
                inserted.id = newId;
                inserted.keyframes = [];
                inserted.reference_requirements = [];
                inserted.utterance_refs = [];
                inserted.audio = {};
                delete inserted.performance;
                inserted.outcome_events = [];
                // story_order 在同一 timeline 内必须唯一：插入位占用目标序号，后续同时间线镜头整体后移一位。
                const timelineId = String(inserted.timeline_id ?? "");
                const targetOrder = Number(shots[index].story_order);
                if (Number.isInteger(targetOrder) && targetOrder >= 0) {
                    const insertedOrder = op.position === "before" ? targetOrder : targetOrder + 1;
                    for (const other of shots) {
                        if (String(other.timeline_id ?? "") !== timelineId) continue;
                        const order = Number(other.story_order);
                        if (Number.isInteger(order) && order >= insertedOrder) other.story_order = order + 1;
                    }
                    inserted.story_order = insertedOrder;
                } else {
                    let max = -1;
                    for (const other of shots) {
                        if (String(other.timeline_id ?? "") !== timelineId) continue;
                        const order = Number(other.story_order);
                        if (Number.isInteger(order) && order > max) max = order;
                    }
                    inserted.story_order = max + 1;
                }
                shots.splice(op.position === "before" ? index : index + 1, 0, inserted);
                source.shots = shots;
                for (const seg of segments) {
                    if (!Array.isArray(seg.shot_ids)) continue;
                    const pos = seg.shot_ids.findIndex((sid: unknown) => String(sid) === op.id);
                    if (pos < 0) continue;
                    const ids = seg.shot_ids.map((sid: unknown) => String(sid));
                    ids.splice(op.position === "before" ? pos : pos + 1, 0, newId);
                    seg.shot_ids = ids;
                }
                draft.director.sourceHash = directorHash(source);
                draft.director.executionAuthorized = false;
                projectDirector(draft);
            } else {
                // 兼容无 Acheng 制作稿的旧制作稿：直接操作投影镜头与 clipGroups，再用 orderShotsByScene 归位。
                const target = shot(op.id);
                const index = draft.shots.findIndex(item => item.id === op.id);
                const taken = new Set(draft.shots.map(item => item.id));
                let newId = `${op.id}-copy`;
                for (let suffix = 2; taken.has(newId); suffix++) newId = `${op.id}-copy-${suffix}`;
                draft.shots.splice(op.position === "before" ? index : index + 1, 0, { ...target, id: newId });
                draft.clipGroups = draft.clipGroups.map((group) => {
                    if (!group.shotIds.includes(op.id)) return group;
                    const pos = group.shotIds.indexOf(op.id);
                    const ids = [...group.shotIds];
                    ids.splice(op.position === "before" ? pos : pos + 1, 0, newId);
                    return { ...group, shotIds: ids };
                });
                draft.shots = orderShotsByScene(draft);
            }
        } else if (op.type === "reorder_shots") {
            const selected = draft.shots.filter((item) => item.sceneId === op.sceneId);
            const reordered = reorder(selected, op.ids);
            let cursor = 0;
            draft.shots = draft.shots.map((item) => item.sceneId === op.sceneId ? reordered[cursor++] : item);
            draft.shots = orderShotsByScene(draft);
        } else if (op.type === "set_keyframe") {
            shot(op.shotId);
            if (!op.nodeId) { delete draft.keyframes[op.shotId]; delete draft.keyframeReviews[op.shotId]; }
            else {
                const node = this.canvasNode(episodeId, op.nodeId);
                const metadata = record(node.metadata);
                if (node.type !== "image" && !(node.type === "config" && metadata.generationMode === "image")) throw new Error("关键帧必须引用图片或智能图片节点");
                const images = Array.isArray(metadata.images) ? metadata.images.map(record) : [];
                const active = images.find((item) => item.id === metadata.primaryImageId) || images.find((item) => item.storageKey);
                draft.keyframes[op.shotId] = { nodeId: op.nodeId, storageKey: String(active?.storageKey || metadata.storageKey || ""), sourceVersion };
            }
        } else if (op.type === "set_clip_group") {
            for (const id of op.group.shotIds) shot(id);
            const indices = op.group.shotIds.map((id) => draft.shots.findIndex((item) => item.id === id));
            if (indices.some((index, i) => i && index !== indices[i - 1] + 1)) throw new Error("合并 Clip 只能选择相邻镜头");
            if (op.group.nodeId && op.group.segmentId) {
                const node = this.canvasNode(episodeId, op.group.nodeId);
                const segments = Array.isArray(record(node.metadata).segments) ? record(node.metadata).segments as Array<Record<string, unknown>> : [];
                if (!isH3NodeType(node.type) || !segments.some((item) => item.id === op.group.segmentId)) throw new Error("H3 Clip 绑定不存在");
            }
            const index = draft.clipGroups.findIndex((item) => item.id === op.group.id);
            if (index < 0) draft.clipGroups.push(op.group); else draft.clipGroups[index] = op.group;
        } else if (op.type === "delete_clip_group") {
            const group = draft.clipGroups.find(item => item.id === op.id);
            if (!group) throw new Error(`Clip ${op.id} 不存在`);
            const shotIds = new Set(group.shotIds);
            draft.clipGroups = draft.clipGroups.filter((item) => item.id !== op.id);
            draft.shots = draft.shots.filter(item => !shotIds.has(item.id));
            for (const shotId of shotIds) { delete draft.keyframes[shotId]; delete draft.keyframeReviews[shotId]; }
        } else if (op.type === "set_settings") {
            draft.settings = { ...draft.settings, ...op.patch };
            if (draft.director && Object.hasOwn(op.patch, "backgroundMusicEnabled")) {
                draft.director.source.background_music_enabled = draft.settings.backgroundMusicEnabled === true;
                draft.director.sourceHash = directorHash(draft.director.source);
                projectDirector(draft);
            }
            if (draft.director && Object.hasOwn(op.patch, "storyboardImageMode")) projectDirector(draft);
        } else if (op.type === "review_keyframe") {
            if (!draft.keyframes[op.shotId]?.storageKey) throw new Error("关键帧没有可访问媒体");
            draft.keyframeReviews[op.shotId] = { verdict: op.verdict, evidence: op.evidence, sourceVersion };
        }
    }

    private assertCurrentDirectorFormat(director: DirectorProduction) {
        const diagnostics = schemaDiagnostics(directorProductionSchema, director, "director");
        if (diagnostics.length) throw new ProductionValidationError(diagnostics);
    }

    private validateGraph(draft: EpisodeProductionData) {
        if (draft.director) {
            this.assertCurrentDirectorFormat(draft.director);
        }
        const unique = (values: string[], label: string) => { if (new Set(values).size !== values.length) throw new Error(`${label} ID 重复`); };
        unique(draft.scenes.map((item) => item.id), "场次");
        unique(draft.shots.map((item) => item.id), "镜头");
        unique(draft.scenes.flatMap((item) => item.blocks.map((block) => block.id)), "剧本块");
        unique(draft.clipGroups.map((item) => item.id), "Clip 映射");
        const scenes = new Set(draft.scenes.map((item) => item.id));
        for (const shot of draft.shots) if (!scenes.has(shot.sceneId)) throw new Error(`镜头 ${shot.id} 所属场次不存在`);
        const shotIds = new Set(draft.shots.map((item) => item.id));
        for (const id of Object.keys(draft.keyframes)) if (!shotIds.has(id)) throw new Error(`关键帧镜头不存在：${id}`);
        if (!draft.director) {
            unique(draft.clipGroups.flatMap((group) => group.shotIds), "Clip 所属镜头");
            for (const group of draft.clipGroups) {
                const positions = group.shotIds.map((id) => draft.shots.findIndex((shot) => shot.id === id));
                if (positions.some((position) => position < 0)) throw new Error(`Clip ${group.id} 引用了不存在的镜头`);
                if (positions.some((position, index) => index > 0 && position !== positions[index - 1] + 1)) throw new Error(`Clip ${group.id} 的镜头已不相邻，请先重编组`);
            }
        }
    }

    private publishedCandidate(record: ProductionRecord, stage: "script" | "shots" | "director", scope?: { sceneId?: string; targetIds?: string[] }) {
        const candidate = structuredClone(record.published || emptyEpisodeProduction());
        if (stage === "director") {
            if (!record.draft.director) throw new Error("缺少 Acheng 制作稿");
            const directorCandidate = structuredClone(record.draft);
            projectDirector(directorCandidate);
            if (scope && !directorCandidate.settings.parallelScenes) throw new Error("按范围发布须显式启用场次并行制作");
            this.validateGraph(directorCandidate);
            this.lockModels(record.episodeId, directorCandidate);
            return directorCandidate;
        }
        if (record.draft.director) throw new Error("Acheng 制作稿请使用 director 发布阶段");
        if (stage === "script") {
            if (!record.draft.scenes.length || record.draft.scenes.some((scene) => !scene.blocks.length)) throw new Error("剧本至少需要一个含内容的场次");
            candidate.scenes = structuredClone(record.draft.scenes);
            const validScenes = new Set(candidate.scenes.map((scene) => scene.id));
            const validShots = new Set(candidate.shots.filter((shot) => validScenes.has(shot.sceneId)).map((shot) => shot.id));
            candidate.shots = candidate.shots.filter((shot) => validShots.has(shot.id));
            candidate.clipGroups = candidate.clipGroups.map((group) => ({ ...group, shotIds: group.shotIds.filter((id) => validShots.has(id)) })).filter((group) => group.shotIds.length);
            candidate.keyframes = Object.fromEntries(Object.entries(candidate.keyframes).filter(([id]) => validShots.has(id)));
            candidate.keyframeReviews = Object.fromEntries(Object.entries(candidate.keyframeReviews).filter(([id]) => validShots.has(id)));
        } else {
            if (!record.published?.scenes.length) throw new Error("请先发布剧本");
            if (fingerprint(record.draft.scenes) !== fingerprint(record.published.scenes)) throw new Error("剧本草稿尚未发布，请先发布剧本");
            if (!record.draft.shots.length || record.draft.shots.some((shot) => shot.duration <= 0 || !shot.visual.trim())) throw new Error("镜头须有画面描述和正时长");
            candidate.shots = structuredClone(record.draft.shots);
            candidate.keyframes = structuredClone(record.draft.keyframes);
            candidate.keyframeReviews = structuredClone(record.draft.keyframeReviews);
            candidate.clipGroups = structuredClone(record.draft.clipGroups);
        }
        candidate.settings = structuredClone(record.draft.settings);
        if (stage === "shots") this.lockModels(record.episodeId, candidate);
        candidate.legacyImports = structuredClone(record.draft.legacyImports);
        return candidate;
    }

    /** Freeze the existing node/config choices for this publication, without a second settings form. */
    private lockModels(episodeId: string, candidate: EpisodeProductionData) {
        const canvasId = this.episode(episodeId).canvasId;
        const nodes = (canvasId ? this.db.getCanvasProject(canvasId)?.nodes || [] : []) as Array<Record<string, unknown>>;
        const ai = record(this.db.getSetting("ai.config"));
        const h3 = record(this.db.getSetting("plugin:minimax-h3:defaults:v1"));
        const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
        const settings = candidate.settings;
        settings.imageModels = Object.fromEntries(candidate.shots.map((shot) => {
            const target = nodes.find((node) => node.id === candidate.keyframes[shot.id]?.nodeId);
            const source = nodes.find((node) => node.type === "config" && record(node.metadata).productionShotId === shot.id);
            return [shot.id, text(settings.imageModel) || text(record(source?.metadata).model) || text(record(target?.metadata).model) || text(ai.imageModel) || text(ai.model)];
        }));
        settings.h3Models = Object.fromEntries(candidate.clipGroups.map((group) => {
            const node = nodes.find((item) => item.id === group.nodeId);
            const metadata = record(node?.metadata);
            const segment = Array.isArray(metadata.segments) ? metadata.segments.find((item) => record(item).id === group.segmentId) : null;
            return [group.id, text(settings.h3Model) || text(record(segment).modelName) || text(metadata.modelName) || text(h3.modelName) || text(BASE_H3_NODE_METADATA.modelName)];
        }));
    }

    private publicationImpact(record: ProductionRecord, candidate: EpisodeProductionData, episodeId: string, stage: "script" | "shots" | "director") {
        if (stage === "director") {
            return this.directorImpact(record.published, candidate, episodeId);
        }
        const impact = this.impact(record.published, candidate, episodeId);
        if (stage !== "shots") return impact;
        const lastShots = this.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM episode_production_versions WHERE episode_id=? AND stage='shots'").get(episodeId) as { version: number };
        const scriptImpacts = this.prepare("SELECT impact_json FROM episode_production_versions WHERE episode_id=? AND stage='script' AND version>?").all(episodeId, lastShots.version) as Array<{ impact_json: string }>;
        const scriptScenes = new Set(scriptImpacts.flatMap((item) => (JSON.parse(item.impact_json) as ProductionImpact).changedSceneIds));
        for (const shot of candidate.shots) if (scriptScenes.has(shot.sceneId) && !impact.affectedShotIds.includes(shot.id)) impact.affectedShotIds.push(shot.id);
        impact.imageShotIds = candidate.settings.storyboardImageMode === "skip" ? [] : [...new Set([...impact.imageShotIds, ...candidate.shots.filter((shot) => scriptScenes.has(shot.sceneId) && shot.keyframePolicy === "new").map((shot) => shot.id)])];
        impact.clipGroupIds = candidate.clipGroups.filter((group) => group.shotIds.some((id) => impact.affectedShotIds.includes(id))).map((group) => group.id);
        impact.missingAssetNodeIds = this.missingAssets(episodeId, candidate, new Set(impact.affectedShotIds));
        return impact;
    }

    private impact(previous: EpisodeProductionData | null, next: EpisodeProductionData, episodeId: string): ProductionImpact {
        const before = previous || emptyEpisodeProduction();
        const oldScenes = new Map(before.scenes.map((scene) => [scene.id, scene]));
        const newScenes = new Map(next.scenes.map((scene) => [scene.id, scene]));
        const changedSceneIds = [...new Set([...oldScenes.keys(), ...newScenes.keys()])].filter((id) => fingerprint(oldScenes.get(id)) !== fingerprint(newScenes.get(id)));
        const oldSceneOrder = before.scenes.map((scene) => scene.id);
        next.scenes.forEach((scene, index) => { if (oldSceneOrder.indexOf(scene.id) !== index && !changedSceneIds.includes(scene.id)) changedSceneIds.push(scene.id); });
        const oldShots = new Map(before.shots.map((shot) => [shot.id, shot]));
        const affected = new Set([...new Set([...oldShots.keys(), ...next.shots.map((shot) => shot.id)])].filter((id) => {
            const shot = next.shots.find((item) => item.id === id);
            return fingerprint(oldShots.get(id)) !== fingerprint(shot) || (shot && changedSceneIds.includes(shot.sceneId));
        }));
        next.shots.forEach((shot, index) => { if (oldShots.get(shot.id)?.endingState !== shot.endingState && next.shots[index + 1]) affected.add(next.shots[index + 1].id); });
        const oldOrder = before.shots.map((shot) => shot.id);
        const newOrder = next.shots.map((shot) => shot.id);
        if (fingerprint(oldOrder) !== fingerprint(newOrder)) {
            next.shots.forEach((shot, index) => {
                if (oldOrder.indexOf(shot.id) !== index) {
                    affected.add(shot.id);
                    if (next.shots[index + 1]) affected.add(next.shots[index + 1].id);
                }
            });
        }
        const imageAffected = new Set(affected);
        const groupContent = (group: EpisodeProductionData["clipGroups"][number]) => ({ id: group.id, shotIds: group.shotIds, continuityReason: group.continuityReason || "" });
        const oldGroups = new Map(before.clipGroups.map((group) => [group.id, groupContent(group)]));
        const changedGroups = next.clipGroups.filter((group) => fingerprint(oldGroups.get(group.id)) !== fingerprint(groupContent(group)));
        for (const group of changedGroups) for (const id of group.shotIds) affected.add(id);
        return {
            changedSceneIds,
            affectedShotIds: [...affected],
            imageShotIds: next.settings.storyboardImageMode === "skip" ? [] : next.shots.filter((shot) => imageAffected.has(shot.id) && shot.keyframePolicy === "new").map((shot) => shot.id),
            clipGroupIds: next.clipGroups.filter((group) => changedGroups.includes(group) || group.shotIds.some((id) => affected.has(id))).map((group) => group.id),
            missingAssetNodeIds: this.missingAssets(episodeId, next, affected),
            assetIds: [],
        };
    }

    private directorImpact(previous: EpisodeProductionData | null, next: EpisodeProductionData, episodeId: string): ProductionImpact {
        const before = previous?.director;
        const after = next.director;
        if (!after) return { changedSceneIds: [], affectedShotIds: [], imageShotIds: [], clipGroupIds: [], missingAssetNodeIds: [], assetIds: [] };
        const list = (value: unknown) => Array.isArray(value) ? value.map(record) : [];
        const keyed = (value: unknown, key: (item: Record<string, any>) => string) => new Map<string, Record<string, any>>(
            list(value).flatMap(item => { const id = key(item); return id ? [[id, item] as [string, Record<string, any>]] : []; }),
        );
        const scenesBefore = keyed(before?.source.script_scenes, item => String(item.scene_id || item.id || ""));
        const scenesAfter = keyed(after.source.script_scenes, item => String(item.scene_id || item.id || ""));
        const changedSceneIds = [...new Set([...scenesBefore.keys(), ...scenesAfter.keys()])].filter(id => fingerprint(scenesBefore.get(id)) !== fingerprint(scenesAfter.get(id)));
        const assetId = (item: Record<string, any>) => String(item.asset_id || item.id || "");
        const assetBefore = keyed(before?.source.asset_plan, assetId);
        const assetAfter = keyed(after.source.asset_plan, assetId);
        const assetInputSignature = (item: Record<string, any> | undefined) => item ? Object.fromEntries(["kind", "asset_type", "description", "prompt", "depends_on", "role", "version", "reference_role"].map(field => [field, item[field]])) : null;
        const assetBinding = (director: NonNullable<EpisodeProductionData["director"]> | undefined, id: string) => {
            const item = director?.assets[id];
            return item ? { nodeId: item.nodeId, storageKey: item.storageKey, sha256: item.sha256, version: item.version } : null;
        };
        const shotBefore = keyed(before?.source.shots, item => String(item.id || ""));
        const shotAfter = keyed(after.source.shots, item => String(item.id || ""));
        const signature = (director: NonNullable<EpisodeProductionData["director"]> | undefined, kind: "image" | "h3", id: string) => {
            const artifact = director?.artifacts.find(item => item.kind === kind && item.targetId === id);
            return artifact ? { prompt: artifact.sha256, references: artifact.references.map(ref => [ref.label, ref.nodeId || "", ref.bindingId || "", ref.assetId || "", ref.storageKey, ref.sha256, ref.role]) } : null;
        };
        const changedAssets = [...new Set([...assetBefore.keys(), ...assetAfter.keys(), ...Object.keys(before?.assets || {}), ...Object.keys(after.assets)])]
            .filter(id => fingerprint(assetInputSignature(assetBefore.get(id))) !== fingerprint(assetInputSignature(assetAfter.get(id)))
                || fingerprint(assetBinding(before, id)) !== fingerprint(assetBinding(after, id))
                || fingerprint(signature(before, "image", id)) !== fingerprint(signature(after, "image", id)));
        const keyframeAssetIds = new Set([
            ...Object.values(after.shotInputs).map(input => input.keyframeAssetId).filter((id): id is string => Boolean(id)),
            ...list(after.source.asset_plan).filter(item => ["keyframe", "storyboard", "frame"].includes(String(item.kind || item.asset_type || "").toLowerCase())).map(assetId),
        ]);
        const oldShotInputs = before?.shotInputs || {};
        const changedShots = [...new Set([...shotBefore.keys(), ...shotAfter.keys()])].filter(id =>
            fingerprint(shotBefore.get(id)) !== fingerprint(shotAfter.get(id)) || fingerprint(oldShotInputs[id]) !== fingerprint(after.shotInputs[id]));
        const h3ShotFields = ["scene_id", "visual", "camera", "start_frame", "end_frame", "state_in", "state_out", "dialogues", "audio", "required_assets"];
        const changedH3Shots = [...new Set([...shotBefore.keys(), ...shotAfter.keys()])].filter(id => {
            const previousShot = shotBefore.get(id), nextShot = shotAfter.get(id);
            return h3ShotFields.some(field => fingerprint(previousShot?.[field]) !== fingerprint(nextShot?.[field]));
        });
        const frameFields = ["scene_id", "visual", "camera", "start_frame", "end_frame", "state_in", "state_out"];
        const changedFrameShots = [...new Set([...shotBefore.keys(), ...shotAfter.keys()])].filter(id => {
            const previousShot = shotBefore.get(id), nextShot = shotAfter.get(id);
            const visualInputChanged = frameFields.some(field => fingerprint(previousShot?.[field]) !== fingerprint(nextShot?.[field]));
            const previousInput = oldShotInputs[id], nextInput = after.shotInputs[id];
            const inputChanged = fingerprint(previousInput?.assetIds) !== fingerprint(nextInput?.assetIds) || fingerprint(previousInput?.keyframeAssetId) !== fingerprint(nextInput?.keyframeAssetId);
            const keyframeId = nextInput?.keyframeAssetId || previousInput?.keyframeAssetId;
            const compiledImageChanged = Boolean(keyframeId && fingerprint(signature(before, "image", keyframeId)) !== fingerprint(signature(after, "image", keyframeId)));
            return visualInputChanged || inputChanged || compiledImageChanged;
        });
        const segmentsBefore = keyed(before?.source.segments, item => String(item.id || ""));
        const segmentsAfter = keyed(after.source.segments, item => String(item.id || ""));
        const segmentSignature = (segment: Record<string, any> | undefined) => segment ? Object.fromEntries(["shot_ids", "start_frame", "end_frame", "generation_clip_duration", "mode", "audio", "sound", "overall_soundscape", "non_diegetic_music"].map(field => [field, segment[field]])) : null;
        const boundarySignature = (director: NonNullable<EpisodeProductionData["director"]> | undefined, id: string) => {
            const edge = director?.boundaries.find(item => item.from === id);
            return edge ? { to: edge.to, tailFrame: edge.tailFrame, motionContext: edge.motionContext } : null;
        };
        const changedSegments = [...new Set([...segmentsBefore.keys(), ...segmentsAfter.keys()])].filter(id =>
            fingerprint(segmentSignature(segmentsBefore.get(id))) !== fingerprint(segmentSignature(segmentsAfter.get(id)))
            || fingerprint(signature(before, "h3", id)) !== fingerprint(signature(after, "h3", id))
            || fingerprint(boundarySignature(before, id)) !== fingerprint(boundarySignature(after, id)));
        const affectedShotIds = [...new Set([...changedShots, ...changedSegments.flatMap(id => [
            ...(segmentsBefore.get(id)?.shot_ids || []).map(String), ...(segmentsAfter.get(id)?.shot_ids || []).map(String),
        ])])];
        const imageShotIds = next.settings.storyboardImageMode === "skip" ? [] : [...new Set([...changedFrameShots, ...list(after.source.shots).filter(shot => {
            const input = after.shotInputs[String(shot.id)];
            return input?.keyframeAssetId && changedAssets.includes(input.keyframeAssetId);
        }).map(shot => String(shot.id))])].filter(id => after.shotInputs[id]?.keyframePolicy === "new");
        const clipGroupIds = [...new Set([...changedSegments, ...next.clipGroups.filter(group => group.shotIds.some(id => changedH3Shots.includes(id))).map(group => group.id)])];
        const affected = new Set(affectedShotIds);
        const assetIds = next.settings.storyboardImageMode === "skip" ? changedAssets.filter(id => !keyframeAssetIds.has(id)) : changedAssets;
        return { changedSceneIds, affectedShotIds, imageShotIds, clipGroupIds, missingAssetNodeIds: this.missingAssets(episodeId, next, affected), assetIds };
    }

    private missingAssets(episodeId: string, data: EpisodeProductionData, affected: Set<string>) {
        const canvasId = this.episode(episodeId).canvasId;
        const nodes = canvasId ? ((this.db.getCanvasProject(canvasId)?.nodes || []) as Array<Record<string, unknown>>) : [];
        const nodeIds = new Set(nodes.map((node) => String(node.id || "")));
        return [...new Set(data.shots.filter((shot) => affected.has(shot.id)).flatMap((shot) => shot.assetNodeIds))].filter((id) => !nodeIds.has(id));
    }

    private canvasNode(episodeId: string, nodeId: string) {
        const canvasId = this.episode(episodeId).canvasId;
        const project = canvasId ? this.db.getCanvasProject(canvasId) : null;
        const node = (project?.nodes as Array<Record<string, unknown>> | undefined)?.find((item) => item.id === nodeId);
        if (!node) throw new Error(`分集画布中找不到节点：${nodeId}`);
        return node;
    }

    /**
     * 真预检（对齐影策 planDramaJianyingDraft）的共用计划：只读制作稿 + 画布 H3 段 +
     * media_files 元数据 + 首字节。revision 是交付内容指纹，供下载端复核。
     */
    private jianyingPlan(id: string, input: { draftRoot?: string; captions?: boolean }) {
        const current = this.get(id);
        const draft = current.draft;
        const director = draft.director;
        const source = director ? record(director.source) : {};
        const sourceSegments = clipRows(source.segments);
        const sourceShots = clipRows(source.shots);
        const shotById = new Map(sourceShots.map(shot => [String(shot.id), shot]));
        const canvasId = this.ownerKind === "canvas" ? id : this.episodeInfo(id).canvasId;
        const nodes = canvasId ? ((this.db.getCanvasProject(canvasId)?.nodes || []) as Array<Record<string, any>>) : [];

        const groups = draft.clipGroups || [];
        const groupById = new Map(groups.map(group => [String(group.id), group]));
        // 段全集 = 源稿 Segment ∪ Clip 组。影策的「shots 索引 ∪ segments 索引」在本项目里由
        // Segment.shot_ids 表达镜头归属；不属于任何 Segment 的孤立 Shot 无法定位段，故不列出（见报告残留风险）。
        const orderedIds: string[] = [];
        const seen = new Set<string>();
        for (const seg of [...sourceSegments, ...groups]) {
            const segId = String(seg?.id || "");
            if (segId && !seen.has(segId)) { seen.add(segId); orderedIds.push(segId); }
        }
        const fpsNumerator = Number(source.fps_num || 0), fpsDenominator = Number(source.fps_den || 1);
        const fps = fpsNumerator > 0 && fpsDenominator > 0 ? fpsNumerator / fpsDenominator : 24;

        const segments: JianyingPreflightSegmentInput[] = orderedIds.map((segId, position) => {
            const authored = sourceSegments.find(seg => String(seg.id) === segId);
            const group = groupById.get(segId);
            const shotIds = clipRows(authored ? authored.shot_ids : group?.shotIds)
                .map(shot => String(typeof shot === "string" ? shot : shot?.id || ""))
                .filter(Boolean);
            const shots = shotIds.map(shotId => shotById.get(shotId)).filter(Boolean) as Array<Record<string, any>>;
            // 存镜（group.nodeId/segmentId）优先；缺失时用后端现成的画布关联解析，与前端
            // productionSegmentRuntimeMatches 走同一套身份判定。多义匹配不猜测，按未就绪处理。
            let nodeId = String(group?.nodeId || "");
            let runtimeSegmentId = String(group?.segmentId || "");
            let ambiguousResult = false;
            if (!nodeId || !runtimeSegmentId) {
                const association = this.resolveDirectorSegmentRuntime(id, segId);
                if (association.status === "resolved") {
                    nodeId = association.matches[0].nodeId;
                    runtimeSegmentId = association.matches[0].segmentId;
                } else if (association.status === "ambiguous") ambiguousResult = true;
            }
            const node = nodes.find(item => String(item.id) === nodeId);
            const runtimeSegments = clipRows(record(node?.metadata).segments);
            const clip = runtimeSegments.find(seg => String(seg.id) === runtimeSegmentId)
                || runtimeSegments.find(seg => String(record(seg.productionClipProjection).targetId) === segId);
            const resultStorageKey = String(clip?.resultStorageKey || "");
            // 结构化 stale：H3 段与 Clip 组任一标记 inputOutdated 即为旧版本，不用 notice 正则。
            const stale = clip?.inputOutdated === true || group?.inputOutdated === true;
            const clipDurationMs = Number(clip?.duration || 0) * 1000;
            const shotFrames = shotIds.reduce((sum, shotId) => sum + Number(shotById.get(shotId)?.duration_frames || 0), 0);
            const estimatedDurationMs = clipDurationMs > 0 ? clipDurationMs : shotFrames / fps * 1000;
            const media = resultStorageKey ? this.db.getMediaFile(resultStorageKey) : null;
            const title = String(authored?.title || shots.map(shot => shot.title).filter(Boolean).join(" / ") || `第 ${position + 1} 段`);
            return {
                id: segId, title, shotIds, estimatedDurationMs, resultStorageKey, stale, ambiguousResult,
                media: media ? { storageKey: media.storageKey, filePath: media.filePath, mimeType: media.mimeType,
                    bytes: media.bytes, durationMs: media.durationMs, sha256: media.sha256 } : null,
                readable: Boolean(media && mediaReadable(media.filePath, media.bytes)),
            };
        });

        const preview = planJianyingDraftPreview({
            episodeId: id,
            sourceHash: String(director?.sourceHash || ""),
            productionRevision: current.revision,
            draftRoot: input.draftRoot,
            captions: input.captions,
            segments,
            source: director ? director.source : undefined,
        });
        return { preview, segments, draft, source, director };
    }

    previewJianyingDraft(id: string, input: { draftRoot?: string; captions?: boolean } = {}): DramaJianyingDraftPreview {
        return this.jianyingPlan(id, input).preview;
    }

    /**
     * 真导出准备（对齐影策 PrepareDramaJianyingDraft）：重跑 plan，用 revision 做 409 防篡改，
     * 按 allowIncomplete / allowStale 放行，再装配草稿文件 + 字幕计划。不写 ZIP、不写用户本机草稿目录。
     */
    prepareJianyingExport(id: string, input: {
        draftRoot?: string; captions?: boolean; revision?: string;
        allowIncomplete?: boolean; allowStale?: boolean; width?: number; height?: number;
        calibration?: SubtitleCalibration | null;
    }): JianyingExportPlan {
        const { preview, segments, source, director } = this.jianyingPlan(id, { draftRoot: input.draftRoot, captions: input.captions });
        // 影策 :201-203：下载时 revision 与现场重算的交付指纹不一致 ⇒ 409，拒绝导出。
        if (typeof input.revision === "string" && input.revision && input.revision !== preview.revision) {
            throw new JianyingRevisionConflictError(input.revision, preview.revision);
        }
        if (preview.missingSegments > 0 && input.allowIncomplete !== true) {
            throw new JianyingExportBlockedError(
                `预检发现 ${preview.missingSegments} 个不可导出段；请确认跳过后重试（allowIncomplete=true）`,
                "JIANYING_INCOMPLETE_BLOCKED", { missingSegments: preview.missingSegments });
        }
        if (preview.staleSegments > 0 && input.allowStale !== true) {
            throw new JianyingExportBlockedError(
                `预检发现 ${preview.staleSegments} 个旧版本段；请确认使用后重试（allowStale=true）`,
                "JIANYING_STALE_BLOCKED", { staleSegments: preview.staleSegments });
        }
        // 对齐影策 dramaArchiveMaxBytes：可用媒体总量超 8GB 直接拒绝导出，不静默出大包。
        if (preview.mediaBytes > JIANYING_ARCHIVE_MAX_BYTES) {
            throw new JianyingExportBlockedError(
                `可用媒体总量 ${(preview.mediaBytes / 1024 / 1024 / 1024).toFixed(2)}GB 超过 8GB 上限；影策会直接拒绝，请先分批下载视频`,
                "JIANYING_ARCHIVE_TOO_LARGE", { mediaBytes: preview.mediaBytes, limit: JIANYING_ARCHIVE_MAX_BYTES });
        }
        const title = String((this.db.getDramaEpisode(id) as { title?: string } | null)?.title || `episode-${id}`);
        return makeJianyingExportPlan({
            preview, segments, source, sourceHash: String(director?.sourceHash || ""), title,
            draftRoot: input.draftRoot, captions: input.captions, width: input.width, height: input.height, calibration: input.calibration,
        });
    }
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
        if (!id || !key || seenKeys.has(key) || byId.has(id)) continue;
        byId.set(id, binding);
        seenKeys.add(key);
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
        segments[index].referenceOverrides = { mode: "manual", order, disabled, ...withAdditions, ...withExcluded };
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
function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }

const SOURCE_LIFECYCLE_COLLECTIONS: Record<string, string> = {
    scene: "script_scenes", environment: "scene_registry", character: "character_registry",
    asset: "asset_plan", asset_card: "asset_cards", shot: "shots", segment: "segments", subject: "subject_registry",
};
function sourceLifecycleCollection(entity: string) { return SOURCE_LIFECYCLE_COLLECTIONS[entity]; }
function sourceLifecycleEntries(value: unknown) {
    const source = record(value);
    const entries: Array<{ entityType: string; entityId: string; value: Record<string, unknown> }> = [];
    for (const [entityType, collection] of Object.entries(SOURCE_LIFECYCLE_COLLECTIONS)) {
        const items = Array.isArray(source[collection]) ? source[collection] as Array<Record<string, unknown>> : [];
        for (const item of items) {
            const entityId = String(item.id || item.scene_id || item.asset_id || "");
            if (entityId) entries.push({ entityType, entityId, value: item });
        }
    }
    return entries;
}

function syncSharedEntityEdits(db: BackendDatabase, before: EpisodeProductionData, after: EpisodeProductionData, episodeId: string, originatingProjectId: string, operationId: string, commits: CanvasCommit[]) {
    if (!before.director || !after.director) return;
    const owner = { kind: "episode", id: episodeId };
    const previous = new Map(productionEntities(before.director.source, owner).map(entity => [`${entity.kind}:${entity.entityId}`, entity]));
    const oldPlans = new Map((Array.isArray(before.director.source.asset_plan) ? before.director.source.asset_plan as Array<Record<string, any>> : []).map(plan => [String(plan.id || plan.asset_id || ""), plan]));
    const nextPlans = Array.isArray(after.director.source.asset_plan) ? after.director.source.asset_plan as Array<Record<string, any>> : [];
    const operations = new Map<string, CanvasOperation[]>();
    for (const entity of productionEntities(after.director.source, owner)) {
        const prior = previous.get(`${entity.kind}:${entity.entityId}`);
        if (!prior || prior.name === entity.name && prior.description === entity.description) continue;
        const plan = nextPlans.find(item => entity.assetIds.includes(String(item.id || item.asset_id || "")) && item.sharedSource);
        const oldPlan = plan ? oldPlans.get(String(plan.id || plan.asset_id || "")) : undefined;
        const source = plan?.sharedSource as Record<string, string> | undefined;
        if (!source || !oldPlan?.sharedSource || source.sourceProjectId !== oldPlan.sharedSource.sourceProjectId || source.sourceNodeId !== oldPlan.sharedSource.sourceNodeId) continue;
        const projectId = source.sourceProjectId, project = db.getCanvasProject(projectId);
        const node = (project?.nodes as Array<Record<string, any>> || []).find(item => item.id === source.sourceNodeId);
        if (!node || node.type !== entity.kind) throw new Error("共享资产源节点已不存在或类型已变化");
        const metadata = node.metadata || {}, nameKey = `${entity.kind}Name`, descriptionKey = `${entity.kind}Description`;
        const currentName = String(metadata[nameKey] || node.title || ""), currentDescription = String(metadata[descriptionKey] || "");
        if (prior.name !== currentName && entity.name !== currentName) throw new Error("共享资产名称已被其他修改更新，请回读后重试");
        if (prior.description !== currentDescription && entity.description !== currentDescription) throw new Error("共享资产描述已被其他修改更新，请回读后重试");
        const patch: CanvasOperation = { type: "update_node", id: node.id,
            ...(entity.name !== currentName ? { patch: { title: entity.name } } : {}),
            metadata: { ...(entity.name !== currentName ? { [nameKey]: entity.name } : {}), ...(entity.description !== currentDescription ? { [descriptionKey]: entity.description } : {}) } };
        const group = operations.get(projectId) || [];
        group.push(patch); operations.set(projectId, group);
    }
    for (const [projectId, ops] of operations) db.applyCanvasProjectOperations(projectId, undefined, ops, {
        operationId: `${operationId}:shared-entity-edit:${projectId}`, runtimeWrite: true, withinTransaction: true, deferredCommits: commits,
        originatingProjectId, source: { kind: "system", clientId: "system:shared-library", label: "同步分集共享资产编辑" },
    });
}
function reorder<T extends { id: string }>(items: T[], ids: string[]) {
    if (ids.length !== items.length || new Set(ids).size !== ids.length || ids.some((id) => !items.some((item) => item.id === id))) throw new Error("排序列表必须恰好包含当前全部 ID");
    return ids.map((id) => items.find((item) => item.id === id)!);
}
function orderShotsByScene(draft: EpisodeProductionData) {
    return draft.scenes.flatMap((scene) => draft.shots.filter((shot) => shot.sceneId === scene.id));
}

function shotCharacterNames(source: Record<string, any>, shot: Record<string, any>): string[] {
    const registry = clipRows(source.character_registry || []);
    const ids = new Set<string>();
    for (const value of (Array.isArray(shot.characters) ? shot.characters : [])) {
        const id = typeof value === "string" ? value : value?.id;
        if (id) ids.add(String(id));
    }
    for (const usage of (Array.isArray(shot.subject_usages) ? shot.subject_usages : [])) {
        const id = usage?.subjectId ?? usage?.subject_id;
        if (id) ids.add(String(id));
    }
    return registry.filter((item: any) => ids.has(String(item.id))).map((item: any) => String(item.name || item.id));
}

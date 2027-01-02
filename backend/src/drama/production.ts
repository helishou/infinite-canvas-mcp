import { readEpisodeReferenceAudit } from "./episode-reference-audit.js";
import { assertNoActiveCreativeJobs, agentEpisodeHeld, holdAgentEpisode } from "./execution-only.js";
import { resolveVideoEngineTarget } from "../canvas/workflow-revision-pin.js";
import { CanvasEngineClient } from "../canvas/engine-client.js";
import { decodeStoredJson } from "../json-storage.js";
import { resolveExactSharedIdentity, searchSharedIdentityCandidates, sharedNodeAlias, isSharedKind, reconcileEmptySharedProjections } from "./shared-identity.js";
import { assetCoverage } from "./asset-coverage.js";
import { auditEpisodeAssetMigration } from "./episode-asset-migration-audit.js";
import { imageStorageKey } from "./reference-storage.js";
import { SubjectSourceError, subjectSourceImpact } from "./production-edit/subject-source.js";
import { summarizeBatchPreflight } from "@basketikun/canvas-agent/generation-contract";
import { shotEpisodeMismatch } from "./production-edit/episode-target.js";
import { singleSourceStorageBlockers } from "./director-storage-inspection.js";
import {
    buildDirectorStorageReadback,
    migrationCanvasPreservationIssues,
    planConflictAwareRecovery,
    type DirectorStorageReadback,
    type DirectorStorageSnapshot,
    type RecoveryPlan,
} from "./director-source-migration.js";
import { classifyDirectorStorageRow } from "./director-storage-inspection.js";
import { readRawProject, withProjectRead } from "../stores/canvas-project-storage.js";
export { shotEpisodeMismatch } from "./production-edit/episode-target.js";
import { entityNodeOperations, removedSharedEntityNodeOperations, removedSubjectEntityNodeOperations } from "./entity-nodes.js";
import { compareVersionSnapshots, summarizeVersionSnapshot, type MediaDurationLookup, type VersionDiff, type VersionRef, type VersionSnapshotSummary } from "./production-version-compare.js";
import { captureCanvasInputs, canvasExecutionPlanHash, effectiveTargetInput, hasExecutableH3Prompt, inputHash, type CanvasExecutionSnapshot } from "./canvas-inputs.js";
import { validateWorkspaceEdit } from "./workspace-edit.js";
import { finishSceneReferenceBatch, isWorkspaceSceneBatch, makeSceneBatchContext, resolveSceneReferenceChoice, type SceneBatchReceipt } from "./scene-reference-batch.js";
import { clipShots, rows as clipRows } from "./clip-storyboard.js";
import { ClipRefreshStore, clipRefreshReceipt, clipRefreshScope } from "./clip-refresh.js";
import { ensurePictureTagsForBindings } from "./production-edit/prompt.js";
import { invalidateEpisodePrompts } from "./production-edit/prompt-invalidation.js";
import { planClipSync } from "./production-edit/clip-sync.js";
import { occupiedContinuityFrame, rebaseContinuityChanges } from "./production-edit/continuity-merge.js";
import { SourceHistory } from "./production-edit/source-history.js";
import { subjectShotWindows, subjectStateProjection } from "@basketikun/canvas-agent/drama/subject-assembly";
import crypto from "node:crypto";
import { completeAuthorizedPromptWrite } from "../segment-prompt-events.js";
import { formalClipScheduleIssue, formalClipSpeechIssue, resyncClipPromptSchedule } from "@basketikun/canvas-agent/drama/segment-writer";
import { changedOverlongClips, matchesSourceClipTiming, sourceClipTiming, timedStoryboardSlots } from "./clip-timing.js";
import { archiveClipShots, archiveFrozenClipTiming, archivedClipShotsAreComplete, restoreArchivedClipShots } from "./history-clip-inputs.js";
import { isOwnedH3ExecutionNode, segmentExecutionIndex, segmentExecutionTargets } from "./segment-execution.js";
import { assertDirectorWorkScope, directorArtifact, directorAdoption, type DirectorWorkPackage } from "@basketikun/canvas-agent/agent/work-package";
import { DIRECTOR_SUBAGENT_KIND } from "@basketikun/canvas-agent/agent/delegation";
import { currentCompilationArtifact, compilationScopeInput, preserveCompilationProvenance, preserveH3ArtifactsAfterShotDurationOnlyEdit, scopedCompilerInput } from "@basketikun/canvas-agent/drama/compilation-scope";
import fs from "node:fs";
import path from "node:path";

import {
    emptyEpisodeProduction,
    canonicalProduction,
    productionImageModel,
    productionSceneEntries,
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
    type IdentityPictureSuggestion,
    type IdentityPicturePreview,
    type ProductionLayoutPlan,
    type ProductionLayoutReceipt,
    type ProductionEdit,
    type DirectorRunStart,
    type ProductionPreflight,
    type ProductionDiagnostic,
    type EpisodeProductionData,
    type DirectorProduction, type DirectorEngine,
    type ProductionOperation,
} from "@basketikun/canvas-agent/drama/production-contract";
import { BASE_H3_NODE_METADATA, isH3NodeType } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import { exactH3TailFrameKey, selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { createStores } from "../stores/index.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { h3PreviousClip } from "../canvas/h3-boundary-source.js";
import { segmentLookBaselines } from "./shot-outfits.js";
import { derivedStoryboardTracks, deriveStoryboardTrack } from "./storyboard-track.js";
import { restoredH3Output } from "../canvas/h3-task-writeback.js";
import { findVerifiedInheritedClipCandidate } from "./clip-inheritance.js";
import { auditProductionContinuity, bundledSourceValidatorIdentity, nativeContinuityRuntimeId, validateProductionSource } from "@basketikun/canvas-agent/skills/production-runtime";
import { schemaDiagnostics, ProductionValidationError, changedModelTextIdDiagnostics } from "@basketikun/canvas-agent/drama/production-validation";
import { promptWithoutOwnedStoryboardCues, authoredReferenceIssues, compileReferenceSubmission, noDialogue, selectSmartImageResult, type ReferenceCompilation } from "@basketikun/canvas-agent/reference-contract";

import { directorHash, projectDirector, validateDirectorMedia, directorMediaReadContext, assertDirectorEngine, withoutDirectorProjection, publicProductionRecord } from "./director.js";
import { captureCanvasClipVideos, captureCanvasClipSummary, recordClipVideoVersions, readClipVideoVersions, countClipVideoVersions } from "./clip-video-versions.js";
import { DATA_DIR } from "../config.js";
import { resolveCanvasCharacterImageReferences, resolveCanvasImageReferenceNode } from "../canvas/image-references.js";
import type { BackendDatabase } from "../db.js";
import type { BackendEventBus } from "../events.js";
import type { CanvasCommit } from "../canvas/collaboration.js";
import type { CanvasOperation } from "../canvas/project-ops.js";
import { requireNewSharedAssetSource, listApprovedSharedAssets, registerSharedAssetVersion, resolveSharedIdentity, sharedAssetHistory, sharedAssetNodeMatchesSource, sharedAssetNodeMatchesVerifiedSource, validateSharedAssetSourceIdentity, type ApprovedSharedAsset, type SharedAssetIdentity, type SharedIdentityResolution, type SharedIdentitySource } from "./shared-assets.js";
import { ensureProductionCanvas, productionCanvasContext } from "./production-canvas.js";
import { explicitShotCueCount } from "./script-demand-import.js";
import { scriptNodeOperations } from "./script-nodes.js";
import { compileProductionLayout, existingProductionSceneH3NodeId, productionAssetPosition, productionSceneIdsForShots } from "./production-layout.js";
import { productionLayoutStableId } from "./production-layout-geometry.js";
import { deriveSegmentReferenceBindings } from "./segment-reference-bindings.js";
import { mergeAutoReferenceBindings, referenceBindingsChanged } from "./auto-reference-bindings.js";
import { diffSharedAssetMetadata, sharedNodeMetadataPatch } from "./shared-asset-metadata.js";
import { characterPortraitAuthority } from "./character-portrait-authority.js";
import { compiledImageInput, assertImageReferenceCoverage, imageInputOperations, verifyImageInput } from "./image-inputs.js";
import { remapEditedClipPictureTags, buildPublishedProductionClip, claimableProductionClipNodes, applySegmentReferenceOverrides, clipInputHash, clipInputOperations, REGROUPED_CLIP_ARCHIVE_LABEL, type ReferenceSync } from "./clip-inputs.js";
import { pruneUnboundClipVideoModels } from "./studio-clip-video-models.js";
import { structureEditTargetIds } from "./production-structure-targets.js";
import { aiConfigMaxAudiosResolver } from "../canvas/model-audio-capability.js";
import { mediaReadable, planJianyingDraftPreview, JIANYING_ARCHIVE_MAX_BYTES, type JianyingPreflightSegmentInput, type DramaJianyingDraftPreview } from "./jianying-preflight.js";
import { JianyingRevisionConflictError, JianyingExportBlockedError, makeJianyingExportPlan, type JianyingExportPlan, type SubtitleCalibration } from "./jianying-export.js";
import { importJianyingDraftLocal, type JianyingLocalImportResult } from "./jianying-local-import.js";
import { prepareJianyingDelivery, recordJianyingDelivery, getJianyingDelivery, listJianyingDeliveries, type JianyingDeliveryMode, type JianyingDeliveryManifest, type JianyingDeliveryComparison } from "./jianying-delivery.js";
import { auditDirectorPrompts } from "./director-prompt-audit.js";
import { finalTechnicalProof, finalClipManifest, sequenceConcatMatches } from "./final-compose-guards.js";
import { resolveSelectedFinalSelection } from "./final-composer.js";
import { jianyingVideoSuffix } from "./jianying-preflight.js";
import { productionSceneCreationOperations } from "./production-scene-nodes.js";
import { listArchivedDirectorScenes } from "./production-scene-archive.js";
import { continuityTargetBlockers, ProductionContinuityReports } from "./continuity-reports.js";
import { auditContinuityFactBindings } from "./continuity-binding.js";
import { compileH3Submission } from "../canvas/h3-clip-compilation.js";
import { archivedMediaDigest, selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { currentCutpointBasis } from "./episode-quality-continuity.js";
import { selectedClipProvenance } from "./selected-clip-provenance.js";
import { isArchivedStoryboardKeyframeBinding } from "./storyboard-media.js";
import { productionClipModes, productionModeFromH3TaskMode, projectClipMode, synchronizeDirectorModesFromH3 } from "./h3-mode-sync.js";
import { dedupReceipt, resolveReceiptDedup, assertPublicReceipt } from "./receipt-dedup.js";
import { decodeReceipt, encodeReceipt, type StoredReceipt } from "./receipt-storage.js";
import type { NativeProductionTarget } from "./native-generation.js";
import { isolatedMetadataEdit, withEpisodeMetadata } from "./production-edit/metadata.js";
import { applyDraftOperation, defersProjection } from "./production-edit/dispatch.js";
import { changedSubjectPictureClaims } from "./production-edit/picture-claims.js";
import { identityPictureBatchScopeDiagnostic, identityPictureSuggestion, syncIdentitySuggestionsToCanvas } from "./production-edit/identity-picture-suggestions.js";
import { invalidateStructure, record, type EditContext } from "./production-edit/contract.js";

export { legacySharedBindingIds, localBindingsShadowedByShared } from "./production-edit/subjects.js";

type Row = { revision: number; draft_json: string; published_json: string | null; published_version: number; updated_at: string; archived_at: string | null };
export type ProductionImpact = { changedSceneIds: string[]; affectedShotIds: string[]; imageShotIds: string[]; clipGroupIds: string[]; missingAssetNodeIds: string[]; assetIds?: string[] };
type AddressedClipEdit = Extract<ProductionOperation, { type: "set_segment_reference_policy" | "replace_director_clip_storyboard" }>;

function isAddressedClipEdit(op: ProductionOperation): op is AddressedClipEdit {
    return (op.type === "set_segment_reference_policy" || op.type === "replace_director_clip_storyboard") && Boolean(op.canvasEdit);
}

function rejectClipEditScope(message: string): never {
    throw new ProductionValidationError([{ code: "CLIP_CANVAS_EDIT_SCOPE", path: "request.ops", severity: "error", message }]);
}

function authoredClipBody(project: Record<string, unknown>, clip: Record<string, unknown>, text: string) {
    // Compare editable text, ignoring only a verifiably generated leading legend.
    if (!text.startsWith("参考图对应：")) return text.trim();
    const newline = text.indexOf("\n");
    const body = newline < 0 ? "" : text.slice(newline + 1);
    const refs = compileReferenceSubmission(project, { ...clip, prompt: "" }).references;
    return (ensurePictureTagsForBindings(body, refs) === text ? body : text).trim();
}

/** A change elsewhere in the prompt cannot authorize a changed ordinal in retained prose.
 * A genuinely revised citation, or an explicit stable picture tag, is validated on the final Clip. */
function retainedPictureOrdinals(previous: string, next: string) {
    const clauses = (text: string) => noDialogue(text).split(/[\r\n。！？!?；;]+|\.(?=\s|$)/u)
        .map(clause => clause.replace(/<Picture\s+(\d+)\s*>/giu, (_tag, ordinal) => `<Picture ${Number(ordinal)}>`)
            .replace(/\s+/gu, " ").trim());
    const remaining = new Set(clauses(next));
    return new Set(clauses(previous).filter(clause => remaining.has(clause))
        .flatMap(clause => [...clause.matchAll(/<Picture (\d+)>/gu)].map(match => Number(match[1]))));
}

function isLocalClipSourcePatch(op: ProductionOperation, shotIds: ReadonlySet<string>) {
    return op.type === "patch_director_source" && op.entity === "shot" && op.id && shotIds.has(op.id)
        && !["scene_id", "source_scene_id", "timeline_id", "story_order", "start_frame", "end_frame"]
            .some(field => Object.hasOwn(op.patch, field));
}

type JianyingHandoffInput = {
    draftRoot?:string; captions?:boolean; revision?:string;
    allowIncomplete?:boolean; allowStale?:boolean; width?:number; height?:number;
    calibration?:SubtitleCalibration|null;
    baselineId?:string; baseline?:unknown; mode?:JianyingDeliveryMode; deliveryRevision?:string;
    includeStoryboard?:boolean; includeReviewReport?:boolean; includeFinalPreview?:boolean;
};
type JianyingPackageMedia = { path:string; filePath:string; bytes:number; sha256:string };
type JianyingHandoff = JianyingDeliveryComparison & {extraFiles:Record<string,string>;extraMedia:JianyingPackageMedia[];packagePlan:{files:Array<{path:string;bytes:number;sha256:string}>;media:Array<Omit<JianyingPackageMedia,"filePath">>;options:boolean[]}};
export type ProductionRecord = { episodeId: string; revision: number; draft: EpisodeProductionData; published: EpisodeProductionData | null; publishedVersion: number; updatedAt: string; archivedAt: string | null; sceneBatchReceipt?: SceneBatchReceipt; referenceSync?: ReferenceSync[]; storageFormat?: "v2-single-source" | "v2-projection-migration-required"; publishedFormatStatus?: "legacy-maintenance-required" };
export type DirectorStorageMigrationOptions = { expectedCanvasRevision?: number | null };
export type DirectorStorageRecoveryDocument = RecoveryPlan;
export type DirectorStorageRollbackResult =
    | { ok: true; mode: "already_rolled_back"; operationId: string }
    | { ok: true; mode: "direct_restore"; operationId: string; revision: number; canvasRevision: number | null }
    | {
        ok: true; mode: "recovery_copy"; operationId: string; reason: "subsequent_edits" | "baseline_unverified" | "dependent_state_changed";
        productionChanged: boolean; canvasChanged: boolean;
        recovery: { draft: DirectorStorageRecoveryDocument; published: DirectorStorageRecoveryDocument; canvas: DirectorStorageRecoveryDocument };
    };
export type ProductionTargetOccupancy = { targetId: string; status: string; runId?: string; taskIds: string[]; tasks: Array<{ taskId: string; status: string }>; nextAction: NonNullable<ProductionDiagnostic["nextAction"]> };
const readinessStampBootId = crypto.randomUUID();
export type ProductionRun = { episodeId: string; version: number; runId?: string; targets?: string[]; engine?: Record<string, unknown> | null; settings?: Record<string, unknown>; executionSnapshot?: CanvasExecutionSnapshot | null; status: string; plan: ProductionImpact; submitted: Array<{ kind: "image" | "h3"; id: string; taskId: string; projectId?: string; nodeId?: string; segmentId?: string; status?: "running" | "succeeded" | "failed" }>; error: string | null; updatedAt: string };
export type ProductionBatch = {
    runId: string; episodeId: string; version: number; sourceRevision: number; idempotencyKey: string; status: string;
    targets: string[]; plan: ProductionImpact; engine: Record<string, unknown> | null; settings: Record<string, unknown>;
    executionSnapshot?: CanvasExecutionSnapshot | null; submitted: ProductionRun["submitted"]; error: string | null; pauseRequested: boolean; createdAt: string; updatedAt: string;
};
export type ReadinessDiagnostic = { gate: string; passed: boolean; detail: string };
export type DirectorReadinessTarget = { id: string; targetId: string; kind: "asset" | "keyframe" | "segment"; title: string; status: "ready" | "blocked" | "needs_review" | "complete"; blockers: string[]; warnings?: string[]; artifactId?: string; executionTargets?: string[]; notice?: string; diagnostics?: ReadinessDiagnostic[]; identityPictureSuggestions?: IdentityPictureSuggestion[] };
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
function validateSharedAssetPlanSources(db: BackendDatabase, canvasId: string, director: DirectorProduction, allowLocalPromotionCandidates = false, previous?: DirectorProduction) {
    for (const plan of clipRows(director.source.asset_plan)) {
        const source = plan.sharedSource;
        if (source && typeof source === "object") {
            const unchanged=allowLocalPromotionCandidates && clipRows(previous?.source.asset_plan).some(p =>
                String(p.asset_id||p.id)===String(plan.asset_id||plan.id) && p.kind===plan.kind &&
                p.sharedSource && ["dramaId","assetId","sourceProjectId","sourceNodeId"].every(k=>p.sharedSource[k]===source[k]));
            if (allowLocalPromotionCandidates && !unchanged) requireNewSharedAssetSource(db,canvasId,source as SharedAssetIdentity,String(plan.kind||""));
            else validateSharedAssetSourceIdentity(db, canvasId, source as SharedAssetIdentity);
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
const batchRequestHash = (input: DirectorRunStart) => fingerprint({ idempotencyKey: input.idempotencyKey, workId: input.workId, expectedRevision: input.expectedRevision, version: input.version, targets: input.targets, scope: input.scope, inputBasis: input.inputBasis, expectedCanvasRevision: input.expectedCanvasRevision, expectedPlanHash: input.expectedPlanHash, ...(input.executionOnly===true?{executionOnly:true}:{}) });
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

function directorStageReadiness(data: EpisodeProductionData | null): DirectorStageReadiness {
    const director = data?.director;
    if (!director) {
        // A native episode can already have story beats or editable storyboard rows.
        // These are authored content, not proof of a registered generation target.
        const blocks = (data?.scenes ?? []).flatMap(scene => scene.blocks);
        const structuredShots = data?.shots.length ?? 0, segments = data?.clipGroups.length ?? 0;
        return {
            draftInitialized: Boolean(data?.storyBeats || data?.scenes.length || structuredShots || segments),
            scriptBlocks: blocks.length, explicitShotCues: blocks.reduce((count, block) => count + explicitShotCueCount(block.text), 0),
            structuredShots, assetCards: 0, segments, compileGate: "not_started", compileBlockers: [], authoringGaps: [],
            nextAction: "可继续编写剧本；需要生成时，先登记要制作的资产或视频段。",
        };
    }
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
        ? ["当前没有可制作的资产卡或视频段落；先完成资产提示词卡或 Clip。"]
        : [];
    const authoringGaps = explicitShotCues > structuredShots
        ? [`剧本中有 ${explicitShotCues} 个镜头标记，正式 Shot 只有 ${structuredShots} 个；标记尚未结构化为可生产镜头。`]
        : structuredShots === 0 && scriptBlocks > 0 ? ["正式剧本尚未拆分并登记为生产 Shot。"] : [];
    const compileGate = compileBlockers.length ? "blocked" as const : "preflight_required" as const;
    const nextAction = authoringGaps.length
        ? `${authoringGaps[0]} 下一步补齐镜头时长、主体和镜头信息；不要从标记推断这些字段。`
        : compileBlockers.length
            ? `${compileBlockers[0]} 已登记 ${structuredShots} 个正式 Shot；补资产卡或视频段落后查看目标就绪状态。`
            : "已登记制作目标；按目标就绪状态检查所需输入。";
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
    constructor(readonly current: ProductionRecord, message = "制作稿版本已变化，请核对当前版本后重试") { super(message); }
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
    /** Edit preflight: check only newly chosen subject bindings; a floating selection may still be a draft. */
    editBindingIds?: ReadonlySet<string>;
    /** Applying a readiness suggestion requires usable archived image media now. */
    strictEditBindingIds?: ReadonlySet<string>;
    h3Modes?: { canvas: ReturnType<BackendDatabase["getCanvasProject"]>; index: ReturnType<typeof productionClipModes> };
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
    constructor(private readonly db: BackendDatabase, private readonly events?: BackendEventBus, private readonly legacyDataDir = DATA_DIR, private readonly projectScope = false, private readonly checkEngine: (engine: DirectorEngine) => unknown = assertDirectorEngine) {}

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

    private writeTargetIdentity(ownerId: string, ops?: ProductionOperation[]) {
        if (this.ownerKind === "canvas") return { kind: "canvas" as const, id: ownerId };
        const row = this.db.db.prepare(`SELECT e.id AS episodeId, e.drama_id AS dramaId, e.episode_number AS episodeNumber,
            e.title AS episodeTitle, f.name AS dramaName FROM drama_episodes e LEFT JOIN canvas_folders f ON f.id=e.drama_id WHERE e.id=?`)
            .get(ownerId) as { episodeId: string; dramaId: string; episodeNumber: number; episodeTitle: string; dramaName: string | null } | undefined;
        if (!row) throw new Error("找不到目标分集");
        const mismatch = ops && shotEpisodeMismatch(ops, row.episodeNumber);
        if (mismatch) throw new ProductionValidationError([mismatch]);
        return { kind: "episode" as const, id: ownerId, ...row };
    }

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
        const editBindingIds = shared?.editBindingIds;
        if (!productionCanvasId && !editBindingIds) throw new Error("SUBJECT_IMAGE_PRODUCTION_CANVAS_MISSING: 制作对象尚未绑定画布");
        const assetPlans = clipRows(director.source.asset_plan), subjects = clipRows(director.source.subject_registry);
        const shotsById = new Map(clipRows(director.source.shots).map(shot => [String(shot.id), shot]));
        const canvas = productionCanvasId ? this.cachedCanvasProject(productionCanvasId, shared?.canvasProjects) : null;
        const index = shared?.h3Modes && shared.h3Modes.canvas === canvas ? shared.h3Modes.index
            : productionClipModes(canvas?.nodes, { kind: this.ownerKind, id });
        if (shared) shared.h3Modes = { canvas, index };
        let sourceModeChanged = false;
        for (const segment of clipRows(director.source.segments)) {
            const segmentId = String(segment.id || "");
            if (!segmentId || targetIds && !targetIds.includes(segmentId)) continue;
            if (index.ambiguous.has(segmentId)) {
                if (forCompilation) throw new ProductionValidationError([{ code: "CLIP_BINDING_AMBIGUOUS", targetId: segmentId,
                    path: "source.segments", message: `制作段 ${segmentId} 的 H3 Clip 绑定不唯一，请先核对画布`, severity: "error" }]);
                continue;
            }
            const h3Mode = index.modes.get(segmentId);
            if (h3Mode) {
                if (projectClipMode(segment, h3Mode, forCompilation)) sourceModeChanged = true;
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
            if (editBindingIds ? !editBindingIds.has(bindingId) : !usedBindings.has(bindingId)) continue;
            const bindingPath = sourcePath || `subject_registry.${subjectId}.pictureBindings.${bindingId}`;
            const plan = assetPlans.find(asset => String(asset.asset_id || asset.id) === assetId);
            const ref = binding.sourceNode && typeof binding.sourceNode === "object" ? binding.sourceNode as Record<string, any> : {};
            const projectId = String(ref.projectId || ""), authoredNodeId = String(ref.nodeId || "");
            let nodeId=authoredNodeId;
            const pendingEditPicture = Boolean(editBindingIds && !shared?.strictEditBindingIds?.has(bindingId) && (!productionCanvasId || projectId === productionCanvasId)
                && binding.selection?.mode !== "selected_result" && !director.assets[assetId]?.storageKey);
            if (!productionCanvasId) {
                unresolvedBinding({ code: "SUBJECT_IMAGE_PRODUCTION_CANVAS_MISSING", path: `${bindingPath}.sourceNode`, targetId: bindingId,
                    message: `资产 ${assetId} 尚未绑定制作画布，生成前请绑定可读取的图片来源`, severity: "error" }, bindingId, pendingEditPicture);
                continue;
            }
            const project = projectId ? projectCache.get(projectId) || this.db.getCanvasProject(projectId) : null;
            if (projectId && !projectCache.has(projectId)) projectCache.set(projectId, project);
            const planSharedSource = plan?.sharedSource && typeof plan.sharedSource === "object" ? plan.sharedSource as SharedAssetIdentity : undefined;
            let sharedSource = planSharedSource;
            const isSharedAsset = Boolean(sharedSource || String(plan?.canvas_scope || "episode") === "shared");
            // Resolve a historical node address only with the formal asset's
            // full identity. Pinned choices remain on their original archived
            // node/result; only live node_selection follows the canonical bytes.
            const archivedAlias = nodeId && projectId ? sharedNodeAlias(this.db,projectId,nodeId) : [];
            let verifiedAddress=false;
            if (sharedSource && isSharedKind(String(plan?.kind||"")) && (archivedAlias.length || sharedNodeAlias(this.db,sharedSource.sourceProjectId,sharedSource.sourceNodeId).length)) {
                const kind=String(plan!.kind) as "character"|"scene"|"prop";
                const exact=resolveExactSharedIdentity(this.db,{consumerOwner:{kind:"canvas",id:productionCanvasId},kind,...sharedSource});
                if (exact.status==="resolved") {
                    if(projectId===sharedSource.sourceProjectId) {
                        const bound=resolveExactSharedIdentity(this.db,{consumerOwner:{kind:"canvas",id:productionCanvasId},kind,
                            dramaId:sharedSource.dramaId,assetId:sharedSource.assetId,sourceProjectId:projectId,sourceNodeId:nodeId});
                        verifiedAddress=bound.status==="resolved"&&bound.canonical.assetId===exact.canonical.assetId;
                        if(verifiedAddress && binding.selection?.mode!=="selected_result") nodeId=exact.canonical.sourceNodeId;
                    }
                    if(binding.selection?.mode!=="selected_result") sharedSource=exact.canonical;
                }
            }
            const node = (project?.nodes as Array<Record<string, any>> | undefined)?.find(item => item.id === nodeId);
            const old = director.assets[assetId], metadata = node?.metadata || {};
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
            const directStoredMedia = !(editBindingIds && binding.selection?.mode === "selected_result") && !isSharedAsset && Boolean(old?.storageKey)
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
                unresolvedBinding({
                    code: "SUBJECT_IMAGE_SOURCE_MISSING", path: `${bindingPath}.sourceNode`, targetId: bindingId,
                    ...(shotId ? { shotId } : {}),
                    message: `资产 ${assetId} 的图片来源节点 ${nodeId} 不存在${location ? `（${location}）` : ""}；请重新绑定图片来源`,
                    severity: "error",
                }, bindingId, pendingEditPicture);
                continue;
            }
            if (isSharedAsset) {
                if (!sharedSource) sharedBindingError("source_resolution", "shared_source_missing", "共享素材计划缺少正式来源身份");
                const expectedSharedSource = sharedSource!;
                try {
                    validateSharedAssetSourceIdentity(this.db, productionCanvasId, expectedSharedSource as any);
                } catch (error) {
                    sharedBindingError("projection_validation", "production_projection_invalid", error instanceof Error ? error.message : String(error));
                }
                if (archivedAlias.length && !verifiedAddress) {
                    sharedBindingError("source_resolution", "canonical_source_mismatch", "历史图片节点与正式共享来源身份不一致");
                }
                // A verified historical address on the shared canvas is itself
                // an allowed source, even when the draft owner is that canvas.
                if (verifiedAddress) {
                    // Current bytes now resolve through the canonical node, or
                    // stay on the explicitly pinned historical result.
                } else if (projectId === productionCanvasId) {
                    if (!sharedAssetNodeMatchesVerifiedSource(this.db, productionCanvasId, String(plan?.kind || ""), node, expectedSharedSource)) {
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
                if (resolved.error || !resolved.image) {
                    unresolvedBinding({ code: "SUBJECT_IMAGE_RESULT_MISSING", path: `${bindingPath}.selection`, targetId: bindingId,
                        message: `资产 ${assetId} 的节点 ${nodeId}：${resolved.error || "没有有效结果"}；请生成或重选已归档图片`, severity: "error" }, bindingId, pendingEditPicture);
                    continue;
                }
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
                    unresolvedBinding({ code: "SUBJECT_IMAGE_RESULT_MISSING", path: `${bindingPath}.selection`, targetId: bindingId, message: `资产 ${assetId} 的来源节点 ${nodeId} 没有可读取的归档图片；请生成或重选已归档图片`, severity: "error" }, bindingId, editBindingIds ? pendingEditPicture : !old?.storageKey);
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
                // 流水线把 image 任务结果选为角色主图时，原任务仍属于同画布的结果节点。
                // 同时核对正式选择、实体主图、原结果节点和归档字节，不能只凭 storageKey 跨节点认领。
                const selected = old?.selectedResult as Record<string, unknown> | undefined;
                const projectedResult = task && task.nodeId !== nodeId && node.type === "character"
                    && metadata.productionAssetId === assetId && metadata.storageKey === storageKey
                    && metadata.generationTaskId === generationTaskId && old?.sha256 === digest
                    && selected?.projectId === projectId && selected.nodeId === nodeId
                    && selected.taskId === generationTaskId && selected.storageKey === storageKey
                    && (project.nodes as Array<Record<string, any>>).some(result =>
                        result.type === "image" && result.id === task.nodeId
                        && result.metadata?.generationTaskId === generationTaskId && result.metadata.storageKey === storageKey);
                // 共享定妆图的原始任务在首个出图分集。沿来源画布、角色 ID、原始任务和图片字节核对，
                // 不把消费分集当成出图分集，也不接受仅凭同名角色或同一 storageKey 的跨集引用。
                const sharedResult = (() => {
                    // 共享画布智能出图的任务归属 config 节点，角色卡是已归档结果的使用者。
                    if (sharedSource && task?.projectId && task.projectId === sharedSource.sourceProjectId
                        && node.type === "character" && binding.selection?.mode === "node_selection"
                        && metadata.storageKey === storageKey) {
                        const context = productionCanvasContext(this.db, productionCanvasId);
                        if (context.sharedAssetCanvasId !== task.projectId || context.dramaId !== sharedSource.dramaId) return false;
                        const nodes = clipRows(this.db.getCanvasProject(task.projectId)?.nodes);
                        const actor = nodes.find(item => item.type === "character" && item.id === sharedSource.sourceNodeId);
                        return actor?.metadata?.storageKey === storageKey
                            && clipRows(actor.metadata.characterImages).some(image => image.storageKey === storageKey
                                && image.generationTaskId === generationTaskId && (!image.sha256 || image.sha256 === digest))
                            && nodes.some(item => item.type === "config" && item.id === task.nodeId
                                && item.metadata?.generationTaskId === generationTaskId && item.metadata.storageKey === storageKey);
                    }
                    if (!task?.projectId || task.projectId === projectId || node.type !== "character"
                        || (!sharedSource && metadata.productionAssetId !== assetId) || metadata.storageKey !== storageKey
                        || slot.sha256 !== digest || binding.selection?.mode !== "node_selection") return false;
                    const context = productionCanvasContext(this.db, productionCanvasId);
                    if (!context.sharedAssetCanvasId || !context.dramaId
                        || this.db.getDramaEpisodeByCanvasId(task.projectId)?.dramaId !== context.dramaId) return false;
                    const library = this.db.getCanvasProject(context.sharedAssetCanvasId);
                    // 当前分集已经在上方按完整来源身份校验。历史出图分集可持有旧目录 ID，
                    // 但必须绑定到同一共享画布的同一节点，不能把目录 ID 当成制作资产 ID。
                    const canonical = (library?.nodes as Record<string, any>[] | undefined)?.find(item =>
                        item.type === "character" && (sharedSource
                            ? item.id === sharedSource.sourceNodeId && context.sharedAssetCanvasId === sharedSource.sourceProjectId
                            : item.metadata?.sharedLibraryAssetId === assetId));
                    if (!canonical || !clipRows(canonical.metadata.characterImages).some(image =>
                        image.storageKey === storageKey && image.generationTaskId === generationTaskId && image.sha256 === digest)) return false;
                    const identity = { dramaId: context.dramaId, sourceProjectId: context.sharedAssetCanvasId,
                        sourceNodeId: String(canonical.id), assetId };
                    const origin = this.db.getCanvasProject(task.projectId);
                    const nodes = (origin?.nodes || []) as Record<string, any>[];
                    return nodes.some(item => item.type === "character" && (sharedSource
                        ? sharedAssetNodeMatchesVerifiedSource(this.db, productionCanvasId, "character", item, sharedSource)
                        : sharedAssetNodeMatchesSource(item, identity)))
                        && nodes.some(item => item.type === "image" && item.id === task.nodeId
                            && item.metadata?.generationTaskId === generationTaskId && item.metadata.storageKey === storageKey);
                })();
                if (!task || task.status !== "succeeded" || (!sharedResult && (task.projectId !== projectId || (task.nodeId !== nodeId && !projectedResult))) || !outputs.some(output => output.storageKey === storageKey)) throw new ProductionValidationError([{ code: "SUBJECT_IMAGE_PROVENANCE_INVALID", path: `${bindingPath}.selection`, targetId: bindingId, message: "节点图片缺少对应的成功任务和归档结果记录", severity: "error" }]);
            }
            // Keep the compiler manifest node on the production canvas; the picture binding remains
            // the source of truth for the shared node and the exact image selected in the UI.
            const boundNodeId = projectId === productionCanvasId ? authoredNodeId : (old?.nodeId || authoredNodeId);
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
        let runtimeId: string | undefined;
        let activeValidator: ReturnType<typeof bundledSourceValidatorIdentity> | undefined;
        if (isSubjectPromptAssembly(director.source)) {
            try { activeValidator = bundledSourceValidatorIdentity(); runtimeId = nativeContinuityRuntimeId(activeValidator); }
            catch { runtimeId = "canvas-bundled-source-validator:unavailable"; }
        }
        let projected = reports.get({ kind: this.ownerKind, id }, query.snapshot,
            { sourceHash: director.sourceHash, runtimeId, snapshotVersion: current.publishedVersion }, query.view, query.targetId, query.objectId, query.pageSize, query.cursor);
        if (query.snapshot === "published" && !projected.report && director.source.ledger && (director.source.ledger as any).contract_version === 2) {
            const draftReport = reports.get({ kind: this.ownerKind, id }, "draft", { sourceHash: director.sourceHash, runtimeId }, query.view, query.targetId, query.objectId, query.pageSize, query.cursor);
            if (draftReport.report && draftReport.status !== "stale") projected = { ...draftReport, report: { ...draftReport.report, snapshot: "published", snapshotVersion: current.publishedVersion } };
        }
        const items = projected.items as any[];
        const allSegments = ((director.source.segments || []) as any[]).map(item => String(item.id || ""));
        const checkedTargets = projected.report?.selectedTargets as string[] | undefined;
        const effectiveStatus = projected.status === "passed" && checkedTargets?.length && allSegments.some(target => !checkedTargets.includes(target)) ? "partial" : projected.status;
        return { owner: { kind: this.ownerKind, id }, snapshot: query.snapshot, revision: current.revision, publishedVersion: current.publishedVersion,
            sourceHash: director.sourceHash, runtime: isSubjectPromptAssembly(director.source) ? { runtimeId, sourceValidator: activeValidator } : projected.report?.engine || { ...director.engine, runtimeId: projected.report?.runtimeId || director.engine?.runtimeId }, status: effectiveStatus,
            coverageStatus: projected.report?.coverageStatus || "unchecked", semanticDiscovery: "not_performed", checkedAt: projected.report?.checkedAt || null,
            diagnostics: { total: projected.report?.diagnostics?.length || 0, blocked: (projected.report?.diagnostics || []).filter((item: any) => item.severity !== "warning").length,
                unresolved: (projected.report?.diagnostics || []).filter((item: any) => /UNKNOWN|UNRESOLVED|MISSING/.test(String(item.code))).length },
            items, total: projected.total, nextCursor: projected.nextCursor, ...(projected.report ? { report: projected.report } : {}) };
    }

    continuityForDirector(id: string, director: NonNullable<EpisodeProductionData["director"]>, snapshot: "draft" | "published" = "draft") {
        const current = this.get(id);
        const formal = snapshot === "published" ? current.published?.director : current.draft.director;
        if (!formal || formal.sourceHash !== director.sourceHash) {
            let runtime: unknown = director.engine || null;
            if (isSubjectPromptAssembly(director.source)) {
                try { const sourceValidator = bundledSourceValidatorIdentity(); runtime = { runtimeId: nativeContinuityRuntimeId(sourceValidator), sourceValidator }; }
                catch { runtime = { runtimeId: "canvas-bundled-source-validator:unavailable" }; }
            }
            return { status: "stale", sourceHash: director.sourceHash, runtime, report: null };
        }
        return this.getContinuity(id, { snapshot, view: "summary" });
    }

    /** 编译前没有有效回执时自动跑一次正式检查；回执精确绑定本次编译 director 的 sourceHash/engine，
     *  与 production_check_continuity 共用同一份报告存储，返回可直接交给 continuityTargetBlockers 的结果。 */
    async autoRecordContinuityForDirector(id: string, director: NonNullable<EpisodeProductionData["director"]>, snapshot: "draft" | "published" = "draft"): Promise<Record<string, any>> {
        const current = this.get(id);
        const owner = { kind: this.ownerKind, id };
        const engineReport = await auditProductionContinuity(director, undefined, false);
        const bindingIssues = auditContinuityFactBindings(director.source);
        const operationId = `compile-auto:${crypto.randomUUID()}`;
        const segments = [...new Set(((director.source.segments || []) as any[]).map(item => String(item.id || "")))];
        const report = { ...engineReport, verdict: bindingIssues.length ? "blocked" : engineReport.status, status: bindingIssues.length ? "blocked" : engineReport.status,
            diagnostics: [...(engineReport.diagnostics || []), ...bindingIssues], owner, snapshot, snapshotVersion: current.publishedVersion, sourceHash: director.sourceHash,
            runtimeId: engineReport.validatorRuntimeId, ...(engineReport.validatorEngine ? { engine: engineReport.validatorEngine } : {}), revision: current.revision, checkedAt: new Date().toISOString(), operationId,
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
        const engineReport = await auditProductionContinuity(director, input.targetIds, false);
        const bindingIssues = auditContinuityFactBindings(director.source);
        const report = { ...engineReport, verdict: bindingIssues.length ? "blocked" : engineReport.status, status: bindingIssues.length ? "blocked" : engineReport.status,
            diagnostics: [...(engineReport.diagnostics || []), ...bindingIssues], owner, snapshot: input.snapshot, snapshotVersion: current.publishedVersion, sourceHash: director.sourceHash,
            runtimeId: engineReport.validatorRuntimeId, ...(engineReport.validatorEngine ? { engine: engineReport.validatorEngine } : {}), revision: current.revision, checkedAt: new Date().toISOString(), operationId: input.operationId,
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
    clipRefreshPreparationReceipt(id: string, operationId: string): ProductionRecord | undefined {
        const linked = this.linked(id);
        if (linked) return linked.service.clipRefreshPreparationReceipt(linked.id, operationId);
        const row = this.db.db.prepare("SELECT receipt_json FROM production_preparations WHERE operation_id=? AND owner_key=?")
            .get(operationId, `${this.ownerKind}:${id}`);
        return row?.receipt_json ? decodeReceipt(row.receipt_json) : undefined;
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

    operationReceipt(id: string, operationId: string, intentHash?: string): ProductionRecord | undefined {
        const linked = this.linked(id); if (linked) return linked.service.operationReceipt(linked.id, operationId, intentHash);
        const row = this.prepare("SELECT receipt_json FROM episode_production_operations WHERE episode_id=? AND operation_id=?").get(id, operationId) as { receipt_json: StoredReceipt } | undefined;
        if (!row) {
            if (this.db.db.prepare("SELECT 1 FROM production_operation_keys WHERE owner_kind=? AND owner_id=? AND operation_id=?").get(this.ownerKind, id, operationId)) {
                throw Object.assign(new Error("操作已提交但原回执已清理，请核对现有制作稿，不要重放"), { code: "OPERATION_RECEIPT_UNAVAILABLE", committed: true });
            }
            return undefined;
        }
        const { orchestrationIntentHash, ...stored } = decodeReceipt<ProductionRecord & { orchestrationIntentHash?: string }>(row.receipt_json);
        if (intentHash && orchestrationIntentHash !== intentHash) {
            throw Object.assign(new Error("operationId 已用于不同制作工具请求，不能返回其回执"), { code: "IDEMPOTENCY_CONFLICT" });
        }
        const record = resolveReceiptDedup(stored);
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


    /**
     * 共享资产与参考的一致性巡检。保存期校验只能挡住新写入，已经落库的脏数据要靠这里一键体检。
     * 三条不变量：
     *  1. 共享资产在本集画布只有引用节点一个载体（`SHARED_ASSET_COPIED_LOCALLY`）；
     *  2. 同一 Subject 不允许两条绑定解析到同一张图且用途重叠（`SUBJECT_PICTURE_DUPLICATED`）；
     *  3. 同一段 Clip 里同一张图不占两个 Picture 槽位（`DUPLICATE_REFERENCE_MEDIA`）。
     * 只读：不改任何数据，仅报告。
     */
    bindingIntegrityIssues(draft: DirectorProduction | undefined, nodes: Array<Record<string, any>>, project: Record<string, unknown> = { nodes }, onlySegmentId?: string) {
        const issues: Array<{ code: string; severity: "error" | "warning"; message: string; subjectId?: string; bindingIds?: string[]; segmentId?: string; targetId?: string; nodeId?: string; assetId?: string; subjectMap?: ReferenceCompilation["subjectMap"]; path?: string }> = [];
        const imageKeysOf = (node: Record<string, any>) => new Set(resolveCanvasImageReferenceNode(node).map(item => String(item.storageKey || "")).filter(Boolean));
        // 1) 共享资产被复制成本地节点：带 sharedAssetReference 的节点才是合法载体。
        const carriers = (onlySegmentId ? [] : nodes).filter(node => Object.keys(record(record(node.metadata).sharedAssetReference)).length)
            .map(node => ({ nodeId: String(node.id || ""), assetId: String(record(record(node.metadata).sharedAssetReference).assetId || ""), keys: imageKeysOf(node) }))
            .filter(carrier => carrier.keys.size);
        for (const node of carriers.length ? nodes : []) {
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
        const subjects = (!onlySegmentId && Array.isArray(draft?.source.subject_registry) ? draft.source.subject_registry : []).map(record);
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
                const assetKey = String(draft?.assets?.[assetId]?.storageKey || "");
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
        // 3) Inspect saved, active Clips. Prompt authoring evidence is resolved from
        // the full project, including source nodes and the reference catalog.
        let matched = false;
        for (const node of nodes) {
            if (record(node.metadata).productionArchiveLabel) continue;
            const segments = Array.isArray(record(node.metadata).segments) ? record(node.metadata).segments as Array<Record<string, any>> : [];
            for (const segment of segments) {
                const segmentId = String(segment.id || "");
                const targetId = String(record(segment.productionClipProjection).targetId || "");
                if (onlySegmentId && segmentId !== onlySegmentId && targetId !== onlySegmentId) continue;
                matched = true;
                if (typeof segment.prompt === "string" && segment.prompt.trim() && String(segment.taskMode || segment.mode || "").toLowerCase() !== "t2v") {
                    const compiled = compileReferenceSubmission(project, segment, { strictAuthoredReferences: true });
                    for (const issue of authoredReferenceIssues(compiled)) {
                        issues.push({ ...issue, nodeId: String(node.id || ""), segmentId, ...(targetId ? { targetId } : {}), subjectMap: compiled.subjectMap });
                    }
                }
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
        if (onlySegmentId && !matched) throw Object.assign(new Error(`未找到指定的活动 Clip：${onlySegmentId}`), { code: "H3_CLIP_NOT_FOUND" });
        return issues;
    }

    diagnoseBindings(id: string, onlySegmentId?: string) {
        const current = this.get(id), draft = current.draft.director, published = current.published?.director;
        const canvasId = this.episodeInfo(id).canvasId;
        const project = canvasId ? this.db.getCanvasProject(canvasId) : undefined;
        const nodes = (Array.isArray(project?.nodes) ? project.nodes : []) as Array<Record<string, any>>;
        const plans = Array.isArray(draft?.source.asset_plan) ? draft.source.asset_plan as Array<Record<string, any>> : [];
        const assetIds = onlySegmentId ? [] : [...new Set([...plans.map(p => String(p.id || p.asset_id)), ...Object.keys(draft?.assets || {}), ...Object.keys(published?.assets || {})])];
        const integrity = this.bindingIntegrityIssues(draft, nodes, project || { nodes }, onlySegmentId);
        return { revision: current.revision, publishedVersion: current.publishedVersion, canvasId, sourceHash: draft?.sourceHash, currentWork: draft?.workflow.currentWork, ...(onlySegmentId ? { segmentId: onlySegmentId } : {}),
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

    /** Exact identity and current canonical media, including verified historical aliases.
     * Empty storageKey is authoritative; never substitute projection/cache media. */
    sharedReferenceMedia(episodeId: string, snapshotSource?: Record<string, unknown>) {
        const episode = this.db.getDramaEpisode(episodeId);
        if (!episode) throw Object.assign(new Error("分集不存在"), { code: "EPISODE_NOT_FOUND" });
        const source = snapshotSource ?? this.get(episodeId, true, false).draft.director?.source ?? {};
        const nodes = new Map<string, Map<string, Record<string, any>>>();
        return clipRows((source as any).asset_plan).filter(plan => plan.sharedSource).map(plan => {
            const assetId = String(plan.id || plan.asset_id || "");
            const proof = resolveExactSharedIdentity(this.db, { ...plan.sharedSource, consumerOwner: {kind:"episode", id:episodeId}, kind: plan.kind });
            if (proof.status !== "resolved") return { assetId, storageKey:"", status:proof.status };
            const {sourceProjectId, sourceNodeId} = proof.canonical;
            if (!nodes.has(sourceProjectId)) nodes.set(sourceProjectId, new Map(clipRows(this.db.getCanvasProject(sourceProjectId)?.nodes).map(node=>[String(node.id),node])));
            const node = nodes.get(sourceProjectId)?.get(sourceNodeId);
            if (!node) return {assetId, storageKey:"", status:"missing"};
            // Readiness is polled often; verify archived file metadata/existence here,
            // while generation/adoption still validates the content digest.
            const storageKey = imageStorageKey(node.metadata || {}, plan.kind);
            if (storageKey) {
                const media = this.db.getMediaFile(storageKey);
                try {
                    const stat = media && fs.statSync(media.filePath);
                    if (!media?.mimeType?.startsWith("image/") || !stat || !stat.isFile() || stat.size <= 0
                        || (media.bytes != null && stat.size !== media.bytes))
                        return {assetId, storageKey:"", status:"media_unverified"};
                } catch {
                    return {assetId, storageKey:"", status:"media_unverified"};
                }
            }
            return {assetId, storageKey, status:"resolved"};
        });
    }

    auditEpisodeAssetMigration(dramaId:string) { return auditEpisodeAssetMigration(this.db,dramaId); }

    diagnoseDramaAssetCoverage(dramaId: string, catalogOnly = false) {
        if (!this.db.isDramaProject(dramaId)) throw Object.assign(new Error("剧目不存在"), { code: "DRAMA_NOT_FOUND" });
        const episodes = (catalogOnly ? [] : this.db.listDramaEpisodes(dramaId)).map(episode => {
            // Inspect persisted source directly; a corrupt/legacy row cannot make the
            // whole-drama coverage report fail or masquerade as a valid empty draft.
            const raw = this.db.db.prepare("SELECT draft_json,archived_at FROM episode_productions WHERE episode_id=?").get(episode.id);
            let director: EpisodeProductionData["director"] = undefined;
            let issue: string | undefined;
            try {
                const draft = raw ? decodeStoredJson<EpisodeProductionData>(raw.draft_json) : undefined;
                if (raw && (!draft || typeof draft !== "object" || Array.isArray(draft))) throw Error("Invalid draft record");
                director = draft?.director;
                if (!director) issue = raw ? "UNAUTHORED_DRAFT" : "MISSING_DRAFT";
                if (director && (!director.source || typeof director.source !== "object" || Array.isArray(director.source))) throw Error("Invalid director source");
                if (director && !clipRows(director.source.shots).length) issue = "MISSING_SHOTS";
            }
            catch { issue = "CORRUPT_DRAFT"; director = undefined; }
            const demands = assetCoverage(director?.source || {}, director?.shotInputs || {});
            for (const demand of demands) {
                if (!demand.shared || !demand.assetId) continue;
                const plan = clipRows(director?.source?.asset_plan).find(row => String(row.id || row.asset_id || "") === demand.assetId);
                const proof = resolveExactSharedIdentity(this.db, { ...plan?.sharedSource, consumerOwner: { kind: "episode", id: episode.id }, kind: demand.kind });
                if (proof.status !== "resolved") { demand.shared = false; demand.status = proof.status === "ambiguous" ? "ambiguous" : "unresolved"; }
            }
            return { episodeId: episode.id, episodeNumber: episode.episodeNumber, archived: Boolean(raw?.archived_at), demands, ...(issue ? {issue} : {}),
                counts: { character: demands.filter(d => d.kind === "character").length, scene: demands.filter(d => d.kind === "scene").length,
                    prop: demands.filter(d => d.kind === "prop").length, registered: demands.filter(d => d.status === "registered").length,
                    shared: demands.filter(d => d.shared).length, unresolved: demands.filter(d => d.requiresImage && d.status !== "registered").length } };
        });
        const sharedId = this.db.listCanvasFolders().find(folder => folder.id === dramaId)?.sharedAssetCanvasId;
        const catalog = sharedId ? (["character", "scene", "prop"] as const).flatMap(kind =>
            searchSharedIdentityCandidates(this.db, { consumerOwner: { kind: "canvas", id: sharedId }, kind })) : [];
        return { dramaId, episodes, catalog };
    }

    diagnoseDramaBindings(dramaId: string, onlySegmentId?: string) {
        if (!this.db.isDramaProject(dramaId)) throw Object.assign(new Error("剧目不存在"), { code: "DRAMA_NOT_FOUND" });
        const episodes = this.db.listDramaEpisodes(dramaId);
        const reports = episodes.flatMap(episode => {
            try { return [{ episodeId: episode.id, report: this.diagnoseBindings(episode.id, onlySegmentId) }]; }
            catch (error) {
                if (onlySegmentId && (error as { code?: string }).code === "H3_CLIP_NOT_FOUND") return [];
                throw error;
            }
        });
        if (onlySegmentId && !reports.length) throw Object.assign(new Error(`本剧目未找到活动 Clip：${onlySegmentId}`), { code: "H3_CLIP_NOT_FOUND" });
        // A logical Clip or asset ID may repeat across episodes. Preserve its exact
        // episode/canvas so the next read and the repair always address the right owner.
        const issues = reports.flatMap(({ episodeId, report }) => report.integrity.issues.map(issue => ({ ...issue, episodeId, canvasId: report.canvasId })));
        const assets = reports.flatMap(({ episodeId, report }) => report.assets.map(asset => ({ ...asset, episodeId, canvasId: report.canvasId })));
        return { dramaId, episodeCount: episodes.length, ...(onlySegmentId ? { segmentId: onlySegmentId } : {}), assets,
            integrity: { issues, errorCount: issues.filter(issue => issue.severity === "error").length, warningCount: issues.filter(issue => issue.severity === "warning").length } };
    }

    validateExecution(episodeId: string, version: number, targetIds?: string[], projectOnly = false): void {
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
        if (!projectOnly && record.published.director.engine) this.checkEngine(record.published.director.engine);
        else this.checkDirector(record.published.director);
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
                const bumped = this.bumpHistoricalBindingRevision(episodeId, current);
                this.db.db.exec("COMMIT");
                this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { revision: bumped.revision, publishedVersion: current.publishedVersion, historyVersion: version } });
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

    /**
     * Late asset/generation binding into a frozen historical version still mutates the owner:
     * advance its revision so a concurrent migration or rollback sees a changed baseline
     * instead of treating the production row as untouched (and never direct-restoring over it).
     * `projectEquivalentHistoricalResult` may already have advanced the row; reuse that revision.
     */
    private bumpHistoricalBindingRevision(episodeId: string, current: ProductionRecord): { revision: number; updatedAt: string } {
        const row = this.prepare("SELECT revision, updated_at FROM episode_productions WHERE episode_id=?").get(episodeId) as { revision?: number; updated_at?: string } | undefined;
        const stored = Number(row?.revision ?? current.revision);
        if (stored > current.revision) return { revision: stored, updatedAt: String(row?.updated_at || current.updatedAt) };
        const revision = current.revision + 1, updatedAt = new Date().toISOString();
        this.prepare("UPDATE episode_productions SET revision=?, updated_at=? WHERE episode_id=?").run(revision, updatedAt, episodeId);
        return { revision, updatedAt };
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
        const canvasId = (this.ownerKind === "canvas" ? episodeId : this.episodeInfo(episodeId).canvasId) ?? null;
        const blockers = singleSourceStorageBlockers({
            episodeId, canvasId, draft: current.draft, published: current.published,
            lookup: {
                resolveSegment: targetId => this.resolveDirectorSegmentRuntime(episodeId, targetId),
                getCanvasNode: (projectId, nodeId) => (this.db.getCanvasProject(projectId)?.nodes as Array<Record<string, any>> | undefined)?.find(item => String(item.id || "") === nodeId),
                getTask: taskId => this.db.getTask(taskId),
                getGenerationLog: logId => this.db.getGenerationLog(logId),
            },
        });
        return { episodeId, revision: current.revision, status: blockers.length ? "blocked" : "ready", blockers };
    }

    private migrationCanvasId(episodeId: string): string | null {
        return this.ownerKind === "canvas" ? episodeId : (this.episodeInfo(episodeId).canvasId ?? null);
    }

    private assertDirectorMigrationRequest(episodeId: string, operationId: string, expectedCanvasRevision: number | null | undefined): void {
        if (!operationId.trim()) throw new Error("operationId 不能为空");
        if (expectedCanvasRevision !== null && (!Number.isSafeInteger(expectedCanvasRevision) || Number(expectedCanvasRevision) < 0)) {
            throw new Error("DIRECTOR_MIGRATION_CANVAS_BASELINE_REQUIRED: 必须显式传入画布 revision；未关联时传 null");
        }
        const journal = this.db.db.prepare("SELECT status FROM director_source_migrations WHERE owner_kind=? AND owner_id=? AND operation_id=?")
            .get(this.ownerKind, episodeId, operationId);
        if (journal?.status === "rolled_back") throw new Error("DIRECTOR_MIGRATION_ALREADY_ROLLED_BACK: 请使用新 operationId 和当前版本");
    }

    private assertDirectorMigrationIdle(episodeId: string, canvasId: string | null): void {
        const activeBatch = this.prepare("SELECT 1 FROM episode_production_batches WHERE episode_id=? AND status IN ('pending','running','paused','awaiting_review') LIMIT 1").get(episodeId)
            ?? this.prepare("SELECT 1 FROM episode_production_runs WHERE episode_id=? AND status IN ('pending','running','paused','awaiting_review') LIMIT 1").get(episodeId);
        const activeBinding = this.db.db.prepare(`SELECT 1 FROM production_task_bindings b JOIN tasks t ON b.task_id=t.id
            WHERE ((b.owner_kind=? AND b.owner_id=?) OR b.project_id=?) AND t.status IN ('queued','running','awaiting_confirmation') LIMIT 1`)
            .get(this.ownerKind, episodeId, canvasId);
        const canvas = canvasId ? this.db.getCanvasProject(canvasId) : null;
        const activeClip = clipRows(canvas?.nodes).some(node => clipRows(record(node.metadata).segments).some(clip => {
            const task = typeof clip.runtimeTaskId === "string" && clip.runtimeTaskId ? this.db.getTask(clip.runtimeTaskId) : null;
            return ["queued", "running", "loading", "generating", "awaiting_confirmation"].includes(String(task?.status || clip.status || ""));
        }));
        const activeScene = this.ownerKind === "episode" && this.db.db.prepare(`SELECT 1 FROM drama_scene_instances s
            WHERE s.episode_id=? AND (
                EXISTS(SELECT 1 FROM scene_production_batches b WHERE b.scene_id=s.id AND b.status IN ('pending','running','paused','awaiting_review'))
                OR EXISTS(SELECT 1 FROM scene_production_runs r WHERE r.scene_id=s.id AND r.status IN ('pending','running','paused','awaiting_review'))
            ) LIMIT 1`).get(episodeId);
        if (activeBatch || activeBinding || activeClip || activeScene) throw new Error("DIRECTOR_MIGRATION_TARGET_BUSY: 存在运行中、暂停或待确认的制作任务");
    }

    private captureDirectorStorageSnapshot(episodeId: string, canvasId: string | null): DirectorStorageSnapshot {
        const tables = PRODUCTION_TABLES[this.ownerKind];
        const row = this.db.db.prepare(`SELECT revision, draft_json, published_json, published_version, updated_at, archived_at FROM ${tables.productions} WHERE ${tables.key}=?`).get(episodeId) as Record<string, any> | undefined;
        if (!row) throw new Error("制作稿不存在，无法记录迁移快照");
        const project = canvasId ? readRawProject(this.db.db, canvasId) as Record<string, unknown> | null : null;
        const canvasRevision = canvasId ? Number(this.db.getCanvasProject(canvasId)?.revision ?? project?.revision ?? 0) : null;
        const layout = canvasId ? this.db.db.prepare("SELECT plan_json FROM production_layout_plans WHERE project_id=?").get(canvasId) as { plan_json?: string } | undefined : undefined;
        let promptStates: Array<Record<string, unknown>> | undefined;
        if (this.ownerKind === "episode") {
            try { promptStates = this.db.db.prepare("SELECT * FROM episode_segment_prompt_states WHERE episode_id=? ORDER BY segment_id").all(episodeId) as Array<Record<string, unknown>>; }
            catch { promptStates = undefined; }
        }
        const productionFence = fingerprint({
            keys: this.db.db.prepare("SELECT * FROM production_operation_keys WHERE owner_kind=? AND owner_id=? ORDER BY operation_id").all(this.ownerKind, episodeId),
            preparations: this.db.db.prepare("SELECT * FROM production_preparations WHERE owner_key=? ORDER BY operation_id").all(`${this.ownerKind}:${episodeId}`),
            promptStates,
        });
        const canvasFence = canvasId ? fingerprint(this.db.db.prepare("SELECT * FROM canvas_command_receipts WHERE project_id=? ORDER BY operation_id").all(canvasId)) : null;
        return {
            productionFence, canvasFence,
            production: {
                revision: Number(row.revision),
                draftJson: String(row.draft_json),
                publishedJson: row.published_json === null || row.published_json === undefined ? null : String(row.published_json),
                publishedVersion: Number(row.published_version || 0),
                updatedAt: String(row.updated_at || ""),
                archivedAt: row.archived_at === null || row.archived_at === undefined ? null : String(row.archived_at),
            },
            canvas: canvasId && project ? { projectId: canvasId, revision: canvasRevision ?? 0, project } : null,
            layoutPlan: layout?.plan_json ?? null,
            ...(promptStates ? { promptStates } : {}),
        };
    }

    /**
     * Atomic migration commit: baseline revision checks + before/after snapshots +
     * journal row all share the same SQLite transaction as production data and the
     * H3/reference canvas projection. Before COMMIT the canvas is read back and
     * compared with the before-image; any lost Clip/prompt/reference/video rolls
     * the entire migration back.
     */
    private commitDirectorStorageMigration(
        episodeId: string,
        operationId: string,
        expectedRevision: number,
        requestHash: string,
        mode: "dedupe_mirror" | "legacy_to_v2_source",
        expectedCanvasRevision: number | null | undefined,
        mutateDraft: (current: ProductionRecord) => { draft: EpisodeProductionData; published: EpisodeProductionData | null; storageFormat?: "v2-single-source" },
    ): ProductionRecord & { replayed?: boolean } {
        this.assertDirectorMigrationRequest(episodeId, operationId, expectedCanvasRevision);
        let beforeSnapshot: DirectorStorageSnapshot | null = null;
        let beforeCanvasProject: Record<string, unknown> | null = null;
        return this.commit(episodeId, operationId, expectedRevision, requestHash, current => {
            const produced = mutateDraft(current);
            return {
                ...current,
                draft: produced.draft,
                published: produced.published,
                ...(produced.storageFormat ? { storageFormat: produced.storageFormat } : {}),
                updatedAt: new Date().toISOString(),
            };
        }, {
            maintenanceLegacyRead: true,
            allowArchived: true,
            allowPendingMigration: true,
            beforeMutation: current => {
                if (current.revision !== expectedRevision) throw new ProductionConflictError(current);
                const canvasId = this.migrationCanvasId(episodeId);
                const currentCanvasRevision = canvasId ? this.db.getCanvasProjectRevision(canvasId) : null;
                if (canvasId && currentCanvasRevision === null) throw new Error("DIRECTOR_MIGRATION_CANVAS_MISSING: 关联画布不存在");
                if (currentCanvasRevision !== expectedCanvasRevision) {
                    throw Object.assign(new Error(`CANVAS_REVISION_CHANGED: 期望 ${expectedCanvasRevision}，当前 ${currentCanvasRevision}`), { code: "CANVAS_REVISION_CHANGED", revision: currentCanvasRevision });
                }
                this.assertDirectorMigrationIdle(episodeId, canvasId);
                beforeSnapshot = this.captureDirectorStorageSnapshot(episodeId, canvasId);
                beforeCanvasProject = beforeSnapshot.canvas?.project ?? null;
            },
            beforeCommit: next => {
                if (!beforeSnapshot) return;
                const status = this.db.db.prepare("SELECT status FROM director_source_migrations WHERE owner_kind=? AND owner_id=? AND operation_id=?")
                    .get(this.ownerKind, episodeId, operationId);
                if (status?.status === "rolled_back") throw new Error("DIRECTOR_MIGRATION_ALREADY_ROLLED_BACK: 请使用新 operationId 和当前版本");
                const afterSnapshot = this.captureDirectorStorageSnapshot(episodeId, this.migrationCanvasId(episodeId));
                const preservation = migrationCanvasPreservationIssues(beforeCanvasProject, afterSnapshot.canvas?.project ?? null);
                if (preservation.length) throw new Error(`DIRECTOR_STORAGE_MIGRATION_INTEGRITY: ${preservation.join("; ")}`);
                const afterDraftRaw = JSON.parse(afterSnapshot.production.draftJson || "{}");
                const afterPublishedRaw = afterSnapshot.production.publishedJson ? JSON.parse(afterSnapshot.production.publishedJson) : null;
                const classification = classifyDirectorStorageRow(afterDraftRaw, afterPublishedRaw);
                if (classification.format !== "unified") throw new Error(`DIRECTOR_STORAGE_MIGRATION_INTEGRITY: 迁移后仍不是单源格式 (${classification.format})`);
                this.db.db.prepare(`INSERT INTO director_source_migrations
                    (operation_id, owner_kind, owner_id, mode, source_revision, result_revision, canvas_id, canvas_revision, result_canvas_revision,
                     before_snapshot_json, after_snapshot_json, status, created_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,'applied',?)
                    ON CONFLICT(owner_kind, owner_id, operation_id) DO UPDATE SET
                        mode=excluded.mode, source_revision=excluded.source_revision, result_revision=excluded.result_revision,
                        canvas_id=excluded.canvas_id, canvas_revision=excluded.canvas_revision, result_canvas_revision=excluded.result_canvas_revision,
                        before_snapshot_json=excluded.before_snapshot_json, after_snapshot_json=excluded.after_snapshot_json,
                        status='applied', created_at=excluded.created_at, rolled_back_at=NULL`)
                    .run(operationId, this.ownerKind, episodeId, mode, beforeSnapshot.production.revision, next.revision,
                        afterSnapshot.canvas?.projectId ?? null, beforeSnapshot.canvas?.revision ?? null, afterSnapshot.canvas?.revision ?? null,
                        JSON.stringify(beforeSnapshot), JSON.stringify(afterSnapshot), next.updatedAt);
            },
        });
    }

    /** Explicit maintenance transaction; ordinary edits deliberately refuse these rows. */
    applySingleSourceStorage(episodeId: string, expectedRevision: number, operationId: string, options?: DirectorStorageMigrationOptions): ProductionRecord {
        const linked = this.linked(episodeId); if (linked) return linked.service.applySingleSourceStorage(linked.id, expectedRevision, operationId, options);
        if (!operationId.trim()) throw new Error("operationId 不能为空");
        const requestHash = fingerprint({ type: "deduplicate_director_v2_projection", episodeId, expectedRevision, expectedCanvasRevision: options?.expectedCanvasRevision });
        return this.commitDirectorStorageMigration(episodeId, operationId, expectedRevision, requestHash, "dedupe_mirror", options?.expectedCanvasRevision, current => {
            if (current.storageFormat !== "v2-projection-migration-required") throw new Error("DIRECTOR_STORAGE_MIGRATION_NOT_APPLICABLE: 当前不是待去重的 v2 草稿");
            const report = this.inspectSingleSourceStorage(episodeId);
            if (report.status !== "ready") throw new Error(`DIRECTOR_STORAGE_MIGRATION_BLOCKED: ${report.blockers.join("; ") || report.status}`);
            // Rebuild the in-memory projection from the authoritative source (keeping
            // the prior Clip→node/segment mapping) so the canvas projection pass can
            // verify/land H3 targets and references in the same transaction.
            const draft = structuredClone(current.draft);
            projectDirector(draft, false);
            const published = current.published ? structuredClone(current.published) : null;
            if (published?.director && isSubjectPromptAssembly(published.director.source)) projectDirector(published, false);
            return { draft, published, storageFormat: "v2-single-source" };
        });
    }

    /** Per-segment readback for a migrated (or arbitrary) production owner. */
    readbackDirectorSourceStorage(episodeId: string): DirectorStorageReadback {
        const linked = this.linked(episodeId); if (linked) return linked.service.readbackDirectorSourceStorage(linked.id);
        const tables = PRODUCTION_TABLES[this.ownerKind];
        const row = this.db.db.prepare(`SELECT draft_json, published_json FROM ${tables.productions} WHERE ${tables.key}=?`).get(episodeId) as { draft_json?: string; published_json?: string | null } | undefined;
        if (!row) throw new Error("制作稿不存在");
        const draftRaw = JSON.parse(row.draft_json || "{}"), publishedRaw = row.published_json ? JSON.parse(row.published_json) : null;
        const classification = classifyDirectorStorageRow(draftRaw, publishedRaw);
        const current = this.get(episodeId, true);
        const canvasId = this.migrationCanvasId(episodeId);
        const canvas = canvasId ? this.db.getCanvasProject(canvasId) as unknown as Record<string, unknown> | null : null;
        return buildDirectorStorageReadback({
            episodeId, revision: current.revision, format: classification.format,
            draftMirrorFields: classification.draftMirrorFields, publishedMirrorFields: classification.publishedMirrorFields,
            draft: current.draft, canvas,
        });
    }

    /**
     * Restore source contents as a new revision only when all related state is
     * unchanged and no canvas inverse is required. Otherwise return a recovery
     * copy; never rewind a canvas revision or erase its collaboration history.
     */
    rollbackDirectorSourceStorage(episodeId: string, operationId: string): DirectorStorageRollbackResult {
        const linked = this.linked(episodeId); if (linked) return linked.service.rollbackDirectorSourceStorage(linked.id, operationId);
        const tables = PRODUCTION_TABLES[this.ownerKind];
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const row = this.db.db.prepare("SELECT * FROM director_source_migrations WHERE owner_kind=? AND owner_id=? AND operation_id=?")
                .get(this.ownerKind, episodeId, operationId) as Record<string, any> | undefined;
            if (!row) throw new Error("MIGRATION_NOT_FOUND: 没有对应的迁移记录");
            if (row.status === "rolled_back") {
                this.db.db.exec("COMMIT");
                return { ok: true, mode: "already_rolled_back", operationId };
            }
            const before = JSON.parse(String(row.before_snapshot_json)) as DirectorStorageSnapshot;
            const after = JSON.parse(String(row.after_snapshot_json)) as DirectorStorageSnapshot;
            const current = this.captureDirectorStorageSnapshot(episodeId, this.migrationCanvasId(episodeId));
            const same = (left: unknown, right: unknown) => fingerprint(left) === fingerprint(right);
            const fenced = typeof after.productionFence === "string" && after.canvasFence !== undefined;
            const productionChanged = !same(current.production, after.production) || (fenced && current.productionFence !== after.productionFence);
            const canvasChanged = !same(current.canvas, after.canvas) || current.layoutPlan !== after.layoutPlan || (fenced && current.canvasFence !== after.canvasFence);
            const dependentStateChanged = !same(before.canvas, after.canvas) || before.layoutPlan !== after.layoutPlan || !same(before.promptStates ?? [], after.promptStates ?? []);
            if (!fenced || productionChanged || canvasChanged || dependentStateChanged || row.mode !== "dedupe_mirror") {
                const reason = !fenced ? "baseline_unverified" : productionChanged || canvasChanged ? "subsequent_edits" : "dependent_state_changed";
                const plan = (baseline: unknown, migrated: unknown, now: unknown) => planConflictAwareRecovery({ baseline, migrated, current: now });
                const recovery = {
                    draft: plan(JSON.parse(before.production.draftJson || "null"), JSON.parse(after.production.draftJson || "null"), JSON.parse(current.production.draftJson || "null")),
                    published: plan(before.production.publishedJson ? JSON.parse(before.production.publishedJson) : null, after.production.publishedJson ? JSON.parse(after.production.publishedJson) : null, current.production.publishedJson ? JSON.parse(current.production.publishedJson) : null),
                    canvas: before.canvas && after.canvas && current.canvas
                        ? plan(before.canvas.project, after.canvas.project, current.canvas.project)
                        : { recoveryCopy: current.canvas?.project ?? null, restoredPaths: [], keptPaths: [], conflicts: [] },
                };
                this.db.db.exec("COMMIT");
                return { ok: true, mode: "recovery_copy", operationId, reason, productionChanged, canvasChanged, recovery };
            }
            this.assertDirectorMigrationIdle(episodeId, current.canvas?.projectId ?? null);
            const revision = current.production.revision + 1;
            const updatedAt = new Date().toISOString();
            this.db.db.prepare(`UPDATE ${tables.productions} SET revision=?, draft_json=?, published_json=?, published_version=?, updated_at=?, archived_at=? WHERE ${tables.key}=?`)
                .run(revision, before.production.draftJson, before.production.publishedJson, before.production.publishedVersion, updatedAt, before.production.archivedAt, episodeId);
            const restoredDraft = JSON.parse(before.production.draftJson || "{}");
            new SourceHistory(this.db.db, { kind: this.ownerKind, id: episodeId })
                .recordChanges(JSON.parse(after.production.draftJson || "{}").director?.source, restoredDraft.director?.source, revision, `rollback:${operationId}`);
            this.syncSubjectClipDependencies(episodeId, restoredDraft.director);
            this.db.db.prepare("UPDATE director_source_migrations SET status='rolled_back', rolled_back_at=? WHERE owner_kind=? AND owner_id=? AND operation_id=?")
                .run(updatedAt, this.ownerKind, episodeId, operationId);
            this.db.db.exec("COMMIT");
            this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { revision, publishedVersion: before.production.publishedVersion } });
            return { ok: true, mode: "direct_restore", operationId, revision, canvasRevision: current.canvas?.revision ?? null };
        } catch (error) {
            if (this.db.db.isTransaction) this.db.db.exec("ROLLBACK");
            throw error;
        }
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

    async preflight(episodeId: string, raw: unknown): Promise<ProductionPreflight> {
        const linked = this.linked(episodeId); if (linked) return linked.service.preflight(linked.id, raw);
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
        if (input.action === "edit") {
            const scopeIssue = identityPictureBatchScopeDiagnostic(input.request.ops, Boolean(input.request.adoptions));
            if (scopeIssue) diagnostics.push(scopeIssue);
        }
        if (input.action === "edit" && input.request.ops.some(operation => operation.type === "restore_archived_scene_results") && input.request.ops.length !== 1) diagnostics.push({ code: "ARCHIVED_RESULT_RESTORE_MIXED", path: "request.ops", message: "归档视频恢复必须单独提交，不能与其他制作编辑混批", severity: "error" });
        if (diagnostics.length) { result.nextActions = diagnostics.flatMap(item => item.nextAction ? [item.nextAction] : []); return result; }
        let candidate = current.draft;
        let metadataOnly = false;
        try {
            if (input.action === "edit") {
                const edited = this.simulateEditedCandidate(episodeId, input.request);
                const sourceImpact = subjectSourceImpact(current.draft, input.request.ops);
                if (sourceImpact) result.subjectSourceImpact = sourceImpact;
                candidate = edited.draft;
                metadataOnly = edited.metadataOnly;
                diagnostics.push(...edited.pictureDiagnostics);
                if (edited.identityPicturePreview) result.identityPicturePreview = edited.identityPicturePreview;
            }
            else if (input.action === "publish") candidate = await this.publishedCandidate(current, input.request.stage, input.request.scope);
            else {
                const checked = this.batchCandidate(episodeId, current, input.request, true);
                this.checkPublishedCompiler(checked.director, input.request.inputBasis, checked.selectedTargets);
                if (checked.director && this.checkEngine === assertDirectorEngine) await this.validateSource(checked.director, "generate", undefined, input.request.inputBasis === "canvas");
                if (checked.executionSnapshot) {
                    const snapshot = checked.executionSnapshot;
                    const diagnostics: ProductionDiagnostic[] = "executionDiagnostics" in checked ? [...checked.executionDiagnostics || []] : [];
                    const blockedTargets = [...snapshot.blockedTargets];
                    if (input.request.executionOnly) {
                        const failures = await this.executionOnlyBatchDiagnostics(snapshot);
                        diagnostics.push(...failures);
                        blockedTargets.push(...failures.map(item=>({targetId:item.targetId!,code:item.code,message:item.message})));
                    }
                    const blockedIds = new Set(blockedTargets.map(item => item.targetId));
                    const readyTargets = snapshot.targets.filter(target=>!blockedIds.has(target.id)).map(target => target.id);
                    const batch = summarizeBatchPreflight(readyTargets.length, blockedIds.size);
                    return { ...result, batch, valid: batch.status === "ready", generationReady: batch.status === "ready", engine: null,
                        ...(checked.director && isSubjectPromptAssembly(checked.director.source) ? { sourceValidator: bundledSourceValidatorIdentity() } : {}), readyTargets, blockedTargets, warnings: snapshot.warnings, planHash: snapshot.planHash, canvasRevision: snapshot.canvasRevision,
                        diagnostics, nextActions: diagnostics.flatMap(item => item.nextAction ? [item.nextAction] : []) };
                }
                candidate = current.published!;
            }
            result.engine = candidate.director?.engine || null;
            if (!metadataOnly && candidate.director && this.checkEngine === assertDirectorEngine) {
                if (isSubjectPromptAssembly(candidate.director.source)) result.sourceValidator = bundledSourceValidatorIdentity();
                diagnostics.push(...await this.sourceDiagnostics(candidate.director, input.action === "edit" ? "edit" : input.action === "publish" ? "publish" : "generate", input.action === "edit" ? this.sourceShotValidationScope(input.request.ops) : undefined));
            }
        } catch (error) {
            if (error instanceof ProductionValidationError) diagnostics.push(...error.diagnostics);
            else diagnostics.push({ code: "PRODUCTION_BLOCKED", path: "request", message: error instanceof Error ? error.message : String(error), severity: "error" });
        }
        result.valid = !diagnostics.some(item => diagnosticBlocksAction(item, input.action));
        if (!result.valid) delete result.identityPicturePreview;
        result.generationReady = input.action === "generate" && result.valid && !diagnostics.some(item => item.severity === "unverified");
        if (input.action === "generate") {
            const requestedCount = new Set(input.request.targets).size;
            result.batch = summarizeBatchPreflight(result.generationReady ? requestedCount : 0, result.generationReady ? 0 : requestedCount);
        }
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
            if (operation.type === "apply_director_identity_picture_suggestions") {
                for (const suggestion of operation.suggestions) shotIds.add(suggestion.shotId);
                continue;
            }
            if (operation.type === "patch_director_source" && operation.entity === "shot" && operation.id
                && Object.keys(operation.patch).every(field => localShotFields.has(field))) {
                shotIds.add(operation.id);
                continue;
            }
            if (operation.type === "set_segment_scene_reference") {
                for (const id of operation.shotIds) shotIds.add(id);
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

    private checkDirector(director: DirectorProduction): unknown {
        // Keep the explicit injected checker for integration fixtures and old formats.
        if (director.engine && (this.checkEngine !== assertDirectorEngine || !isSubjectPromptAssembly(director.source))) return this.checkEngine(director.engine);
        if (!isSubjectPromptAssembly(director.source) || !director.engine && (!director.sourceValidator || director.artifacts.length))
            throw new Error("正式制作源缺少可验证的校验身份");
        bundledSourceValidatorIdentity();
        return undefined;
    }

    /** Published/compiled execution is an explicit legacy path; canvas-native input freezing isn't. */
    private checkPublishedCompiler(director: DirectorProduction | undefined, inputBasis: "canvas" | "published", selectedTargets: string[]) {
        if (inputBasis !== "published" || !director?.engine) return;
        const ids = new Set(selectedTargets.map(target => {
            const split = target.indexOf(":");
            const kind = target.slice(0, split), id = split < 0 ? target : target.slice(split + 1);
            return kind === "frame" ? director.shotInputs[id]?.keyframeAssetId || id : id;
        }));
        if (director.artifacts.some(artifact => ids.has(artifact.targetId))) this.checkEngine(director.engine);
    }

    private async sourceDiagnostics(director: NonNullable<EpisodeProductionData["director"]>, stage: "edit" | "publish" | "generate", scope?: { shotIds: string[] }, canvasInput = false) {
        // The existing injected engine checker is also used by temporary-data tests.
        // Production instances always verify the immutable runtime.
        this.checkDirector(director);
        if (this.checkEngine !== assertDirectorEngine) return [] as ProductionDiagnostic[];
        // Native live-canvas generation validates its actual prompt/references through the frozen CanvasExecutionSnapshot.
        // Old compiler artifacts are unrelated to that selected input and remain validated by the explicit published path.
        const candidate = (stage === "edit" || canvasInput) && isSubjectPromptAssembly(director.source) ? { ...director, artifacts: [] } : director;
        // 原生校验器同时负责非原生历史稿的格式拒绝诊断；外部 Acheng 校验分支已移除。
        return validateProductionSource(candidate, stage, scope);
    }

    private async validateSource(director: NonNullable<EpisodeProductionData["director"]>, stage: "edit" | "publish" | "generate", scope?: { shotIds: string[] }, canvasInput = false): Promise<void> {
        const blocking = (await this.sourceDiagnostics(director, stage, scope, canvasInput)).filter(item => diagnosticBlocksAction(item, stage));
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
        const stage = directorStageReadiness(data);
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
            const dependencyBlocked = new Map(checked.targets.filter(target => target.dependencies.some(dep => dep.kind !== "continuation") && data.director!.workflow.mediaProductionMode !== "automatic").map(target => [target.id, target.dependencies.filter(dep => dep.kind !== "continuation").map(dependency => dependency.targetId)]));
            const targets = [...baseline.targets.filter(target => archivedKeyframeTargetIds.has(target.id)), ...ids.map(id => {
                const previous = baseline.targets.find(target => target.id === id);
                const mediaBlockers = productionMediaDependencyBlockers(previous);
                // Canvas execution snapshots do not know the authored H3 mode's media
                // contract. Keep the formal Ref2VA image requirement visible when the
                // workbench overlays its current-canvas readiness snapshot.
                const referenceModeBlockers = previous?.blockers.filter(message => message.startsWith("Ref2VA")) || [];
                const segmentId = id.startsWith("segment:") ? id.slice("segment:".length) : "";
                const clipBlockers = segmentId ? previous?.diagnostics?.filter(check => !check.passed && ["clip_binding", "clip_prompt", "subject_identity"].includes(check.gate)).map(check => check.detail) || [] : [];
                const canvasBlockers = checked.blockedTargets.filter(target => target.targetId === id).map(target => target.message);
                const stageGaps = productionStageGaps(data.settings.productionStage, id.startsWith("segment:") ? "segment" : id.startsWith("frame:") ? "keyframe" : "asset");
                const dependencyMessages = dependencyBlocked.has(id) ? [`请先生成前置目标：${dependencyBlocked.get(id)!.join(", ")}`] : [];
                // 真实生产缺口：模式契约、编译正文、媒体依赖、阶段游标、前置目标。
                const realBlockers = [...new Set([...clipBlockers, ...referenceModeBlockers, ...mediaBlockers, ...stageGaps.blockers, ...dependencyMessages])];
                const baselineComplete = previous?.status === "complete";
                // 阻断溯源：每条阻断消息标注判定层（baseline/捕获/依赖/阶段）；
                // 资产门禁链诊断已在 baseline 由 usableAssetMediaDetail 附上，这里只叠叠加层来源。
                const diagnostics = [...(previous?.diagnostics || []),
                    ...referenceModeBlockers.map(detail => ({ gate: "baseline", passed: false, detail })),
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
                    warnings: [...new Set([...(previous?.warnings || []), ...stageGaps.warnings, ...checked.warnings.filter(warning => warning.targetId === id && warning.code === "H3_CONTINUITY_WAITING").map(warning => warning.message)])],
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
        const stage = directorStageReadiness(source === "published" && !director ? current.published : data);
        if (!director) {
            const owner = { kind: this.ownerKind, id: episodeId };
            const canvasId = this.episodeInfo(episodeId).canvasId || (this.projectScope ? episodeId : undefined);
            const aliases = [...new Set([current.episodeId, canvasId].filter((id): id is string => Boolean(id) && id !== owner.id))];
            const workId = `legacy:${current.episodeId}`;
            // Readiness describes the requested snapshot. Authoring is available even before
            // media targets exist; do not label the draft blocked or invent runnable targets.
            const published = source === "published";
            const reason = published && !current.published ? "尚无已发布版本。" : "当前版本尚未登记可生成的资产或视频段。";
            const action = published ? "blocked" : "author";
            if (published) stage.nextAction = current.published ? "在草稿中登记需要生成的目标后再发布。" : "请查看草稿，或发布需要查看的版本。";
            const presentation: DirectorPresentation = {
                key: fingerprint({ workId, workspace: "overview", action, reason }), workId, owner,
                ...(aliases.length ? { aliases } : {}), workspace: "overview", action, status: published ? "blocked" : "ready", reason,
                ...(canvasId ? { canvasId } : {}),
            };
            return { revision: current.revision, publishedVersion: current.publishedVersion, source, targets: [], modules: {}, unresolved: published ? [reason] : [], nextAction: stage.nextAction, presentation, stage };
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
        // Alias reads use the canonical production owner. Archived, foreign and duplicate
        // projections cannot establish a writable H3 address for a current-format draft.
        const liveClips = promptV2 && source === "draft" ? segmentExecutionIndex(nodes, {
            kind: this.projectScope && current.episodeId !== episodeId ? "episode" : this.ownerKind, id: current.episodeId,
        }) : undefined;
        const completionBatches = batches ?? this.listBatches(episodeId);
        const shotMembershipCounts = new Map<string, number>();
        if (source === "draft" && promptV2) for (const segment of segments) {
            for (const shotId of Array.isArray(segment.shot_ids) ? segment.shot_ids.map(String) : [])
                shotMembershipCounts.set(shotId, (shotMembershipCounts.get(shotId) || 0) + 1);
        }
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
            const liveClip = liveClips?.byTarget.get(segmentId);
            const sceneIds = productionSceneIdsForShots(registeredSceneEntries, shotIds);
            const clipChecks: ReadinessDiagnostic[] = [];
            if (liveClips && (!liveClip || !group || group.nodeId !== liveClip.nodeId || group.segmentId !== liveClip.segmentId)) {
                const detail = canvasRole === "shared-assets" ? "剧目共享资产画布不能生产分集视频 Clip"
                    : liveClips.ambiguous.has(segmentId) ? `Segment ${segmentId} 的 H3 Clip 绑定不唯一；请先核对画布归属，不要按序号猜测落点`
                    : sceneIds.length !== 1 ? (sceneIds.length ? "Segment 跨越多个正式场次；先按场次拆分" : "Segment 未映射到唯一正式场次；无法分配场次 H3 节点")
                    : `Segment ${segmentId} 未绑定可写的画布 H3 Clip；先用 production_prepare_targets 准备 segment:${segmentId}，回读落点后再写入正文`;
                clipChecks.push({ gate: "clip_binding", passed: false, detail });
            } else if (!hasExecutableH3Prompt(liveClip ? liveClip.clip.prompt : clipRecord?.prompt) && (liveClips || !artifactUsable)) {
                clipChecks.push({ gate: "clip_prompt", passed: false, detail: `Segment ${segmentId} 缺少可执行 H3 正文；请用 production_edit 的 set_director_clip_prompt 写回本段，再读回核对` });
            }
            if (!clipChecks.length && liveClip) {
                const issue = formalClipScheduleIssue(director.source, segmentId, String(liveClip.clip.prompt || ""));
                if (issue) clipChecks.push({ gate: "clip_prompt", passed: false, detail: issue.message });
            }
            const blockers = [...(canvasRole === "shared-assets" ? ["剧目共享资产画布不能生产分集视频 Clip"] : []), ...clipChecks.map(check => check.detail)];
            const continuityWarnings = hasContinuityV2 ? continuityTargetBlockers(continuityReport, [segmentId]).map(item => `${item.code}: ${item.message}`) : [];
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
            const identityPictureSuggestions: IdentityPictureSuggestion[] = [];
            const identityReferencesUsed = (productionModeFromH3TaskMode(liveClip?.clip.taskMode ?? liveClip?.clip.mode) ?? segment.mode) === "Ref2VA";
            if (promptV2) {
                for (const shotId of shotIds) {
                    const shot = sourceShots.get(shotId);
                    const usages = objectList(shot?.subject_usages);
                    for (const usage of usages) {
                        const resolved = resolveSubjectPictureBindingIds(subjectById.get(String(usage.subjectId || "")), usage);
                        blockers.push(...resolved.issues.map(issue => `Shot ${shotId}: ${issue}`));
                        if (identityReferencesUsed && resolved.identityBlocker)
                            clipChecks.push({ gate: "subject_identity", passed: false, detail: `Shot ${shotId}: ${resolved.identityBlocker}` });
                        if (identityReferencesUsed && source === "draft" && segment.locked !== true && !current.archivedAt
                            && canvasRole !== "shared-assets" && !liveClips?.ambiguous.has(segmentId) && shotMembershipCounts.get(shotId) === 1) {
                            const suggestion = identityPictureSuggestion(segmentId, shotId, usage, usages, resolved.identitySuggestion);
                            if (suggestion) identityPictureSuggestions.push(suggestion);
                        }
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
                ...(clipChecks.length ? { diagnostics: clipChecks } : {}),
                ...(identityPictureSuggestions.length ? { identityPictureSuggestions } : {}),
                ...(artifact ? { artifactId: artifact.id } : {}), ...(hasMotionChain ? { executionTargets, notice: `Motion Context 使用同一连续组运行；本次范围从 ${String(segments[chainStart].id)} 到 ${String(segments[chainEnd].id)}。如果没有可复用 latent，将从组首段重新运行。` } : {}) });
        }
        let engineError = "";
        for (const item of targets) {
            const assetId = item.kind === "keyframe" ? director.shotInputs[item.targetId]?.keyframeAssetId : item.targetId;
            const asset = assetId ? director.assets[assetId] : undefined;
            if (asset?.inputOutdated && asset.storageKey) item.notice = "沿用已绑定媒体；其源输入版本较早";
            if (item.kind === "segment" && data.clipGroups.find(group => group.id === item.targetId)?.inputOutdated) item.notice = "已有成片对应旧共享输入；更新引用不会自动重新生成";
        }
        try { this.checkDirector(director); } catch (error) { engineError = error instanceof Error ? error.message : String(error); }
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
                    if (!frozen || !project || !clip || batch.executionSnapshot.canvasId !== project.id ||
                        frozen.inputHash !== inputHash(effectiveTargetInput(project, group.nodeId!, group.segmentId!, this.db.h3ExecutionDefaults([frozen.id])))) return false;
                    // Current-canvas runs have no publication requirement. Match the actual
                    // submitted Picture keys/digests for this Clip, not sibling batch inputs.
                    const saved = batch.executionSnapshot.project;
                    const savedNode = (saved.nodes as Array<Record<string, any>>).find(node => node.id === frozen.nodeId);
                    const savedClip = savedNode?.metadata?.segments?.find((row: Record<string, unknown>) => row.id === frozen.segmentId);
                    if (!savedClip) return false;
                    const mode = String(frozen.command.params?.taskMode || "");
                    const digests = (saved.canvasReferenceDigests || {}) as Record<string, string>;
                    const sceneDigest = (key: string) => this.db.getMediaFile(key)?.sha256 || undefined;
                    const keys = (canvas: Record<string, unknown>, segment: Record<string, unknown>, digest: (key: string) => string | undefined) =>
                        compileH3Submission(canvas, segment, mode, digest).editableReferences.flatMap(ref => ref.storageKey ? [ref.storageKey] : []);
                    const submittedKeys = keys(saved, savedClip, key => digests[key] || sceneDigest(key));
                    return inputHash(submittedKeys) === inputHash(keys(project, clip, sceneDigest)) &&
                        submittedKeys.every(key => digests[key] && digests[key] === archivedMediaDigest(this.db.getMediaFile(key)));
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
        // Presentation is live navigation, not an archival receipt. An old work cursor,
        // decision or task can outlive a repartition. Never guess a replacement Clip.
        if (targetId && (targetKind === "segment" || (!targetKind && targetId.startsWith("segment:")))) {
            const group = current.draft.clipGroups.find(item => item.id === targetId)
                ?? current.draft.clipGroups.find(item => `segment:${item.id}` === targetId);
            if (!group || (nodeId && nodeId !== group.nodeId) || (segmentId && segmentId !== group.segmentId)) return undefined;
            targetId = group.id; targetKind = "segment";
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
            const kind = plan.kind;
            if (kind !== "character" && kind !== "scene" && kind !== "prop") continue;
            const proof = resolveExactSharedIdentity(this.db, { ...plan.sharedSource, consumerOwner:{kind:"episode",id}, kind });
            // Never write through stale alias addresses or unresolved projection nodes.
            if (proof.status !== "resolved") continue;
            const {sourceProjectId:sharedProjectId,sourceNodeId:nodeId} = proof.canonical;
            const project = this.db.getCanvasProject(sharedProjectId);
            const node = (project?.nodes as Array<Record<string, any>> || []).find(item => String(item.id) === nodeId);
            if (!node) continue;
            const protectedPortrait = kind==="character" && characterPortraitAuthority(this.db,node,proof.canonical).portraits.length > 0;
            const diff = diffSharedAssetMetadata(plan as Record<string, any>, node, undefined, protectedPortrait);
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
    referenceAudit(id: string, targets: string[] = [], detail = false) {
        return readEpisodeReferenceAudit(this,id,targets,detail);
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
        const snapshot = captureCanvasInputs(project, current.draft, targets, this.db.h3ExecutionDefaults(targets), key => this.db.getMediaFile(key), { kind: this.ownerKind, id });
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

    private canvasBatchCandidate(id: string, current: ProductionRecord, input: DirectorRunStart, preview: boolean) {
        // 乐观锁放行（last-write-wins）：客户端过期 revision 不再拦截，版本号继续自增。
        const director = current.draft.director;
        if (!director) throw new Error("生产对象缺少导演登记信息");
        // 生成前先把源稿已具备、画布尚未绑定的参考图补到 Clip 上（画布权威 + 自动补缺）。
        // Read-only inspection and submission of an already inspected plan must not rewrite its inputs.
        if (!preview && !input.expectedPlanHash && !input.executionOnly) {
            try { this.autoBindClipReferences(id, input.targets); } catch { /* 补绑失败不阻断生成，制作台侧检验会暴露差异 */ }
            try { this.pushSharedAssetMetadata(id); } catch { /* 共享节点不可写时保留制作稿，审计会报漂移 */ }
        }
        const executionSnapshot = this.canvasExecution(id, input.targets, input.expectedCanvasRevision);
        const draftReadiness = this.formalWorkflowReadiness(id, "draft");
        const readinessById = new Map(draftReadiness.targets.map(target => [target.id, target]));
        const capturedById = new Map(executionSnapshot.targets.map(target => [target.id, target]));
        const missingMedia: ProductionDiagnostic[] = input.targets.flatMap(targetId => {
            const target = readinessById.get(targetId);
            const identityChecks = target?.diagnostics?.filter(check => !check.passed && check.gate === "subject_identity") || [];
            const messages = new Set([...productionMediaDependencyBlockers(target), ...identityChecks.map(check => check.detail)]);
            return [...messages].filter(message => {
                // A missing asset is not permanently blocked if the same frozen
                // plan can generate it and supplies the exact dependency receipt.
                const assetId = /^依赖资产 (.+) 的媒体未就绪$/.exec(message)?.[1];
                if (!assetId) return true;
                const dependency = "asset:" + assetId;
                return !capturedById.has(dependency) || !capturedById.get(targetId)?.dependencies.some(row => row.targetId === dependency);
            }).map(message => ({
                code: "PRODUCTION_MEDIA_DEPENDENCY", path: "targets", targetId, message, severity: "error" as const, blockingActions: ["generate"],
                ...(target?.identityPictureSuggestions?.length && identityChecks.some(check => check.detail === message)
                    ? { nextAction: { action: "correct_source" as const, message: "读取当前受阻 Clip 的身份图建议，核对后批量补绑。",
                        tool: "production_get_readiness", input: { kind: this.ownerKind, id, view: "identity_suggestions", targetIds: [targetId] } } } : {}),
            }));
        });
        // Make the readiness diagnostics authoritative for the same frozen
        // execution plan that both preview and submission use.
        const blocked = new Set(missingMedia.map(item => item.targetId));
        const extra = missingMedia.map(({ targetId, code, message }) => ({ targetId: targetId!, code, message }));
        let propagated = true;
        while (propagated) {
            propagated = false;
            for (const target of executionSnapshot.targets) {
                if (!blocked.has(target.id) && target.dependencies.some(dep => blocked.has(dep.targetId))) {
                    blocked.add(target.id); propagated = true;
                    extra.push({ targetId: target.id, code: "DEPENDENCY_BLOCKED", message: "本批次前置目标不可执行" });
                }
            }
        }
        if (extra.length) {
            executionSnapshot.targets = executionSnapshot.targets.filter(target => !blocked.has(target.id));
            executionSnapshot.blockedTargets.push(...extra);
            executionSnapshot.planHash = canvasExecutionPlanHash(executionSnapshot);
        }
        if (input.executionOnly) {
            for (const target of executionSnapshot.targets) {
                target.command.executionOnly = true;
                if (target.dependencies.some(dep => dep.kind !== "continuation")) executionSnapshot.blockedTargets.push({targetId:target.id,code:"EXECUTION_ONLY_REFERENCE_MISSING",message:"执行模式仅使用已具备的精确参考；请先执行指定素材并显式绑定"});
            }
            const represented = new Set([...executionSnapshot.targets.map(target=>target.id),...executionSnapshot.blockedTargets.map(target=>target.targetId)]);
            for (const targetId of input.targets) if (!represented.has(targetId)) executionSnapshot.blockedTargets.push({targetId,code:"EXECUTION_ONLY_TARGET_UNVERIFIED",message:"目标没有独立的已保存执行输入"});
            executionSnapshot.planHash = canvasExecutionPlanHash(executionSnapshot);
        }
        const executionDiagnostics: ProductionDiagnostic[] = [...missingMedia,
            ...executionSnapshot.blockedTargets.filter(item => !missingMedia.some(diagnostic => diagnostic.targetId === item.targetId && diagnostic.code === item.code && diagnostic.message === item.message))
                .map(item => ({ ...item, path: "targets", severity: "error" as const, blockingActions: ["generate" as const] }))];
        if (input.expectedPlanHash && input.expectedPlanHash !== executionSnapshot.planHash) throw new Error("生成预检已过期，请刷新当前输入");
        for (const batch of this.listBatches(id)) if (["pending", "running", "paused", "awaiting_review"].includes(batch.status) && batch.targets.some(target => input.targets.includes(target))) {
            throw new ProductionValidationError([{ code: "TARGET_OCCUPIED", path: "targets", message: `目标已由运行 ${batch.runId} 占用`, severity: "error", blockingRun: { runId: batch.runId, status: batch.status, taskIds: batch.submitted.map(item => item.taskId) } }]);
        }
        if (!preview && (!executionSnapshot.targets.length || input.executionOnly && executionDiagnostics.length)) throw new ProductionValidationError(executionDiagnostics);
        const selectedTargets = executionSnapshot.targets.map(target => target.id);
        const plan: ProductionImpact = { changedSceneIds: [], affectedShotIds: [], imageShotIds: [], clipGroupIds: [], missingAssetNodeIds: [], assetIds: [] };
        for (const target of selectedTargets) {
            if (target.startsWith("segment:")) plan.clipGroupIds.push(target.slice(8));
            else if (target.startsWith("frame:")) plan.imageShotIds.push(target.slice(6));
            else plan.assetIds!.push(target.slice(6));
        }
        let nextDraft: EpisodeProductionData | undefined;
        if (input.workId && selectedTargets.length) {
            nextDraft = structuredClone(current.draft);
            const [kind, ...parts] = selectedTargets[0].split(":");
            const targetId = parts.join(":");
            const targetKind = kind === "segment" ? "segment" as const : kind === "frame" ? "keyframe" as const : "asset" as const;
            const sameWork = director.workflow.currentWork?.workId === input.workId ? director.workflow.currentWork : undefined;
            nextDraft.director!.workflow.currentWork = { ...(sameWork || {}), workId: input.workId, module: targetKind === "segment" ? "model" : "assets", action: "produce", targetKind, targetId,
                runId: input.runId, inputRevision: current.revision + 1, sourceHash: director.sourceHash };
        }
        return { selectedTargets, plan, workflow: director.workflow, runSettings: {...current.draft.settings}, nextDraft, director, executionSnapshot, executionDiagnostics };
    }

    private batchCandidate(episodeId: string, current: ProductionRecord, input: DirectorRunStart, preview = false) {
            if (input.executionOnly && (input.inputBasis!=="canvas" || input.scope!=="selected" || !input.targets.length)) throw new ProductionValidationError([{code:"EXECUTION_ONLY_EXPLICIT_SCOPE_REQUIRED",path:"targets",message:"执行模式必须明确选择已保存的画布目标",severity:"error"}]);
            if (input.inputBasis === "canvas") return this.canvasBatchCandidate(episodeId, current, input, preview);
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
            const executionDefaults = this.db.h3ExecutionDefaults(selectedTargets);
            for (const id of selectedTargets) {
                if (id.startsWith("segment:")) {
                    const group: EpisodeProductionData["clipGroups"][number] | undefined = current.published.clipGroups.find(group => group.id === id.slice(8));
                    const node: any = nodes.find(node => node.id === group?.nodeId);
                    const index = node?.metadata?.segments?.findIndex((segment: any) => segment.id === group?.segmentId);
                    if (group?.segmentId && index >= 0) node.metadata.segments[index] = buildPublishedProductionClip(executionProject, current.published, group, group.segmentId, executionDefaults, runSettings, undefined, this.db.resolveEpisodeChapterNumbers(episodeId));
                } else {
                    const assetId = id.startsWith("frame:") ? director.shotInputs[id.slice(6)]?.keyframeAssetId : id.slice(6);
                    const node = nodes.find(node => node.id === director.assets[assetId || ""]?.nodeId);
                    const artifact = director.artifacts.find(artifact => artifact.kind === "image" && artifact.targetId === assetId);
                    if (!node || !artifact) continue;
                    const sourceId = node.metadata?.productionImageInput?.sourceNodeId || node.id;
                    const source = nodes.find(node => node.id === sourceId) || node;
                    const manifest = compiledImageInput(director, artifact, source.id);
                    for (const item of new Set([node, source])) {
                        item.metadata = { ...item.metadata, prompt: artifact.prompt,
                            ...(item.type === "config" && item.metadata?.smart ? { composerContent: artifact.prompt } : {}),
                            productionImageInput: manifest, productionImageProjection: undefined };
                    }
                    executionProject.connections = (executionProject.connections as any[]).filter(edge => edge.toNodeId !== source.id);
                    for (const [order, ref] of artifact.references.entries()) (executionProject.connections as any[]).push({ id: `published:${source.id}:${order}`, fromNodeId: ref.nodeId, toNodeId: source.id, order });
                }
            }
            const captured = captureCanvasInputs(executionProject, current.published, selectedTargets, executionDefaults, key => this.db.getMediaFile(key), { kind: this.ownerKind, id: episodeId });
            const executionSnapshot = captured.targets.length === selectedTargets.length ? { ...captured, inputBasis: "published" as const } : null;
            return { selectedTargets, plan, workflow, runSettings, nextDraft, director, executionSnapshot };
    }

    private async executionOnlyBatchDiagnostics(snapshot: CanvasExecutionSnapshot): Promise<ProductionDiagnostic[]> {
        const cfg = this.db.getSetting("ai.config");
        const failures: ProductionDiagnostic[] = [];
        for (const target of snapshot.targets) {
            try {
                const route = resolveVideoEngineTarget(cfg,String(target.command.model || ""));
                if (!route) throw new Error("请选择固定且具备纯执行能力的模型");
                const effective = effectiveTargetInput(snapshot.project,target.nodeId,target.segmentId,snapshot.defaults);
                const refs = target.segmentId ? effective.references : target.command.references;
                const node = (snapshot.project.nodes as any[]).find(item => item.id === target.nodeId);
                const clips = node?.metadata?.segments || [];
                const source = target.segmentId ? h3PreviousClip(snapshot.project, target.nodeId, target.segmentId, clips[clips.findIndex((clip: any) => clip.id === target.segmentId) - 1]).previous : undefined;
                const count = (Array.isArray(refs) ? refs.length : 0) + (source?.tailFrameContinuation === true ? 1 : 0);
                const probe = await new CanvasEngineClient(route.baseUrl,route.token,5000).modelInfo(route.model,{referenceCount:count, executionOnly:true,image:target.command.mode==="image"});
                if (probe.dynamicRouting) throw new Error("请选择固定工作流，禁止使用 LLM 动态选流");
            } catch (error) {
                failures.push({code:"EXECUTION_ONLY_ROUTE_UNVERIFIED",path:"targets",targetId:target.id,message:(error as Error).message,severity:"error"});
            }
        }
        return failures;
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
        if (this.ownerKind==="episode" && agentEpisodeHeld(this.db.db,episodeId) && !input.executionOnly)
            throw new ProductionValidationError([{code:"EXECUTION_ONLY_MODE_REQUIRED",path:"executionOnly",message:"本集已有作者创作权，请明确使用 executionOnly=true",severity:"error"}]);
        const validationBase = this.get(episodeId);
        if (validationBase.archivedAt) throw new ProductionArchivedError(episodeId);
        assertSingleSourceStorage(validationBase);
        const prepared = this.batchCandidate(episodeId, validationBase, input);
        const strictConfig = input.executionOnly ? JSON.stringify(this.db.getSetting("ai.config")) : undefined;
        this.checkPublishedCompiler(prepared.director, input.inputBasis, prepared.selectedTargets);
        const shouldValidateSource = Boolean(prepared.director && this.checkEngine === assertDirectorEngine);
        if (prepared.director && !shouldValidateSource) this.checkDirector(prepared.director);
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
            if (input.executionOnly) {
                if (strictConfig !== JSON.stringify(this.db.getSetting("ai.config"))) throw new Error("EXECUTION_ONLY_INPUT_CHANGED: 渠道配置已改变，请重新预检");
                if (this.ownerKind==="episode") { assertNoActiveCreativeJobs(this.db.db,episodeId); holdAgentEpisode(this.db.db,episodeId); }
            }
            const { selectedTargets, plan, workflow, runSettings, nextDraft, director, executionSnapshot } = prepared;
            const now = new Date().toISOString();
            const productionRevision = nextDraft ? current.revision + 1 : current.revision;
            if (nextDraft) this.prepare("UPDATE episode_productions SET revision=?, draft_json=?, updated_at=? WHERE episode_id=?")
                .run(productionRevision, JSON.stringify(withoutDirectorProjection(nextDraft)), now, episodeId);
            this.prepare("INSERT INTO episode_production_batches (run_id, episode_id, idempotency_key, request_hash, version, source_revision, status, targets_json, plan_json, engine_json, settings_json, submitted_json, error, pause_requested, created_at, updated_at, execution_snapshot_json) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, '[]', NULL, 0, ?, ?, ?)")
                .run(input.runId, episodeId, input.idempotencyKey, requestHash, input.version, current.revision, JSON.stringify(selectedTargets), JSON.stringify(plan), input.inputBasis === "published" && director.engine ? JSON.stringify(director.engine) : null, JSON.stringify({ ...runSettings, workflow: { ...workflow, runScope: input.scope, currentWorkId: input.workId } }), now, now, executionSnapshot ? JSON.stringify(executionSnapshot) : null);
            const created = this.getBatch(episodeId, input.runId);
            if (!created) throw new Error("生产批次未被当前制作对象持久化");
            this.db.db.exec("COMMIT");
            this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { revision: productionRevision, publishedVersion: input.version, runId: input.runId, status: created!.status } });
            return created!;
        } catch (error) { try { this.db.db.exec("ROLLBACK"); } catch { /* Preserve the original failure after a completed transaction. */ } throw error; }
        };
        if (input.executionOnly) return (async () => {
            const snapshot = prepared.executionSnapshot!;
            const failures = await this.executionOnlyBatchDiagnostics(snapshot);
            if (failures.length) throw new ProductionValidationError(failures);
            if (shouldValidateSource) await this.validateSource(prepared.director!,"generate",undefined,true);
            return commitPrepared();
        })();
        if (shouldValidateSource) return this.validateSource(prepared.director!, "generate", undefined, input.inputBasis === "canvas").then(commitPrepared);
        return commitPrepared();
    }

    getBatch(episodeId: string, runId: string): ProductionBatch | null {
        const linked = this.linked(episodeId); if (linked) return linked.service.getBatch(linked.id, runId);
        this.episode(episodeId);
        const row = this.prepare("SELECT * FROM episode_production_batches WHERE episode_id=? AND run_id=?").get(episodeId, runId) as Record<string, any> | undefined;
        return row ? this.batchFromRow(row) : null;
    }

    /** Freeze only the exact selected output of a same-batch predecessor. A
     * parent can contain multiple Clips; its first media item proves nothing. */
    resolveCanvasContinuityDependency(id: string, runId: string, targetId: string, sourceTargetId: string, taskId: string): CanvasExecutionSnapshot {
        const linked = this.linked(id); if (linked) return linked.service.resolveCanvasContinuityDependency(linked.id, runId, targetId, sourceTargetId, taskId);
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const batch = this.getBatch(id, runId), snapshot = batch?.executionSnapshot;
            const target = snapshot?.targets.find(item => item.id === targetId);
            const dependency = target?.dependencies.find(dep => dep.kind === "continuation" && dep.targetId === sourceTargetId);
            const source = snapshot?.targets.find(item => item.id === sourceTargetId);
            const task = this.db.getTask(taskId);
            if (!snapshot || !target || !dependency || !source?.segmentId || source.nodeId !== dependency.nodeId || source.segmentId !== dependency.segmentId
                || task?.kind !== "canvas-h3-run" || task.status !== "succeeded" || task.input.projectId !== snapshot.canvasId
                || !batch!.submitted.some(item => item.id === sourceTargetId && item.taskId === taskId && item.nodeId === source.nodeId && item.segmentId === source.segmentId)) {
                throw new Error("本批次续接依赖或精确前置任务无效");
            }
            const event = this.db.listTaskEvents(taskId).findLast(event => event.payload.nodeId === source.nodeId && event.payload.segmentId === source.segmentId
                && ["clip_completed", "clip_reused", "specification_mismatch"].includes(event.type));
            const storageKey = event && String((event.payload.output as any)?.storageKey || "");
            if (!event || event.type === "specification_mismatch" || !storageKey) throw new Error("前置 Clip 缺少本轮正式收片回执");
            const live = this.db.getCanvasProject(snapshot.canvasId);
            const selectedNode = (live?.nodes as any[] || []).find(node => node.id === source.nodeId);
            const selection = (selectedNode?.metadata?.segments || []).find((clip: any) => clip.id === source.segmentId);
            const frozenNode = (snapshot.project.nodes as any[]).find(node => node.id === source.nodeId);
            const frozen = (frozenNode?.metadata?.segments || []).find((clip: any) => clip.id === source.segmentId);
            const receipt = selectedH3Take(selection);
            if (!selection || !frozen || selection.productionClipProjection?.targetId !== sourceTargetId.slice("segment:".length)
                || selection.status !== "success" || selection.parentTaskId || selection.runtimeTaskId || selection.firstPassReady || selection.inputOutdated
                || selection.resultStorageKey !== storageKey || (event.type === "clip_completed"
                    ? !receipt?.taskId || receipt.taskId !== event.payload.childTaskId
                    : !selection.generationLogId || selection.generationLogId !== frozen.generationLogId || !selection.cacheFingerprint || selection.cacheFingerprint !== event.payload.fingerprint)) {
                throw new Error("前置 Clip 尚无属于本轮任务的当前正式选片，不能接续旧视频");
            }
            const media = this.db.getMediaFile(storageKey);
            const sha256 = media?.mimeType.toLowerCase().startsWith("video/") ? selectedVideoArchiveDigest(media) : null;
            if (!sha256) throw new Error("前置 Clip 的已选视频归档不存在或内容已变化");
            const digests = (snapshot.project.canvasReferenceDigests || {}) as Record<string, string>;
            if ((dependency.taskId && (dependency.taskId !== taskId || dependency.storageKey !== storageKey || dependency.sha256 !== sha256))
                || (Object.hasOwn(digests, storageKey) && digests[storageKey] !== sha256)) throw new Error("冻结前置视频不可替换");
            const tailKey = exactH3TailFrameKey(selection);
            const tailMedia = tailKey && this.db.getMediaFile(tailKey);
            const tailSha = tailMedia && tailMedia.mimeType.toLowerCase().startsWith("image/") ? selectedVideoArchiveDigest(tailMedia) : null;
            if (tailSha && Object.hasOwn(digests, tailKey) && digests[tailKey] !== tailSha) throw new Error("冻结前置尾帧归档已变化");
            Object.assign(dependency, { taskId, storageKey, sha256 });
            snapshot.project.canvasReferenceDigests = { ...digests, [storageKey]: sha256, ...(tailSha ? { [tailKey]: tailSha } : {}) };
            // Preserve authored settings and boundary intent. Only the selected
            // runtime media is projected; stale anchors may be re-extracted by H3.
            Object.assign(frozen, { result: `/media/${encodeURIComponent(storageKey)}`, resultStorageKey: storageKey,
                generationLogId: selection.generationLogId, cacheFingerprint: selection.cacheFingerprint,
                status: "success", firstPassReady: false, inputOutdated: false, parentTaskId: undefined, runtimeTaskId: undefined,
                tailFrameAnchor: tailSha ? selection.tailFrameAnchor : undefined });
            this.prepare("UPDATE episode_production_batches SET execution_snapshot_json=? WHERE episode_id=? AND run_id=?").run(JSON.stringify(snapshot), id, runId);
            this.db.db.exec("COMMIT");
            return snapshot;
        } catch (error) { this.db.db.exec("ROLLBACK"); throw error; }
    }

    resolveCanvasDependency(id: string, runId: string, targetId: string, nodeId: string, taskId: string, storageKey: string): CanvasExecutionSnapshot {
        const linked = this.linked(id); if (linked) return linked.service.resolveCanvasDependency(linked.id, runId, targetId, nodeId, taskId, storageKey);
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            const batch = this.getBatch(id, runId), snapshot = batch?.executionSnapshot;
            const target = snapshot?.targets.find(target => target.id === targetId);
            const dependencies = target?.dependencies.filter(dependency => dependency.kind !== "continuation" && dependency.nodeId === nodeId);
            const task = this.db.getTask(taskId), media = this.db.getMediaFile(storageKey);
            if (!snapshot || !target || !dependencies?.length || !task || task.status !== "succeeded" || !media?.mimeType.toLowerCase().startsWith("image/")) throw new Error("前置任务或冻结依赖无效");
            const outputs = [...task.outputs, ...(Array.isArray(task.result?.media) ? task.result.media as any[] : [])];
            if (!outputs.some(output => output.storageKey === storageKey) || !dependencies.every(dep => batch!.submitted.some(item => item.id === dep.targetId && item.taskId === taskId))) throw new Error("媒体不属于本批次精确前置任务");
            const sha256 = promptHashBytes(media.filePath);
            const referenceDigests = (snapshot.project.canvasReferenceDigests || {}) as Record<string, string>;
            if ((media.sha256 && media.sha256 !== sha256) || (Object.hasOwn(referenceDigests, storageKey) && referenceDigests[storageKey] !== sha256)) {
                throw new Error(`前置图片归档已变化：${storageKey}`);
            }
            for (const dependency of dependencies) {
                if (dependency.taskId && (dependency.taskId !== taskId || dependency.storageKey !== storageKey
                    || (dependency.sha256 && dependency.sha256 !== sha256))) throw new Error("已解析依赖不可替换");
                Object.assign(dependency, { taskId, storageKey, sha256 });
            }
            // H3 planning/dispatch consume this same frozen digest map. Persist the
            // dependency's actual bytes even when the archive has no indexed digest.
            snapshot.project.canvasReferenceDigests = { ...referenceDigests, [storageKey]: sha256 };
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
        if (["succeeded", "failed", "retired", "cancelled"].includes(batch.status)) throw new Error(`生产运行已结束：${batch.status}`);
        if (batch.status === "paused" || batch.pauseRequested) return batch;
        const pending = batch.status === "pending";
        this.prepare("UPDATE episode_production_batches SET status=?, pause_requested=?, updated_at=? WHERE episode_id=? AND run_id=?")
            .run(pending ? "paused" : batch.status, pending ? 0 : 1, new Date().toISOString(), episodeId, runId);
        return this.notifyBatchControl(episodeId, runId);
    }

    resumeBatch(episodeId: string, runId: string): ProductionBatch {
        const linked = this.linked(episodeId); if (linked) return linked.service.resumeBatch(linked.id, runId);
        const batch = this.getBatch(episodeId, runId);
        if (!batch) throw new Error(`找不到生产运行 ${runId}`);
        if (batch.settings.parallelScenes && batch.status === "running" && batch.pauseRequested) {
            this.prepare("UPDATE episode_production_batches SET pause_requested=0, updated_at=? WHERE episode_id=? AND run_id=?").run(new Date().toISOString(), episodeId, runId);
            return this.notifyBatchControl(episodeId, runId);
        }
        if (!["paused", "pending", "awaiting_review"].includes(batch.status)) throw new Error(`该生产运行不能继续：${batch.status}`);
        if (this.get(episodeId).archivedAt) throw new ProductionArchivedError(episodeId);
        const settings = batch.settings;
        if (batch.executionSnapshot) {
            this.prepare("UPDATE episode_production_batches SET status='pending', pause_requested=0, settings_json=?, updated_at=? WHERE episode_id=? AND run_id=?").run(JSON.stringify(settings), new Date().toISOString(), episodeId, runId);
            return this.notifyBatchControl(episodeId, runId);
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
        return this.notifyBatchControl(episodeId, runId);
    }

    private notifyBatchControl(episodeId: string, runId: string): ProductionBatch {
        const batch = this.getBatch(episodeId, runId)!;
        this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: {
            revision: batch.sourceRevision, publishedVersion: batch.version, runId, status: batch.status, pauseRequested: batch.pauseRequested,
        } });
        return batch;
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
        const linked = this.linked(episodeId); if (linked) return linked.service.versionCompareList(linked.id);
        const counts = this.projectScope ? undefined : countClipVideoVersions(this.db, episodeId);
        const lookup = this.mediaDurationLookup();
        return this.rawVersionRows(episodeId).map((row) => {
            const clipVideoCount = counts?.get(row.version) ?? 0;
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
        const linked = this.linked(episodeId); if (linked) return linked.service.versionCompare(linked.id, v1, v2);
        const rows = this.rawVersionRows(episodeId);
        const fromRow = rows.find((row) => row.version === v1);
        const toRow = rows.find((row) => row.version === v2);
        if (!fromRow) throw new Error(`找不到制作稿版本 v${v1}`);
        if (!toRow) throw new Error(`找不到制作稿版本 v${v2}`);
        const clipVideos = this.projectScope ? undefined : readClipVideoVersions(this.db, episodeId, [v1, v2]);
        const lookup = this.mediaDurationLookup();
        return compareVersionSnapshots(episodeId, {
            version: v1, stage: fromRow.stage, createdAt: fromRow.created_at, snapshot: JSON.parse(fromRow.snapshot_json) as unknown, lookupMediaDurationMs: lookup,
        }, {
            version: v2, stage: toRow.stage, createdAt: toRow.created_at, snapshot: JSON.parse(toRow.snapshot_json) as unknown, lookupMediaDurationMs: lookup,
        }, clipVideos?.get(v1) ?? [], clipVideos?.get(v2) ?? []);
    }

    currentClipSummary(id: string) {
        const linked = this.linked(id);
        return captureCanvasClipSummary(this.db, linked ? { kind: "episode", id: linked.id } : { kind: this.ownerKind, id }, true);
    }
    currentClipVideos(id: string) { return this.currentClipSummary(id).clipVideos; }
    canvasPromptReady(id: string) { return this.currentClipSummary(id).promptReady; }

    /** The release table is episode-only; a standalone canvas can have the same ID. */
    clipVideosAtVersion(id: string, version: number) {
        const linked = this.linked(id);
        if (this.projectScope && !linked) return [];
        return readClipVideoVersions(this.db, linked?.id ?? id, [version]).get(version) ?? [];
    }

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

    private simulateEditedCandidate(episodeId: string, input: ProductionEdit, sceneRuntime = false, overwriteCompiledPromptTargets?: ReadonlySet<string>,
        prepareCanvas?: (record: ProductionRecord, commits: CanvasCommit[]) => void) {
        const canvasCommits: CanvasCommit[] = [];
        this.db.db.exec("BEGIN IMMEDIATE");
        try {
            this.writeTargetIdentity(episodeId, input.ops);
            const current = this.get(episodeId);
            if (current.archivedAt) throw new ProductionArchivedError(episodeId);
            if (input.expectedRevision != null && (input.expectedRevision > current.revision
                || input.orchestrationIntentHash && input.expectedRevision !== current.revision)) throw new ProductionConflictError(current);
            assertSingleSourceStorage(current);
            const history = new SourceHistory(this.db.db, { kind: this.ownerKind, id: episodeId });
            history.ensureBaseline(current.revision, current.draft.director?.source);
            // Preparation binds real nodes added by this same request. Validate against
            // the planned canvas before looking up those nodes, then roll everything
            // back (canvas ops, pending model handoff, receipts and deferred broadcasts).
            prepareCanvas?.(current, canvasCommits);
            const metadata = !sceneRuntime && !overwriteCompiledPromptTargets?.size && !prepareCanvas && isolatedMetadataEdit(input);
            if (metadata && metadata.type === "set_settings" && Object.hasOwn(metadata.patch, "directingRules") && current.revision !== input.expectedRevision) throw new ProductionConflictError(current);
            const candidate = metadata ? {
                draft: withEpisodeMetadata(current.draft, metadata), published: current.published,
                directPromptWrites: new Map<string, { prompt: string; sourceHash: string }>(),
                identityPicturePreview: undefined, pictureDiagnostics: [] as ProductionDiagnostic[],
            } : this.editedCandidate(episodeId, current, input, canvasCommits, sceneRuntime, undefined, overwriteCompiledPromptTargets);
            this.db.db.exec("ROLLBACK");
            return { ...candidate, metadataOnly: Boolean(metadata) };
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
        const referenceRecovery = (sourceCode === "prompt_subject_reference_conflict" || sourceCode === "shot_outfit_directive_conflict")
            && suggestedAction && typeof suggestedAction === "object" ? record(suggestedAction) : null;
        const sourceRecovery = error instanceof SubjectSourceError ? {
            ...(error.candidates ? { candidates: error.candidates } : {}), ...(error.resolution ? { resolution: error.resolution } : {}),
            nextAction: { action: "correct_source" as const, message: error.resolution ? "本次未提交：选择明确的共享来源或明确创建新的独立身份；修改输入须使用新的 operationId。" : error.message },
        } : {};
        return { ...sourceRecovery, ...(referenceRecovery ? { nextAction: { action: "correct_source" as const, tool: String(referenceRecovery.tool), input: record(referenceRecovery.input), message: String(referenceRecovery.message) } } : {}),
            message: message.slice(0, 400), opIndex: index, opType: type, ...(fieldPath ? { fieldPath } : {}), ...(unexpectedKeys.length ? { unexpectedKeys } : {}), ...(typeof sourceCode === "string" && sourceCode ? { code: sourceCode } : {}), ...(suggestedAction && typeof suggestedAction === "object" ? { suggestedAction } : {}) };
    }

    // Only a delayed ledger edit needs a previous snapshot. The receipt proves
    // what that owner saw at the requested revision; the active draft remains
    // authoritative. Missing/pruned history must never turn a stale edit into a replace.
    private continuityBaseline(episodeId: string, revision: number, current: ProductionRecord) {
        const tables = PRODUCTION_TABLES[this.ownerKind];
        const row = this.db.db.prepare(`SELECT r.receipt_json FROM production_operation_keys k
            JOIN ${tables.operations} r ON r.operation_id=k.operation_id AND r.request_hash=k.request_hash AND r.${tables.key}=k.owner_id
            WHERE k.owner_kind=? AND k.owner_id=? AND k.committed_revision=? LIMIT 1`)
            .get(this.ownerKind, episodeId, revision) as { receipt_json: StoredReceipt } | undefined;
        const snapshot = row && decodeReceipt<ProductionRecord>(row.receipt_json);
        const ledger = snapshot?.draft.director?.source.ledger as Record<string, any> | undefined;
        if (snapshot?.revision !== revision || snapshot.episodeId !== episodeId || ledger?.contract_version !== 2)
            throw new ProductionConflictError(current, "无法核对这次连续性修改的原始状态，请读取最新账本后核对。");
        return ledger;
    }

    private repairClipPromptTarget(episodeId: string, draft: EpisodeProductionData, shotId: string, canvasCommits: CanvasCommit[]) {
        if (!draft.director || !isSubjectPromptAssembly(draft.director.source) || this.isSharedAssetCanvas(episodeId)) return;
        const groups = draft.clipGroups.filter(group => group.shotIds.includes(shotId));
        if (groups.length !== 1) throw new Error(`Shot ${shotId} 未唯一归属正式 Clip，请先核对源稿镜头分组`);
        const [group] = groups;
        const timing = sourceClipTiming(draft.director.source, group);
        if (!timing) throw new Error(`正式 Clip ${group.id} 的镜头时长不完整`);
        const owner = { kind: this.ownerKind, id: episodeId };
        let canvasId = this.episodeInfo(episodeId).canvasId;
        if (!canvasId && owner.kind === "episode") canvasId = ensureProductionCanvas(this.db, "episode", episodeId, undefined, true).project.id;
        const canvas = canvasId && this.db.getCanvasProject(canvasId);
        if (!canvas) return;
        const targets = new Set([group.id]);
        const current = segmentExecutionIndex(canvas.nodes, owner, { targetIds: targets });
        if (current.ambiguous.has(group.id)) throw new Error(`正式 Clip ${group.id} 在画布上有多个落点，请先核对归属`);
        const row = current.byTarget.get(group.id);
        if (row) {
            group.nodeId = row.nodeId;
            group.segmentId = row.segmentId;
            if (matchesSourceClipTiming(row.clip, timing)) return;
        } else {
            // Do not write through a physical address inherited from a different
            // source target. Give this target its own execution identity.
            const sceneIds = productionSceneIdsForShots(productionSceneEntries(draft.director.source), group.shotIds);
            group.nodeId = sceneIds.length === 1 ? existingProductionSceneH3NodeId(canvas, draft, owner, sceneIds[0])
                || productionLayoutStableId("production-h3-scene", owner.id, sceneIds[0]) : productionLayoutStableId("production-h3", owner.id);
            group.segmentId = productionLayoutStableId("clip", owner.id, group.id);
            const targetNode = clipRows(canvas.nodes).find(node => node.id === group.nodeId);
            if (targetNode && (targetNode.type !== "minimax-h3:video" || targetNode.metadata?.productionArchiveLabel
                || targetNode.metadata?.productionOwnerId !== owner.id || targetNode.metadata?.productionOwnerKind !== owner.kind
                || clipRows(targetNode.metadata?.segments).some(clip => clip.id === group.segmentId)))
                throw new Error(`正式 Clip ${group.id} 的画布落点冲突`);
        }
        const occupied = this.targetOccupancy(episodeId, [group.id]);
        if (occupied.length) throw new Error("Clip 正在执行任务，请在任务结束后重组");
        const h3Defaults = record(this.db.getSetting("plugin:minimax-h3:defaults:v1"));
        const layout = compileProductionLayout({ canvasId: canvas.id, owner, production: draft, project: canvas,
            previous: this.db.getProductionLayoutPlan(canvas.id), h3Defaults });
        const { operations } = clipInputOperations(canvas, draft, layout, h3Defaults, targets, targets, undefined, undefined,
            undefined, aiConfigMaxAudiosResolver(this.db.getSetting("ai.config")), this.db.resolveEpisodeChapterNumbers(episodeId),
            { targets, freshTargets: row ? undefined : targets });
        const projected = operations.length ? this.db.applyCanvasProjectOperations(canvas.id, Number(canvas.revision), operations, {
            runtimeWrite: true, withinTransaction: true, deferredCommits: canvasCommits,
            source: { kind: "system", clientId: "production:align-clip-prompt-target", label: "对齐正式 Clip 镜头分组" },
        }).project : canvas;
        const repaired = segmentExecutionTargets(projected.nodes, owner, { targetIds: targets }).get(group.id);
        if (!repaired || !matchesSourceClipTiming(repaired.clip, timing)) throw new Error(`无法对齐正式 Clip ${group.id} 的画布落点`);
        group.nodeId = repaired.nodeId;
        group.segmentId = repaired.segmentId;
    }

    /** Timing is a deterministic storyboard projection; it never rewrites prose. The prompt's
     *  formal shot-boundary timecodes are part of that projection, so a duration edit keeps
     *  the saved prompt submittable without asking the author to re-type timecodes. */
    private syncPatchedClipTiming(draft: EpisodeProductionData, context: EditContext, shotIds: ReadonlySet<string>) {
        const canvasId = context.canvasId(), canvas = canvasId && this.db.getCanvasProject(canvasId);
        if (!canvas) return;
        const groups = draft.clipGroups.filter(group => group.shotIds.some(id => shotIds.has(id)));
        if (!groups.length) return;
        const index = segmentExecutionIndex(canvas.nodes, context.owner, { targetIds: new Set(groups.map(group => group.id)) });
        const operations: CanvasOperation[] = [];
        for (const group of groups) {
            const live = index.byTarget.get(group.id);
            if (!live || index.ambiguous.has(group.id) || live.clip.sourceShotId !== group.shotIds.join("~")) continue;
            const timing = sourceClipTiming(draft.director!.source, group);
            if (!timing || matchesSourceClipTiming(live.clip, timing)) continue;
            const resyncedPrompt = resyncClipPromptSchedule(draft.director!.source, group.id, String(live.clip.prompt || ""));
            operations.push({ type: "update_h3_segment", nodeId: live.nodeId, segmentId: live.segmentId, patch: {
                duration: timing.duration, storyboardShots: timedStoryboardSlots(timing, live.clip.storyboardShots),
                ...(resyncedPrompt ? { prompt: resyncedPrompt } : {}),
                ...(live.clip.resultStorageKey || live.clip.result ? { inputOutdated: true } : {}),
            } });
        }
        if (operations.length) this.db.applyCanvasProjectOperations(canvas.id, Number(canvas.revision), operations, {
            runtimeWrite: true, withinTransaction: true, deferredCommits: context.canvasCommits,
            source: { kind: "system", clientId: "production:clip-timing", label: "同步 Clip 镜头时长" },
        });
    }

    private editedCandidate(episodeId: string, record: ProductionRecord, input: ProductionEdit, canvasCommits: CanvasCommit[], sceneRuntime = false, onStage?: (name: string, durationMs: number) => void, overwriteCompiledPromptTargets?: ReadonlySet<string>) {
        const measure = <T>(name: string, action: () => T): T => {
            const startedAt = performance.now();
            try { return action(); }
            finally { onStage?.(name, Math.round(performance.now() - startedAt)); }
        };
        const archiveCanvasId=this.episodeInfo(episodeId).canvasId;
        const archiveCanvas=archiveCanvasId ? this.db.getCanvasProject(archiveCanvasId) : undefined;
        const archiveOwner={kind:this.ownerKind,id:episodeId};
        const archivedTargets=archiveCanvas?[...segmentExecutionTargets(archiveCanvas.nodes,archiveOwner)].filter(([,row])=>row.clip.archived===true).map(([id])=>id):[];
        const archiveBasis=(data:EpisodeProductionData,id:string)=>{
            const group=data.clipGroups.find(g=>g.id===id);
            const director=data.director,source=director?.source;
            const ids=new Set(group?.shotIds??[]);
            const segment=clipRows(source?.segments).find(row=>row.id===id);
            const {state:_runtime,...creativeSegment}=segment??{};
            return canonicalProduction({membership:group?.shotIds,segment:creativeSegment,
                shots:clipRows(source?.shots).filter(row=>ids.has(row.id)),shotInputs:[...ids].map(shot=>director?.shotInputs?.[shot]),
                keyframes:[...ids].map(shot=>data.keyframes[shot]),legacyShots:data.shots.filter(shot=>ids.has(shot.id)),
                incoming:input.ops.every(op=>op.type==="set_director_boundary") ? undefined : (director?.boundaries??[]).filter(b=>b.to===id)});
        };
        const archivedBases=new Map(archivedTargets.map(id=>[id,archiveBasis(record.draft,id)]));
        const draft = measure("candidate_draft_clone", () => structuredClone(record.draft));
        const published = record.published ? measure("candidate_published_clone", () => structuredClone(record.published)) : null;
        const addressedEdits = input.ops.filter(isAddressedClipEdit);
        const addressed = addressedEdits[0];
        const mixed = addressed && input.ops.length > 1;
        let priorClip: { project: Record<string, unknown>; clip: Record<string, unknown> } | undefined;
        const promptIndex = mixed && input.ops.at(-1)?.type === "set_director_clip_prompt" ? input.ops.length - 1 : -1;
        const owner = { kind: this.ownerKind, id: episodeId };
        const workspace = input.workspaceClipBases ? validateWorkspaceEdit(this.db, record, owner, this.episodeInfo(episodeId).canvasId, input) : undefined;
        const workspaceTargets = workspace?.targets;
        const sceneBatchOps = isWorkspaceSceneBatch(input) ? input.ops.filter(op=>op.type==="set_segment_scene_reference") : [];
        const sceneBatch = sceneBatchOps.length && workspace && owner.kind==="episode" && record.draft.director
            ? makeSceneBatchContext(workspace.project, owner as {kind:"episode";id:string}, sceneBatchOps, record.draft.director,
                op => resolveSceneReferenceChoice(this, episodeId, record.draft.director!, op, workspace.project))
            : undefined;
        if(sceneBatch){
            const occupied=this.targetOccupancy(episodeId,sceneBatchOps.map(op=>op.segmentId));
            if(occupied.length)throw Error("CLIP_DELETE_TARGET_OCCUPIED: "+occupied.map(item=>item.targetId+":"+item.status).join("；"));
        }
        if (addressed) {
            // Only a standalone ordinary reference edit carries a compare-and-swap value
            // for both its source policy and the visible Clip. Other edits retain the full fence.
            const scoped = !mixed && addressed.type === "set_segment_reference_policy" && !!addressed.referenceBaseline;
            if (input.expectedRevision === undefined || record.revision < input.expectedRevision
                || !scoped && record.revision !== input.expectedRevision) throw new ProductionConflictError(record);
            if (input.adoptions) rejectClipEditScope("H3 Clip 编辑不能与采纳混批");
        }
        if (mixed) {
            const address = addressed.canvasEdit!;
            const targetId = addressed.segmentId;
            const canvas = this.episodeInfo(episodeId).canvasId === address.projectId ? this.db.getCanvasProject(address.projectId) : null;
            const group = draft.clipGroups.find(item => item.id === targetId);
            const anchor = canvas && segmentExecutionIndex(canvas.nodes, owner, { targetIds: new Set([targetId]) }).byTarget.get(targetId);
            if (!group || !anchor || anchor.nodeId !== address.nodeId || anchor.segmentId !== address.segmentId)
                rejectClipEditScope("画布 Clip 和源稿必须使用同一个正式落点");
            priorClip = { project: canvas!, clip: structuredClone(anchor.clip) };
            if (Number(canvas!.revision) !== address.expectedCanvasRevision)
                throw Object.assign(new Error("画布版本已变化，请刷新后重试"), { code: "CLIP_CANVAS_REVISION_CHANGED" });
            const localShots = new Set(group.shotIds);
            const pairedPrompt = input.ops[promptIndex];
            const editIndex = input.ops.indexOf(addressed);
            if (addressedEdits.length !== 1 || editIndex !== (promptIndex < 0 ? input.ops.length - 1 : promptIndex - 1)
                || input.ops.slice(0, editIndex).some(op => !isLocalClipSourcePatch(op, localShots))
                || addressed.type === "replace_director_clip_storyboard" && (!addressed.patch
                    || addressed.shots.some(shot => !localShots.has(String(shot.id || "")))))
                rejectClipEditScope("请按顺序提交同一 Clip 的 Shot 补丁、一项 H3 参考或分镜编辑，以及可选的最终完整提示词");
            if (pairedPrompt && pairedPrompt.type === "set_director_clip_prompt"
                && (!pairedPrompt.prompt || pairedPrompt.replacements
                    || (pairedPrompt.shotId ? !localShots.has(pairedPrompt.shotId)
                        : pairedPrompt.nodeId !== address.nodeId || pairedPrompt.segmentId !== address.segmentId)
                    || (pairedPrompt.canvasRevision !== undefined && pairedPrompt.canvasRevision !== address.expectedCanvasRevision)
                    || (pairedPrompt.expectedRevision !== undefined && pairedPrompt.expectedRevision !== address.expectedCanvasRevision)))
                rejectClipEditScope("最终提示词须是同一 Clip 的完整正文，且预期画布版本与本批基线一致");
        }
        // Prompt-only batches may carry one shared checkout canvas revision. Validate
        // the explicit fence once before any op writes; internal per-Clip writes
        // naturally increment it. Per-target checkout digests remain exact CAS.
        const promptOnlyBatch = input.ops.length > 1 && input.ops.every(op => op.type === "set_director_clip_prompt");
        let promptBatchRevision: number | undefined;
        if (promptOnlyBatch) {
            const canvasId = this.episodeInfo(episodeId).canvasId;
            const revision = canvasId ? this.db.getCanvasProjectRevision(canvasId) : undefined;
            for (const op of input.ops) if (op.type === "set_director_clip_prompt" && !op.expectedPromptBasis) {
                const fences = [op.canvasRevision, ...(op.replacements ? [op.expectedRevision] : [])].filter(value => value !== undefined);
                if (fences.some(fence => fence !== revision))
                    throw Object.assign(new Error("画布版本已变化，请核对当前正文后再保存"),{code:"CLIP_CANVAS_REVISION_CHANGED"});
            }
            if (revision != null) promptBatchRevision = revision;
        }
        const revisions = { baseRevision: input.expectedRevision ?? record.revision, currentRevision: record.revision };
        const allowMissingSourceEntityCreate = revisions.baseRevision >= revisions.currentRevision;
        const directPromptWrites = new Map<string, { prompt: string; sourceHash: string }>();
        const selectionDiagnostics: ProductionDiagnostic[] = [];
        const context: EditContext = {
            db: this.db, owner, sourceVersion: record.publishedVersion, sceneReferenceBatch: sceneBatch,
            canvasCommits, sceneRuntime, overwriteCompiledPromptTargets, allowMissingSourceEntityCreate,
            ...(promptIndex >= 0 && addressed ? { supersededClipPromptTarget: addressed.segmentId,
                ...(addressed.type === "replace_director_clip_storyboard" ? { storyboardPromptBase: priorClip?.clip } : {}) } : {}),
            productionRevision: record.revision,
            hasClipHistory: targetId => {
                if (this.ownerKind === "episode" && this.db.db.prepare(
                    "SELECT 1 FROM clip_video_versions WHERE episode_id=? AND clip_id=? AND kind='video' UNION ALL SELECT 1 FROM clip_release_selections WHERE episode_id=? AND clip_id=? LIMIT 1",
                ).get(episodeId, targetId, episodeId, targetId)) return true;
                if (!record.publishedVersion) return false;
                // A new Clip may be added after its neighbors were published. Verify
                // all frozen releases; a removed Clip or missing history is not a first write.
                if (published?.clipGroups.some(group => group.id === targetId)) return true;
                const row = this.prepare(`SELECT count(*) AS total,
                    sum(EXISTS(SELECT 1 FROM json_each(COALESCE(json_extract(snapshot_json, '$.director.source.segments'),
                        json_extract(snapshot_json, '$.clipGroups'))) WHERE json_extract(value,'$.id')=?)) AS matched
                    FROM episode_production_versions WHERE episode_id=?`).get(targetId, episodeId) as {total: number; matched: number};
                return row.total !== record.publishedVersion || Boolean(row.matched);
            },
            canvasId: () => this.episodeInfo(episodeId).canvasId,
            canvasNode: nodeId => this.canvasNode(episodeId, nodeId),
            repairClipPromptTarget: (data, shotId) => this.repairClipPromptTarget(episodeId, data, shotId, canvasCommits),
            noteClipPromptWrite: (targetId, prompt, sourceHash) => directPromptWrites.set(targetId, { prompt, sourceHash }),
            assertTargetsIdle: (kind, targets) => {
                const occupied = this.targetOccupancy(episodeId, targets);
                if (occupied.length) throw new Error(`${kind}_DELETE_TARGET_OCCUPIED: ${occupied.map(item => `${item.targetId}:${item.status}`).join("；")}`);
            },
            planMediaProductionMode: () => this.planMediaProductionMode(episodeId),
            assertPlanningTopic: action => this.assertPlanningTopic(episodeId, action),
            mediaHash: promptHashBytes,
        };
        const history = new SourceHistory(this.db.db, context.owner);
        let directorProjectionDirty = false, lastProjectionOperation = -1;
        const changedTimingShots = new Set<string>();
        const flushDirectorProjection = () => {
            if (!directorProjectionDirty) return;
            const operation = input.ops[lastProjectionOperation];
            try {
                measure("deferred_director_projection", () => projectDirector(draft));
                if (changedTimingShots.size && draft.director && isSubjectPromptAssembly(draft.director.source)) {
                    this.syncPatchedClipTiming(draft, context, changedTimingShots);
                    changedTimingShots.clear();
                }
            } catch (error) {
                if (error instanceof ProductionValidationError) throw error;
                console.error("[edit-op-error] op=", operation?.type, "index=", lastProjectionOperation, "msg=", error instanceof Error ? error.message : String(error), "\nSTACK=", error instanceof Error ? (error.stack || "") : "");
                throw new ProductionValidationError([{ code: "INVALID_OPERATION", ...this.editOperationFailure(operation, lastProjectionOperation, error), path: `request.ops.${lastProjectionOperation}`, targetId: operation && "id" in operation ? String(operation.id) : undefined, severity: "error" }]);
            }
            directorProjectionDirty = false;
        };
        let ledgerBase: Record<string, any> | undefined;
        for (const [index, original] of input.ops.entries()) {
            let operation = original;
            const ledger = draft.director?.source.ledger as Record<string, any> | undefined;
            if (operation.type === "edit_director_continuity" && ledger?.contract_version === 2) {
                const stale = revisions.baseRevision < revisions.currentRevision;
                if (stale) {
                    ledgerBase ??= this.continuityBaseline(episodeId, revisions.baseRevision, record);
                    operation = { ...operation, changes: rebaseContinuityChanges(operation.changes, ledgerBase, ledger, () => {
                        throw new ProductionConflictError(record, "同一条连续性记录已被修改或删除，请核对当前账本后再保存。");
                    }) };
                }
                if (occupiedContinuityFrame(operation.changes, clipRows(ledger.events))) {
                    const message = "同一状态在该镜头的这一帧已有变化，请调整发生时刻或修改已有事件。";
                    if (stale) throw new ProductionConflictError(record, message);
                    throw new ProductionValidationError([{ code: "EVENT_ANCHOR_OCCUPIED", path: `request.ops.${index}.changes`, message, severity: "error" }]);
                }
            }
            try {
                if (history.skipStaleDelete(operation, revisions)) continue;
                if (operation.type === "patch_director_source" && operation.id && !allowMissingSourceEntityCreate && draft.director) {
                    history.restoreMissing(draft.director, { type: operation.entity, id: operation.id }, revisions);
                }
                const deferProjection = defersProjection(operation);
                if (directorProjectionDirty && !deferProjection) flushDirectorProjection();
                const sourceTimingShot = operation.type === "patch_director_source" && operation.entity === "shot" && operation.id
                    && Object.hasOwn(operation.patch, "duration_frames") ? operation.id : undefined;
                const durationBefore = sourceTimingShot ? clipRows(draft.director?.source.shots).find(shot => shot.id === sourceTimingShot)?.duration_frames : undefined;
                if (mixed && isAddressedClipEdit(operation)) {
                    // Its requested baseline was verified before the first write. Only
                    // this transaction's own source projection can have advanced it.
                    const canvas = operation.canvasEdit!;
                    operation = { ...operation, canvasEdit: { ...canvas, expectedCanvasRevision: Number(this.db.getCanvasProjectRevision(canvas.projectId)) } };
                } else if (mixed && index === promptIndex && operation.type === "set_director_clip_prompt") {
                    const address = addressed.canvasEdit!;
                    const project = this.db.getCanvasProject(address.projectId);
                    const live = project && segmentExecutionIndex(project.nodes, owner,
                        { targetIds: new Set([addressed.segmentId]) }).byTarget.get(addressed.segmentId);
                    if (!live || live.nodeId !== address.nodeId || live.segmentId !== address.segmentId)
                        rejectClipEditScope("最终提示词的正式画布落点在编辑期间发生了变化");
                    const base = context.storyboardPromptBase;
                    const oldBody = authoredClipBody(priorClip!.project, priorClip!.clip, base
                        ? promptWithoutOwnedStoryboardCues(base) : String(priorClip!.clip.prompt || ""));
                    const authoredBody = base ? promptWithoutOwnedStoryboardCues({ ...base, prompt: operation.prompt }) : operation.prompt!;
                    const newBody = authoredClipBody(priorClip!.project, priorClip!.clip, authoredBody);
                    const sameBody = Boolean(oldBody) && oldBody.replace(/\s+/gu, " ") === newBody.replace(/\s+/gu, " ");
                    const ordinals = sameBody
                        ? new Set([...noDialogue(oldBody).matchAll(/<Picture\s+(\d+)\s*>/giu)].map(match => Number(match[1])))
                        : retainedPictureOrdinals(oldBody, newBody);
                    if (ordinals.size) {
                        const oldMap = compileReferenceSubmission(priorClip!.project, { ...priorClip!.clip, prompt: "" });
                        const newMap = compileReferenceSubmission(project!, { ...live.clip, prompt: "" });
                        for (const ordinal of ordinals) {
                            const oldBinding = oldMap.references.find(ref => ref.mediaType === "image" && ref.ordinal === ordinal);
                            const newBinding = newMap.references.find(ref => ref.mediaType === "image" && ref.ordinal === ordinal);
                            const oldOwner = oldMap.subjectMap.find(row => row.pictures.includes(ordinal));
                            const newOwner = newMap.subjectMap.find(row => row.pictures.includes(ordinal));
                            if (oldBinding?.id !== newBinding?.id || oldOwner?.id !== newOwner?.id)
                                throw Object.assign(new Error(`CLIP_PICTURE_CONFLICT: <Picture ${ordinal}>（原主体 ${oldOwner?.id || "无"}）的绑定已变化，请修改最终正文中的引用`),
                                    { code: "CLIP_PICTURE_CONFLICT" });
                        }
                    }
                    if (sameBody) {
                        const rebased = remapEditedClipPictureTags(project!, { ...priorClip!.clip, prompt: oldBody }, live.clip);
                        if (rebased !== oldBody) throw Object.assign(new Error("CLIP_PICTURE_CONFLICT: 图片编号或主体已变化，请在最终正文中确认正确的引用"), { code: "CLIP_PICTURE_CONFLICT" });
                    }
                    const finalReferences = compileReferenceSubmission(project!, { ...live.clip, prompt: authoredBody }, { strictAuthoredReferences: true });
                    const unavailable = finalReferences.issues.find(issue => issue.code === "prompt_reference_missing" && /\bPicture\s+\d+/iu.test(issue.message));
                    if (unavailable) throw Object.assign(new Error(unavailable.message), { code: "CLIP_PICTURE_CONFLICT" });
                    // Bind to the already-checked physical address; the Shot path can
                    // repair/create targets and is intentionally unnecessary here.
                    operation = { ...operation, shotId: undefined, nodeId: address.nodeId, segmentId: address.segmentId,
                        canvasRevision: Number(this.db.getCanvasProjectRevision(address.projectId)) };
                }
                if (workspaceTargets && operation.type === "set_director_clip_prompt") {
                    // The complete initial scope was compared while holding the write transaction.
                    // Source edits in this same transaction intentionally change the old basis.
                    const {nodeId,segmentId} = operation;
                    const base = input.workspaceClipBases!.find(item => item.nodeId === nodeId && item.segmentId === segmentId)!;
                    const speech = formalClipSpeechIssue(draft.director?.source, base.targetId, operation.prompt!);
                    if (speech) throw new ProductionValidationError([{code:speech.code,path:"request.ops."+index,targetId:base.targetId,severity:"error",message:speech.message}]);
                    const {expectedPromptBasis: _baseline, ...verified} = operation;
                    operation = verified;
                }
                if (promptOnlyBatch && promptBatchRevision !== undefined && operation.type === "set_director_clip_prompt" && !operation.expectedPromptBasis) {
                    const canvasId = this.episodeInfo(episodeId).canvasId;
                    const revision = canvasId ? this.db.getCanvasProjectRevision(canvasId) : undefined;
                    if (revision != null) operation = {...operation,
                        ...(operation.canvasRevision !== undefined ? {canvasRevision:revision} : {}),
                        ...(operation.replacements && operation.expectedRevision !== undefined ? {expectedRevision:revision} : {})};
                }
                const applied = operation;
                measure(`operation_${applied.type}`, () => {
                    if (applied.type === "restore_archived_scene_results") {
                        if (!published) throw new Error("尚无发布版本，不能核验迁移前 H3 结果");
                        this.restoreArchivedSceneResults(episodeId, record, draft, published, applied, input.operationId, canvasCommits);
                    } else if (applied.type === "select_director_result") {
                        const diagnostic = this.selectDirectorResult(episodeId, draft, applied, input.operationId, canvasCommits, (targetId, prompt, sourceHash) => directPromptWrites.set(targetId, { prompt, sourceHash }));
                        if (diagnostic) selectionDiagnostics.push(diagnostic);
                    } else if (applied.type === "set_final_cutpoint_review") {
                        const director = draft.director;
                        const canvasId = this.episodeInfo(episodeId).canvasId;
                        const project = canvasId ? this.db.getCanvasProject(canvasId) : null;
                        if (!director || !project) throw new Error("切点复核需要当前制作稿和画布");
                        const ordered = clipRows(director.source.segments).map(row => row.id);
                        const leftIndex = ordered.indexOf(applied.left.targetId);
                        const targets = segmentExecutionTargets(project.nodes, context.owner);
                        if (leftIndex < 0 || ordered[leftIndex + 1] !== applied.right.targetId ||
                            [applied.left, applied.right].some(side => {
                                const live = targets.get(side.targetId);
                                return !live || live.nodeId !== side.nodeId || live.segmentId !== side.segmentId
                                    || live.clip.resultStorageKey !== side.storageKey
                                    || (selectedH3Take(live.clip)?.generationLogId || live.clip.generationLogId || "") !== side.generationLogId;
                            })) throw new ProductionValidationError([{
                                code: "CUTPOINT_INPUT_CHANGED", severity: "error", path: `request.ops.${index}`,
                                message: "切点顺序或视频版本已变更，请刷新后复核当前版本",
                            }]);
                        const { left, right, decision } = applied;
                        const verifiedSide = (side: typeof left) => {
                            const media = this.db.getMediaFile(side.storageKey);
                            const sha256 = media?.mimeType.startsWith("video/") ? selectedVideoArchiveDigest(media) : null;
                            const durationMs = Number(media?.durationMs || 0);
                            const target=targets.get(side.targetId);
                            if (!target || !canvasId) return null;
                            const provenance=selectedClipProvenance(this.db,{episodeId,projectId:canvasId,targetId:side.targetId,nodeId:side.nodeId,segmentId:side.segmentId,clip:target.clip});
                            return provenance.eligible && sha256 && Number.isFinite(durationMs) && durationMs > 0 ? { ...side, sha256, durationMs,
                                ...(provenance.takeVersion ? {takeVersion:provenance.takeVersion,takeSha256:provenance.takeSha256}: {}) } : null;
                        };
                        const leftMedia = verifiedSide(left), rightMedia = verifiedSide(right);
                        const liveBasis = leftMedia && rightMedia ? currentCutpointBasis(director, leftMedia, rightMedia) : undefined;
                        if (applied.expectedEvidenceBasis && applied.expectedEvidenceBasis !== liveBasis) throw new ProductionValidationError([{
                            code: "CUTPOINT_INPUT_CHANGED", severity: "error", path: `request.ops.${index}`,
                            message: "切点媒体或导演意图已变化，请重新查看实际片段后复核",
                        }]);
                        // Legacy clients may record an observation, but cannot claim exact media evidence.
                        const evidenceBasis = applied.expectedEvidenceBasis ? liveBasis : undefined;
                        director.workflow.finalCutpointReviews = [
                            ...(director.workflow.finalCutpointReviews ?? []).filter(row => row.left.targetId !== left.targetId || row.right.targetId !== right.targetId),
                            { left, right, decision, ...(evidenceBasis ? { evidenceBasis } : {}) },
                        ];
                    } else if (applied.type === "review_director_asset") {
                        const asset = draft.director?.assets[applied.assetId];
                        if (applied.version === 0 && asset?.generationTaskId) {
                            const task = this.db.getTask(String(asset.generationTaskId));
                            const media = this.db.getMediaFile(applied.storageKey);
                            const outputs = task ? [...task.outputs, ...(Array.isArray(task.result?.media) ? task.result.media as any[] : [])] : [];
                            if (!task || task.status !== "succeeded" || task.nodeId !== applied.nodeId || asset.nodeId !== applied.nodeId || asset.storageKey !== applied.storageKey
                                || draft.director!.sourceHash !== applied.sourceHash || !outputs.some(output => output.storageKey === applied.storageKey) || !media || promptHashBytes(media.filePath) !== applied.sha256) throw new Error("审核对象与本次成功归档任务不一致");
                            Object.assign(asset, { status: applied.verdict, evidence: applied.evidence, sha256: applied.sha256 });
                        } else {
                            if (!published) throw new Error("当前素材缺少可核验的生成来源");
                            this.applyDirectorAssetReview(episodeId, draft, published, applied, record.publishedVersion);
                        }
                    } else {
                        if (applied.type === "delete_director_asset") {
                            const active = this.listBatches(episodeId).find(batch => ["pending", "running", "paused", "awaiting_review"].includes(batch.status) && batch.targets.includes(`asset:${applied.id}`));
                            if (active) throw new Error(`ASSET_RUN_ACTIVE: 资产正被生产批次 ${active.runId} 使用`);
                        }
                        applyDraftOperation(draft, applied, context);
                    }
                });
                if (sourceTimingShot && durationBefore !== clipRows(draft.director?.source.shots).find(shot => shot.id === sourceTimingShot)?.duration_frames)
                    changedTimingShots.add(sourceTimingShot);
                if (deferProjection) { directorProjectionDirty = true; lastProjectionOperation = index; }
            } catch (error) {
                if (error instanceof ProductionValidationError) throw error;
                if (["BASE_HISTORY_UNAVAILABLE", "CLIP_CANVAS_REVISION_CHANGED"].includes(String((error as { code?: string })?.code || ""))) throw error;
                console.error("[edit-op-error] op=", operation?.type, "index=", index, "msg=", error instanceof Error ? error.message : String(error), "\nSTACK=", error instanceof Error ? (error.stack || "") : "");
                throw new ProductionValidationError([{ code: "INVALID_OPERATION", ...this.editOperationFailure(operation, index, error), path: `request.ops.${index}`, targetId: "id" in operation ? String(operation.id) : undefined, severity: "error" }]);
            }
        }
        // Check the final candidate, allowing atomic repartition + timing edits.
        // Old unrelated overlength segments remain editable without forcing migration.
        if (draft.director && isSubjectPromptAssembly(draft.director.source)) {
            const overlong = changedOverlongClips(record.draft.director?.source, draft.director.source);
            if (overlong.length) throw new ProductionValidationError(overlong.map(({id,seconds})=>({
                code:"CLIP_DURATION_OUT_OF_RANGE",path:"director.source.segments",targetId:id,severity:"error",
                message:`Clip ${id} 时长 ${seconds.toFixed(2)} 秒超过 15 秒上限，请拆段；未写入任何修改`,
            })));
        }
        flushDirectorProjection();
        const sceneBatchReceipt=sceneBatch
            ? measure("scene_reference_batch_projection",()=>finishSceneReferenceBatch(draft,sceneBatch,this.db,owner as {kind:"episode";id:string},canvasCommits,sceneBatchOps))
            : undefined;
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
            invalidateStructure(draft.director);
        }
        const previousSource = record.draft.director?.source;
        const hasLegacyTimelineBackfill = draft.director && measure("legacy_timeline_backfill", () => (!record.draft.director || fingerprint(previousSource) !== fingerprint(draft.director!.source))
            && this.defaultMissingShotTimeline(draft.director!.source as Record<string, any>));
        if (hasLegacyTimelineBackfill && draft.director) {
            invalidateStructure(draft.director);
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
        const pictureDiagnostics: ProductionDiagnostic[] = [];
        let identityPicturePreview: IdentityPicturePreview | undefined;
        if (draft.director) {
            if (isSubjectPromptAssembly(draft.director.source)) {
                const identitySuggestions = input.ops.flatMap(op => op.type === "apply_director_identity_picture_suggestions" ? op.suggestions : []);
                const strictEditBindingIds = new Set(identitySuggestions.map(suggestion => suggestion.pictureBindingId));
                const editBindingIds = changedSubjectPictureClaims(record.draft.director?.source, draft.director.source, input.ops);
                for (const id of strictEditBindingIds) editBindingIds.add(id);
                if (editBindingIds.size) {
                    const strictAssets = new Set<string>();
                    if (strictEditBindingIds.size) {
                        const selectionByAsset = new Map<string, string>();
                        const ambiguousAssets = new Set<string>();
                        for (const subject of clipRows(draft.director.source.subject_registry)) for (const binding of clipRows(subject.pictureBindings)) {
                            const assetId = String(binding.assetId || binding.id);
                            const signature = fingerprint([binding.sourceNode, binding.selection]);
                            const prior = selectionByAsset.get(assetId);
                            if (prior && prior !== signature) ambiguousAssets.add(assetId);
                            selectionByAsset.set(assetId, signature);
                            if (strictEditBindingIds.has(String(binding.id))) strictAssets.add(assetId);
                        }
                        for (const assetId of strictAssets) if (ambiguousAssets.has(assetId))
                            throw new ProductionValidationError([{ code: "IDENTITY_SUGGESTION_ASSET_AMBIGUOUS", path: "source.subject_registry",
                                targetId: assetId, message: "同一资产键对应不同图片来源；请先核对图片绑定，未应用本批建议", severity: "error" }]);
                    }
                    const resolved = this.resolveSubjectPictureInputs(episodeId, draft.director, [], false, undefined, pictureDiagnostics, { editBindingIds, strictEditBindingIds });
                    // Persist only the exact newly selected media, not the rest of the resolver's copy.
                    for (const assetId of strictAssets) draft.director.assets[assetId] = resolved.assets[assetId];
                    if (identitySuggestions.length) identityPicturePreview = syncIdentitySuggestionsToCanvas(draft, identitySuggestions, input.operationId, context);
                }
            }
            if (record.draft.director && isSubjectPromptAssembly(draft.director.source)) {
                const diagnostics = measure("model_prompt_text_validation", () =>
                    changedModelTextIdDiagnostics(record.draft.director!.source, draft.director!.source));
                if (diagnostics.length) throw new ProductionValidationError(diagnostics);
            }
            measure("subject_entity_ownership", () => this.validateSubjectEntityOwnership(episodeId, draft.director!));
            const projectId = this.episodeInfo(episodeId).canvasId;
            if (projectId) measure("shared_asset_validation", () => validateSharedAssetPlanSources(this.db, projectId, draft.director!, true, previousDirector));
        }
        for(const [id,basis] of archivedBases)if(archiveBasis(draft,id)!==basis)throw Error("段已归档，只读；请先取消归档："+id);
        return { draft, published, directPromptWrites, identityPicturePreview, sceneBatchReceipt, pictureDiagnostics: [...selectionDiagnostics, ...pictureDiagnostics] };
    }

    async migrateSubjectPromptV2(episodeId: string, expectedRevision: number, operationId: string, source: Record<string, unknown>, options?: DirectorStorageMigrationOptions): Promise<ProductionRecord & { replayed?: boolean }> {
        const linked = this.linked(episodeId); if (linked) return linked.service.migrateSubjectPromptV2(linked.id, expectedRevision, operationId, source, options);
        this.assertDirectorMigrationRequest(episodeId, operationId, options?.expectedCanvasRevision);
        const requestHash = fingerprint({ type: "migrate_subject_prompt_v2", episodeId, expectedRevision, source, expectedCanvasRevision: options?.expectedCanvasRevision });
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
        return this.commitDirectorStorageMigration(episodeId, operationId, expectedRevision, requestHash, "legacy_to_v2_source", options?.expectedCanvasRevision, current => {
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
            const published = current.published ? structuredClone(current.published) : null;
            return { draft, published };
        });
    }

    /**
     * Unified migration entry used by maintenance/CLI: legacy drafts require a prepared
     * v2 source; mixed v2 rows deduplicate mirrors; unified rows are a no-op.
     */
    async migrateDirectorSourceStorage(episodeId: string, input: {
        operationId: string; expectedRevision: number; expectedCanvasRevision?: number | null; source?: Record<string, unknown>;
    }): Promise<ProductionRecord & { replayed?: boolean; migrationMode?: "dedupe_mirror" | "legacy_to_v2_source" | "noop" }> {
        const linked = this.linked(episodeId); if (linked) {
            const result = await linked.service.migrateDirectorSourceStorage(linked.id, input);
            return result;
        }
        const current = this.get(episodeId, true);
        if (!current.draft.director) throw new Error("缺少当前 Director 制作稿");
        const priorMigration = this.db.db.prepare("SELECT mode FROM director_source_migrations WHERE owner_kind=? AND owner_id=? AND operation_id=?")
            .get(this.ownerKind, episodeId, input.operationId) as { mode?: string } | undefined;
        if (!isSubjectPromptAssembly(current.draft.director.source) || priorMigration?.mode === "legacy_to_v2_source") {
            if (!input.source) throw new Error("旧版制作稿需要提供 prepared v2 source 才能迁移");
            const result = await this.migrateSubjectPromptV2(episodeId, input.expectedRevision, input.operationId, input.source, { expectedCanvasRevision: input.expectedCanvasRevision });
            return { ...result, migrationMode: "legacy_to_v2_source" as const };
        }
        if (current.storageFormat === "v2-projection-migration-required" || priorMigration?.mode === "dedupe_mirror") {
            const result = this.applySingleSourceStorage(episodeId, input.expectedRevision, input.operationId, { expectedCanvasRevision: input.expectedCanvasRevision });
            return { ...result, migrationMode: "dedupe_mirror" as const };
        }
        return { ...current, replayed: false, migrationMode: "noop" as const };
    }

    edit(episodeId: string, raw: unknown, canvasPreparation?: { projectId: string; expectedCanvasRevision: number; operationId: string; operations: CanvasOperation[] }, sceneRuntime = false, beforeCommit?: (record: ProductionRecord, previous: ProductionRecord) => void, onStage?: (name: string, durationMs: number) => void, overwriteCompiledPromptTargets?: ReadonlySet<string>): ProductionRecord & { replayed?: boolean; impact?: ProductionImpact } | Promise<ProductionRecord & { replayed?: boolean; impact?: ProductionImpact }> {
        const linked = this.linked(episodeId); if (linked) return linked.service.edit(linked.id, raw, canvasPreparation, sceneRuntime, beforeCommit, onStage, overwriteCompiledPromptTargets);
        const input = productionEditSchema.parse(raw);
        if (input.agentAuthored && (this.ownerKind !== "episode" || input.editOnly !== true || input.expectedRevision === undefined
            || canvasPreparation || sceneRuntime || input.adoptions || input.adoptCompiledPrompts?.length || overwriteCompiledPromptTargets?.size
            || input.ops.some(op => ![
                "initialize_director_from_demand", "set_director_brief", "patch_director_source", "patch_shot_inputs",
                "set_director_scene_environment", "set_segment_scene_reference", "replace_director_scene_storyboard", "rebuild_director_scene_storyboard",
                "set_director_clip_prompt", "set_director_shot_utterances", "create_manual_director_asset", "upsert_director_subject",
                "set_episode_story_beats", "set_director_story_beats", "set_director_production",
            ].includes(op.type))))
            throw new Error("AGENT_AUTHOR_SCOPE: 当前 Agent 接管须为分集 editOnly 保存、当前 revision 和明确创作操作，不可授权媒体执行");
        const claimAgentEdit = (current: ProductionRecord) => {
            if (!input.agentAuthored) return;
            if (input.expectedRevision !== current.revision) throw new ProductionConflictError(current);
            assertNoActiveCreativeJobs(this.db.db, episodeId);
            holdAgentEpisode(this.db.db, episodeId);
        };
        // 显式采用（adoptCompiledPrompts）与在役位置参数合并成同一个覆盖集合：
        // 输入字段是 MCP/HTTP 可达入口，位置参数保留给内部调用方，两者语义相同。
        const adoptedPromptTargets = input.adoptCompiledPrompts?.length
            ? new Set([...(overwriteCompiledPromptTargets ?? []), ...input.adoptCompiledPrompts])
            : overwriteCompiledPromptTargets;
        const scopedSceneBatch=isWorkspaceSceneBatch(input);
        if(input.ops.some(op=>op.type==="set_segment_scene_reference"&&op.sceneReferenceBasis)&&!scopedSceneBatch)
            throw Error("SCENE_REFERENCE_BASIS_SCOPE: 场景批量基线必须与 editOnly workspace 批次一起提交");
        if (input.workspaceClipBases && (input.editOnly !== true || input.adoptions || canvasPreparation || sceneRuntime || adoptedPromptTargets?.size
            || input.ops.some(op => !(op.type === "patch_director_source" && op.entity === "shot" || op.type === "set_director_clip_prompt" || op.type === "set_segment_subject_look" && op.shotLooks || scopedSceneBatch))))
            throw new ProductionValidationError([{code:"WORKSPACE_EDIT_SCOPE_INVALID",path:"request.ops",severity:"error",message:"工作区仅支持显式保存现有镜头文本、对应完整提示词及逐镜造型"}]);
        if (input.workspaceClipBases && input.ops.some(op => op.type === "set_segment_subject_look")
            && !input.ops.every(op => op.type === "set_segment_subject_look" && op.shotLooks))
            throw new ProductionValidationError([{code:"WORKSPACE_EDIT_SCOPE_INVALID",path:"request.ops",severity:"error",message:"工作区造型批量编辑必须独立提交；请核对新参考后再编辑正文"}]);
        const identityRepair = input.ops[0]?.type === "apply_director_identity_picture_suggestions" && input.ops.length === 1;
        const identityScopeIssue = identityPictureBatchScopeDiagnostic(input.ops, Boolean(input.adoptions || canvasPreparation));
        if (identityScopeIssue) throw new ProductionValidationError([identityScopeIssue]);
        if (!this.projectScope && !sceneRuntime) {
            const owner = this.episode(episodeId);
            const mismatch = shotEpisodeMismatch(input.ops, Number(owner.episodeNumber));
            if (mismatch) throw new ProductionValidationError([mismatch]);
        }
        if (input.orchestrationIntentHash && input.expectedRevision === undefined) throw new Error("编排写入必须包含制作稿基线 revision");
        const repartitionShotIds = new Set(input.ops.flatMap(op =>
            op.type === "repartition_director_clips" || op.type === "set_director_segment_group" ? op.shotIds : []));
        const membershipPatchTargets = new Set(input.ops.flatMap(op => op.type === "patch_director_source"
            && op.entity === "segment" && op.id && Object.hasOwn(op.patch, "shot_ids") ? [op.id] : []));
        const structuralTargets = new Set<string>();
        const directPromptWrites = new Map<string, { prompt: string; sourceHash: string }>();
        const shotDependencyFreeEdit = input.ops.length > 0 && input.ops.every(operation => operation.type === "set_director_shot_utterances"
            || operation.type === "patch_director_source" && operation.entity === "shot"
                && !["subject_usages", "keyframes", "reference_requirements"].some(field => Object.hasOwn(operation.patch, field)));
        if (input.ops.some(op => op.type === "set_segment_scene_reference") && input.expectedRevision === undefined) throw new Error("SCENE_REFERENCE_REVISION_REQUIRED: 请读取当前制作稿 revision 后更换场景");
        const shotProjectionIds = (() => {
            if (!input.ops.length) return undefined;
            const ids = new Set<string>();
            let hasSubjectBindingEdit = false;
            for (const operation of input.ops) {
                if (operation.type === "patch_director_source" && operation.entity === "shot" && operation.id) ids.add(operation.id);
                else if (operation.type === "set_director_shot_keyframes" || operation.type === "set_director_shot_utterances") ids.add(operation.shotId);
                else if (operation.type === "set_segment_scene_reference") operation.shotIds.forEach(id => ids.add(id));
                else if (operation.type === "upsert_director_subject") hasSubjectBindingEdit = true;
                else return undefined;
            }
            return ids.size || hasSubjectBindingEdit ? ids : undefined;
        })();
        const canvasClipEdit = input.ops.find(isAddressedClipEdit);
        if (canvasClipEdit && canvasPreparation) rejectClipEditScope("H3 Clip 编辑不能与画布布局准备混批");
        const referencePolicyTargetIds = input.ops.flatMap(op => op.type === "set_segment_reference_policy" && (!op.canvasEdit || op.mode === "auto") ? [op.segmentId] : []);
        // commitOptions receives this reference before the edit candidate is built.
        const clipSync: ReturnType<typeof planClipSync> = { targets: undefined, pending: new Set() };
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
        const requestHash = adoptedPromptTargets?.size
            ? fingerprint({ input, adoptCompiledPrompts: [...adoptedPromptTargets].sort() }) : fingerprint(input);
        const metadata = !sceneRuntime && !canvasPreparation && !adoptedPromptTargets?.size && isolatedMetadataEdit(input);
        if (metadata) {
            // Administrative settings and story beats belong to the draft; preserve authored source, published outputs and the canvas.
            return this.commit(episodeId, input.operationId, input.expectedRevision ?? null, requestHash, current => {
                if (metadata.type === "set_settings" && Object.hasOwn(metadata.patch, "directingRules") && current.revision !== input.expectedRevision) throw new ProductionConflictError(current);
                const draft = withEpisodeMetadata(current.draft, metadata);
                return draft === current.draft ? current : { ...current, draft, updatedAt: new Date().toISOString() };
            }, { skipCanvasProjection: true, beforeMutation: input.agentAuthored ? claimAgentEdit : undefined, beforeCommit, onStage });
        }
        const shouldValidateSource = !sceneRuntime && !archiveOp && this.checkEngine === assertDirectorEngine;
        let pictureAdvisories: ProductionDiagnostic[] = [];
        let validatedDirectorFingerprint: string | null | undefined;
        // Scoped scene edits carry their exact Clip and archive bases. Do not
        // weaken source validation to a partial compiler hash: the validator
        // also checks continuity and global source relationships. If an
        // independent source write wins during validation, roll back our
        // transaction and validate the newly merged candidate once.
        const retryScopedSceneValidation = scopedSceneBatch && input.editOnly === true && !input.agentAuthored;

        const mutate = (record: ProductionRecord) => {
            // An explicit delete baseline protects the confirmed shot membership, even before canvas materialization.
            const guardedClipDelete = input.expectedRevision != null && input.ops.some(op => op.type === "delete_director_clip" || op.type === "set_segment_scene_reference" && !scopedSceneBatch);
            if ((input.orchestrationIntentHash || guardedClipDelete) && record.revision !== input.expectedRevision) throw new ProductionConflictError(record);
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
            const { draft, published, directPromptWrites: written, pictureDiagnostics, sceneBatchReceipt } = this.editedCandidate(episodeId, record, input, canvasCommits, sceneRuntime, onStage, adoptedPromptTargets);
            pictureAdvisories = pictureDiagnostics;
            for (const [targetId, prompt] of written) directPromptWrites.set(targetId, prompt);
            if (repartitionShotIds.size || membershipPatchTargets.size) {
                const before = new Map(record.draft.clipGroups.map(group => [group.id, group.shotIds.join("~")]));
                for (const group of draft.clipGroups) {
                    if (!(membershipPatchTargets.has(group.id) || group.shotIds.some(shotId => repartitionShotIds.has(shotId)))
                        || before.get(group.id) === group.shotIds.join("~")) continue;
                    structuralTargets.add(group.id);
                    forceBoundaryTargets.add(group.id);
                }
            }
            if (draft.director && adoptedPromptTargets?.size && draft.director.engine) this.checkEngine(draft.director.engine);
            else if (draft.director && !shouldValidateSource) this.checkDirector(draft.director);
            if (validatedDirectorFingerprint !== undefined && (draft.director ? fingerprint(draft.director) : null) !== validatedDirectorFingerprint)
                throw Object.assign(new Error("SOURCE_CHANGED_DURING_VALIDATION: 制作依赖在异步校验期间变化，请重试"), { code: "SOURCE_CHANGED_DURING_VALIDATION" });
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
            if (!identityRepair && record.draft.director && draft.director && isSubjectPromptAssembly(draft.director.source)) {
                Object.assign(clipSync, planClipSync({
                    before: record.draft.director, after: draft.director, sceneRuntime, shotProjectionIds, referencePolicyTargetIds,
                    overwriteCompiledPromptTargets: adoptedPromptTargets, forceBoundaryTargets, measure,
                }));
                for (const op of input.ops) if (op.type === "set_segment_scene_reference") {
                    clipSync.targets?.add(op.segmentId);
                    // A frozen workspace-scene batch has already written and verified
                    // its complete target projection in the same transaction. Do not
                    // register an asynchronous per-Clip refresh for that same edit.
                    if (scopedSceneBatch) clipSync.pending.delete(op.segmentId);
                    else clipSync.pending.add(op.segmentId);
                }
                // Look edits already carry the complete structured selection. Project it
                // inside this transaction rather than waiting for a Prompt compiler.
                for (const op of input.ops) if (op.type === "set_segment_subject_look" || op.type === "set_segment_subject_replacement"
                    || op.type === "set_segment_reference_policy" && op.mode === "auto" && op.canvasEdit) {
                    clipSync.targets?.add(op.segmentId);
                    clipSync.pending.delete(op.segmentId);
                }
            } else if (referencePolicyTargetIds.length) {
                // Preserve the non-v2 reference policy path for existing persisted productions.
                if (!record.draft.director || !draft.director) throw new Error("CLIP_REFRESH_SOURCE_MISSING");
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
                && !input.adoptions && !packets.length && !archiveOp
                && canonicalProduction(record.draft.director?.source) === canonicalProduction(draft.director?.source)
                && canonicalProduction(record.draft.director?.assets) === canonicalProduction(draft.director?.assets)
                && fingerprint(record.draft.settings) === fingerprint(draft.settings)
                && canonicalProduction(record.published ?? null) === canonicalProduction(published ?? null);
            if (noOpSubjectWrite) return record;
            return { ...record, revision: record.revision + 1, draft, published, ...(sceneBatchReceipt?{sceneBatchReceipt}:{}), updatedAt: new Date().toISOString() };
        };
        const commitOptions: Parameters<EpisodeProductionService["commitCore"]>[5] = {
            shotAddressOps: input.ops,
            beforeMutation: canvasPreparation || input.agentAuthored ? (record, commits) => {
                claimAgentEdit(record);
                if (canvasPreparation) {
                    const ownerCanvasId = this.episodeInfo(episodeId).canvasId;
                    if (ownerCanvasId !== canvasPreparation.projectId) throw new Error("布局准备画布不属于当前制作对象");
                    if (this.db.getCanvasProjectRevision(canvasPreparation.projectId) !== canvasPreparation.expectedCanvasRevision) throw new Error("画布版本已变化，按同一 operationId 回读并恢复布局准备");
                    if (canvasPreparation.operations.length) this.db.applyCanvasProjectOperations(canvasPreparation.projectId, canvasPreparation.expectedCanvasRevision, canvasPreparation.operations, {
                        operationId: canvasPreparation.operationId, runtimeWrite: true, withinTransaction: true, deferredCommits: commits, source: { kind: "system", clientId: "production:layout", label: "准备制作布局" },
                    });
                }
            } : undefined,
            beforeCommit: (record, previous) => {
                for (const task of adoptedTasks) this.db.updateTask(task.taskId, { result: { ...task.result, adoption: directorAdoption(input.operationId, record.revision, record.draft.director!.sourceHash, input.ops, String(task.result.artifactHash)) } });
                if (canvasClipEdit && input.ops.at(-1)?.type === "set_director_clip_prompt" && this.ownerKind === "episode") {
                    const address = canvasClipEdit.canvasEdit!;
                    const canvas = this.db.getCanvasProject(address.projectId);
                    const target = canvas && segmentExecutionIndex(canvas.nodes, { kind: this.ownerKind, id: episodeId },
                        { targetIds: new Set([canvasClipEdit.segmentId]) }).byTarget.get(canvasClipEdit.segmentId);
                    const written = directPromptWrites.get(canvasClipEdit.segmentId);
                    if (!written || !target || target.nodeId !== address.nodeId || target.segmentId !== address.segmentId
                        || target.clip.prompt !== written.prompt || target.clip.promptSourceHash !== written.sourceHash
                        || written.sourceHash !== record.draft.director?.sourceHash)
                        throw new Error("CLIP_ATOMIC_WRITE_VERIFICATION_FAILED: 源稿与画布提示词未同时落盘");
                    completeAuthorizedPromptWrite(this.db.db, episodeId, canvasClipEdit.segmentId);
                }
                beforeCommit?.(record, previous);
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
            overwriteCompiledPromptTargets: adoptedPromptTargets, forceBoundaryTargets, repartitionShotIds, structuralTargets, directPromptWrites, orchestrationIntentHash: input.orchestrationIntentHash,
            allowArchived: Boolean(archiveOp),
            // Segment history already writes its exact active Clip and source Shots atomically.
            // A second full projection can silently alter unrelated or newly verified inputs.
            skipCanvasProjection: Boolean(scopedSceneBatch || archiveOp || identityRepair || canvasClipEdit && !(canvasClipEdit.type === "set_segment_reference_policy" && canvasClipEdit.mode === "auto") || (!canvasPreparation && !input.adoptions && input.ops.every(op =>
                op.type === "set_final_cutpoint_review" || op.type === "select_director_result" && op.targetKind === "segment"
                || op.type === "set_director_workflow" && Object.keys(op.patch).every(key => key === "finalResource" || key === "finalReviewNotes")))),
        };
        const commitPrepared = (sourceAdvisories: ProductionDiagnostic[] = []) => {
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
            const advisory = [...pictureAdvisories, ...sourceAdvisories];
            const writeDiagnostics = advisory.slice(0, 20).map(item => ({
                code: item.code, targetId: item.targetId, path: item.path, severity: item.severity,
                message: item.message.length > 240 ? `${item.message.slice(0, 239)}…` : item.message,
            }));
            return writeDiagnostics.length ? Object.assign(result, { writeDiagnostics, writeDiagnosticCount: advisory.length }) : result;
        };
        if (!shouldValidateSource) return commitPrepared();
        if (this.replayOperationReceipt(episodeId, input.operationId, requestHash)) return commitPrepared();
        const simulate = () => this.simulateEditedCandidate(episodeId, input, sceneRuntime, adoptedPromptTargets, commitOptions.beforeMutation);
        const validateThenCommit = (retry = 0): ReturnType<typeof commitPrepared> | Promise<ReturnType<typeof commitPrepared>> => {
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
                ? this.sourceDiagnostics(simulated.draft.director, "edit", this.sourceShotValidationScope(input.ops)).then(diagnostics => {
                    const blocking = diagnostics.filter(item => diagnosticBlocksAction(item, "edit"));
                    if (blocking.length) throw new ProductionValidationError(blocking);
                    return diagnostics.filter(item => item.severity !== "error");
                })
                : Promise.resolve([] as ProductionDiagnostic[]);
            return validation.catch(error => {
                if (this.replayOperationReceipt(episodeId, input.operationId, requestHash)) return [] as ProductionDiagnostic[];
                throw error;
            }).finally(() => onStage?.("production_source_validation", Math.round(performance.now() - validationStarted))).then(advisory => {
                try { return commitPrepared(advisory); }
                catch (error) {
                    if (!retryScopedSceneValidation || retry !== 0 || (error as { code?: string }).code !== "SOURCE_CHANGED_DURING_VALIDATION") throw error;
                    // commitCore has rolled back the failed candidate, including
                    // its deferred canvas writes. Never publish those receipts.
                    canvasCommits.length = 0;
                    directPromptWrites.clear();
                    pictureAdvisories = [];
                    onStage?.("scoped_scene_validation_rebase", 0);
                    return validateThenCommit(retry + 1);
                }
            });
        };
        return validateThenCommit();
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
        if (input.stage === "director" && preparedCandidate.director && !shouldValidateSource) this.checkDirector(preparedCandidate.director);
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
                if (!this.projectScope) {
                    const clips = captureCanvasClipVideos(this.db, episodeId);
                    const inserted = recordClipVideoVersions(this.db, episodeId, publishedVersion, clips, updatedAt);
                    if (inserted !== clips.length) console.warn("CLIP_VIDEO_VERSION_OCCUPIED", { episodeId, version: publishedVersion, skipped: clips.length - inserted });
                }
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
                const bumped = this.bumpHistoricalBindingRevision(episodeId, current);
                this.db.db.exec("COMMIT");
                this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { revision: bumped.revision, publishedVersion: current.publishedVersion, historyVersion: version } });
                return { ...current, ...bumped };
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
        throw new Error(`PLANNING_TOPIC_REQUIRED: 选题还没填（缺 ${missing.join("、")}）。先到新版制作台「设置 → 作品」补齐再${action}；已写的内容和输入都保留。`);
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
            const { orchestrationIntentHash: _intent, ...stored } = decodeReceipt<ProductionRecord & { impact?: ProductionImpact; orchestrationIntentHash?: string }>(prior.receipt_json);
            const replayed = resolveReceiptDedup(stored);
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
        shotAddressOps?: ProductionOperation[];
        beforeMutation?: (record: ProductionRecord, canvasCommits: CanvasCommit[]) => void;
        beforeCommit?: (record: ProductionRecord, previous: ProductionRecord) => void;
        onStage?: (name: string, durationMs: number) => void;
        shotProjectionIds?: ReadonlySet<string> | ((current: ProductionRecord, next: ProductionRecord) => ReadonlySet<string> | undefined);
        shotDependencyFreeEdit?: boolean;
        clipSync?: { targets?: ReadonlySet<string>; pending: ReadonlySet<string> };
        maintenanceLegacyRead?: boolean;
        overwriteCompiledPromptTargets?: ReadonlySet<string>;
        forceBoundaryTargets?: ReadonlySet<string>;
        repartitionShotIds?: ReadonlySet<string>;
        structuralTargets?: ReadonlySet<string>;
        directPromptWrites?: ReadonlyMap<string, { prompt: string; sourceHash: string }>;
        orchestrationIntentHash?: string;
        /** Permit writing an archived production: un-archive edits plus runtime/maintenance write-backs. */
        allowArchived?: boolean;
        /** Record-level edits (archiving) must not recompile and re-project the canvas. */
        skipCanvasProjection?: boolean;
        /** Explicit maintenance migration may read and rewrite a row still carrying legacy mirrors. */
        allowPendingMigration?: boolean;
    } = {}) {
        const measure = <T>(name: string, action: () => T): T => {
            const startedAt = performance.now();
            try { return action(); }
            finally { options.onStage?.(name, Math.round(performance.now() - startedAt)); }
        };
        const scriptCommits: CanvasCommit[] = [];
        const persistedReceipt = (record: ProductionRecord) => encodeReceipt(dedupReceipt({
            ...publicProductionRecord(record),
            ...(options.orchestrationIntentHash ? { orchestrationIntentHash: options.orchestrationIntentHash } : {}),
        }));
        let result: ProductionRecord & { impact?: ProductionImpact; replayed: boolean };
        let changed = false;
        measure("transaction_begin", () => this.db.db.exec("BEGIN IMMEDIATE"));
        try {
            const { replayed, current, owner } = measure("revision_read", () => {
                const replayed = this.replayOperationReceipt(episodeId, operationId, requestHash);
                if (replayed) return { replayed, current: null as ProductionRecord | null };
                const owner = this.writeTargetIdentity(episodeId, options.shotAddressOps);
                return { replayed: null, current: this.get(episodeId, Boolean(options.maintenanceLegacyRead)), owner };
            });
            if (replayed) {
                this.db.db.exec("COMMIT");
                return replayed;
            }
            if (!current) throw new Error("制作稿读取失败");
            if (current.archivedAt && !options.allowArchived) throw new ProductionArchivedError(episodeId);
            if (expectedRevision != null && expectedRevision > current.revision) throw new ProductionConflictError(current);
            if (!options.allowPendingMigration) assertSingleSourceStorage(current);
            const history = new SourceHistory(this.db.db, { kind: this.ownerKind, id: episodeId });
            history.ensureBaseline(current.revision, current.draft.director?.source);
            // 乐观锁放行（last-write-wins）：客户端过期 revision 不再拦截，版本号继续自增。
            measure("pre_mutation_hook", () => options.beforeMutation?.(current, scriptCommits));
            const finishMutation = (next: ProductionRecord & { impact?: ProductionImpact }) => {
            // Freeze the confirmed owner alongside the original revision. Renaming or renumbering later must not rewrite a replay.
            Object.assign(next, { targetIdentity: { ...owner, revision: next === current ? current.revision : current.revision + 1 } });
            // 一次没有改变正式内容的写入：记录回执与 operation key，但不推进 revision、不重投影画布。
            // 工作台的自动准备 effect 以 revision/sourceHash 作为重发依据；无实质变化的版本号会让它
            // 立刻重发同一请求，形成每轮往返一次的自我驱动写循环（并在此期间把页面锁在忙碌态）。
            if (next === current) {
                measure("dependency_and_receipt_persist", () => {
                    this.prepare("INSERT INTO episode_production_operations (operation_id, episode_id, request_hash, receipt_json, created_at) VALUES (?, ?, ?, ?, ?)")
                        .run(operationId, episodeId, requestHash, persistedReceipt(current), current.updatedAt);
                    this.prepare("INSERT INTO production_operation_keys(owner_kind,owner_id,operation_id,request_hash,committed_revision,created_at) VALUES(?,?,?,?,?,?)")
                        .run(this.ownerKind, episodeId, operationId, requestHash, current.revision, current.updatedAt);
                });
                measure("pre_commit_hook", () => options.beforeCommit?.(current, current));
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
            if (this.ownerKind === "episode") {
                invalidateEpisodePrompts(this.db, episodeId, current.draft.director?.source, next.draft.director?.source, current.draft.director?.shotInputs, next.draft.director?.shotInputs,
                    next.sceneBatchReceipt ? new Set(next.sceneBatchReceipt.clips.filter(clip => clip.promptValidation === "verified" && !clip.promptReviewRequired).map(clip => clip.targetId)) : undefined);
                if (current.draft.director?.sourceHash !== next.draft.director?.sourceHash) {
                    pruneUnboundClipVideoModels(this.db, episodeId, candidateSource?.segments);
                }
            }
            const projectionOperationId = `production:${this.ownerKind}:${episodeId}:${operationId}:projection`;
            let canvasId = options.skipCanvasProjection ? null : this.episode(episodeId).canvasId;
            const isRepartitioned = (group: { id: string; shotIds: string[] }) => options.structuralTargets?.has(group.id)
                || group.shotIds.some(shotId => options.repartitionShotIds?.has(shotId));
            const hasRepartition = Boolean((options.repartitionShotIds?.size || options.structuralTargets?.size) && !this.isSharedAssetCanvas(episodeId));
            if (!canvasId && !options.skipCanvasProjection && this.ownerKind === "episode" && next.draft.director
                && (hasRepartition || productionEntities(next.draft.director.source, { kind: this.ownerKind, id: episodeId }).length)) {
                canvasId = ensureProductionCanvas(this.db, "episode", episodeId, undefined, true).project.id;
            }
            let canvas = canvasId && this.db.getCanvasProject(canvasId);
            if (canvas && this.ownerKind === "canvas" && next.draft.director &&
                reconcileEmptySharedProjections(this.db, canvas.id, next.draft.director)) {
                canvas = this.db.getCanvasProject(canvas.id);
            }
            if (hasRepartition && !canvas) throw new Error("重组 Clip 缺少制作画布，源稿未写入");
            if (canvas && next.draft.director && synchronizeDirectorModesFromH3(next.draft.director, canvas, { kind: this.ownerKind, id: episodeId })) projectDirector(next.draft);
            history.recordChanges(current.draft.director?.source, next.draft.director?.source, next.revision, operationId);
            // A boundary-only edit is an execution dependency change, not a
            // creative reprojection. The outgoing flag lives on the producer
            // for H3 compatibility; only its immediate consumer uses the new input.
            const boundaryOnly = options.shotAddressOps?.length && options.shotAddressOps.every(op => op.type === "set_director_boundary");
            if (canvas && boundaryOnly && next.draft.director) {
                const owner = { kind: this.ownerKind, id: episodeId };
                const targets = segmentExecutionTargets(canvas.nodes, owner);
                const operations: CanvasOperation[] = [];
                const patches = new Map<string, Record<string, any>>();
                const effectiveMode = (edge: { tailFrame?: boolean; videoContinuation?: boolean; motionContext?: boolean } | undefined) => JSON.stringify([!!edge?.tailFrame, !!edge?.videoContinuation, !!edge?.motionContext]);
                for (const edge of next.draft.director.boundaries) {
                    if (!options.forceBoundaryTargets?.has(edge.from)) continue;
                    const prior = current.draft.director?.boundaries.find(item => item.from === edge.from && item.to === edge.to);
                    const from = targets.get(edge.from), to = targets.get(edge.to);
                    if (from) {
                        const patch = patches.get(edge.from) ?? {};
                        Object.assign(patch, { tailFrameContinuation: edge.tailFrame === true,
                            motionContextEnabled: edge.motionContext === true, videoContinuation: edge.videoContinuation === true });
                        if (Object.entries(patch).some(([key, value]) => from.clip[key] !== value)) patches.set(edge.from, patch);
                    }
                    if (effectiveMode(prior) !== effectiveMode(edge) && to && (to.clip.resultStorageKey || to.clip.result)) {
                        const patch = patches.get(edge.to) ?? {};
                        patch.inputOutdated = true;
                        patches.set(edge.to, patch);
                    }
                }
                for (const [id, patch] of patches) {
                    const target = targets.get(id)!;
                    const projection = record(target.clip.productionClipProjection);
                    // Keep projection baseline consistent with the explicit saved
                    // flags so future unrelated projection cannot undo this edit.
                    if (Object.keys(projection).length && Object.hasOwn(patch, "tailFrameContinuation")) {
                        const flags = { tailFrameContinuation: patch.tailFrameContinuation, motionContextEnabled: patch.motionContextEnabled, videoContinuation: patch.videoContinuation };
                        patch.productionClipProjection = { ...projection, nextValues: { ...record(projection.nextValues), ...flags },
                            fieldHashes: { ...record(projection.fieldHashes), ...Object.fromEntries(Object.entries(flags).map(([key,value]) => [key, inputHash(value)])) },
                            inputHash: clipInputHash({ ...target.clip, ...patch }) };
                    }
                    operations.push({ type: "update_h3_segment", nodeId: target.nodeId, segmentId: target.segmentId, patch });
                }
                if (operations.length) this.db.applyCanvasProjectOperations(canvas.id, Number(canvas.revision || 0), operations, {
                    operationId: projectionOperationId, runtimeWrite: true, archivedBoundaryEdit: true, withinTransaction: true, deferredCommits: scriptCommits,
                    source: { kind: "system", clientId: "production:boundary", label: "同步接续边界" } });
            } else if (canvas) {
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
                        if (sceneIds.length !== 1) {
                            if (hasRepartition && isRepartitioned(group)) {
                                materializeClipIds.add(group.id);
                                group.nodeId ||= productionLayoutStableId("production-h3", owner.id);
                                group.segmentId ||= productionLayoutStableId("clip", owner.id, group.id);
                            }
                            continue;
                        }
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
                        if (!isNewGroup && !createdSceneSet.has(sceneIds[0]) && !sceneAssignmentChanged
                            && !(hasRepartition && isRepartitioned(group) && (!group.nodeId || !group.segmentId))) continue;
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
                    const scopedShotProjection = Boolean(!hasRepartition && previousLayout && shotTargets?.size);
                    const layout = scopedShotProjection ? previousLayout! : measure("layout_compile", () => compileProductionLayout({ h3Defaults, canvasId: canvas.id, owner, production: next.draft, project: canvas, previous: previousLayout }));
                    if (!scopedShotProjection) this.db.saveProductionLayoutPlan(canvas.id, layout);
                    const deferShotClipProjection = Boolean(options.shotDependencyFreeEdit
                        && !options.overwriteCompiledPromptTargets?.size && !options.forceBoundaryTargets?.size);
                    const { sceneOperations, clips } = measure("clip_and_scene_projection", () => ({
                        sceneOperations: scopedShotProjection ? [] : productionSceneCreationOperations(canvas, next.draft, layout, owner, createdSceneIds, h3Defaults, next.published),
                        clips: deferShotClipProjection
                            ? { operations: [], referenceSync: [], compiledPrompts: undefined }
                            : clipInputOperations(canvas, next.draft, layout, h3Defaults, materializeClipIds, scopedShotProjection ? shotTargets : undefined, options.overwriteCompiledPromptTargets, options.forceBoundaryTargets, options.clipSync?.pending, aiConfigMaxAudiosResolver(this.db.getSetting("ai.config")), this.db.resolveEpisodeChapterNumbers(episodeId),
                                options.structuralTargets?.size ? { targets: options.structuralTargets } : undefined),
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
                    const operations = measure("canvas_operation_plan", () => scopedShotProjection ? clipOperations : [...entityNodeOperations(canvas, next.draft, owner, current.draft, layout, identityResolver), ...removedSharedEntityNodeOperations(canvas, current.draft, next.draft, owner), ...sceneOperations, ...scriptNodeOperations(canvas, next.draft, owner, current.draft), ...imageInputOperations(canvas, next.draft, episodeId, current.draft, layout), ...clipOperations, ...removedSubjectEntityNodeOperations(canvas, current.draft, next.draft, owner, owner.kind === "canvas" && productionCanvasContext(this.db,canvas.id,canvas).role === "shared-assets")]);
                    const projected = operations.length ? measure("canvas_operation_apply", () => this.db.applyCanvasProjectOperations(canvasId!, Number(canvas.revision || 0), operations, { operationId: projectionOperationId, runtimeWrite: true, withinTransaction: true, deferredCommits: scriptCommits, source: { kind: "system", clientId: "production:scripts", label: "同步正式制作节点输入" } })).project : canvas;
                    if (hasRepartition) {
                        const targets = segmentExecutionTargets(projected.nodes, owner);
                        const missing = next.draft.clipGroups.filter(group => isRepartitioned(group)
                            && targets.get(group.id)?.clip.sourceShotId !== group.shotIds.join("~"));
                        if (missing.length) throw new Error(`重组 Clip 无法定位正式画布片段：${missing.map(group => group.id).join("、")}；源稿未写入`);
                    }
                    if (owner.kind === "episode" && options.directPromptWrites?.size
                        && current.draft.director?.sourceHash !== next.draft.director.sourceHash) {
                        const targets = segmentExecutionTargets(projected.nodes, owner);
                        for (const [targetId, written] of options.directPromptWrites) {
                            if (written.sourceHash === next.draft.director.sourceHash && targets.get(targetId)?.clip.prompt === written.prompt)
                                completeAuthorizedPromptWrite(this.db.db, episodeId, targetId);
                        }
                    }
                    if (owner.kind === "episode" && clips.compiledPrompts?.size) {
                        // Runtime projection bypasses the regular Canvas prompt-write
                        // observer. Finish only explicitly applied, verified Clip text
                        // here, in the same transaction as the authoritative write.
                        const targets = segmentExecutionTargets(projected.nodes, owner);
                        for (const [targetId, prompt] of clips.compiledPrompts) {
                            if (targets.get(targetId)?.clip.prompt === prompt) completeAuthorizedPromptWrite(this.db.db, episodeId, targetId);
                        }
                    }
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
                    .run(operationId, episodeId, requestHash, persistedReceipt(next), next.updatedAt);
                this.db.db.prepare("INSERT INTO production_operation_keys(owner_kind,owner_id,operation_id,request_hash,committed_revision,created_at) VALUES(?,?,?,?,?,?)")
                    .run(this.ownerKind, episodeId, operationId, requestHash, next.revision, next.updatedAt);
            });
            measure("pre_commit_hook", () => options.beforeCommit?.(next, current));
            measure("sqlite_commit", () => this.db.db.exec("COMMIT"));
            return { ...next, replayed: false };
            };
            const next = measure("source_validation_and_mutation", () => mutate(current));
            result = finishMutation(next);
            changed = next !== current;
        } catch (error) {
            // SQLite may already have rolled back (e.g. an I/O error).
            if (this.db.db.isTransaction) this.db.db.exec("ROLLBACK");
            throw error;
        }
        if (changed) {
            this.events?.publish({ type: "drama-production.updated", entityId: episodeId, payload: { revision: result.revision, publishedVersion: result.publishedVersion } });
            scriptCommits.forEach(commit => this.db.notifyCanvasCommit(commit));
        }
        return result;
    }

    private commit(episodeId: string, operationId: string, expectedRevision: number | null, requestHash: string, mutate: (record: ProductionRecord) => ProductionRecord & { impact?: ProductionImpact }, options: Parameters<EpisodeProductionService["commitCore"]>[5] = {}) {
        return this.commitCore(episodeId, operationId, expectedRevision, requestHash, mutate, options);
    }

    private batchFromRow(row: Record<string, any>): ProductionBatch {
        const settings = JSON.parse(String(row.settings_json));
        return {
            runId: String(row.run_id), episodeId: String(row.scene_id || row.episode_id || row.project_id), version: Number(row.version),
            sourceRevision: Number(row.source_revision), idempotencyKey: String(row.idempotency_key), status: String(row.status),
            targets: JSON.parse(String(row.targets_json)) as string[], plan: JSON.parse(String(row.plan_json)) as ProductionImpact,
            engine: row.engine_json ? JSON.parse(String(row.engine_json)) as Record<string, unknown> : null,
            settings,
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
        if (draftSourceOnly && projectRuntimeView) { projectDirector(draft, false); this.hydrateDirectorRuntimeView(episodeId, draft, row.published_version, true); }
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

    private hydrateDirectorRuntimeView(episodeId: string, data: EpisodeProductionData, version: number, draft = false) {
        const director = data.director;
        if (!director || !isSubjectPromptAssembly(director.source)) return;
        const canvasId = this.ownerKind === "canvas" ? episodeId : this.episodeInfo(episodeId).canvasId;
        const project = canvasId ? this.db.getCanvasProject(canvasId) : undefined;
        const owner = { kind: this.ownerKind, id: episodeId };
        const matches = new Map<string, Array<{ node: Record<string, any>; segment: Record<string, any> }>>();
        for (const node of (project?.nodes as Array<Record<string, any>> | undefined) || []) {
            const metadata = record(node.metadata);
            if (metadata.productionArchiveLabel === REGROUPED_CLIP_ARCHIVE_LABEL || String(metadata.productionOwnerId || "") !== owner.id || String(metadata.productionOwnerKind || "") !== owner.kind) continue;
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
            const take = selectedH3Take(segment);
            const origin = take?.sourceNodeId ? take : draft ? record(take?.productionSelection) : {};
            group.sourceVersion = Number(origin.sourceVersion || version || 0);
            if (typeof segment.inputOutdated === "boolean") group.inputOutdated = segment.inputOutdated;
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

    /** Only the exact take's frozen physical Clip is a valid fallback for historical cuts/prompt. */
    private selectedTakeFrozenClip(parent: NonNullable<ReturnType<BackendDatabase["getTask"]>>, canvasId: string, episodeId: string, nodeId: string, segmentId: string, targetId: string) {
        if (parent.kind !== "canvas-h3-run" || parent.projectId !== canvasId) return undefined;
        const run = record(record(parent.input).runPlan);
        const nodes = record(run.project).nodes;
        const plans = clipRows(run.plans).filter(plan => plan.nodeId === nodeId && plan.segmentId === segmentId);
        // Formal numbering is optional even in planner v1. The frozen projection, not
        // the display number, identifies this exact owner and physical/formal Clip pair.
        if (run.version !== 1 || !Array.isArray(nodes) || plans.length !== 1
            || (plans[0].numbering != null && record(plans[0].numbering).segmentId !== targetId)
            || (plans[0].shotSnapshot != null && record(plans[0].shotSnapshot).targetId !== targetId)) return undefined;
        const matches = nodes.map(record).filter(node => node.id === nodeId);
        if (matches.length !== 1) return undefined;
        const meta = record(matches[0].metadata);
        const clips = clipRows(meta.segments).filter(clip => clip.id === segmentId);
        if (meta.productionOwnerKind !== this.ownerKind || meta.productionOwnerId !== episodeId || clips.length !== 1) return undefined;
        const projection = record(clips[0].productionClipProjection);
        if (projection.targetId === targetId && typeof projection.sourceHash === "string" && projection.sourceHash)
            return { clip: clips[0], sourceHash: projection.sourceHash, shots: plans[0].shotSnapshot };
        return undefined;
    }

    private selectDirectorResult(episodeId: string, draft: EpisodeProductionData,
        op: Extract<ProductionOperation, { type: "select_director_result" }>, operationId: string, canvasCommits?: CanvasCommit[],
        notePrompt?: (targetId: string, prompt: string, sourceHash: string) => void) {
        const canvasId = this.episode(episodeId).canvasId;
        const project = canvasId && this.db.getCanvasProject(canvasId);
        const node = project && (project.nodes as Record<string, any>[]).find(node => node.id === op.nodeId);
        if (Boolean(op.generationLogId) === Boolean(op.taskId)) throw new Error("必须且只能提供 generationLogId 或 taskId");
        const taskLogs = op.generationLogId ? [] : this.db.listGenerationLogs({ projectId: canvasId || undefined, nodeId: op.nodeId, runtimeTaskId: op.taskId, status: "success", limit: 2 }).filter(item => !item.segmentId);
        if (!op.generationLogId && taskLogs.length !== 1) throw new Error("任务没有唯一对应的成功归档日志；请回读节点历史后重试");
        const log = this.db.getGenerationLog(op.generationLogId || taskLogs[0].id);
        if (!node || !log || !canvasId || log.status !== "success") throw new Error("历史结果不属于当前制作节点，或尚未成功归档");
        if (Number(project!.revision) !== op.canvasRevision) throw new Error("画布已变化，请刷新历史后重新选择");
        // A cross-episode receipt grants exact archived video reuse, not ownership
        // of the original creative input. Native restores keep their full path below.
        if (log.projectId !== canvasId && this.ownerKind === "episode" && op.targetKind === "segment" && op.generationLogId) {
            const director = draft.director;
            const group = draft.clipGroups.find(group => group.id === op.targetId);
            if (!director || !group || group.nodeId !== op.nodeId || !group.segmentId) throw new Error("找不到当前正式 Clip");
            const clip = clipRows(record(node.metadata).segments).find(clip => clip.id === group.segmentId);
            const proof = findVerifiedInheritedClipCandidate(this.db, {episodeId, projectId:canvasId, targetId:op.targetId,
                nodeId:op.nodeId, segmentId:group.segmentId, storageKey:op.storageKey, generationLogId:log.id});
            if (!clip || !proof) throw new Error("历史视频缺少可核验的跨集继承凭据，或当前分段正在执行");
            const archived = this.db.db.prepare("SELECT json_extract(snapshot_json,'$.director.sourceHash') AS hash FROM episode_production_versions WHERE episode_id=? AND version=?")
                .get(proof.source_episode_id,proof.source_version);
            const sourceHash = String(archived?.hash || "");
            const media = this.db.getMediaFile(op.storageKey);
            if (!media || !sourceHash) throw new Error("继承视频缺少历史正式归档");
            const selectedResult = {generationLogId:log.id,taskId:proof.source_task_id,sourceVersion:proof.source_version,sourceHash,sourceNodeId:proof.source_node_id};
            const changed = clip.resultStorageKey !== op.storageKey || selectedH3Take(clip)?.generationLogId !== log.id || clip.inputOutdated !== true;
            const operations: Array<Record<string, unknown> & {type:string}> = [];
            if (changed) {
                operations.push({type:"update_h3_segment",nodeId:op.nodeId,segmentId:group.segmentId,
                    expectedFields:{resultStorageKey:clip.resultStorageKey,status:clip.status,prompt:clip.prompt,
                        generationLogId:clip.generationLogId, historySelectionId:clip.historySelectionId},
                    patch:{...restoredH3Output(clip,{storageKey:op.storageKey,mimeType:media.mimeType,generationLogId:log.id,taskId:proof.source_task_id,productionSelection:selectedResult}),
                        status:"success",progress:1,runtimeTaskId:"",parentTaskId:"",errorDetails:"", inputOutdated:true}});
                const dependent = new Set((director.boundaries || []).filter(boundary => boundary.from === op.targetId &&
                    (boundary.tailFrame || boundary.motionContext || boundary.videoContinuation)).map(boundary => boundary.to));
                for (const next of draft.clipGroups) {
                    if (!dependent.has(next.id)) continue;
                    next.inputOutdated = true;
                    if (next.nodeId && next.segmentId && (project!.nodes as Record<string, any>[]).some(row =>
                        row.id === next.nodeId && clipRows(record(row.metadata).segments).some(part => part.id === next.segmentId)))
                        operations.push({type:"update_h3_segment",nodeId:next.nodeId,segmentId:next.segmentId,patch:{inputOutdated:true}});
                }
                const final = director.workflow?.finalResource as Record<string, unknown> | undefined;
                if (final?.storageKey) director.workflow.finalResource = {...final,stale:true};
            }
            Object.assign(group,{selectedResult,inputOutdated:true});
            if (canvasCommits && operations.length) this.db.applyCanvasProjectOperations(canvasId,op.canvasRevision,operations,{
                operationId:`${operationId}:result:${op.targetKind}:${op.targetId}`,runtimeWrite:true,withinTransaction:true,deferredCommits:canvasCommits,
                source:{kind:"system",clientId:"production:history",label:"选用跨集继承视频"}});
            return {code:"HISTORY_INPUT_SNAPSHOT_INCOMPLETE",severity:"warning",path:"request.ops",targetId:op.targetId,
                message:"已选用经核验的跨集继承视频；当前提示词和分镜保持不变，历史生成输入仍需核对。"} satisfies ProductionDiagnostic;
        }
        if (log.projectId !== canvasId || log.nodeId !== op.nodeId) throw new Error("历史结果不属于当前制作节点，或尚未成功归档");
        const task = log.runtimeTaskId && this.db.getTask(log.runtimeTaskId);
        if (!task || task.status !== "succeeded" || task.projectId !== canvasId || task.nodeId !== op.nodeId || task.segmentId !== log.segmentId) throw new Error("历史结果缺少可核验的成功任务");
        const suppliedParent = task.parentTaskId || record(task.params).parentTaskId;
        const legacyParent = op.targetKind === "segment" ? record(task.input).parentTaskId : undefined;
        if (legacyParent != null && (typeof legacyParent !== "string" || (suppliedParent && legacyParent !== suppliedParent)))
            throw new Error("历史任务父级记录不一致，不能核验版本归属");
        const taskId = String(suppliedParent || legacyParent || task.id);
        const parent = op.targetKind === "segment" && taskId !== task.id ? this.db.getTask(taskId) : null;
        const frozenTake = parent && log.segmentId ? this.selectedTakeFrozenClip(parent, canvasId!, episodeId, op.nodeId, log.segmentId, op.targetId) : undefined;
        const completed = () => parent ? this.db.listTaskEvents(parent.id).filter(({ type, payload }) => type === "clip_completed"
            && payload.nodeId === op.nodeId && payload.segmentId === log.segmentId
            && payload.childTaskId === task.id && record(payload.output).storageKey === op.storageKey) : [];
        let completedEvents: ReturnType<typeof completed> | undefined;
        const completedReceipts = () => completedEvents ??= completed();
        const hasChildReceipt = () => parent && ((parent.status === "cancelled" && parent.result?.currentChildTaskId === task.id)
            || completedReceipts().length > 0);
        if (!suppliedParent && legacyParent && !(frozenTake && hasChildReceipt()))
            throw new Error("历史任务不属于当前正式制作对象：旧版父任务指针缺少对应完成回执");
        const childBinding = record(record(task.params).canvasBinding);
        const saved = record(record(log.params).submission);
        const frozenTargets = [record(saved.shotSnapshot).targetId, record(saved.numbering).segmentId].filter(id => id != null);
        if (op.targetKind === "segment") {
            const scope = { projectId: canvasId, nodeId: op.nodeId, segmentId: log.segmentId, generationLogId: log.id };
            if (Object.entries(scope).some(([key, expected]) => childBinding[key] != null && childBinding[key] !== expected)
                || frozenTargets.some(id => id !== op.targetId))
                throw new Error("历史任务不属于这个正式 Clip：子任务或快照指向了其他版本");
        }
        // An explicit human history selection targets the current draft. Publication
        // and old task snapshot formats are not prerequisites for this edit.
        const director = draft.director;
        if (!director) throw new Error("当前制作记录缺少导演数据，无法核对历史结果归属");
        let binding = this.db.db.prepare("SELECT * FROM production_task_bindings WHERE task_id=?")
            .get(taskId) as Record<string, any> | undefined;
        // An explicitly foreign binding is not a missing binding. Do not try legacy fallbacks.
        if (binding && (binding.owner_kind !== this.ownerKind || binding.owner_id !== episodeId))
            throw new Error("历史任务不属于当前正式制作对象");
        if (!binding) {
            // Production batches persist their exact task/target mapping in submitted_json,
            // independently of native node controls' production_task_bindings.
            const targetId = `${op.targetKind === "keyframe" ? "frame" : op.targetKind}:${op.targetId}`;
            // Earlier runners wrote bare target IDs, including in versioned runs.
            const receipt = this.prepare(`WITH run_receipts AS (
                SELECT b.episode_id, b.version, b.submitted_json, b.created_at AS recorded_at,
                    json_extract(b.execution_snapshot_json, '$.sourceHash') AS frozen_hash
                FROM episode_production_batches b WHERE b.episode_id=?
                UNION ALL
                SELECT r.episode_id, r.version, r.submitted_json, r.updated_at, NULL
                FROM episode_production_runs r WHERE r.episode_id=?
            ), owned_receipts AS (
                SELECT b.version, b.recorded_at,
                    COALESCE(NULLIF(b.frozen_hash, ''), json_extract(v.snapshot_json, '$.director.sourceHash')) AS source_hash
                FROM run_receipts b
                LEFT JOIN episode_production_versions v ON v.episode_id=b.episode_id AND v.version=b.version,
                json_each(b.submitted_json) submitted
                WHERE json_extract(submitted.value, '$.taskId')=?
                AND json_extract(submitted.value, '$.id') IN (?,?) AND json_extract(submitted.value, '$.kind')=?
                AND json_extract(submitted.value, '$.projectId')=? AND json_extract(submitted.value, '$.nodeId')=?
                AND json_extract(submitted.value, '$.segmentId') IS ?
            )
            SELECT version, source_hash FROM owned_receipts WHERE source_hash <> ''
            ORDER BY recorded_at DESC LIMIT 1`).get(episodeId, episodeId, taskId, targetId, op.targetId,
                op.targetKind === "segment" ? "h3" : "image", canvasId!, op.nodeId, log.segmentId || null);
            if (receipt?.source_hash) binding = { ...receipt, project_id: canvasId, node_id: op.nodeId, target_kind: op.targetKind, target_id: op.targetId,
                targets_json: JSON.stringify([{ targetId: op.targetId, segmentId: log.segmentId }]), status: "bound" };
        }
        // A sealed Clip receipt remains valid after the parent moves on to another Clip.
        // For cancelled legacy runs without a receipt, keep the exact child-pointer check.
        if (!binding && frozenTake && hasChildReceipt()) {
            binding = { version: 0, source_hash: frozenTake.sourceHash, project_id: canvasId, node_id: op.nodeId,
                target_kind: "segment", target_id: op.targetId, status: "bound",
                targets_json: JSON.stringify([{ targetId: op.targetId, segmentId: log.segmentId }]) };
        }
        // A successful log produced by the exact physical Clip is also a durable
        // ownership record. Older runs can lack a production binding altogether;
        // a submitted native binding can also outlive its completed render.
        // Never use this fallback to override a binding for a different owner/target.
        if (op.targetKind === "segment" && (!binding || binding.status === "submitted")) {
            const group = draft.clipGroups.find(group => group.id === op.targetId);
            const meta = record(node.metadata);
            const clips = Array.isArray(meta.segments) ? meta.segments.map(record).filter(clip => clip.id === log.segmentId) : [];
            const exactTaskBinding = childBinding.projectId === canvasId && childBinding.nodeId === op.nodeId
                && childBinding.segmentId === log.segmentId && childBinding.generationLogId === log.id;
            const targets = binding ? clipRows(JSON.parse(String(binding.targets_json || "[]"))) : [];
            const consistentBinding = !binding || (binding.project_id === canvasId && binding.node_id === op.nodeId
                && binding.target_kind === "segment"
                && targets.some(target => target.targetId === op.targetId && target.segmentId === log.segmentId));
            if (consistentBinding && group?.nodeId === op.nodeId && group.segmentId && group.segmentId === log.segmentId
                && clips.length === 1 && meta.productionOwnerKind === this.ownerKind && meta.productionOwnerId === episodeId
                && record(clips[0].productionClipProjection).targetId === op.targetId
                && (binding || (task.kind === "canvas-video" && exactTaskBinding && frozenTargets.length > 0))) {
                binding = { version: 0, source_hash: String(saved.shotSnapshotSourceHash || saved.sourceHash || ""),
                    ...binding, project_id: canvasId, node_id: op.nodeId, target_kind: "segment", target_id: op.targetId,
                    status: "bound", targets_json: JSON.stringify([{ targetId: op.targetId, segmentId: log.segmentId }]) };
            }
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
        if (op.targetKind !== "segment" && (["queued", "loading", "awaiting_confirmation"].includes(String(metadata.status)) || active && ["queued", "running", "awaiting_confirmation"].includes(this.db.getTask(active)?.status || ""))) throw new Error("节点正在生成，不能替换活动结果");
        const selectedResult = { generationLogId: log.id, taskId, sourceVersion: Number(binding.version), sourceHash: String(binding.source_hash) };
        let staleInput = binding.source_hash !== director.sourceHash;
        let operations: Array<Record<string, unknown> & { type: string }>;
        let selectionDiagnostic: ProductionDiagnostic | undefined;
        if (op.targetKind === "segment") {
            const group = draft.clipGroups.find(group => group.id === op.targetId);
            const targets = JSON.parse(String(binding.targets_json)) as Array<{ targetId: string; segmentId?: string }>;
            if (!group || group.nodeId !== op.nodeId || log.segmentId !== group.segmentId || !targets.some(target => target.targetId === op.targetId && target.segmentId === group.segmentId)) throw new Error("历史视频不属于这个正式 Clip");
            const clip = (Array.isArray(metadata.segments) ? metadata.segments as Record<string, unknown>[] : []).find(clip => clip.id === group.segmentId);
            if (!clip) throw new Error("找不到当前正式 Clip");
            if(clip.archived===true)throw Error("段已归档，只读；请先取消归档："+op.targetId);
            if (!String(media.mimeType).startsWith("video/")) throw new Error("Clip 历史结果必须是视频");
            const active = selectedH3Take(clip);
            const alreadyActive = (clip.status === "success" || (clip.historySelectionId && active?.source === "restore")) && clip.resultStorageKey === op.storageKey
                && active?.generationLogId === log.id && active.taskId === task.id;
            const submission = saved;
            const frozen = frozenTake && frozenTake.sourceHash === binding.source_hash ? frozenTake : undefined;
            const archivedPrompt = typeof submission.authoredPrompt === "string" && submission.authoredPrompt.trim()
                ? submission.authoredPrompt : frozen?.clip.prompt;
            const patch: Record<string, unknown> = {};
            let restoredShots = false;
            // The historical whole-episode hash predates these restored Shot edits.
            // It identifies the archive, but cannot prove the restored Clip is stale.
            staleInput = false;
            const priorSourceHash = director.sourceHash;
            // Recover shots independently of the prompt; losing one archive must not discard the other.
            const candidates: unknown[] = [submission.shotSnapshot, frozen?.shots].filter(Boolean);
            // V1 receipts captured only a subset of the shot row. Prefer an exact-hash publication
            // (even for a direct-canvas take, which has no production version number).
            const sourceHash = String(submission.shotSnapshotSourceHash || submission.sourceHash || frozen?.sourceHash
                || (binding.version > 0 ? binding.source_hash : "") || "");
            if (!candidates.some(archivedClipShotsAreComplete) && sourceHash) {
                const version = this.prepare(`SELECT snapshot_json FROM episode_production_versions WHERE episode_id=?
                    AND json_extract(snapshot_json,'$.director.sourceHash')=?
                    ORDER BY (version=?) DESC, version DESC LIMIT 1`)
                    .get(episodeId, sourceHash, selectedResult.sourceVersion) as { snapshot_json: string } | undefined;
                if (version) {
                    const source = record(record(record(JSON.parse(version.snapshot_json)).director).source);
                    const richer = archiveClipShots(source, group);
                    // A whole-episode hash alone is insufficient if the receipt contradicts the
                    // publication. Compare every historical cut and field the older receipt proves.
                    if (richer && candidates.every(value => {
                        const prior = record(value);
                        return !Array.isArray(prior.shots) || prior.shots.length === richer.shots.length && prior.shots.every((shot: any, i: number) => {
                            const formal = clipRows(source.shots).find(s => s.id === richer.shots[i].id);
                            return formal && shot?.id === formal.id && shot.frames === richer.shots[i].frames
                                && Object.entries(record(shot.content)).every(([key, v]) => fingerprint(formal[key]) === fingerprint(v));
                        });
                    })) candidates.push(richer);
                }
            }
            if (frozen) candidates.push(archiveFrozenClipTiming(op.targetId, frozen.clip, director.source));
            let restored: ReturnType<typeof restoreArchivedClipShots>;
            for (const shots of candidates.filter(Boolean).sort((a, b) => Number(archivedClipShotsAreComplete(b)) - Number(archivedClipShotsAreComplete(a)))) {
                restored = restoreArchivedClipShots(director.source, group, shots);
                if (restored) break;
            }
            if (restored) {
                restoredShots = restored.full;
                director.source = restored.source;
                director.sourceHash = directorHash(director.source);
                patch.duration = restored.timing.duration;
                patch.sourceShotId = restored.timing.shots.map(s => s.id).join("~");
                const ids = restored.timing.shots.map(s => s.id);
                const frozenSlots = Array.isArray(frozen?.clip.storyboardShots) ? clipRows(frozen.clip.storyboardShots) : [];
                const sameFrozenCuts = frozenSlots.length === ids.length && frozenSlots.every((s, i) => s.id === ids[i] && s.duration === restored.timing.shots[i].duration);
                // Preserve a frozen panel only when its binding still denotes the exact
                // same picture; otherwise derive from the restored formal shot. Do not
                // attach today's unrelated keyframe merely because the shot ID survived.
                const liveRefs = clipRows(clip.referenceBindings), archivedRefs = clipRows(frozen?.clip.referenceBindings);
                const usableSlots = sameFrozenCuts ? frozenSlots.map(slot => {
                    const key = slot.referenceBindingId;
                    const before = archivedRefs.find(ref => ref.id === key), now = liveRefs.find(ref => ref.id === key);
                    return key && (!before?.storageKey || before.storageKey !== now?.storageKey) ? { id: slot.id, duration: slot.duration } : slot;
                }) : undefined;
                if (restored.full) {
                    const formal = deriveStoryboardTrack(draft, { shotIds: ids }, { ...clip, storyboardShots: [] });
                    patch.storyboardShots = timedStoryboardSlots(restored.timing, usableSlots ?? formal?.storyboardShots);
                    // Only apply the formal projection when there is no exact frozen panel set.
                    if (!usableSlots && formal) patch.referenceBindings = formal.referenceBindings;
                } else {
                    patch.storyboardShots = timedStoryboardSlots(restored.timing, usableSlots ?? clip.storyboardShots);
                }
            }
            if (typeof archivedPrompt === "string" && archivedPrompt.trim()) {
                patch.prompt = archivedPrompt;
                if (archivedPrompt !== clip.prompt) patch.storyboardPromptCues = frozen?.clip.prompt === archivedPrompt ? frozen.clip.storyboardPromptCues ?? [] : [];
                patch.promptCustom = true;
                // A historical Picture label is not authority for a current reference.
                const scheduleIssue = formalClipScheduleIssue(director.source, op.targetId, archivedPrompt);
                const historicalRefs = Array.isArray(submission.editableReferences) ? submission.editableReferences : null;
                const currentRefs = historicalRefs
                    ? compileReferenceSubmission(project!, { ...clip, ...patch, prompt: "" }).references : null;
                const refKey = (value: unknown) => {
                    const ref = record(value);
                    return [ref.token, ref.storageKey, ref.role, ref.assetId, ref.usage];
                };
                const referenceMismatch = currentRefs && historicalRefs && fingerprint(currentRefs.map(refKey)) !== fingerprint(historicalRefs.map(refKey));
                if (restored?.full && !scheduleIssue && !referenceMismatch) patch.promptSourceHash = director.sourceHash;
                staleInput = Boolean(referenceMismatch);
                if (referenceMismatch) selectionDiagnostic = {
                    code: "HISTORY_INPUT_SNAPSHOT_INCOMPLETE", severity: "warning", path: "request.ops", targetId: op.targetId,
                    message: "已恢复原始提示词；已选视频仍可预览。当前参考素材与历史版本不同，请核对图号",
                };
            }
            if ((!restoredShots || !patch.prompt) && !selectionDiagnostic) selectionDiagnostic = {
                code: "HISTORY_INPUT_SNAPSHOT_INCOMPLETE", severity: "warning", path: "request.ops", targetId: op.targetId,
                message: [!patch.prompt ? "此版本未留存原始提示词，当前提示词保持不变" : "已恢复原始提示词",
                    restoredShots ? "已恢复原始分镜" : restored?.warning || "此版本的分镜快照不完整或镜头已重新分组，无法完整恢复分镜"].join("；"),
            };
            // Video evidence and current outfit ownership are independent. No
            // history restore rewrites current selectors or references; refresh
            // only the editor's baseline for selectors already known to match.
            const projection = record(clip.productionClipProjection);
            const lookBaselines = segmentLookBaselines(director.source, group.shotIds);
            const ownsLookBaseline = Object.hasOwn(projection, "lookBaselines")
                ? fingerprint(lookBaselines) === fingerprint(projection.lookBaselines)
                : projection.sourceHash === priorSourceHash;
            if (projection.targetId === op.targetId && ownsLookBaseline) {
                patch.productionClipProjection = { ...projection, sourceHash: director.sourceHash, lookBaselines };
                if (patch.promptSourceHash) patch.directorSourceHash = director.sourceHash;
            }
            const selection = restoredH3Output(clip, { storageKey: op.storageKey, mimeType: media.mimeType,
                generationLogId: log.id, taskId: task.id, productionSelection: selectedResult });
            if (patch.promptSourceHash && !staleInput && parent?.kind === "canvas-h3-run"
                && parent.projectId === canvasId && record(task.result?.specification).status !== "mismatch") {
                // A fingerprint belongs to the exact completed child, not to the
                // last video selected in this slot or to a cancelled child pointer.
                const fingerprints = new Set(completedReceipts().map(event => event.payload.fingerprint));
                const [digest] = fingerprints;
                if (fingerprints.size === 1 && typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest)) {
                    const references = record(record(parent.input.runPlan).referenceDigests);
                    const mediaKeys = new Set([...log.references, ...clipRows(submission.editableReferences), ...clipRows(submission.actualReferences)]
                        .map(ref => record(ref).storageKey).filter((key): key is string => typeof key === "string" && Boolean(key)));
                    const changedMedia = [...mediaKeys].some(key => {
                        const archived = this.db.getMediaFile(key);
                        if (!archived?.filePath || !fs.existsSync(archived.filePath)) return true;
                        if (!Object.hasOwn(references, key)) return false;
                        try { return archivedMediaDigest(archived) !== references[key]; }
                        catch { return true; }
                    });
                    if (!changedMedia) {
                        const candidate = { ...project!, nodes: (project!.nodes as Record<string, any>[]).map(row => row.id !== op.nodeId ? row : {
                            ...row, metadata: { ...metadata, segments: clipRows(metadata.segments).map(part => part !== clip ? part
                                : { ...clip, ...selection, ...patch, cacheFingerprint: digest, inputOutdated: false }) },
                        }) };
                        const stores = createStores(this.db);
                        // Use the restored source, which has not been committed yet.
                        stores.projects.getStoryboardTrackResolver = () => parts => derivedStoryboardTracks(draft, parts);
                        const state = new H3RunPlanner(stores).selectedOutputStates(candidate, op.nodeId)
                            .find(row => row.segmentId === group.segmentId)?.state;
                        if (state === "current") patch.cacheFingerprint = digest;
                    }
                    if (!patch.cacheFingerprint) selectionDiagnostic ??= {
                        code: "HISTORY_INPUT_SNAPSHOT_INCOMPLETE", severity: "warning", path: "request.ops", targetId: op.targetId,
                        message: "已切换视频并恢复提示词与分镜；当前参考、生成设置或接续没有通过该版本的输入核对，视频仍可预览",
                    };
                }
            }
            const unchanged = alreadyActive && record(active?.productionSelection).taskId === taskId
                && clip.inputOutdated === staleInput && (clip.cacheFingerprint || "") === (patch.cacheFingerprint || "")
                && Object.entries(patch).every(([key, value]) => fingerprint(clip[key]) === fingerprint(value));
            operations = unchanged ? [] : [{ type: "update_h3_segment", nodeId: op.nodeId, segmentId: group.segmentId,
                expectedFields: { resultStorageKey: clip.resultStorageKey, status: clip.status, prompt: clip.prompt },
                patch: { ...selection, ...patch, inputOutdated: staleInput },
            }];
            if (restored) { group.shotIds = restored.timing.shots.map(s => s.id); projectDirector(draft); }
            const writtenGroup = draft.clipGroups.find(row => row.id === group.id) ?? group;
            Object.assign(writtenGroup, { selectedResult, inputOutdated: staleInput });
            if (patch.promptSourceHash && typeof patch.prompt === "string")
                notePrompt?.(op.targetId, patch.prompt, String(patch.promptSourceHash));
            // 级联标脏（影策 drama_canvas.go Cascade 语义）：切回更早/不同的成片时，
            // 依赖本段尾帧的下一段必须重跑（只靠 tail-frame-worker 的 sourceStorageKey CAS 会让旧锚点失效，
            // 但下一段自身不会被标过期），且整集成片显式过期——不依赖 generatedAt 与 final.at 的时间先后，
            // 否则切回更早的 take 时 isFinalStale() 因时间比较判不出过期。
            const needsCascade = !alreadyActive || staleInput && clip.inputOutdated !== true
                || ["prompt", "duration", "storyboardShots"].some(key => Object.hasOwn(patch, key) && fingerprint(patch[key]) !== fingerprint(clip[key]));
            if (needsCascade) {
                const outgoing = (director.boundaries || []).filter((boundary: Record<string, unknown>) =>
                    String(boundary.from) === op.targetId && (
                        boundary.tailFrame === true || boundary.motionContext === true || boundary.videoContinuation === true));
                const nextIds = new Set(outgoing.map((boundary: Record<string, unknown>) => String(boundary.to)));
                for (const next of draft.clipGroups) {
                    if (!nextIds.has(String(next.id))) continue;
                    next.inputOutdated = true;
                    // 同步把画布上该段的提示词/绑定标成过期（运行时投影，不写源稿）。
                    if (next.nodeId && next.segmentId && (project!.nodes as Record<string, any>[]).some(node =>
                        node.id === next.nodeId && Array.isArray(node.metadata?.segments) && node.metadata.segments.some((row: Record<string, unknown>) => row.id === next.segmentId))) {
                        operations.push({ type: "update_h3_segment", nodeId: next.nodeId, segmentId: next.segmentId,
                            patch: { inputOutdated: true } });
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
            // A history item can be absent from the current gallery. Restore
            // its verified archive entry before pinning it in the same atomic
            // canvas command. The normal selection guard must see a successful
            // image even on first restore and must still reject invented ids.
            const { smartImageReferenceSelection, ...restoredMetadata } = selectedMetadata;
            operations = [{ type: "update_node", id: op.nodeId, metadata: restoredMetadata }];
            if (smartImageReferenceSelection) {
                operations.push({ type: "update_node", id: op.nodeId, metadata: { smartImageReferenceSelection } });
            }
        }
        if (canvasCommits && operations.length) this.db.applyCanvasProjectOperations(canvasId!, op.canvasRevision, operations, { operationId: `${operationId}:result:${op.targetKind}:${op.targetId}`, runtimeWrite: true, withinTransaction: true, deferredCommits: canvasCommits, source: { kind: "system", clientId: "production:history", label: "选用制作历史结果" } });
        return selectionDiagnostic;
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
            candidate.storyBeats = structuredClone(record.draft.storyBeats);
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
    private jianyingPlan(id: string, input: { draftRoot?: string; captions?: boolean; calibration?:SubtitleCalibration|null }) {
        const current = this.getForRead(id);
        const draft = current.draft;
        const director = draft.director;
        const source = director ? record(director.source) : {};
        const hasSourceSegments = Array.isArray(source.segments);
        const sourceSegments = clipRows(source.segments);
        const sourceShots = clipRows(source.shots);
        const shotById = new Map(sourceShots.map(shot => [String(shot.id), shot]));
        const canvasId = this.ownerKind === "canvas" ? id : this.episodeInfo(id).canvasId;
        const nodes = canvasId ? ((this.db.getCanvasProject(canvasId)?.nodes || []) as Array<Record<string, any>>) : [];

        const groups = draft.clipGroups || [];
        const groupById = new Map(groups.map(group => [String(group.id), group]));
        // 与成片使用同一个正式分段清单；已删除段的旧投影不能混回剪映草稿。
        // 没有正式分段的旧稿才沿用 Clip 组，保留原有兼容。
        const orderedIds: string[] = [];
        const seen = new Set<string>();
        for (const seg of hasSourceSegments ? sourceSegments : groups) {
            const segId = String(seg?.id || "");
            if (segId && !seen.has(segId)) { seen.add(segId); orderedIds.push(segId); }
        }
        const owner = { kind: this.ownerKind, id };
        const runtime = segmentExecutionIndex(nodes, owner, {
            targetIds: new Set(orderedIds), allowUnprojected: !hasSourceSegments,
        });
        const fpsNumerator = Number(source.fps_num || 0), fpsDenominator = Number(source.fps_den || 1);
        const fps = fpsNumerator > 0 && fpsDenominator > 0 ? fpsNumerator / fpsDenominator : 24;

        const segments: JianyingPreflightSegmentInput[] = orderedIds.map((segId, position) => {
            const authored = sourceSegments.find(seg => String(seg.id) === segId);
            const group = groupById.get(segId);
            const shotIds = clipRows(authored ? authored.shot_ids : group?.shotIds)
                .map(shot => String(typeof shot === "string" ? shot : shot?.id || ""))
                .filter(Boolean);
            const shots = shotIds.map(shotId => shotById.get(shotId)).filter(Boolean) as Array<Record<string, any>>;
            const target = runtime.byTarget.get(segId);
            // 兼容没有正式分段投影的旧稿，但不得取用历史归档或别集节点。
            const legacyNode = !hasSourceSegments && group?.nodeId
                ? nodes.find(item => String(item.id) === group.nodeId
                    && isOwnedH3ExecutionNode(item, owner)) : undefined;
            const legacyClips = clipRows(record(legacyNode?.metadata).segments)
                .filter(seg => String(seg.id) === group?.segmentId
                    && !record(seg.productionClipProjection).targetId);
            const ambiguousResult = runtime.ambiguous.has(segId) || (!target && legacyClips.length > 1);
            const clip = ambiguousResult ? undefined : target?.clip ?? (legacyClips.length === 1 ? legacyClips[0] : undefined);
            const resultStorageKey = String(clip?.resultStorageKey || "");
            // 结构化 stale：H3 段与 Clip 组任一标记 inputOutdated 即为旧版本，不用 notice 正则。
            const stale = clip?.inputOutdated === true || group?.inputOutdated === true;
            const clipDurationMs = Number(clip?.duration || 0) * 1000;
            const shotFrames = shotIds.reduce((sum, shotId) => sum + Number(shotById.get(shotId)?.duration_frames || 0), 0);
            const estimatedDurationMs = clipDurationMs > 0 ? clipDurationMs : shotFrames / fps * 1000;
            const media = resultStorageKey ? this.db.getMediaFile(resultStorageKey) : null;
            // Exact producing/inherited/adopted selection evidence is shared with
            // composition. Preserve compatible old user imports, but never allow
            // foreign logs without durable proof. Oversized media is rejected by
            // the existing limit before any whole-file digest scan.
            let provenanceBlocked:string|undefined;
            if (this.ownerKind==="episode"&&canvasId&&clip&&media&&media.bytes<=JIANYING_ARCHIVE_MAX_BYTES && resultStorageKey) {
                const provenance=selectedClipProvenance(this.db,{episodeId:id,projectId:canvasId,targetId:segId,
                    nodeId:target?.nodeId??String(legacyNode?.id??""),segmentId:target?.segmentId??String(clip.id??""),clip});
                if(!provenance.eligible)provenanceBlocked=provenance.reason??"unverified";
            }
            const readable=Boolean(media&&mediaReadable(media.filePath,media.bytes));
            const actualDigest=media&&readable&&media.bytes<=JIANYING_ARCHIVE_MAX_BYTES&&!provenanceBlocked
                ? selectedVideoArchiveDigest(media):null;
            if(media&&readable&&media.bytes<=JIANYING_ARCHIVE_MAX_BYTES&&!actualDigest&&!provenanceBlocked)
                provenanceBlocked="archive_invalid";
            const title = String(authored?.title || shots.map(shot => shot.title).filter(Boolean).join(" / ") || `第 ${position + 1} 段`);
            return {
                id: segId, title, shotIds, estimatedDurationMs, resultStorageKey, stale, ambiguousResult, provenanceBlocked,
                media: media ? { storageKey: media.storageKey, filePath: media.filePath, mimeType: media.mimeType,
                    bytes: media.bytes, durationMs: media.durationMs, sha256: actualDigest||media.sha256, archivedSha256:media.sha256||null, width: media.width, height: media.height } : null,
                readable,
            };
        });

        const preview = planJianyingDraftPreview({
            episodeId: id,
            sourceHash: String(director?.sourceHash || ""),
            productionRevision: current.revision,
            draftRoot: input.draftRoot,
            captions: input.captions!==false,
            segments,
            source: director ? director.source : undefined,
            aspectRatio: draft.settings?.videoAspectRatio,
            calibration: input.calibration,
        });
        return { preview, segments, draft, source, director, current };
    }

    previewJianyingDraft(id: string, input: { draftRoot?: string; captions?: boolean;calibration?:SubtitleCalibration|null } = {}): DramaJianyingDraftPreview {
        const linked=this.linked(id); if(linked)return linked.service.previewJianyingDraft(linked.id,input);
        return withProjectRead(this.db.db,()=>this.jianyingPlan(id,input).preview);
    }

    /**
     * 真导出准备（对齐影策 PrepareDramaJianyingDraft）：重跑 plan，用 revision 做 409 防篡改，
     * 按 allowIncomplete / allowStale 放行，再装配草稿文件 + 字幕计划。不写 ZIP、不写用户本机草稿目录。
     */
    prepareJianyingExport(id:string,input:JianyingHandoffInput):JianyingExportPlan {
        const linked=this.linked(id);if(linked)return linked.service.prepareJianyingExport(linked.id,input);
        return withProjectRead(this.db.db,()=>this.prepareJianyingPlan(id,input).plan);
    }

    private prepareJianyingPlan(id:string,input:JianyingHandoffInput,previewOnly=false) {
        const { preview, segments, source, director,current } = this.jianyingPlan(id, { draftRoot: input.draftRoot, captions: input.captions!==false,calibration:input.calibration });
        // 影策 :201-203：下载时 revision 与现场重算的交付指纹不一致 ⇒ 409，拒绝导出。
        if (typeof input.revision === "string" && input.revision && input.revision !== preview.revision) {
            throw new JianyingRevisionConflictError(input.revision, preview.revision);
        }
        if (!previewOnly && preview.missingSegments > 0 && input.allowIncomplete !== true) {
            throw new JianyingExportBlockedError(
                `预检发现 ${preview.missingSegments} 个不可导出段；请确认跳过后重试（allowIncomplete=true）`,
                "JIANYING_INCOMPLETE_BLOCKED", { missingSegments: preview.missingSegments });
        }
        if (!previewOnly && preview.staleSegments > 0 && input.allowStale !== true) {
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
        const plan=makeJianyingExportPlan({
            preview, segments, source, sourceHash: String(director?.sourceHash || ""), title,
            draftRoot: input.draftRoot, captions: input.captions!==false, width: input.width, height: input.height, calibration: input.calibration,
        });
        return {plan,sourceTargetIds:segments.map(s=>s.id),current};
    }

    /** The standalone canvas route is allowed to export a legacy full package,
     * but an episode delivery has stable history ownership. Linked canvases
     * always resolve to the canonical episode ID before preparing/recording. */
    prepareJianyingHandoff(id:string,input:JianyingHandoffInput,previewOnly=false):JianyingHandoff {
        const linked=this.linked(id);if(linked)return linked.service.prepareJianyingHandoff(linked.id,input,previewOnly);
        if(this.ownerKind!=="episode")throw new JianyingExportBlockedError("增量交付仅支持正式分集","JIANYING_DELIVERY_INVALID");
        return withProjectRead(this.db.db,()=>{
            const {plan,sourceTargetIds,current}=this.prepareJianyingPlan(id,input,previewOnly);
            if(input.baseline!=null&&input.baselineId)throw new JianyingExportBlockedError("上次交付只可选择一种清单来源","JIANYING_DELIVERY_INVALID");
            const baseline=input.baselineId?getJianyingDelivery(this.db,id,input.baselineId):input.baseline;
            if(input.baselineId&&!baseline)throw new JianyingExportBlockedError("找不到本集对应的交付清单","JIANYING_DELIVERY_NOT_FOUND");
            const mode=input.mode??(baseline?"incremental":"zip");
            if(mode!=="zip"&&(input.includeStoryboard||input.includeReviewReport||input.includeFinalPreview))
                throw new JianyingExportBlockedError("附加制作报告仅支持完整 ZIP","JIANYING_DELIVERY_INVALID");
            const delivery=prepareJianyingDelivery(plan,{episodeId:id,productionRevision:current.revision,sourceTargetIds,
                captions:input.captions!==false,baseline,mode});
            const extraFiles:Record<string,string>={},extraMedia:JianyingPackageMedia[]=[];
            if (input.includeStoryboard) {
                const value=(v:unknown)=>String(v??"").replace(/"/g,'""');
                const csvCell=(v:unknown)=>{const text=value(v);return '"'+(/^[=+\-@\t\r]/.test(text)?"'":"")+text+'"';};
                const groups=new Map(current.draft.clipGroups.flatMap(group=>group.shotIds.map(shotId=>[shotId,group.id] as const)));
                const rows=[["镜头 ID","剧情段 ID","镜头标题","画面","机位","计划时长秒"],...current.draft.shots.map(shot=>
                    [shot.id,groups.get(shot.id),shot.title,shot.visual,shot.camera,shot.duration])];
                extraFiles["制作资料/分镜表.csv"]="\uFEFF"+rows.map(row=>row.map(csvCell).join(",")).join("\r\n")+"\r\n";
                extraFiles["制作资料/剧本.md"]=["# "+plan.name,"",...current.draft.scenes.flatMap(scene=>[
                    "## "+(scene.heading||scene.id),"",...scene.blocks.flatMap(block=>[(block.kind==="dialogue"?"**"+(block.speaker||"人物")+"**":"动作"),block.text,""])] )].join("\n");
            }
            if (input.includeReviewReport) {
                const reportHeader = {scope:"current_selected_media",episodeId:id,productionRevision:current.revision,
                    note:"只读已存证据。抽样观察不是整段动作验收，未回听的对白不能标记通过；未调用审片或语音模型。"};
                try {
                    const audit=auditDirectorPrompts(this,id,delivery.manifest.clips.map(clip=>clip.targetId));
                    const byTarget=new Map(delivery.manifest.clips.map(clip=>[clip.targetId,clip]));
                    const clips=audit.clips.map(clip=>{
                        const selected=byTarget.get(clip.targetId),matches=!!selected&&clip.selectedVideo?.sha256===selected.sha256&&clip.selectedVideo?.storageKey===selected.storageKey;
                        return {targetId:clip.targetId,shotIds:clip.shotIds,sha256:selected?.sha256,reviewScope:matches?clip.reviewScope:null,
                            visualReview:matches?clip.visualReview:"not_reviewed",visualReceipt:matches?clip.visualReceipt:null,
                            modelObservation:matches?clip.modelObservation:null,technicalIssues:clip.issues,
                            dialogueStatus:"not_included",note:"对白回听证据请在对应片段核对，本报告不调用语音模型"};
                    });
                    const continuity=audit.continuity.filter(edge=>byTarget.get(edge.leftTargetId)?.sha256===edge.left?.sha256&&byTarget.get(edge.rightTargetId)?.sha256===edge.right?.sha256);
                    extraFiles["审片报告/质量证据.json"]=JSON.stringify({...reportHeader,clips,continuity},null,2)+"\n";
                } catch {
                    extraFiles["审片报告/质量证据.json"]=JSON.stringify({...reportHeader,clips:delivery.manifest.clips.map(clip=>({targetId:clip.targetId,sha256:clip.sha256,visualReview:"not_reviewed",dialogueStatus:"not_included"})),reason:"当前审片证据不可读取"},null,2)+"\n";
                    delivery.warnings.push("未能读取当前审片证据，仅导出未核对标记");
                }
            }
            if (input.includeFinalPreview) {
                try {
                    const episode=this.db.getDramaEpisode(id);
                    const final=current.draft.director?.workflow.finalResource as Record<string,any>|undefined;
                    const key=String(final?.storageKey||"");
                    const media=key?this.db.getMediaFile(key):null;
                    const selection=resolveSelectedFinalSelection(id,current,episode?.canvasId?this.db.getCanvasProject(episode.canvasId):null,this.db);
                    const exact=selection.clips.length===delivery.manifest.clips.length&&selection.clips.every((clip,i)=>{
                        const item=delivery.manifest.clips[i];return clip.targetId===item.targetId&&clip.storageKey===item.storageKey&&Math.round(clip.duration*1000)===item.durationMs;
                    });
                    const task=final?.taskId?this.db.getTask(String(final.taskId)):null;
                    const proof=finalTechnicalProof(task,media);
                    const digest=media&&media.sha256&&media.bytes<=JIANYING_ARCHIVE_MAX_BYTES?selectedVideoArchiveDigest(media):null;
                    if(!key||!final||!media||!digest||!proof||selection.reason||!exact||final.stale===true
                        || (episode?.finalResource&&episode.finalResource!==key)
                        || JSON.stringify(finalClipManifest(selection.clips))!==JSON.stringify(final.clipManifest)
                        || !sequenceConcatMatches(task,key,selection.clips)
                        || !mediaReadable(media.filePath,media.bytes)||!jianyingVideoSuffix(media))
                        throw new Error("成片未通过交付证据校验");
                    if(plan.preview.mediaBytes+media.bytes>JIANYING_ARCHIVE_MAX_BYTES)throw new Error("完整包超过大小上限");
                    extraMedia.push({path:"预览成片/episode."+jianyingVideoSuffix(media),filePath:media.filePath,bytes:media.bytes,sha256:digest});
                }catch {
                    delivery.warnings.push("所选整集预览未取得匹配现行选片的完整成片证据或超出包体限制，本包未附预览成片");
                }
            }
            // Bind optional extras to the same preview revision. Include their
            // exact bytes only in the explicit full ZIP mode.
            const packagePlan={ files:Object.entries(extraFiles).map(([path,text])=>({path,bytes:Buffer.byteLength(text),sha256:crypto.createHash("sha256").update(text).digest("hex")})),
                media:extraMedia.map(({filePath:_,...item})=>item), options:[!!input.includeStoryboard,!!input.includeReviewReport,!!input.includeFinalPreview] };
            if(packagePlan.options.some(Boolean)) {
                delivery.revision=crypto.createHash("sha256").update(JSON.stringify([delivery.revision,packagePlan])).digest("hex");
            }
            if(input.deliveryRevision&&input.deliveryRevision!==delivery.revision)throw new JianyingRevisionConflictError(input.deliveryRevision,delivery.revision);
            return {...delivery,extraFiles,extraMedia,packagePlan};
        });
    }
    jianyingDeliveryHistory(id:string) {
        const owner=this.ownerIdentity(id);
        if(owner.kind!=="episode")return [];
        this.episodeInfo(id);
        return listJianyingDeliveries(this.db,owner.id);
    }
    jianyingDeliveryManifest(id:string,deliveryId:string) {
        const owner=this.ownerIdentity(id);
        if(owner.kind!=="episode")return null;
        this.episodeInfo(id);
        return getJianyingDelivery(this.db,owner.id,deliveryId);
    }
    recordJianyingHandoff(manifest:JianyingDeliveryManifest,details?:{name?:string;draftId?:string;deliveryVersion?:number}) {
        return recordJianyingDelivery(this.db,manifest,manifest.mode,details);
    }

    /**
     * 一键导入剪映：与 ZIP 导出共用同一套准备闸门（预检 / revision 409 / 放行项 / 8GB 上限 / 素材可读性），
     * 之后直接把草稿文件 + materials + 封面写进本机剪映草稿目录，并登记 root_meta_info.json，
     * 重新打开剪映即可在本地草稿列表看到（需要 Backend 与剪映在同一台电脑）。每次创建独立版本，旧精剪草稿保留。
     */
    importJianyingDraftLocal(id: string, input:JianyingHandoffInput): JianyingLocalImportResult & {deliveryId?:string;manifest?:JianyingDeliveryManifest} {
        const linked=this.linked(id);if(linked)return linked.service.importJianyingDraftLocal(linked.id,input);
        if(this.ownerKind!=="episode")return importJianyingDraftLocal(this.prepareJianyingExport(id,input),{backupRoot:this.jianyingImportBackupRoot()});
        if(input.baselineId||input.baseline!=null)throw new JianyingExportBlockedError("新建草稿不能使用增量清单","JIANYING_DELIVERY_INVALID");
        const delivery=this.prepareJianyingHandoff(id,{...input,mode:"local_import"});
        const result=importJianyingDraftLocal(delivery.plan,{backupRoot:this.jianyingImportBackupRoot()});
        if(!result.registered)throw new JianyingExportBlockedError("草稿尚未登记，不记录成功交付","JIANYING_DELIVERY_INVALID");
        this.recordJianyingHandoff(delivery.manifest,{name:result.name,draftId:result.draftId,
            deliveryVersion:(result as JianyingLocalImportResult & {deliveryVersion?:number}).deliveryVersion});
        return {...result,deliveryId:delivery.manifest.deliveryId,manifest:delivery.manifest};
    }

    /** 一键导入的旧草稿 / 剪映索引备份目录：放数据目录，不污染剪映草稿目录本身。 */
    jianyingImportBackupRoot() { return path.join(this.legacyDataDir, "jianying-import-backups"); }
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

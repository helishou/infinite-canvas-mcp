import {resolveDirectingRules} from "@basketikun/canvas-agent/drama/directing-rules";
import {auditStoryboardRhythm} from "@basketikun/canvas-agent/drama/folder-rhythm-audit";
import {authorDurationSeconds,authorFps} from "@basketikun/canvas-agent/drama/author-timing";
import { WORK_ASSET_IMPORT_ROUTE, workAssetImportSchema } from "@basketikun/canvas-agent/drama/work-asset-import-api";
import { indexH3Boundaries } from "../canvas/h3-boundary-source.js";
import crypto from "node:crypto";
import { bindingDiagnosisPage } from "../drama/binding-diagnosis-page.js";
import express, { type Router } from "express";
import { ZodError } from "zod";

import { EpisodeProductionService, ProductionConflictError, type ProductionRecord } from "../drama/production.js";
import { importWorkAssets } from "../drama/import-work-assets.js";
import { JianyingRevisionConflictError, JianyingZipWriter, writeJianyingExport, type SubtitleCalibration } from "../drama/jianying-export.js";
import { JianyingLocalImportError } from "../drama/jianying-local-import.js";
import { jianyingIncrementalFileName, writeJianyingIncrementalDelivery } from "../drama/jianying-delivery.js";
import { PRODUCTION_OWNER_ROUTES, PRODUCTION_EDIT_SUFFIX, PRODUCTION_PUBLISH_SUFFIX, PRODUCTION_RESTORE_SUFFIX, PRODUCTION_PREFLIGHT_SUFFIX, PRODUCTION_RECEIPT_SUFFIX } from "@basketikun/canvas-agent/drama/production-owner";
import { productionRestoreSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { resolveProductionTarget } from "@basketikun/canvas-agent/drama/production-contract";
import type { EpisodeProductionRunner } from "../drama/production-runner.js";
import { getProductionContract } from "@basketikun/canvas-agent/skills/production-runtime";
import { productionSceneWorkHttpSchemas, productionWorkspaceSchemas, productionContractQuerySchema, validateProductionContractQuery } from "@basketikun/canvas-agent/drama/production-contract";
import { ProductionValidationError } from "@basketikun/canvas-agent/drama/production-validation";
import { productionPreflightSchema, productionReadSchema, projectProductionRead, projectProductionVersion, validateProductionSourceFields } from "@basketikun/canvas-agent/drama/production-contract";
import { compilationArtifactFreshness } from "@basketikun/canvas-agent/drama/compilation-scope";
import { deriveSegmentStates, segmentPromptStatus, withSegmentState, type SegmentStateBinding, type SegmentStateClip, type SegmentStateRuntime } from "../drama/segment-state.js";
import { applySegmentReferenceOverrides } from "../drama/clip-inputs.js";
import { deriveSegmentReferenceBindings } from "../drama/segment-reference-bindings.js";
import { readEpisodeMediaReconciliation } from "../drama/episode-media-reconciliation.js";
import { entityStorageMap } from "../drama/reference-storage.js";
import type { CanvasProject } from "../db.js";
import { readSegmentExecutions, segmentExecutionTargets } from "../drama/segment-execution.js";
import { findReprocessableVideoOnCanvas, VideoReprocessFailure } from "../drama/video-reprocess.js";
import { ClipRefreshCoordinator } from "../drama/clip-refresh.js";
import { selectedVideoArchiveDigest } from "../canvas/archived-media-digest.js";
import { selectedClipProvenance } from "../drama/selected-clip-provenance.js";
import { effectiveTargetInput, inputHash } from "../drama/canvas-inputs.js";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { compileH3Submission } from "../canvas/h3-clip-compilation.js";
import { compileReferenceSubmission, inferReferenceRole, inferReferenceMediaType, referenceGroupingInputHash } from "@basketikun/canvas-agent/reference-contract";
import { segmentVideoPreflight, type PromptInput, type PromptInputs } from "../drama/pipeline/prompt-input.js";
import { withProjectRead } from "../stores/canvas-project-storage.js";
import { completeAuthorizedPromptWrite } from "../segment-prompt-events.js";
import { reviewSegmentFingerprint, sampleReviewFingerprint } from "../drama/pipeline/episode-readiness.js";
import type { StudioSegmentQueueReader } from "../drama/pipeline.js";
import { verifyScheduledVideoReuse } from "../drama/pipeline/workflow-reuse.js";
import { createStores } from "../stores/index.js";
import { readSegmentVideoDependencies } from "../drama/pipeline/video-dependencies.js";
import { clipRefreshReceipt } from "../drama/clip-refresh.js";
import { z } from "zod";
import { SceneWorkCoordinator } from "../drama/scene-work.js";
import type { BackendEventBus } from "../events.js";
import { directorHash, publicProductionRecord } from "../drama/director.js";
import type { ProductionAgentPool } from "@basketikun/canvas-agent/agent/production";
import { createLogger } from "../logger.js";
import { commitStudioFinal, studioFinalComposeSchema } from "../drama/studio-final-compose.js";
import { previewStudioSubmission, selectedStudioSubmission } from "../drama/studio-clip-submission.js";
import { previewEpisodeReferenceRepair,applyEpisodeReferenceRepair,previewEpisodeAuthorReview,applyEpisodeAuthorReview,referenceRepairRequest,referenceRepairApply,referenceAuthorApply } from "../drama/episode-reference-repair.js";
import { previewSceneReferenceBatch, sceneReferenceBatchRequest } from "../drama/scene-reference-batch.js";
import { readEpisodeCheckout, chunkEpisodeCheckout } from "../drama/episode-checkout.js";
import { inspectDirectorVideo } from "../drama/director-visual-inspection.js";
import { auditDirectorPrompts, saveDirectorVisualReview, saveDirectorVisualRepairEdit, prepareEditedVisualRepair, prepareDirectorVisualRepair, readDirectorVisualRepairDraft } from "../drama/director-prompt-audit.js";
import { listStudioClipVideoModels, saveStudioClipVideoModels } from "../drama/studio-clip-video-models.js";
import { DRAMA_VIDEO_RESOLUTION_TIERS } from "@basketikun/canvas-agent/drama/video-resolution";
import { readStudioClipVideoResolution, saveStudioClipVideoResolution, saveStudioClipVideoResolutions } from "../drama/studio-clip-video-resolution.js";
import { applyMediaInheritance, previewMediaInheritance } from "../drama/clip-inheritance.js";
import { previewEpisodeSplit, applyEpisodeSplit } from "../drama/episode-split.js";
import { readProductionContext } from "../drama/production-context.js";

const sceneCoordinators = new Map<string, SceneWorkCoordinator>();
const logger = createLogger("drama-production-routes");

/**
 * 生成回执（clipRefreshes）是否随本次制作读取返回。
 *
 * 该字段实测 91,832 字符（整包 ~100 KB），且只描述「哪些 Clip 的编译刷新还没结束」——与读摘要、
 * 读某一段源稿、读某个产物都无关。因此：
 * - 网页工作台走 `view=full`（调用不带 view，路由缺省 full），默认返回，行为不变；
 * - 摘要与定向读（summary / source / artifact / workbench / numbering）默认不返回；
 * - 显式 includeRefreshes 始终优先：只有 "false" 表示关闭，其余值沿用旧语义视为开启。
 */
export function includeClipRefreshesByDefault(view: unknown, requested: unknown): boolean {
    if (requested !== undefined && requested !== null) return String(requested) !== "false";
    return String(view ?? "full") === "full";
}

function batchReceipt(batch: ReturnType<EpisodeProductionService["getBatch"]>) {
    if (!batch) return batch;
    if (!batch.executionSnapshot) return batch;
    const snapshot = batch.executionSnapshot;
    return { ...batch, executionSnapshot: { schemaVersion: snapshot.schemaVersion, inputBasis: snapshot.inputBasis, canvasId: snapshot.canvasId,
        canvasRevision: snapshot.canvasRevision, planHash: snapshot.planHash, targets: snapshot.targets.map(({ id, nodeId, segmentId, inputHash, dependencies }) => ({ id, nodeId, segmentId, inputHash, dependencies })), blockedTargets: snapshot.blockedTargets, warnings: snapshot.warnings } };
}

/** 画布参考绑定真值：真实存储里序号写作 order，少数写作 ordinal；enabled/assetId 也原样带给下游过滤。 */
function collectBindings(segment: any, sharedKeys: Map<string, string>, overrides?: Record<string, any>): SegmentStateBinding[] | undefined {
    if (!Array.isArray(segment?.referenceBindings)) return undefined;
    return segment.referenceBindings.map((binding: any) => {
        const item: SegmentStateBinding = {};
        // 只有自动跟随共享资产的槽位用当前主图。精确选图、服装及本段手选由正式投影负责。
        const manual = binding?.pictureBindingId || binding?.sourceNodeId || binding?.outfitId
            || binding?.resultSelectionPolicy?.mode === "selected_result"
            || (Array.isArray(overrides?.additions) && overrides.additions.some((row: any) => row?.id === binding?.id))
            || (Array.isArray(overrides?.lookOverrides) && overrides.lookOverrides.some((row: any) => row?.toStorageKey === binding?.storageKey));
        const storageKey = !manual && sharedKeys.has(binding?.assetId) ? sharedKeys.get(binding?.assetId) : binding?.storageKey;
        if (typeof storageKey === "string" && storageKey) item.storageKey = storageKey;
        if (typeof binding?.label === "string" && binding.label) item.label = binding.label;
        const ordinal = binding?.ordinal ?? binding?.order;
        if (typeof ordinal === "number" && Number.isFinite(ordinal)) item.ordinal = ordinal;
        if (typeof binding?.enabled === "boolean") item.enabled = binding.enabled;
        if (typeof binding?.assetId === "string" && binding.assetId) item.assetId = binding.assetId;
        return item;
    });
}

function collectClipState(segment: any, bindings?: SegmentStateBinding[]): SegmentStateClip {
    const state: SegmentStateClip = {};
    if (typeof segment?.status === "string" && segment.status) state.status = segment.status;
    if (segment?.errorDetails !== undefined && segment.errorDetails !== null) state.errorDetails = segment.errorDetails;
    if (typeof segment?.inputOutdated === "boolean") state.inputOutdated = segment.inputOutdated;
    if (typeof segment?.resultStorageKey === "string" && segment.resultStorageKey) state.resultStorageKey = segment.resultStorageKey;
    if (typeof segment?.tailFrameContinuation === "boolean") state.tailFrameContinuation = segment.tailFrameContinuation;
    if (typeof segment?.taskMode === "string" && segment.taskMode) state.taskMode = segment.taskMode;
    if (bindings) state.referenceBindings = bindings;
    if (typeof segment?.segmentIndex === "number" && Number.isFinite(segment.segmentIndex)) state.segmentIndex = segment.segmentIndex;
    // 提示词真值与写入时的制作源哈希要一起下发：segment-state 判定 stale 需要两者同源，缺一不可。
    state.prompt = typeof segment?.prompt === "string" ? segment.prompt : "";
    if (typeof segment?.promptSourceHash === "string" && segment.promptSourceHash) state.promptSourceHash = segment.promptSourceHash;
    return state;
}

/**
 * 段状态的运行态真值：
 * - 等待原因/上游阶段：drama_pipeline_jobs（前端 pipeline.jobs 同源）、episode_production_runs，
 *   段级渠道等待只读当前正式 task，详情见 segment-execution。
 *   upstreamStage 是本地流水线阶段，不是 providerStage：本地 task_events 没有阶段文案，providerStage 不填。
 * - clipStates：画布 Clip 的段状态真值，按 productionClipProjection.targetId 索引（status/errorDetails/
 *   inputOutdated/resultStorageKey/tailFrameContinuation/taskMode/referenceBindings/segmentIndex/waitReason）。
 *   bindingsBySegment 同源喂给下游的 references 真值入口。
 * - custom：画布 Clip 的 productionClipProjection.targetId → promptCustom（用户手动改写提示词的真值）。
 * - videoReprocessable：复用 findReprocessableVideo 对每段做只读判定（已生成视频但后处理失败）。
 * 任何读取失败（旧库无表、无画布、无剧集）都退化为不带该真值，绝不编造。
 * 后者按段核对生成日志，但共用已读取的画布，不重复加载整份画布。
 */
export function readSegmentStateRuntime(service: EpisodeProductionService, episodeId: string, production?: Pick<ProductionRecord, "draft">, queue?: { project: CanvasProject | null; targets?: ReturnType<typeof segmentExecutionTargets> }): SegmentStateRuntime | undefined {
    try {
        const backend = service.storageDatabase();
        const db = backend?.db;
        if (!backend || typeof db?.prepare !== "function" || !episodeId) return undefined;
        const jobs = (db.prepare(`SELECT episode_id, kind, stage, status, error,
                CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.segmentId') END AS segment_id
                FROM drama_pipeline_jobs WHERE episode_id=? AND status IN ('queued','running','blocked')
                ORDER BY priority DESC, created_at ASC`)
            .all(episodeId) as Array<{ episode_id: string; kind: string; stage: string; status: string; error: string | null; segment_id: string | null }>)
            .map(row => ({ episodeId: row.episode_id, kind: row.kind, stage: row.stage, status: row.status, error: row.error,
                segmentId: row.segment_id || undefined }));
        const runs = (db.prepare("SELECT episode_id, status, error FROM episode_production_runs WHERE episode_id=? ORDER BY version DESC")
            .all(episodeId) as Array<{ episode_id: string; status: string; error: string | null }>)
            .map(row => ({ episodeId: row.episode_id, status: row.status, error: row.error }));
        const runtime: SegmentStateRuntime = { jobs, runs };

        const episode = service.episodeInfo(episodeId);
        // 事件行属于分集而非画布。即使画布暂时读不到，本轮状态和错误也必须同源。
        try {
            const rows = db.prepare(
                "SELECT segment_id, prompt_status, prompt_error, prompt_revision, input_hash, task_id FROM episode_segment_prompt_states WHERE episode_id=?",
            ).all(episodeId) as Array<{ segment_id: string; prompt_status: string; prompt_error: string | null; prompt_revision: number; input_hash: string; task_id: string | null }>;
            const promptStates: NonNullable<SegmentStateRuntime["promptStates"]> = {};
            for (const row of rows) {
                const status = segmentPromptStatus(row.prompt_status);
                if (status) promptStates[row.segment_id] = { status, error: row.prompt_error, revision: row.prompt_revision, inputHash: row.input_hash, taskId: row.task_id };
            }
            if (Object.keys(promptStates).length) runtime.promptStates = promptStates;
        } catch { /* 旧库缺表时保留撰写任务与编译回执的回退。 */ }

        try {
            const canvasId = String(episode?.canvasId || "");
            const project = queue ? queue.project : canvasId ? backend.getCanvasProject(canvasId) : undefined;
            if (!project || project.id !== canvasId) return runtime;
            // HTTP reads already have the canonical draft. Runtime hydration
            // only reconstructs Clip associations, not the director inputs used here.
            let director: Record<string, any> = {};
            try { director = (production ?? service.get(episodeId)).draft?.director || {}; }
            catch { /* 无正式稿时仍可读取当前画布的任务状态。 */ }
            const source = director.source || {};
            const segRows = Array.isArray(source.segments) ? source.segments as Array<Record<string, any>> : [];
            const sourceById = new Map(segRows.map(seg => [String(seg?.id || ""), seg]));
            const customSegments: Record<string, boolean> = {};
            const clipStates: Record<string, SegmentStateClip> = {};
            // 下游 segment-state 同时读 bindingsBySegment（references 真值源）；与 clipStates.referenceBindings 同源同值。
            const bindingsBySegment: Record<string, SegmentStateBinding[]> = {};
            // 共享画布 canonical 图优先于画布段里可能过期的 storageKey；提交路径同样以它为真值。
            const storageOverride = entityStorageMap(project.nodes, source);
            const sharedKeys = new Map<string, string>();
            // The source reader (not a mixed list of episode/canonical
            // nodes) proves all four identity fields and live media.
            const sharedPlans = Array.isArray(source.asset_plan) ? source.asset_plan.filter((plan: Record<string, any>) => plan.sharedSource) : [];
            for (const plan of sharedPlans) {
                const id = String(plan.id || plan.asset_id || "");
                if (id) { sharedKeys.set(id, ""); storageOverride.set(id, ""); }
            }
            try {
                if (typeof service.sharedReferenceMedia === "function") for (const row of service.sharedReferenceMedia(episodeId, source)) {
                    if (!sharedKeys.has(row.assetId)) continue;
                    const key = row.status === "resolved" ? row.storageKey : "";
                    storageOverride.set(row.assetId, key);
                    sharedKeys.set(row.assetId, key);
                }
            } catch { /* Missing proof is an explicit empty source, never a projection fallback. */ }
            const owner = service.ownerIdentity?.(episodeId) ?? { kind: "episode", id: episodeId };
            const targets = queue?.targets ?? segmentExecutionTargets(project.nodes, owner, {
                targetIds: Array.isArray(source.segments) ? new Set(sourceById.keys()) : undefined,
            });
            const sceneDigests = new Map<string, string | undefined>();
            const sceneDigest = (key: string) => {
                if (!sceneDigests.has(key)) {
                    const media = backend.getMediaFile(key);
                    // Polling status should not read image bodies on old archives.
                    sceneDigests.set(key, media?.sha256 || undefined);
                }
                return sceneDigests.get(key);
            };
            const evidence = [...targets.values()].some(({ clip }) => clip.resultStorageKey || (Array.isArray(clip.results) && clip.results.length))
                ? new Map(new H3RunPlanner(createStores(backend)).selectedOutputStates(project).map(r => [JSON.stringify([r.nodeId, r.segmentId]), r])) : undefined;
            const videoDimensions = new Map<string, { width: number; height: number } | undefined>();
            const videoDurationMs = new Map<string, number | undefined>();
            for (const [targetId, { clip: segment, nodeId, segmentId }] of targets) {
                if (typeof segment?.promptCustom === "boolean") customSegments[targetId] = segment.promptCustom;
                const bindings = collectBindings(segment, sharedKeys, sourceById.get(targetId)?.referenceOverrides);
                const state = collectClipState(segment, bindings);
                const storageKey = String(segment.resultStorageKey || "");
                if (storageKey && !videoDimensions.has(storageKey)) {
                    const media = backend.getMediaFile(storageKey);
                    const width = media?.width, height = media?.height;
                    videoDimensions.set(storageKey, media?.mimeType.startsWith("video/") && width && height
                        && width > 0 && height > 0 && Number.isInteger(width) && Number.isInteger(height)
                        ? { width, height } : undefined);
                    // 实际生成时长（媒体归档实测）：合成切点按它切，不按分镜计划秒数。
                    videoDurationMs.set(storageKey, media?.mimeType.startsWith("video/") && Number(media.durationMs) > 0 ? Number(media.durationMs) : undefined);
                }
                const dimensions = videoDimensions.get(storageKey);
                const durationMs = videoDurationMs.get(storageKey);
                const output = evidence?.get(JSON.stringify([nodeId, segmentId]));
                state.selectedVideo = { canvasRevision: Number(project.revision || 0), nodeId, segmentId, storageKey,
                    state: output?.state ?? "none",
                    ...(owner.kind === "episode" && storageKey ? { provenance: selectedClipProvenance(backend, {episodeId:owner.id,projectId:canvasId,targetId,nodeId,segmentId,clip:segment}) } : {}),
                    ...(output?.reviewReason ? { reviewReason: output.reviewReason } : {}),
                    ...(output?.reviewOutputSha256 ? { reviewOutputSha256: output.reviewOutputSha256, reviewTakeIdentity: output.reviewTakeIdentity } : {}),
                    ...(dimensions ? { dimensions } : {}), ...(durationMs ? { durationMs } : {}) };
                if (!queue && Array.isArray(segment.referenceBindings)
                    && String(segment.taskMode || segment.mode || "ref2va").toLowerCase() === "ref2va"
                    && (segment.storyboardCompositeEnabled === true
                        || segment.referenceBindings.filter(binding => binding && binding.enabled !== false && inferReferenceRole(binding) === "scene").length > 1
                        || segment.referenceBindings.filter(binding => binding && binding.enabled !== false && inferReferenceMediaType(binding) === "image").length >= 4)) {
                    try {
                        const { compilation, composite, editableReferences } = compileH3Submission(project, segment, "ref2va", sceneDigest);
                        if (compilation.sceneReferenceAliases || composite) {
                            state.sceneSubmission = {
                                inputHash: referenceGroupingInputHash(segment, editableReferences),
                                aliases: compilation.sceneReferenceAliases ?? {},
                                ...(composite ? { sheet: { panelIds: composite.sourceBindingIds, columns: composite.columns } } : {}),
                                ordinals: Object.fromEntries(compilation.references.filter(ref => ref.mediaType === "image").map(ref => [ref.id, ref.ordinal])),
                            };
                            // The Studio validates this plan against the current canvas media. A stored
                            // slot snapshot can lag its source node/catalog, even when the plan is current.
                            const resolvedById = new Map(editableReferences.map(ref => [ref.id, ref]));
                            for (const [index, binding] of segment.referenceBindings.entries()) {
                                const id = String(binding?.id || binding?.bindingId || "");
                                const resolved = resolvedById.get(id);
                                const row = bindings?.[index];
                                if (row && resolved?.storageKey) {
                                    row.storageKey = resolved.storageKey;
                                    row.assetId = resolved.assetId;
                                }
                            }
                        }
                    } catch { /* Leave editable bindings untouched if the submission cannot be resolved. */ }
                }
                if (Object.keys(state).length) clipStates[targetId] = state;
                if (bindings) bindingsBySegment[targetId] = bindings;
            }
            if (Object.keys(customSegments).length) runtime.customSegments = customSegments;

            let executions: ReturnType<typeof readSegmentExecutions> | undefined;
            try {
                executions = readSegmentExecutions(backend, owner, canvasId, targets);
                for (const [targetId, target] of targets) {
                    const execution = executions.get(targetId);
                    const existing = clipStates[targetId];
                    if (!execution && (!existing || (!target.taskId && !target.parentTaskId))) continue;
                    const clip = existing ?? (clipStates[targetId] = {});
                    if (execution) clip.execution = execution;
                    if (execution?.waitReason) clip.waitReason = execution.waitReason;
                    if (execution && execution.status !== "succeeded") {
                        clip.status = execution.status;
                        clip.errorDetails = execution.error;
                    } else if ((execution || target.taskId || target.parentTaskId)
                        && ["loading", "queued", "running", "awaiting_confirmation"].includes(clip.status || "")) {
                        // Completion is not delivery; a missing/foreign task is
                        // not active either. Keep durable media, drop stale activity.
                        delete clip.status;
                        delete clip.errorDetails;
                    }
                }
            } catch { /* 历史存储不可读时不推测等待；保留其它段数据。 */ }
            // 只有缺有效事件行的段才需要读旧撰写任务和日志。
            try {
                const targetIds = [...new Set([
                    ...targets.keys(),
                    ...sourceById.keys(),
                ])].filter(id => id && !runtime.promptStates?.[id]);
                if (canvasId && targetIds.length) {
                    const placeholders = targetIds.map(() => "?").join(",");
                    const promptWriteTasks: Record<string, { status?: string; error?: string; updatedAt?: string }> = {};
                    const consider = (targetId: string, status: unknown, error: unknown, updatedAt: unknown) => {
                        if (!targetId) return;
                        const time = updatedAt ? Date.parse(String(updatedAt)) : NaN;
                        const prevTime = promptWriteTasks[targetId]?.updatedAt ? Date.parse(String(promptWriteTasks[targetId]!.updatedAt)) : NaN;
                        if (promptWriteTasks[targetId] && Number.isFinite(prevTime) && (!Number.isFinite(time) || time < prevTime)) return;
                        const next: { status?: string; error?: string; updatedAt?: string } = {};
                        if (typeof status === "string" && status) next.status = status;
                        if (typeof error === "string" && error.trim()) next.error = error.trim();
                        if (typeof updatedAt === "string" && updatedAt) next.updatedAt = updatedAt;
                        if (Object.keys(next).length || !promptWriteTasks[targetId]) promptWriteTasks[targetId] = next;
                    };
                    const taskRows = db.prepare(
                        `SELECT segment_id, status, error, updated_at FROM tasks
                         WHERE project_id=? AND kind IN ('canvas-text','canvas-browser-script') AND segment_id IN (${placeholders})`,
                    ).all(canvasId, ...targetIds) as Array<{ segment_id: unknown; status: unknown; error: unknown; updated_at: unknown }>;
                    for (const row of taskRows) consider(String(row.segment_id || ""), row.status, row.error, row.updated_at);
                    const logRows = db.prepare(
                        `SELECT segment_id, status, error, updated_at FROM generation_logs
                         WHERE project_id=? AND platform='canvas-text' AND segment_id IN (${placeholders})`,
                    ).all(canvasId, ...targetIds) as Array<{ segment_id: unknown; status: unknown; error: unknown; updated_at: unknown }>;
                    for (const row of logRows) {
                        const status = String(row.status || "").toLowerCase() === "success" ? "succeeded" : row.status;
                        consider(String(row.segment_id || ""), status, row.error, row.updated_at);
                    }
                    if (Object.keys(promptWriteTasks).length) runtime.promptWriteTasks = promptWriteTasks;
                }
            } catch {
                // 撰写任务真值读不到（旧库缺列）不影响其它段状态真值。
            }
            // 读时占位：拆镜刚完成、画布段还没有 referenceBindings 时，从制作稿的结构化镜头引用
            // 派生「参考图N」条目（含未归档图的灰态），让段卡一拆完就挂图，与影策 request.references 同语义。
            // storageOverride 取画布实体节点的真图，director.assets 缓存被 compile/apply 清空也不影响。
            try {
                // storageOverride 已在循环前按共享+分集节点算好，这里只用它派生无绑定段的占位。
                const shotRows = Array.isArray(source.shots) ? source.shots as Array<Record<string, any>> : [];
                for (const seg of segRows) {
                    // 源段 id 就是画布 H3 段 productionClipProjection.targetId 的指向；源段自身没有 projection 字段。
                    const targetId = String(seg?.id || "");
                    if (!targetId || (bindingsBySegment[targetId] || []).length) continue;
                    const shotIds = (Array.isArray(seg?.shot_ids) ? seg.shot_ids : []).map(String);
                    const derived = deriveSegmentReferenceBindings(source, director, targetId, shotIds, shotRows, storageOverride, true);
                    // 沿用正式投影的删图、手选、排序、禁用策略。明确删光时保留 []，不能再回退旧编译图。
                    const projected = applySegmentReferenceOverrides({ referenceBindings: derived.bindings }, [seg], targetId);
                    const bindings = projected.referenceBindings.map((binding: Record<string, any>) => ({
                        storageKey: String(binding.storageKey || "") || undefined,
                        label: String(binding.label || ""),
                        ordinal: typeof binding.order === "number" ? binding.order + 1 : undefined,
                        assetId: String(binding.assetId || "") || undefined,
                        enabled: binding.enabled,
                    }));
                    if (bindings.length || seg.referenceOverrides) {
                        bindingsBySegment[targetId] = bindings;
                        if (clipStates[targetId]) clipStates[targetId].referenceBindings = bindings;
                    }
                }
            } catch {
                // 读时占位失败不影响其它段真值（旧库缺字段时保持无 chip）。
            }
            if (Object.keys(clipStates).length) runtime.clipStates = clipStates;
            if (Object.keys(bindingsBySegment).length) runtime.bindingsBySegment = bindingsBySegment;

            if (!queue && targets.size) {
                const reprocessableSegments: Record<string, boolean> = {};
                for (const [targetId, { nodeId, segmentId }] of targets) {
                    try {
                        const candidate = findReprocessableVideoOnCanvas(backend, project, segmentId,
                            { owner, nodeId, ...(executions ? { execution: executions.get(targetId) } : {}) });
                        reprocessableSegments[targetId] = !candidate.alreadyReady;
                    } catch (error) {
                        if (!(error instanceof VideoReprocessFailure)) continue; // 未知异常静默跳过，不编造。
                        // 结构性错误（无剧集/无画布/Clip 不存在）视为无真值；业务拒绝（无视频/运行中/已就绪/非后处理失败）=不可重处理。
                        if (["EPISODE_NOT_FOUND", "EPISODE_CANVAS_MISSING", "CANVAS_MISSING", "SEGMENT_NOT_FOUND"].includes(error.code)) continue;
                        reprocessableSegments[targetId] = false;
                    }
                }
                if (Object.keys(reprocessableSegments).length) runtime.reprocessableSegments = reprocessableSegments;
            }
        } catch {
            // 画布读取失败 → custom / videoReprocessable 留 undefined，不影响 jobs/runs。
        }
        return runtime;
    } catch {
        return undefined;
    }
}

/** Same draft/Clip state as the full route, without serializing the two snapshots and canvas to loopback HTTP. */
export function studioSegmentQueueReader(service: EpisodeProductionService): StudioSegmentQueueReader {
    const db = service.storageDatabase();
    const dependencies = (episodeId: string, project: CanvasProject | null) => {
        const taskStatus = db.db.prepare("SELECT status FROM tasks WHERE id=?");
        const edges = project && createStores(db).projects.getH3DraftRequirements?.(project.id, project)?.boundaries;
        const boundaryIndex = project && edges?.length ? indexH3Boundaries(project, edges, service.ownerIdentity(episodeId)) : undefined;
        return readSegmentVideoDependencies(project?.nodes, service.ownerIdentity(episodeId), db.h3ExecutionDefaults(),
            id => ["queued", "running", "awaiting_confirmation"].includes(String((taskStatus.get(id) as { status?: string } | undefined)?.status || "")),
            (nodeId, clipId, logId, storageKey) => {
                // The Clip points at the exact selected log, not a recent
                // success from some other take of this Clip or a nearby node.
                try {
                    const log = db.getGenerationLog(logId);
                    if (log?.status !== "success" || !log.runtimeTaskId || log.projectId !== project?.id
                        || log.nodeId !== nodeId || log.segmentId !== clipId
                        || !log.outputs.some(output => output.storageKey === storageKey)
                        || !db.getMediaFile(storageKey)) return undefined;
                    return Date.parse(log.finishedAt || "");
                } catch { return undefined; }
            }, boundaryIndex);
    };
    // A finished writing job is only history. Read the text/refs that H3 will
    // actually consume, intersected with the stable IDs in today's formal draft.
    const promptInputs = (episodeId: string, project: CanvasProject | null, source: Record<string, any>, rows: readonly { id?: unknown }[],
        targets = segmentExecutionTargets(project?.nodes, service.ownerIdentity(episodeId)), includeHistoricalTarget?: string, sourceHash?: string): PromptInputs => {
        const projectId = project?.id || "";
        const activeWriters = new Set(projectId ? (db.db.prepare(`SELECT DISTINCT segment_id FROM tasks
            WHERE project_id=? AND status IN ('queued','running','awaiting_confirmation')
            AND (kind='canvas-text' OR (kind='canvas-browser-script' AND json_extract(stored_json_text(input_json),'$.mode')='text'))`)
            .all(projectId) as { segment_id: string }[]).map(row => row.segment_id) : []);
        const stateRows = db.db.prepare("SELECT segment_id,prompt_status,task_id,prompt_revision FROM episode_segment_prompt_states WHERE episode_id=?")
            .all(episodeId) as Array<{ segment_id: string; prompt_status: string; task_id: string | null; prompt_revision: number }>;
        const states = new Map(stateRows.map(row => [row.segment_id, row]));
        const inputs = new Map<string, PromptInput>();
        const storage = new Map<string, unknown>();
        for (const plan of Array.isArray(source.asset_plan) ? source.asset_plan : []) {
            if (plan.sharedSource) storage.set(String(plan.id || plan.asset_id || ""), "");
        }
        try {
            if (typeof service.sharedReferenceMedia === "function")
                for (const row of service.sharedReferenceMedia(episodeId, source))
                    if (storage.has(row.assetId)) storage.set(row.assetId, row.status === "resolved" ? row.storageKey : "");
        } catch { /* An unverifiable source remains empty. */ }
        const videoEdges = dependencies(episodeId, project);
        for (let index = 0; index < rows.length; index++) {
            const row = rows[index];
            const id = String(row?.id || "");
            if (!id) { inputs.set(`missing-target:${index}`, { projectId, issue: null, activeWriter: false }); continue; }
            const target = !inputs.has(id) ? targets.get(id) : undefined;
            const state = states.get(id);
            const clip = target?.clip;
            const edge = videoEdges.get(id);
            const predecessor = edge ? JSON.stringify([edge.previousSegmentId, edge.previousCanvasSegmentId, !!edge.motionContext]) : undefined;
            // Bind the review to the actual executable selection, including
            // project reference-catalog changes, dynamic source-node images
            // and legacy slots. No media reads or engine calls are involved.
            let compiled: ReturnType<typeof compileReferenceSubmission> | undefined;
            // A malformed legacy segment must not hide every other segment.
            try { if (target && project) compiled = compileReferenceSubmission(project, target.clip); } catch { /* no witness for this target */ }
            const authoritative = compiled?.references.map(ref => [ref.id, ref.mediaType, ref.usage, ref.ordinal,
                ref.storageKey || ref.url || null,
                ref.mediaBinding === "fixed_archive" || ref.pictureBindingId || ref.outfitId || ref.resultSelectionPolicy?.mode === "selected_result"
                    ? null : storage.get(String(ref.assetId || "")) ?? null]);
            const promptStatus = !state && clip?.prompt && sourceHash && clip.promptSourceHash && clip.promptSourceHash !== sourceHash
                ? "stale" : state?.prompt_status;
            const overflow = compiled?.issues.find(issue => issue.severity === "error" && issue.code === "image_limit");
            const missingReferences = compiled?.issues.find(issue => issue.severity === "error" &&
                ["reference_media_missing", "source_result_unavailable"].includes(issue.code));
            const missingShared = compiled?.references.find(ref => ref.mediaType === "image" &&
                ref.mediaBinding !== "fixed_archive" && !ref.pictureBindingId && !ref.outfitId &&
                ref.resultSelectionPolicy?.mode !== "selected_result" &&
                storage.has(String(ref.assetId || "")) && !storage.get(String(ref.assetId || "")));
            const inputIssue = target ? segmentVideoPreflight(clip) || (missingReferences || missingShared ? {
                code: "REFERENCE_BINDINGS_MISSING", message: missingReferences?.message || `参考“${missingShared?.label}”的共享源图片不可用`,
            } : overflow ? { code: "REFERENCE_BINDINGS_OVER_LIMIT", message: overflow.message } : null) : null;
            const key = inputs.has(id) ? `duplicate-target:${index}:${id}` : id;
            if (key !== id) inputs.set(id, { projectId, issue: null, activeWriter: false });
            inputs.set(key, { projectId, nodeId: target?.nodeId, clipId: target?.segmentId,
                issue: inputIssue, activeWriter: activeWriters.has(id)
                    && (!state || ["queued", "running"].includes(state.prompt_status)),
                promptStatus,
                hasSavedPrompt: typeof clip?.prompt === "string" && !!clip.prompt.trim(),
                contentFingerprint: target && compiled && reviewSegmentFingerprint(source, row, { projectId, ...target }, predecessor, authoritative, Number(state?.prompt_revision || 0)) });
        }
        if (includeHistoricalTarget && !inputs.has(includeHistoricalTarget)) inputs.set(includeHistoricalTarget,
            { projectId, issue: null, activeWriter: activeWriters.has(includeHistoricalTarget) });
        return inputs;
    };
    return {
        versionedReview: true,
        verifyVisualRepair(dramaId,episodeId,targetId,intent) {
            const guard=intent.editOperationId?prepareEditedVisualRepair(service,dramaId,episodeId,targetId,intent.basis,intent.editOperationId)
                :prepareDirectorVisualRepair(service,dramaId,episodeId,targetId,intent.basis);
            guard();
        },
        listEpisodes(dramaId) {
            // Only the durable identity, order and owning canvas are needed.
            if (!db.listCanvasFolders(dramaId)[0]) throw new Error("剧目不存在");
            const rows = db.db.prepare(`SELECT id, episode_number AS episodeNumber, canvas_id AS canvasId
                FROM drama_episodes WHERE drama_id=? ORDER BY episode_number ASC`).all(dramaId) as ReturnType<StudioSegmentQueueReader["listEpisodes"]>;
            return rows.map(row => ({ ...row }));
        },
        reusableScheduledVideos: (projectId, candidates, params) => verifyScheduledVideoReuse(createStores(db), projectId, candidates, params),
        readPromptInputs(episodeId, includeHistoricalTarget, executionOnly) {
            const compute = (allowReconcile: boolean) => withProjectRead(db.db, () => {
                const info = service.episodeInfo(episodeId);
                const director = service.getForRead(episodeId).draft.director;
                const source = director?.source;
                const rows = source?.segments;
                const project = info.canvasId ? db.getCanvasProject(info.canvasId) : null;
                const result = promptInputs(episodeId, project, source || {}, Array.isArray(rows) ? rows : [], undefined, includeHistoricalTarget, director?.sourceHash);
                if (executionOnly && project) {
                    const defaults = db.h3ExecutionDefaults();
                    const cfgHash = inputHash(db.getSetting("ai.config"));
                    for (const input of result.values()) {
                        if (!input.nodeId || !input.clipId || !input.contentFingerprint) continue;
                        try {
                            const node = (project.nodes as any[]).find(node=>node.id===input.nodeId);
                            const clip = node?.metadata?.segments?.find((segment:any)=>segment.id===input.clipId);
                            const refs = compileReferenceSubmission(project,clip).references.map(ref=>[ref.id,ref.storageKey,ref.storageKey?selectedVideoArchiveDigest(db.getMediaFile(ref.storageKey)):null]);
                            if (refs.some((ref:any[])=>ref[1] && !ref[2])) continue;
                            input.executionFingerprint = inputHash([input.contentFingerprint,effectiveTargetInput(project,input.nodeId,input.clipId,defaults),refs,cfgHash]);
                        } catch { /* unverifiable input cannot be admitted */ }
                    }
                }
                // 执行读取＝作者选择执行。手写正文（promptCustom）的两类过期都在此收敛：
                // 状态行因输入变更落 stale（有正文无归属任务）、或 promptSourceHash 与
                // 当前源稿漂移。提交即确认：状态行补记授权终态、哈希一次回章，
                // 由调用方在只读快照外原子写入，不再要求作者逐段点"确认并保存"。
                // 编译正文不在此列（应重新编译而非补确认）。
                const stamps: Array<{ type: "update_h3_segment"; nodeId: string; segmentId: string; patch: { promptSourceHash: string } }> = [];
                const confirmState: string[] = [];
                if (executionOnly && allowReconcile && project && director?.sourceHash) {
                    for (const [segmentId, input] of result) {
                        if (input.promptStatus !== "stale" || input.activeWriter || !input.nodeId || !input.clipId) continue;
                        const node = (project.nodes as any[]).find(node=>node.id===input.nodeId);
                        const clip = node?.metadata?.segments?.find((segment:any)=>segment.id===input.clipId);
                        if (clip?.promptCustom !== true || typeof clip?.prompt !== "string" || !clip.prompt.trim()) continue;
                        if (clip.promptSourceHash !== director.sourceHash) {
                            stamps.push({ type: "update_h3_segment", nodeId: input.nodeId, segmentId: input.clipId, patch: { promptSourceHash: director.sourceHash } });
                        }
                        confirmState.push(segmentId);
                    }
                }
                return { result, stamps, confirmState, projectId: project?.id };
            });
            const first = compute(true);
            if (first.confirmState.length) {
                db.db.exec("BEGIN IMMEDIATE");
                try {
                    for (const segmentId of first.confirmState) completeAuthorizedPromptWrite(db.db, episodeId, segmentId);
                    db.db.exec("COMMIT");
                } catch (error) { db.db.exec("ROLLBACK"); throw error; }
            }
            if ((first.stamps.length || first.confirmState.length) && first.projectId) {
                if (first.stamps.length) {
                    db.applyCanvasProjectOperations(first.projectId, undefined, first.stamps as never, {
                        runtimeWrite: true,
                        operationId: `exec-prompt-confirm:${episodeId}:${first.stamps.length}`,
                        source: { kind: "system", clientId: "execution-only-prompt-reconcile" },
                    });
                }
                return compute(false).result;
            }
            return first.result;
        },
        readSampleFingerprint(episodeId) {
            const episode = db.getDramaEpisode(episodeId);
            if (!episode?.finalResource || episode.finalStale) return undefined;
            const final = service.getForRead(episodeId).draft.director?.workflow.finalResource as Record<string, unknown> | undefined;
            const media = db.getMediaFile(episode.finalResource);
            if (!media?.mimeType?.startsWith("video/") || (final?.storageKey && final.storageKey !== episode.finalResource)) return undefined;
            return sampleReviewFingerprint(episodeId, { ...final, storageKey: episode.finalResource });
        },
        readVideoDependencies(episodeId) {
            const canvasId = service.episodeInfo(episodeId).canvasId;
            return dependencies(episodeId, canvasId ? db.getCanvasProject(canvasId) : null);
        },
        readEpisode(episodeId) {
            const production = service.getForRead(episodeId);
            const canvasSegmentIds = new Map<string, string>();
            const rows = production.draft.director?.source?.segments;
            if (!Array.isArray(rows) || !rows.length) return { segments: [], canvasSegmentIds };
            let project: CanvasProject | null = null;
            try {
                const canvasId = service.episodeInfo(episodeId).canvasId;
                if (canvasId) project = db.getCanvasProject(canvasId);
            } catch { /* 缺画布时继续提供源稿与原任务状态，不编造关联。 */ }
            const canvasNodeIds = new Map<string, string>();
            const targets = segmentExecutionTargets(project?.nodes, service.ownerIdentity(episodeId), {
                targetIds: new Set(rows.map(row => String(row?.id || ""))),
            });
            for (const [targetId, target] of targets) {
                canvasSegmentIds.set(targetId, target.segmentId);
                canvasNodeIds.set(targetId, target.nodeId);
            }
            const runtime = readSegmentStateRuntime(service, episodeId, production, { project, targets });
            const states = deriveSegmentStates(production.draft, runtime, episodeId);
            return {
                segments: rows.filter(row => row && typeof row === "object").map(row => ({
                    id: row.id,
                    state: states.get(typeof row.id === "string" || typeof row.id === "number" ? String(row.id) : "") ?? { promptStatus: "none", references: [] },
                })),
                canvasSegmentIds, canvasNodeIds, readVideoDependencies: () => dependencies(episodeId, project),
                readPromptInputs: () => promptInputs(episodeId, project, production.draft.director?.source || {}, rows, targets, undefined, production.draft.director?.sourceHash),
            };
        },
    };
}

/** 写回执附带的权威目标身份，让"改错集"在回执当场可见，而不是等下游从 revision 反推。 */
function productionIdentity(backend: ReturnType<EpisodeProductionService["storageDatabase"]>, episodeId: string, revision: number) {
    const episode = backend.getDramaEpisode(episodeId);
    if (!episode) return { episodeId, revision };
    const folder = episode.dramaId
        ? backend.db.prepare("SELECT name FROM canvas_folders WHERE id=?").get(episode.dramaId) as { name?: string } | undefined
        : undefined;
    return {
        episodeId, revision,
        dramaId: episode.dramaId || "",
        dramaName: folder?.name || "",
        episodeNumber: episode.episodeNumber,
        episodeTitle: episode.title,
    };
}

export function registerDramaProductionRoutes(router: Router, service: EpisodeProductionService, runner?: EpisodeProductionRunner, base: string = PRODUCTION_OWNER_ROUTES.episode, events?: BackendEventBus, agents?: Pick<ProductionAgentPool, "run">, reopenWork?: (episodeId: string) => void) {
    const refreshes = new ClipRefreshCoordinator(service, runner, base);
    const scenes = new SceneWorkCoordinator(service, runner, base, agents);
    sceneCoordinators.set(`${service.compilationRoot()}:${base}`, scenes);
    const sceneOwner = (id: string) => {
        const canonical = service.get(id).episodeId;
        const coordinator = canonical !== id ? sceneCoordinators.get(`${service.compilationRoot()}:/drama/episodes/:episodeId/production`) : scenes;
        if (!coordinator) throw new Error("场次协调服务尚未就绪");
        return { id: canonical, coordinator };
    };
    events?.subscribe(event => {
        if (event.type !== "drama-production.updated" || !event.entityId) return;
        queueMicrotask(() => {
            refreshes.wake(event.entityId!);
            if (service.sceneWorkOwners().includes(event.entityId!)) scenes.wake(event.entityId!);
        });
    });
    for (const id of service.sceneWorkOwners()) {
        try { scenes.recover(id); }
        catch (error) {
            if (error instanceof ProductionValidationError && error.diagnostics.some(item => item.code === "UNSUPPORTED_PRODUCTION_FORMAT")) {
                logger.warn("Skipped recovery for an unsupported legacy production format; use the explicit maintenance command", { ownerId: id });
                continue;
            }
            if (!(error instanceof ZodError) || !error.issues.some(issue => issue.message.startsWith("UNSUPPORTED_PRODUCTION_FORMAT:"))) throw error;
            logger.warn("Skipped recovery for a production record with an unsupported source format; the stored record was left untouched", { ownerId: id });
        }
    }
    refreshes.recover();
    if (base === PRODUCTION_OWNER_ROUTES.episode) {
        const splitRequest=z.object({afterTargetIds:z.array(z.string().min(1)).min(1).max(200),titles:z.array(z.string().min(1).max(256)).optional()}).strict();
        router.post(`${base}/split-preview`,(req,res)=>{
            try {res.json({ok:true,...previewEpisodeSplit(service.storageDatabase(),String(req.params.episodeId),splitRequest.parse(req.body))});}
            catch(error){handle(res,error);}
        });
        router.post(`${base}/split`,(req,res)=>{
            try {
                const result=applyEpisodeSplit(service.storageDatabase(),String(req.params.episodeId),splitRequest.extend({operationId:z.string().min(1).max(256),expectedPlanHash:z.string().regex(/^[a-f0-9]{64}$/)}).parse(req.body));
                if(!result.replayed) for(const group of result.groups)events?.publish({type:"drama-production.updated",entityId:group.episodeId,payload:{split:true}});
                res.json({ok:true,...result});
            }catch(error){if ((error as {code?:string})?.code === "REVISION_CONFLICT") { res.status(409).json({ok:false,code:"REVISION_CONFLICT",error:String((error as Error).message)});return;}handle(res,error);}
        });
        const request = z.object({ sourceEpisodeId: z.string().min(1), sourceVersion: z.number().int().positive() }).strict();
        router.post(`${base}/media-inheritance/preview`, (req, res) => {
            try { res.json({ok:true,...previewMediaInheritance(service.storageDatabase(),String(req.params.episodeId),request.parse(req.body))}); }
            catch (error) { handle(res,error); }
        });
        router.post(`${base}/media-inheritance/apply`, (req, res) => {
            try { res.json({ok:true,...applyMediaInheritance(service.storageDatabase(),String(req.params.episodeId),request.extend({
                expectedPlanHash:z.string().regex(/^[a-f0-9]{64}$/),operationId:z.string().min(1).max(256),
            }).parse(req.body))}); } catch (error) {
                if ((error as {code?:string})?.code === "REVISION_CONFLICT") { res.status(409).json({ok:false,code:"REVISION_CONFLICT",error:String((error as Error).message)}); return; }
                handle(res,error);
            }
        });
    }
    const handle = (res: { status: (code: number) => { json: (body: unknown) => void } }, error: unknown) => {
        if (error instanceof ProductionValidationError) {
            const unsupported = error.diagnostics.find(item => item.code === "UNSUPPORTED_PRODUCTION_FORMAT");
            const nextActions = error.diagnostics.flatMap(item => item.nextAction ? [item.nextAction] : []);
            return res.status(unsupported ? 422 : error.diagnostics.some(item => ["CLIP_PROMPT_BASIS_CHANGED","WORKSPACE_EDIT_BASE_CHANGED","SEGMENT_LOOK_CONFLICT","CHARACTER_SHARED_SOURCE_AMBIGUOUS","SHARED_SOURCE_CONFLICT","SHARED_SOURCE_BASELINE_CHANGED","SHARED_SOURCE_OCCUPIED","SHARED_SOURCE_AMBIGUOUS","SHARED_SOURCE_SELECTION_STALE","SHARED_SOURCE_SELECTED_MEDIA_CONFLICT"].includes(item.code)) ? 409 : 400).json({ ok: false, code: unsupported?.code || error.diagnostics[0]?.code || "PRODUCTION_BLOCKED", error: unsupported?.message || error.message, diagnostics: error.diagnostics, nextActions });
        }
        if (error instanceof ZodError) {
            const diagnostics = error.issues.map(issue => ({ code: issue.message.startsWith("UNSUPPORTED_PRODUCTION_FORMAT:") ? "UNSUPPORTED_PRODUCTION_FORMAT" : "INVALID_SCHEMA", path: issue.path.join("."), message: issue.message, severity: "error" }));
            const unsupported = diagnostics.find(item => item.code === "UNSUPPORTED_PRODUCTION_FORMAT");
            if (unsupported) return res.status(422).json({ ok: false, code: "UNSUPPORTED_PRODUCTION_FORMAT", error: unsupported.message, diagnostics });
            return res.status(400).json({ ok: false, error: error.message, diagnostics });
        }
        if (error instanceof ProductionConflictError) return res.status(409).json({ ok: false, code: "REVISION_CONFLICT", error: error.message, current: error.current, diagnostics: [{ code: "REVISION_CONFLICT", path: "request.expectedRevision", message: error.message, severity: "error" }], nextActions: [{ action: "refresh", message: "回读当前制作对象并核对 revision 后继续；不要重复原写入请求。" }] });
        // 领域错误可以携带 code/details/nextActions（启用开关、可用场次目录等）。
        // 只带上错误自身声明的字段，普通 Error 的返回体保持原形状。
        const structured = error as { code?: unknown; details?: unknown; nextActions?: unknown; committed?: unknown };
        const code = typeof structured?.code === "string" ? structured.code : undefined;
        const details = structured?.details && typeof structured.details === "object" && !Array.isArray(structured.details) ? structured.details : undefined;
        const nextActions = Array.isArray(structured?.nextActions) ? structured.nextActions : undefined;
        return res.status(["FINAL_COMPOSE_CHANGED", "CLIP_CANVAS_REVISION_CHANGED", "IDEMPOTENCY_CONFLICT", "OPERATION_RECEIPT_UNAVAILABLE", "READ_CURSOR_EXPIRED"].includes(code || "") ? 409 : error instanceof ZodError ? 400 : /不存在|找不到/.test(String(error)) ? 404 : 400)
            .json({ ok: false, error: error instanceof Error ? error.message : String(error), ...(code ? { code } : {}), ...(details ? { details } : {}), ...(nextActions ? { nextActions } : {}), ...(structured.committed === true ? { committed: true } : {}) });
    };
    if (base === "/drama/episodes/:episodeId/production") {
        router.post<Record<string, string>>(`${base}/final-compose`, async (req, res) => {
            try { res.json({ ok: true, ...await commitStudioFinal(service, req.params.episodeId, studioFinalComposeSchema.parse(req.body)) }); }
            catch (error) { handle(res, error); }
        });
        router.get<Record<string, string>>(`${base}/director-prompt-audit`, (req, res) => {
            try {
                const targetIds = req.query.targetId === undefined ? undefined : [z.string().trim().min(1).max(256).parse(req.query.targetId)];
                res.json({ ok: true, ...auditDirectorPrompts(service, req.params.episodeId, targetIds) });
            } catch (error) { handle(res, error); }
        });
        router.post<Record<string,string>>(`${base}/director-visual-inspection`,async(req,res)=>{
            try{res.json({ok:true,observation:await inspectDirectorVideo(service,req.params.episodeId,req.body),mediaSubmitted:false});}
            catch(error){if((error as {code?:string})?.code==="DIRECTOR_REVIEW_CHANGED")return void res.status(409).json({ok:false,code:"DIRECTOR_REVIEW_CHANGED",error:(error as Error).message});handle(res,error);}
        });
        router.post<Record<string,string>>(`${base}/director-visual-review`,(req,res)=>{
            try{res.json({ok:true,...saveDirectorVisualReview(service,req.params.episodeId,req.body)});}
            catch(error){if((error as {code?:string})?.code==="DIRECTOR_REVIEW_CHANGED")return void res.status(409).json({ok:false,code:"DIRECTOR_REVIEW_CHANGED",error:(error as Error).message});handle(res,error);}
        });
        router.get<Record<string,string>>(`${base}/director-visual-repair-edit`,(req,res)=>{
            try{
                const targetId=z.string().trim().min(1).max(256).parse(req.query.targetId);
                const basis=z.string().regex(/^[a-f0-9]{64}$/).parse(req.query.basis);
                res.json({ok:true,...readDirectorVisualRepairDraft(service,req.params.episodeId,targetId,basis)});
            }catch(error){if((error as {code?:string})?.code==="DIRECTOR_REVIEW_CHANGED")return void res.status(409).json({ok:false,code:"DIRECTOR_REVIEW_CHANGED",error:(error as Error).message});handle(res,error);}
        });
        router.post<Record<string,string>>(`${base}/director-visual-repair-edit`,async(req,res)=>{
            try{res.json({ok:true,...await saveDirectorVisualRepairEdit(service,req.params.episodeId,req.body)});}
            catch(error){if((error as {code?:string})?.code==="DIRECTOR_REVIEW_CHANGED")return void res.status(409).json({ok:false,code:"DIRECTOR_REVIEW_CHANGED",error:(error as Error).message});handle(res,error);}
        });
        router.get<Record<string,string>>(`${base}/segment-submission-receipt`,(req,res)=>{
            try {const targetId=z.string().trim().min(1).max(256).parse(req.query.targetId);res.json({ok:true,...selectedStudioSubmission(service,req.params.episodeId,targetId)});}
            catch(error){handle(res,error);}
        });
        router.post<Record<string, string>>(`${base}/segment-submission-preview`, (req, res) => {
            try {
                const id = z.string().trim().min(1).max(256);
                const input = z.object({
                    canvasId: id, targetId: id, nodeId: id, segmentId: id,
                    expectedCanvasRevision: z.number().int().nonnegative(), prompt: z.string().max(100_000, "本段过长，无法预览提交全文").trim().min(1),
                }).strict().parse(req.body);
                res.json({ ok: true, ...previewStudioSubmission(service, req.params.episodeId, input), mediaSubmitted: false });
            } catch (error) { handle(res, error); }
        });
        router.get<Record<string, string>>(`${base}/segment-video-resolution`, async (req, res) => {
            try {
                const targetId = z.string().trim().min(1).max(256).parse(req.query.targetId);
                res.json({ ok: true, ...await readStudioClipVideoResolution(service, req.params.episodeId, targetId) });
            } catch (error) { handle(res, error); }
        });
        router.post<Record<string, string>>(`${base}/segment-video-resolution`, async (req, res) => {
            try {
                const singleInput = z.object({
                    targetId: z.string().trim().min(1).max(256), model: z.string().trim().min(1).max(1024),
                    expectedCanvasRevision: z.number().int().nonnegative(), tier: z.enum(DRAMA_VIDEO_RESOLUTION_TIERS).nullable(),
                    operationId: z.string().trim().min(1).max(128),
                }).strict();
                const batchInput = z.object({
                    targetIds: z.array(z.string().trim().min(1).max(256)).min(1).max(1000).refine(ids => new Set(ids).size === ids.length, "targetIds 必须唯一"),
                    expectedCanvasRevision: z.number().int().nonnegative(), tier: z.enum(DRAMA_VIDEO_RESOLUTION_TIERS),
                    operationId: z.string().trim().min(1).max(128),
                }).strict();
                const parsed = z.union([singleInput, batchInput]).parse(req.body);
                if ("targetIds" in parsed) res.json({ ok: true, ...await saveStudioClipVideoResolutions(service, req.params.episodeId, parsed) });
                else res.json({ ok: true, ...await saveStudioClipVideoResolution(service, req.params.episodeId, parsed) });
            } catch (error) { handle(res, error); }
        });
        router.get<Record<string, string>>(`${base}/segment-video-models`, (req, res) => {
            try { res.json({ ok: true, ...listStudioClipVideoModels(service, req.params.episodeId) }); }
            catch (error) { handle(res, error); }
        });
        router.post<Record<string, string>>(`${base}/segment-video-models`, (req, res) => {
            try {
                const input = z.object({
                    operationId: z.string().trim().min(1).max(128),
                    segmentIds: z.array(z.string().trim().min(1).max(256)).min(1).max(1000),
                    model: z.string().trim().min(1).max(1024).nullable(),
                }).strict().parse(req.body);
                res.json({ ok: true, ...saveStudioClipVideoModels(service, req.params.episodeId, input), mediaSubmitted: false });
            } catch (error) { handle(res, error); }
        });
    }
    for (const action of ["start", "resume", "pause", "review"] as const) router.post<Record<string, string>>(`${base}/scene-work/${action}`, async (req, res) => {
        try {
            const input = productionSceneWorkHttpSchemas[action].parse({ ...req.body, kind: base.startsWith("/canvas") ? "canvas" : "episode", id: req.params.episodeId });
            const current = service.get(req.params.episodeId);
            const { id, coordinator } = sceneOwner(req.params.episodeId);
            const prior = coordinator.commandReceipt(id, input.operationId, { action, input: { ...input, id, kind: current.episodeId !== req.params.episodeId ? "episode" : input.kind } });
            if (prior) return void res.json({ ok: true, production: publicProductionRecord(prior), replayed: true });
            // Reviews independently recheck their frozen source/media digest in the coordinator.
            // resume/pause are pure state transitions: the coordinator re-reads the current
            // record inside its own transaction and re-validates every precondition, and the
            // operationId receipt already deduplicates replays. Background auto-publish bumps
            // the revision between client reads, so requiring an exact match there only turns
            // harmless races into retry storms. Source-editing actions keep the exact lock.
            if (input.expectedRevision > current.revision || (!["review", "resume", "pause"].includes(action) && current.revision !== input.expectedRevision)) throw new ProductionConflictError(current);
            const production = action === "start" ? coordinator.start(id, input as Parameters<SceneWorkCoordinator["start"]>[1])
                : action === "review" ? await coordinator.review(id, input as Parameters<SceneWorkCoordinator["review"]>[1])
                : action === "pause" ? coordinator.pause(id, (input as { workId: string }).workId, input.operationId)
                : coordinator.resume(id, (input as { workId: string }).workId, input.operationId);
            res.json(action === "start" ? { ok: true, ...publicProductionRecord(production as any) } : { ok: true, production: publicProductionRecord(production as any) });
        } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(`${base}/scene-work/shared-review`, (req, res) => {
        try {
            const input = productionWorkspaceSchemas.production_start_shared_review.parse({ ...req.body, kind: base.startsWith("/canvas") ? "canvas" : "episode", id: req.params.episodeId });
            const { id, coordinator } = sceneOwner(req.params.episodeId);
            const prior = coordinator.commandReceipt(id, input.operationId, { action: "shared-review", input: { ...input, id, kind: id !== req.params.episodeId ? "episode" : input.kind } });
            if (prior) return void res.json({ ok: true, production: publicProductionRecord(prior), replayed: true });
            res.json({ ok: true, production: publicProductionRecord(coordinator.startSharedReview(id, input) as any) });
        } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/scene-work`, (req, res) => {
        try {
            const view = z.enum(["summary", "full"]).default("summary").parse(queryWithoutToken(req.query).view);
            const { id, coordinator } = sceneOwner(req.params.episodeId);
            res.json({ ok: true, state: coordinator.inspect(id, view) });
        }
        catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/clip-refreshes/:operationId`, (req, res) => {
        try {
            const query = z.object({ view: z.enum(["status", "targets", "diagnostics"]).default("status"), offset: z.coerce.number().int().nonnegative().default(0), pageSize: z.coerce.number().int().positive().optional() }).strict().parse(queryWithoutToken(req.query));
            const refresh = refreshes.inspect(req.params.episodeId, req.params.operationId, query.view, query.offset, query.pageSize);
            if (!refresh) return void res.status(404).json({ ok: false, code: "CLIP_REFRESH_NOT_FOUND", error: "未找到指定的 Clip 刷新回执" });
            res.json({ ok: true, refresh });
        } catch (error) { handle(res, error); }
    });
    if (base === "/drama/episodes/:episodeId/production") router.get<Record<string, string>>(`${base}/shared-reference-media`, (req, res) => {
        try { res.json({ ok: true, media: service.sharedReferenceMedia(req.params.episodeId) }); }
        catch (error) { handle(res, error); }
    });
    if (base === "/drama/episodes/:episodeId/production") router.get<Record<string, string>>("/drama/projects/:dramaId/production/asset-migration-audit", (req,res)=>{
        try{res.json({ok:true,audit:service.auditEpisodeAssetMigration(req.params.dramaId)});}
        catch(error){handle(res,error);}
    });
    if (base === "/drama/episodes/:episodeId/production") router.get<Record<string, string>>("/drama/projects/:dramaId/production/asset-coverage", (req, res) => {
        try { res.json({ ok: true, coverage: service.diagnoseDramaAssetCoverage(req.params.dramaId, req.query.catalogOnly === "true") }); }
        catch (error) { handle(res, error); }
    });
    if (base === "/drama/episodes/:episodeId/production") router.get<Record<string, string>>("/drama/projects/:dramaId/production/bindings", (req, res) => {
        try {
            const segmentId = z.string().min(1).optional().parse(req.query.segmentId);
            const pageSize = z.coerce.number().int().positive().max(50).default(20).parse(req.query.pageSize);
            const cursor = z.string().optional().parse(req.query.cursor);
            const report = service.diagnoseDramaBindings(req.params.dramaId, segmentId);
            res.json({ ok: true, bindings: bindingDiagnosisPage(report, { kind: "drama", id: req.params.dramaId, ...(segmentId ? { segmentId } : {}) }, pageSize, cursor) });
        } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/bindings`, (req, res) => {
        try {
            const segmentId = z.string().min(1).optional().parse(req.query.segmentId);
            const bindings = service.diagnoseBindings(req.params.episodeId, segmentId);
            if (req.query.pageSize === undefined) return void res.json({ ok: true, bindings });
            const pageSize = z.coerce.number().int().positive().max(50).default(20).parse(req.query.pageSize);
            const kind = base.startsWith("/canvas") ? "canvas" : base.startsWith("/drama/scenes") ? "scene" : "episode";
            const cursor = z.string().optional().parse(req.query.cursor);
            res.json({ ok: true, bindings: bindingDiagnosisPage(bindings, { kind, id: req.params.episodeId, ...(segmentId ? { segmentId } : {}) }, pageSize, cursor) });
        }
        catch (error) { handle(res, error); }
    });
    // Web 端 request() 会在 query 上追加 ?token= 鉴权键；strict schema 不认它，先剥掉。
    const queryWithoutToken = (query: unknown) => { const { token: _token, ...rest } = (query || {}) as Record<string, unknown>; return rest; };
    router.get<Record<string, string>>(`${base}/continuity`, (req, res) => {
        try { res.json({ ok: true, continuity: service.getContinuity(req.params.episodeId, queryWithoutToken(req.query)) }); }
        catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(`${base}/continuity/check`, async (req, res) => {
        try { res.json({ ok: true, check: await service.checkContinuity(req.params.episodeId, req.body) }); }
        catch (error) { handle(res, error); }
    });
    if (base === "/drama/episodes/:episodeId/production") router.post("/canvas/production/hash", (req, res) => {
        try {
            const { source } = productionWorkspaceSchemas.production_hash_source.parse(req.body);
            res.json({ ok: true, hash: directorHash(source) });
        } catch (error) { handle(res, error); }
    });
    if (base === "/drama/episodes/:episodeId/production") router.get("/production/contract", (req, res) => {
        try {
            const input = productionContractQuerySchema.parse({ ...queryWithoutToken(req.query),
                includeRequests: req.query.includeRequests === "true", includePatchFields: req.query.includePatchFields === "true", includeSourceContract: req.query.includeSourceContract === "true" });
            validateProductionContractQuery(input);
            res.json({ ok: true, contract: getProductionContract(input.runtimeId, input.operationType, input.moduleId, { requests: input.includeRequests, patchFields: input.includePatchFields, sourceContract: input.includeSourceContract, moduleFile: input.moduleFile, chunkBytes: input.chunkBytes, cursor: input.cursor }) });
        }
        catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(base + PRODUCTION_PREFLIGHT_SUFFIX, async (req, res) => {
        try {
            const input = productionPreflightSchema.parse(req.body);
            res.json({ ok: true, preflight: await service.preflight(req.params.episodeId, input) });
        }
        catch (error) { handle(res, error); }
    });
    if (base === "/drama/episodes/:episodeId/production" || base === "/canvas/projects/:episodeId/production") router.post<Record<string, string>>(`${base}/sync-scenes`, (req, res) => {
        try {
            const input = z.object({ expectedRevision: z.number().int().nonnegative(), operationId: z.string().trim().min(1) }).strict().parse(req.body);
            const result = service.syncSceneDirectory(req.params.episodeId, input.expectedRevision, input.operationId);
            res.json({ ok: true, ...result, mediaSubmitted: false });
        } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(`${base}/prepare-targets`, async (req, res) => {
        try {
            const input = productionWorkspaceSchemas.production_prepare_targets.omit({ kind: true, id: true }).parse(req.body);
            if (!runner) throw new Error("制作执行器不可用");
            const prepared: Awaited<ReturnType<EpisodeProductionRunner["prepareTargets"]>> = await runner.prepareTargets(req.params.episodeId, input.expectedRevision, input.targets, input.operationId);
            const { layoutReceipt, referenceSync, ...production } = prepared;
            res.json({ ok: true, production: publicProductionRecord(production), ...(layoutReceipt ? { layoutReceipt } : {}),
                ...(referenceSync ? { referenceSync } : {}), mediaSubmitted: false });
        } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/shared-assets`, (req, res) => {
        try { res.json({ ok: true, ...service.sharedAssets(req.params.episodeId) }); } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(`${base}/shared-assets/promotions/preview`, (req, res) => {
        try {
            const input = z.object({ assetId: z.string().min(1), expectedRevision: z.number().int().nonnegative() }).parse(req.body);
            res.json({ ok: true, preview: service.previewSharedAssetPromotion(req.params.episodeId, input.assetId, input.expectedRevision), mediaSubmitted: false });
        } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(`${base}/shared-assets/promotions`, (req, res) => {
        try {
            const input = z.object({ assetId: z.string().min(1), expectedRevision: z.number().int().nonnegative(), expectedSourceCanvasRevision: z.number().int().nonnegative(),
                expectedSharedCanvasRevision: z.number().int().nonnegative().nullable(), operationId: z.string().min(1) }).parse(req.body);
            res.json({ ok: true, promotion: service.promoteExistingSharedAsset(req.params.episodeId, input), mediaSubmitted: false });
        } catch (error) { handle(res, error); }
    });
    // 跨作品素材导入是剧目级固定路径（非 episode 子路由），只在主 drama 注册一次，避免同路径重复挂载。
    if (base === "/drama/episodes/:episodeId/production") router.post<Record<string, string>>(WORK_ASSET_IMPORT_ROUTE, (req, res) => {
        try {
            const input = workAssetImportSchema.parse(req.body);
            res.json(importWorkAssets(service.storageDatabase(), req.params.dramaId, input));
        } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(`${base}/arrange-scene`, async (req, res) => {
        try {
            const input = z.object({ expectedRevision: z.number().int().nonnegative(), operationId: z.string().min(1), sceneId: z.string().min(1) }).parse(req.body);
            if (!runner) throw new Error("制作执行器不可用");
            res.json({ ok: true, production: publicProductionRecord(await runner.arrangeScene(req.params.episodeId, input.sceneId, input.expectedRevision, input.operationId)), mediaSubmitted: false });
        } catch (error) { handle(res, error); }
    });
    if(base===PRODUCTION_OWNER_ROUTES.episode)router.post<Record<string,string>>(`${base}/scene-reference-batch/preview`,(req,res)=>{
        try{res.json(previewSceneReferenceBatch(service,req.params.episodeId,sceneReferenceBatchRequest.parse(req.body)));}
        catch(error){handle(res,error);}
    });
    if(base===PRODUCTION_OWNER_ROUTES.episode)router.get<Record<string,string>>(`${base}/storyboard-audit`,(req,res)=>{
        try{
            const record=service.getForRead(req.params.episodeId),db=service.storageDatabase();
            const owner=db.getDramaEpisode(req.params.episodeId);
            if(!owner)throw Error("Unknown episode");
            const projectRules=(db.listCanvasFolders(owner.dramaId)[0]?.productionPlan as any)?.directingRules;
            const effective=resolveDirectingRules(projectRules,record.draft.settings.directingRules??undefined);
            const source=record.draft.director?.source??{};
            const shots=Array.isArray(source.shots)?source.shots:[],clips=Array.isArray(source.segments)?source.segments:[];
            const clipIds=typeof req.query.clipIds==="string"?req.query.clipIds.split(","):undefined;
            const audit=auditStoryboardRhythm({shots:shots.map((s:any)=>({...s,id:String(s.id),duration:authorDurationSeconds(s,source)})),
                clips:clips.map((c:any)=>({id:String(c.id),shotIds:Array.isArray(c.shot_ids)?c.shot_ids.map(String):[]})),
                utterances:Array.isArray(source.utterances)?source.utterances:[],fps:authorFps(source)},{settings:effective.settings,targetEpisodeSeconds:effective.rules.episodeSeconds,clipIds});
            res.json({ok:true,episodeId:req.params.episodeId,effective,...audit});
        }catch(error){handle(res,error);}
    });
    router.get<Record<string, string>>(`${base}`, (req, res) => {
        try {
            const query = productionReadSchema.parse({ ...req.query, view: req.query.view || "full", targetIds: typeof req.query.targetIds === "string" ? req.query.targetIds.split(",") : req.query.targetIds,
                sourceSections: typeof req.query.sourceSections === "string" && req.query.sourceSections ? req.query.sourceSections.split(",") : req.query.sourceSections });
            validateProductionSourceFields(query);
            if (query.view === "checkout") {
                if (query.snapshot !== "draft" || query.ifRevision !== undefined || query.pageSize || query.targetName || query.clipNumber || query.shotNumber || query.shotInClip || query.fields || query.sourceSection || query.sourceSections)
                    throw new Error("checkout 只读当前草稿；可按 targetIds 筛选，用 chunkBytes/cursor 分块，不使用制作 revision 条件读取");
                const snapshot = readEpisodeCheckout(service,req.params.episodeId,query.targetIds);
                res.json({ok:true,production:chunkEpisodeCheckout(snapshot,query.chunkBytes,query.cursor)});
                return;
            }
            if (query.targetName !== undefined || query.clipNumber !== undefined || query.shotNumber !== undefined || query.shotInClip !== undefined) {
                if (query.targetIds?.length) throw new Error("TARGET_SELECTOR_CONFLICT: 稳定 ID、名称与展示编号只能选一种定位方式");
                if (query.targetName !== undefined && !["subject_workbench", "shot_workbench", "clip_workbench"].includes(query.view)) throw new Error("TARGET_NAME_VIEW: 名称定位仅用于 subject/shot/clip_workbench");
                const current = service.getForRead(req.params.episodeId);
                query.targetIds = [resolveProductionTarget(current[query.snapshot]?.director?.source || {}, query.view, query)];
            }
            let production: any;
            // Canonical reads use the saved source directly; legacy runtime projections are opt-in for execution paths.
            if (query.view === "clip_workbench") {
                if (query.targetIds?.length !== 1) throw new Error("CLIP_WORKBENCH_TARGET: select exactly one Segment");
                production = service.clipWorkbench(req.params.episodeId, query.targetIds[0], query.snapshot);
            } else if (query.view === "subject_workbench") {
                if (query.targetIds?.length !== 1) throw new Error("SUBJECT_WORKBENCH_TARGET: select exactly one Subject");
                production = service.subjectWorkbench(req.params.episodeId, query.targetIds[0], query.snapshot);
            } else if (query.view === "shot_workbench") {
                if (query.targetIds?.length !== 1) throw new Error("SHOT_WORKBENCH_TARGET: select exactly one Shot");
                production = service.shotWorkbench(req.params.episodeId, query.targetIds[0], query.snapshot);
            } else production = service.getForRead(req.params.episodeId);
            const owner = base.startsWith("/canvas") ? { projectId: req.params.episodeId } : base.startsWith("/drama/scenes") ? { sceneId: req.params.episodeId } : {};
            // The route owner and its physical canvas are different identities. Read only
            // the authoritative association and lightweight canvas header, never infer
            // a project from an H3 node ID or read the entire canvas for discovery.
            const canvasIdentity = ["summary", "numbering"].includes(query.view) && !base.startsWith("/drama/scenes")
                ? (() => {
                    const db = service.storageDatabase();
                    const canvasId = base.startsWith("/canvas") ? req.params.episodeId : db.getDramaEpisode(req.params.episodeId)?.canvasId ?? null;
                    return { canvasId, canvasRevision: canvasId ? db.getCanvasProjectRevision(canvasId) : null };
                })() : {};
            const director = production[query.snapshot]?.director;
            const staleReason = (artifact: any) => {
                if (!director) return "receipt_missing";
                const freshness = compilationArtifactFreshness(director, artifact);
                return freshness.current ? "marked_stale" : freshness.staleReason;
            };
            const selected = projectProductionRead(query.view === "full" ? production : { ...production, ...owner, ...canvasIdentity }, query,
                value => crypto.createHash("sha256").update(value).digest("hex"), undefined, staleReason);
            if (base===PRODUCTION_OWNER_ROUTES.episode&&query.view==="source"&&query.snapshot==="draft"&&!query.fields&&
                (query.sourceSections?.includes("context")||query.sourceSection==="context")&&!(selected as any).unchanged){
                const db=service.storageDatabase(),episode=db.getDramaEpisode(req.params.episodeId);
                if(episode){const projectRules=(db.listCanvasFolders(episode.dramaId)[0]?.productionPlan as any)?.directingRules;
                    (selected as any).directingRules=resolveDirectingRules(projectRules,production.draft?.settings?.directingRules??undefined);}
            }
            if (!query.fields) {
                // 生成回执列表单条可达数百字节、整包实测可到 ~90 KB，且与「读某一段源稿/某个产物」无关。
                const includeRefreshes = includeClipRefreshesByDefault(query.view, (req.query as any).includeRefreshes);
                const activeClipRefreshes = includeRefreshes ? service.clipRefreshStore(req.params.episodeId).currentBySegment()
                    .filter(job => job.status !== "succeeded").map(clipRefreshReceipt) : [];
                if (activeClipRefreshes.length && selected && typeof selected === "object") (selected as any).clipRefreshes = activeClipRefreshes;
                if (!(selected as any).unchanged && query.targetIds?.length && !query.sourceSections?.length && !["summary", "clip_workbench", "shot_workbench", "subject_workbench"].includes(query.view) && !query.chunkBytes) { (selected as any).targetStatus = service.targetOccupancy(req.params.episodeId, query.targetIds); (selected as any).canvasInputs = service.canvasEditorialState(req.params.episodeId, query.targetIds); }
            }
            // 段状态只在返回副本上派生：draft_json 被多处 UPDATE 重写，写入 state 会被 wiping。
            const draftSegments = selected?.draft?.director?.source?.segments;
            const includesSegments = Array.isArray(draftSegments) && draftSegments.length > 0;
            const runtime = includesSegments && base.startsWith("/drama/episodes")
                ? readSegmentStateRuntime(service, req.params.episodeId, production) : undefined;
            res.json({ ok: true, production: withSegmentState(selected, runtime, req.params.episodeId) });
        } catch (error) { handle(res, error); }
    });
    if (base === "/drama/episodes/:episodeId/production") router.get(`${base}/context`, (req, res) => {
        try {
            const clipIds = req.query.clipIds === undefined ? undefined : z.string().min(1).transform(value => value.split(",").map(id => id.trim())).pipe(
                z.array(z.string().min(1).max(256)).min(1).refine(ids => new Set(ids).size === ids.length, "clipIds 必须唯一"),
            ).parse(req.query.clipIds);
            const db=service.storageDatabase();
            const context=withProjectRead(db.db,()=>{
                const production = service.getForRead(req.params.episodeId);
                const projectId = service.episodeInfo(req.params.episodeId).canvasId || "";
                const project = projectId ? db.getCanvasProject(projectId) : null;
                return readProductionContext({ episodeId: production.episodeId, projectId, production, project, clipIds,media:db });
            });
            res.json({ ok:true,context });
        } catch (error) { handle(res, error); }
    });
    // 真预检：对齐影策 POST /dramas/:id/episodes/:episodeId/jianying-draft/preview。
    // 只读制作稿 + 画布 Clip + media_files + 首字节；不生成 ZIP、不写用户本机路径。
    // 资产库 → 共享画布：把制作稿的资产名称/描述/造型提示词推到共享节点（图片媒体由 adopt 负责）。
    router.post<Record<string, string>>(`${base}/shared-asset-metadata/sync`, (req, res) => {
        try { res.json({ ok: true, result: service.pushSharedAssetMetadata(req.params.episodeId) }); }
        catch (error) { handle(res, error); }
    });
    // 自动补绑（只补缺）：把源稿已有、画布尚未绑定的参考图写到 Clip 上，不覆盖用户已选。
    router.post<Record<string, string>>(`${base}/auto-bind-references`, (req, res) => {
        try {
            const input = z.object({ targetIds: z.array(z.string().max(200)).optional() }).parse(req.body ?? {});
            res.json({ ok: true, result: service.autoBindClipReferences(req.params.episodeId, input.targetIds || []) });
        } catch (error) { handle(res, error); }
    });
    // 制作台侧检验（只读）：替代 draft→canvas 的参考绑定同步，只报差异不改画布。
    if(base===PRODUCTION_OWNER_ROUTES.episode){
        router.post<Record<string,string>>(`${base}/reference-repair/preview`,(req,res)=>{
            try{res.json(previewEpisodeReferenceRepair(service,req.params.episodeId,referenceRepairRequest.parse(req.body??{})));}catch(error){handle(res,error);}
        });
        router.post<Record<string,string>>(`${base}/reference-repair/apply`,(req,res)=>{
            try{res.json(applyEpisodeReferenceRepair(service,req.params.episodeId,referenceRepairApply.parse(req.body)));}catch(error){handle(res,error);}
        });
        router.post<Record<string,string>>(`${base}/reference-repair/review-context`,(req,res)=>{
            try{res.json(previewEpisodeAuthorReview(service,req.params.episodeId,referenceRepairRequest.parse(req.body??{})));}catch(error){handle(res,error);}
        });
        router.post<Record<string,string>>(`${base}/reference-repair/author-apply`,(req,res)=>{
            try{res.json(applyEpisodeAuthorReview(service,req.params.episodeId,referenceAuthorApply.parse(req.body)));}catch(error){handle(res,error);}
        });
    }
    router.get<Record<string, string>>(`${base}/reference-audit`, (req, res) => {
        try {
            const query = z.object({
                targetIds: z.preprocess(value => typeof value === "string" ? value.split(",").filter(Boolean) : value,
                    z.array(z.string().max(200)).optional()),
                detail: z.enum(["true","false"]).optional(),
            }).parse(req.query ?? {});
            res.json({ ok: true, audit: service.referenceAudit(req.params.episodeId, query.targetIds || [], query.detail === "true") });
        } catch (error) { handle(res, error); }
    });
    // Formal current/archived media reconciliation never adopts, rewrites or generates anything.
    if (base === PRODUCTION_OWNER_ROUTES.episode) router.get<Record<string,string>>(`${base}/media-reconciliation`, (req,res)=>{
        try {
            const query=z.object({detail:z.enum(["true","false"]).optional()}).strict().parse(req.query??{});
            res.json({ok:true,reconciliation:readEpisodeMediaReconciliation(service,req.params.episodeId,query.detail==="true")});
        } catch(error) { handle(res,error); }
    });
    router.post<Record<string, string>>(`${base}/jianying/preflight`, (req, res) => {
        try {
            const input = z.object({ draftRoot: z.string().max(4096).optional(), captions: z.boolean().optional(), calibration:z.any().optional() })
                .strict().parse(req.body ?? {});
            res.json({ ok: true, preview: service.previewJianyingDraft(req.params.episodeId, input) });
        } catch (error) { handle(res, error); }
    });
    // 真导出：对齐影策 POST /dramas/:id/episodes/:episodeId/jianying-draft。
    // 本机草稿目录走 POST body（表单或 JSON），不走 GET query 以避免访问日志记录本机路径。
    // 现场重跑预检 + revision 复核（不一致 409）+ allowIncomplete/allowStale 放行后流式写 ZIP。
    const jianyingBool = z.preprocess(value => typeof value === "string" ? value === "true" || value === "1" : value, z.boolean().optional());
    /** ZIP 导出与一键导入共用的请求体：草稿目录 / 字幕开关 / revision 防篡改 / 放行项 / 画幅覆盖。 */
    const jianyingExportInput = z.object({
        draftRoot: z.string().max(4096).optional(),
        captions: jianyingBool,
        revision: z.string().max(128).optional(),
        allowIncomplete: jianyingBool,
        allowStale: jianyingBool,
        width: z.coerce.number().int().min(16).max(7680).optional(),
        height: z.coerce.number().int().min(16).max(7680).optional(),
        calibration: z.any().optional(),
        deliveryRevision:z.string().regex(/^[a-f0-9]{64}$/).optional(),
        includeStoryboard:jianyingBool,
        includeReviewReport:jianyingBool,
        includeFinalPreview:jianyingBool,
    }).strict();
    const deliveryInput=jianyingExportInput.extend({
        baselineId:z.string().max(100).optional(),
        baseline:z.unknown().optional(),
        mode:z.enum(["zip","local_import","incremental"]).optional(),
    });
    const asDeliveryError=(res:express.Response,error:unknown)=>{
        if(error instanceof JianyingRevisionConflictError)return void res.status(409).json({ok:false,code:error.code,error:error.message,expected:error.expected,current:error.current});
        handle(res,error);
    };
    router.get<Record<string,string>>(`${base}/jianying/deliveries`,(req,res)=>{
        try{res.json({ok:true,deliveries:service.jianyingDeliveryHistory(req.params.episodeId)});}catch(error){handle(res,error);}
    });
    router.get<Record<string,string>>(`${base}/jianying/deliveries/:deliveryId`,(req,res)=>{
        try{
            const manifest=service.jianyingDeliveryManifest(req.params.episodeId,req.params.deliveryId);
            if(!manifest)return void res.status(404).json({ok:false,code:"JIANYING_DELIVERY_NOT_FOUND",error:"找不到本集对应的交付清单"});
            res.json({ok:true,manifest});
        }catch(error){handle(res,error);}
    });
    router.post<Record<string,string>>(`${base}/jianying/delivery-preview`,(req,res)=>{
        try{
            const input=deliveryInput.parse(req.body??{});
            const {plan,manifest,changes,summary,revision,subtitleChanged,addedMediaBytes,warnings,packagePlan}=service.prepareJianyingHandoff(req.params.episodeId,input,true);
            const {draftRoot:_,...preview}=plan.preview;
            res.json({ok:true,manifest,changes,summary,revision,deliveryRevision:revision,preflightRevision:preview.revision,subtitleChanged,addedMediaBytes,warnings,preview,preflight:preview,packagePlan});
        }catch(error){asDeliveryError(res,error);}
    });
    const streamDelivery=async (res:express.Response,delivery:ReturnType<EpisodeProductionService["prepareJianyingHandoff"]>,incremental:boolean)=>{
        const fileName=incremental?jianyingIncrementalFileName(delivery):delivery.plan.fileName;
        res.status(200);
        res.setHeader("Content-Type","application/zip");
        res.setHeader("Content-Disposition", `attachment; filename="jianying-draft.zip"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
        res.setHeader("Cache-Control","no-store");
        res.setHeader("X-Delivery-Id",delivery.manifest.deliveryId);
        const writer=new JianyingZipWriter(chunk=>res.write(chunk));
        // Disconnect releases backpressure waiters. A failed or abandoned stream
        // must never leave a successful delivery receipt.
        const onClose=()=>{if(!res.writableFinished){writer.resume();writer.terminate();}};
        res.once("close",onClose);
        res.on("drain",()=>writer.resume());
        try{
            if(incremental)await writeJianyingIncrementalDelivery(delivery,writer);
            else{
                for(const [path,content] of Object.entries(delivery.extraFiles))writer.addText(path,content);
                for(const item of delivery.extraMedia)await writer.addFile(item.path,item.filePath,item);
                if(delivery.packagePlan.options.some(Boolean))writer.addText("package-manifest.json",JSON.stringify(delivery.packagePlan,null,2)+"\n");
                await writeJianyingExport(delivery.plan,writer,delivery.manifest);
            }
            // Backend completion only: successful socket finish, not a claim
            // that the editor has opened/adopted the media.
            res.once("finish",()=>{
                try{service.recordJianyingHandoff(delivery.manifest);}
                catch(error){logger.warn("剪映交付已发送，保存历史回执失败",{deliveryId:delivery.manifest.deliveryId,error:String(error)});}
            });
            res.end();
        }catch(error){writer.terminate();writer.resume();await writer.end().catch(()=>undefined);throw error;}
    };
    router.post<Record<string,string>>(`${base}/jianying/delivery-incremental`,async(req,res)=>{
        try{
            const input=deliveryInput.extend({deliveryRevision:z.string().regex(/^[a-f0-9]{64}$/)}).parse(req.body??{});
            const delivery=service.prepareJianyingHandoff(req.params.episodeId,{...input,mode:"incremental"});
            await streamDelivery(res,delivery,true);
        }catch(error){if(!res.headersSent)return asDeliveryError(res,error);res.destroy();}
    });
    router.post<Record<string, string>>(
        `${base}/jianying/export`,
        express.urlencoded({ extended: false }),
        async (req, res) => {
            try {
                const input = jianyingExportInput.parse(req.body ?? {});
                // 准备阶段（含 409 / 放行判定）先完成，失败时还能返回 JSON；之后再设置 ZIP 响应头。
                if(service.ownerIdentity(req.params.episodeId).kind==="episode"){
                    const delivery=service.prepareJianyingHandoff(req.params.episodeId,{...input,mode:"zip"});
                    await streamDelivery(res,delivery,false);
                    return;
                }
                const plan = service.prepareJianyingExport(req.params.episodeId, {
                    ...input,
                    calibration: (input.calibration as SubtitleCalibration | undefined) ?? null,
                });
                res.status(200);
                res.setHeader("Content-Type", "application/zip");
                res.setHeader("Content-Disposition", `attachment; filename="jianying-draft.zip"; filename*=UTF-8''${encodeURIComponent(plan.fileName)}`);
                res.setHeader("Cache-Control", "no-store");
                const writer = new JianyingZipWriter(chunk => res.write(chunk));
                res.on("drain", () => writer.resume());
                await writeJianyingExport(plan, writer);
                res.end();
            } catch (error) {
                if (error instanceof JianyingRevisionConflictError && !res.headersSent) {
                    return void res.status(409).json({ ok: false, code: error.code, error: error.message,
                        expected: error.expected, current: error.current });
                }
                if (!res.headersSent) return handle(res, error);
                res.destroy();
            }
        },
    );
    // 一键导入剪映：与 ZIP 导出是同一套准备闸门（revision 409 / 放行项 / 8GB 上限 / 素材可读性），
    // 之后由 Backend 直接把草稿文件 + materials + 封面写进本机剪映草稿目录，并登记 root_meta_info.json，
    // 重新打开剪映就能在本地草稿列表看到（Backend 与剪映需在同一台电脑；目录或索引缺失会返回可读错误）。
    router.post<Record<string, string>>(
        `${base}/jianying/import`,
        express.urlencoded({ extended: false }),
        (req, res) => {
            try {
                const input = jianyingExportInput.parse(req.body ?? {});
                const result = service.importJianyingDraftLocal(req.params.episodeId, {
                    ...input,
                    calibration: (input.calibration as SubtitleCalibration | undefined) ?? null,
                });
                res.json({ ok: true, result });
            } catch (error) {
                if (error instanceof JianyingRevisionConflictError) {
                    return void res.status(409).json({ ok: false, code: error.code, error: error.message, expected: error.expected, current: error.current });
                }
                if (error instanceof JianyingLocalImportError) {
                    return void res.status(400).json({ ok: false, code: error.code, error: error.message });
                }
                handle(res, error);
            }
        },
    );
    router.get<Record<string, string>>(`${base}/readiness`, (req, res) => {
        try {
            const source = z.enum(["draft", "published"]).default("draft").parse(req.query.source);
            const runId = typeof req.query.runId === "string" ? req.query.runId : undefined;
            const view = z.enum(["full", "summary", "targets", "identity_suggestions"]).default("full").parse(req.query.view);
            const pageSize = z.coerce.number().int().positive().max(50).default(20).parse(req.query.pageSize);
            const cursor = typeof req.query.cursor === "string" ? req.query.cursor : undefined;
            const targetIds = [...new Set(z.array(z.string().min(1)).parse(req.query.targetIds === undefined ? []
                : Array.isArray(req.query.targetIds) ? req.query.targetIds : [req.query.targetIds]))].sort();
            const scope = { owner: req.params.episodeId, source, view, pageSize, targetIds, runId };
            // The ETag covers the requested representation, not just the production snapshot.
            const stamp = service.readinessInputStamp(req.params.episodeId, source, runId);
            if (stamp) {
                const queryStamp = crypto.createHash("sha256").update(JSON.stringify([scope, cursor])).digest("hex").slice(0, 16);
                const etag = `"rd-${stamp}-${queryStamp}"`;
                const incoming = String(req.headers["if-none-match"] || "");
                if (incoming.split(",").some(candidate => candidate.trim().replace(/^W\//, "") === etag)) { res.status(304).end(); return; }
                res.setHeader("ETag", etag);
            }
            const readiness = service.workflowReadiness(req.params.episodeId, source, runId);
            if (view === "full" && !targetIds.length) return void res.json({ ok: true, readiness });
            const selected = new Set(targetIds);
            const allTargets = readiness.targets.filter(target => !selected.size || selected.has(target.id));
            const unmatchedTargetIds = targetIds.filter(id => !allTargets.some(target => target.id === id));
            const suggestedTargets = allTargets.filter(target => target.status === "blocked" && target.identityPictureSuggestions?.length);
            const targets = view === "identity_suggestions" ? suggestedTargets : allTargets;
            const owner = { kind: base.startsWith("/canvas") ? "canvas" : "episode", id: req.params.episodeId };
            const readInput = { ...owner, source, pageSize, ...(targetIds.length ? { targetIds } : {}) };
            const counts = Object.fromEntries(["ready", "blocked", "needs_review", "complete"].map(status => [status, targets.filter(target => target.status === status).length]));
            const suggestionCount = suggestedTargets.reduce((total, target) => total + target.identityPictureSuggestions!.length, 0);
            const { targets: _targets, modules: allModules, unresolved, sceneWorks, ...rest } = readiness;
            const meta = { revision: readiness.revision, publishedVersion: readiness.publishedVersion, source,
                canvasId: readiness.canvasId, canvasRevision: readiness.canvasRevision, targetCount: targets.length, targetCounts: counts,
                ...(targetIds.length ? { unmatchedTargetIds } : {}) };
            if (view === "summary") {
                const modules = Object.fromEntries(Object.entries(allModules ?? {}).map(([name, value]) => {
                    const module = value && typeof value === "object" ? value as Record<string, unknown> : {};
                    return [name, { ...(typeof module.status === "string" ? { status: module.status } : {}), unresolvedCount: Array.isArray(module.unresolved) ? module.unresolved.length : 0 }];
                }));
                const blocked = targets.find(target => target.kind === "segment" && target.status === "blocked")
                    ?? targets.find(target => target.status === "blocked");
                return void res.json({ ok: true, readiness: {
                    ...(targetIds.length ? {} : rest), ...meta, view,
                    ...(blocked ? { firstBlockedTarget: { id: blocked.id, kind: blocked.kind, targetId: blocked.targetId, blocker: blocked.blockers[0] } } : {}),
                    identityPictureSuggestionCount: suggestionCount,
                    ...(suggestionCount ? { nextIdentityPictureRead: { tool: "production_get_readiness", input: { ...readInput, view: "identity_suggestions" } } } : {}),
                    ...(!targetIds.length ? { modules, unresolvedCount: unresolved.length, unresolvedPreview: unresolved.slice(0, 10), sceneWorkCount: sceneWorks ? Object.keys(sceneWorks).length : 0 } : {}),
                    nextRead: { tool: "production_get_readiness", input: { ...readInput, view: "targets" } },
                } });
            }
            // A canvas mode/ownership edit can remove a candidate without changing the source revision.
            // Reject an old suggestions cursor rather than silently dropping or repeating a Clip.
            const suggestionStamp = view === "identity_suggestions"
                ? crypto.createHash("sha256").update(JSON.stringify(suggestedTargets.map(target => target.identityPictureSuggestions))).digest("hex") : undefined;
            const selection = JSON.stringify({ ...scope, revision: readiness.revision, suggestionStamp });
            let offset = 0;
            if (cursor) {
                let decoded: Record<string, unknown>;
                try { decoded = JSON.parse(decodeURIComponent(cursor)); } catch { throw Object.assign(new Error("INVALID_CURSOR"), { code: "INVALID_CURSOR" }); }
                if (decoded.selection !== selection) throw Object.assign(new Error("READ_CURSOR_EXPIRED: 制作就绪状态已变化，请重新读取摘要"), { code: "READ_CURSOR_EXPIRED" });
                offset = z.number().int().nonnegative().parse(decoded.offset);
            }
            const page = targets.slice(offset, offset + pageSize);
            const nextOffset = offset + page.length;
            const nextCursor = nextOffset < targets.length ? encodeURIComponent(JSON.stringify({ selection, offset: nextOffset })) : null;
            const rows = view === "identity_suggestions" ? page.map(({ id, targetId, status, identityPictureSuggestions }) =>
                ({ id, targetId, status, identityPictureSuggestions })) : page;
            res.json({ ok: true, readiness: {
                ...(view === "targets" && !targetIds.length ? { ...rest, modules: allModules, unresolved, sceneWorks } : {}),
                ...meta, view, targets: rows, targetOffset: offset, pageSize, nextCursor,
                ...(view === "identity_suggestions" ? { identityPictureSuggestionCount: suggestionCount } : {}),
            } });
        } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/scene-archives`, (req, res) => {
        try { res.json({ ok: true, archives: service.listArchivedScenes(req.params.episodeId) }); } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/versions`, (req, res) => {
        try { res.json({ ok: true, versions: service.versions(req.params.episodeId) }); } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/versions/:version`, (req, res) => {
        try {
            const version = service.version(req.params.episodeId, Number(req.params.version));
            const owner = { episodeId: req.params.episodeId, ...(base.startsWith("/canvas") ? { projectId: req.params.episodeId } : base.startsWith("/drama/scenes") ? { sceneId: req.params.episodeId } : {}) };
            const query = { ...req.query, targetIds: typeof req.query.targetIds === "string" ? req.query.targetIds.split(",") : req.query.targetIds };
            if (req.query.fields !== undefined) validateProductionSourceFields(productionReadSchema.parse(query));
            res.json({ ok: true, version: req.query.view ? projectProductionVersion(owner, version, query, value => crypto.createHash("sha256").update(value).digest("hex")) : version });
        } catch (error) { handle(res, error); }
    });
    // 版本对比：列表含 snapshot 真派生摘要；对比结果全部由两份 snapshot_json 结构化 diff 得出。
    router.get<Record<string, string>>(`${base}/version-compare/versions`, (req, res) => {
        try { res.json({ ok: true, versions: service.versionCompareList(req.params.episodeId) }); } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/version-compare/:v1/:v2`, (req, res) => {
        try { res.json({ ok: true, comparison: service.versionCompare(req.params.episodeId, Number(req.params.v1), Number(req.params.v2)) }); } catch (error) { handle(res, error); }
    });
    // 逐clip成片真值链：当前画布实时段结果（可与版本记录做诚实对比）；版本记录来自 clip_video_versions。
    router.get<Record<string, string>>(`${base}/clip-videos/current`, (req, res) => {
        try { res.json({ ok: true, ...service.currentClipSummary(req.params.episodeId) }); }
        catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/clip-videos/:version`, (req, res) => {
        try { res.json({ ok: true, clipVideos: service.clipVideosAtVersion(req.params.episodeId, Number(req.params.version)) }); } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/export`, (req, res) => {
        try {
            const stage = req.query.stage;
            if (stage !== "script" && stage !== "shots" && stage !== "director") throw new Error("stage 必须为 script 或 shots");
            const version = req.query.version === undefined ? undefined : Number(req.query.version);
            if (version !== undefined && (!Number.isInteger(version) || version < 1)) throw new Error("version 必须为已发布正整数");
            res.json({ ok: true, ...service.exportMarkdown(req.params.episodeId, stage, version) });
        } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/impact`, async (req, res) => {
        try {
            const stage = req.query.stage;
            if (stage !== "script" && stage !== "shots" && stage !== "director") throw new Error("stage 必须为 script 或 shots");
            res.json({ ok: true, impact: await service.previewImpact(req.params.episodeId, stage) });
        } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(base + PRODUCTION_EDIT_SUFFIX, async (req, res) => {
        const editOnly = req.query.intent === "edit_only";
        if (req.query.intent !== undefined && (!editOnly || base !== "/drama/episodes/:episodeId/production"
            || !Array.isArray(req.body?.ops) || !req.body.ops.length
            || !req.body.ops.every((op: { type?: string } | null) => op?.type === "set_director_clip_prompt"))) {
            return void res.status(400).json({ ok: false, code: "INVALID_INPUT", error: "仅分集正文批量保存支持 intent=edit_only" });
        }
        const startedAt = performance.now();
        let serviceMs: number | undefined;
        const stages: Record<string, number> = {};
        res.once("finish", () => logger.info("Production edit timing", {
            route: "ops", status: res.statusCode,
            totalMs: Math.round(performance.now() - startedAt),
            ...(serviceMs === undefined ? {} : { serviceMs }),
            responseBytes: Number(res.getHeader("content-length") || 0),
            stages,
        }));
        try {
            const serviceStartedAt = performance.now();
            const production = await service.edit(req.params.episodeId, req.body, undefined, false, undefined, (name, durationMs) => { stages[name] = (stages[name] || 0) + durationMs; });
            // A replay restores the committed outcome without scheduling new work.
            if (!editOnly && req.body?.editOnly !== true && !req.body?.ops?.every((op: { type?: string }) => op.type === "set_segment_scene_reference") && !production.replayed && reopenWork) {
                try {
                    const owner = service.ownerIdentity(req.params.episodeId);
                    if (owner.kind === "episode" && owner.id === production.episodeId) reopenWork(owner.id);
                } catch (error) {
                    // The content transaction and its durable receipt have already committed.
                    logger.warn("Saved production but could not wake its pipeline", { ownerId: production.episodeId, reason: error instanceof Error ? error.message : String(error) });
                }
            }
            serviceMs = Math.round(performance.now() - serviceStartedAt);
            if (editOnly) {
                res.json({ ok: true, operationId: req.body.operationId, revision: production.revision,
                    replayed: !!production.replayed, count: req.body.ops.length });
                if (!events) queueMicrotask(() => refreshes.wake(req.params.episodeId));
                return;
            }
            res.json({ ok: true, production: publicProductionRecord(production), targetIdentity: (production as ProductionRecord & {targetIdentity?:unknown}).targetIdentity ?? productionIdentity(service.storageDatabase(), req.params.episodeId, production.revision), ...(req.body?.editOnly === true ? {mediaSubmitted:false,mediaAuthorized:false} : {}) });
            if (!events) queueMicrotask(() => refreshes.wake(req.params.episodeId));
        } catch (error) {
            serviceMs = Math.round(performance.now() - startedAt);
            handle(res, error);
        }
    });
    router.get<Record<string, string>>(base + PRODUCTION_RECEIPT_SUFFIX, (req, res) => {
        try {
            const intentHash = z.string().regex(/^[a-f0-9]{64}$/).optional().parse(req.query.intentHash);
            const production = service.operationReceipt(req.params.episodeId, req.params.operationId, intentHash);
            res.json(production ? { ok: true, found: true, production: publicProductionRecord(intentHash ? { ...production, replayed: true } : production) } : { ok: true, found: false });
        } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(base + PRODUCTION_PUBLISH_SUFFIX, async (req, res) => {
        try {
            const production = await service.publish(req.params.episodeId, req.body);
            res.json({ ok: true, production: publicProductionRecord(production) });
        } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(base + PRODUCTION_RESTORE_SUFFIX, async (req, res) => {
        try {
            const { version, operationId, expectedRevision } = productionRestoreSchema.parse(req.body);
            res.json({ ok: true, production: publicProductionRecord(await service.restore(req.params.episodeId, version, operationId, expectedRevision)) });
        } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/runs/:version`, (req, res) => {
        try { res.json({ ok: true, run: service.run(req.params.episodeId, Number(req.params.version)) }); } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(`${base}/runs`, async (req, res) => {
        try {
            const run = await service.startBatch(req.params.episodeId, req.body);
            res.json({ ok: true, run: batchReceipt(run) });
            if (run.status === "pending") void runner?.runBatch(req.params.episodeId, run.runId);
        } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/batches`, (req, res) => {
        try { res.json({ ok: true, runs: service.listBatches(req.params.episodeId).map(batchReceipt) }); } catch (error) { handle(res, error); }
    });
    router.get<Record<string, string>>(`${base}/batches/:runId`, (req, res) => {
        try {
            const batch=service.getBatch(req.params.episodeId,req.params.runId);
            res.json({ok:true,run:req.query.view === "inputs" ? batch : batchReceipt(batch)});
        } catch (error) { handle(res,error); }
    });
    router.post<Record<string, string>>(`${base}/batches/:runId/retire`, (req, res) => {
        try {
            const input = z.object({ reason: z.string().trim().min(8) }).strict().parse(req.body);
            res.json({ ok: true, run: batchReceipt(service.retireBatch(req.params.episodeId, req.params.runId, input.reason)), mediaSubmitted: false });
        } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(`${base}/batches/:runId/pause`, (req, res) => {
        try { res.json({ ok: true, run: batchReceipt(service.pauseBatch(req.params.episodeId, req.params.runId)) }); } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(`${base}/batches/:runId/resume`, (req, res) => {
        try {
            const run = service.resumeBatch(req.params.episodeId, req.params.runId);
            res.json({ ok: true, run: batchReceipt(run) });
            if (run.status === "pending") void runner?.runBatch(req.params.episodeId, run.runId);
        } catch (error) { handle(res, error); }
    });
    router.post<Record<string, string>>(`${base}/sync-clips`, async (req, res) => {
        try {
            if (!runner) throw new Error("Clip 同步执行器不可用");
            const version = service.get(req.params.episodeId).publishedVersion;
            const allowBlocked = Boolean((req.body as Record<string, unknown> | undefined)?.allowBlocked);
            const allowEmptySegment = Boolean((req.body as Record<string, unknown> | undefined)?.allowEmptySegment);
            const production = await runner.syncClips(req.params.episodeId, version, undefined, undefined, allowBlocked, allowEmptySegment);
            res.json({ ok: true, production });
        } catch (error) { handle(res, error); }
    });
}

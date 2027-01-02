import { h3PreviousClip, h3SourceMediaProblem, h3SourceMediaWarning } from "../canvas/h3-boundary-source.js";
/**
 * 视频生成前只读体检的 HTTP 路由（忠实移植影策 cloudAgentHandleCanvasPreflight 的入口语义）。
 *
 * 只读：仅读 episode → canvas → minimax-h3 段 → referenceBindings → media_files + 文件 stat；
 * 不创建任务、不预留积分、不改 draft_json / canvas / media_files，带模型也不做计价试算。
 */
import fs from "node:fs";
import { agentEpisodeHeld } from "../drama/execution-only.js";
import { checkPrerunEngineWorkflows } from "../drama/prerun-engine-workflow.js";
import { videoCapabilitiesOf } from "../canvas/model-video-capability.js";
import { h3VideoSettings } from "../canvas/h3-video-request.js";
import { H3_WORKFLOW_RESOLUTION_TIER, H3_WORKFLOW_RESOLUTION_RATIO, isDramaVideoResolutionTier, parseVideoPixelSize } from "@basketikun/canvas-agent/drama/video-resolution";
import { H3RunPlanner } from "../canvas/h3-run-planner.js";
import { projectH3Submission } from "../canvas/h3-child-submission.js";
import { extractParams, type H3Segment } from "../canvas/h3-run-input.js";
import { assertStoryboardPanelsAvailable } from "../canvas/storyboard-composite.js";
import { storyboardTargetKey } from "../drama/storyboard-track.js";
import { createStores } from "../stores/index.js";
import { type Request, type Response, type Router } from "express";
import { z } from "zod";
import { canvasGenerationCommandSchema, type CanvasGenerationCommand } from "@basketikun/canvas-agent/generation-contract";

import { RejectedVideoSubmission } from "../drama/pipeline/execution.js";
import type { EpisodeProductionService } from "../drama/production.js";
import {
    planVideoPrerun,
    type PrerunMediaState,
    type PrerunReference,
    type PrerunReport,
    type PrerunSegment,
    type PrerunVideoGeometry,
} from "../drama/video-prerun.js";

const explicitTargetsSchema = z.array(z.object({
    nodeId: z.string().min(1),
    segmentId: z.string().min(1),
}).strict()).min(1).max(200);
type PrerunTarget = z.infer<typeof explicitTargetsSchema>[number];
const batchExecutionSchema = canvasGenerationCommandSchema.pick({ skipCompleted: true, forceRegenerate: true, params: true, executionOnly: true, manualSavedInput: true }).strict();
type PrerunOptions = { model?: string; includeAll?: boolean; executionOnly?: boolean; targets?: PrerunTarget[]; execution?: z.infer<typeof batchExecutionSchema> };

const clipKey = (nodeId: string, segmentId: string) => JSON.stringify([nodeId, segmentId]);

const record = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const list = (value: unknown): Record<string, any>[] => Array.isArray(value) ? value.filter(item => item && typeof item === "object" && !Array.isArray(item)) as Record<string, any>[] : [];
const text = (value: unknown): string => (typeof value === "string" || typeof value === "number") ? String(value) : "";

/** 已归档成功结果的段跳过；失败/过期/无结果/显式重跑的段才需要体检（与 skipCompleted 同一真值）。 */
function needsPrerun(segment: Record<string, any>): boolean {
    const status = text(segment.status).toLowerCase();
    if (["failed", "error", "interrupted", "cancelled"].includes(status)) return true;
    if (segment.inputOutdated === true || segment.forceRerun === true) return true;
    return !text(segment.resultStorageKey).trim();
}

/** media_files 入库 + 物理文件存在且非空；不打开写句柄，不做任何修复。 */
function mediaState(storageKey: string, assetStatus: string, mediaOf: (storageKey: string) => unknown): PrerunMediaState {
    if (!storageKey) return { found: false, fileExists: false, bytes: 0, detail: assetStatus ? `资产状态 ${assetStatus}` : "绑定未解析出 storageKey" };
    const media = record(mediaOf(storageKey));
    if (!media.storageKey) return { found: false, fileExists: false, bytes: 0, detail: `media_files 未登记 ${storageKey}` };
    let fileExists = false;
    try {
        const stat = fs.statSync(String(media.filePath || ""));
        fileExists = stat.isFile() && stat.size > 0;
    } catch { fileExists = false; }
    return {
        found: true,
        fileExists,
        bytes: Number(media.bytes || 0),
        mimeType: text(media.mimeType),
        detail: fileExists ? "" : text(media.filePath || storageKey),
    };
}

/** Read once: director asset metadata, episode ordering, and delivery aspect share the draft. */
function readPrerunDraft(db: ReturnType<EpisodeProductionService["storageDatabase"]>, episodeId: string): Record<string, any> {
    const row = db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as { draft_json?: string } | undefined;
    try { return record(row?.draft_json ? JSON.parse(row.draft_json) : undefined); }
    catch { return {}; }
}

/**
 * 真值装配：从 episode 绑定的画布遍历 H3 视频段，注入参考图媒体状态后交给纯函数体检。
 * options.includeAll=true 时连已有结果的段一起检查（调试用，默认只体检待生成段）。
 */
export function collectVideoPrerunReport(
    service: EpisodeProductionService,
    episodeId: string,
    options: PrerunOptions & { mediaOf?: (storageKey: string) => unknown } = {},
): Promise<PrerunReport> {
    const resolveMedia = options.mediaOf || ((storageKey: string) => service.storageDatabase().getMediaFile(storageKey));
    return buildVideoPrerunReport(service, episodeId, options, resolveMedia);
}

async function buildVideoPrerunReport(
    service: EpisodeProductionService,
    episodeId: string,
    options: PrerunOptions,
    resolveMedia: (storageKey: string) => unknown,
): Promise<PrerunReport> {
    const info = service.episodeInfo(episodeId);
    const canvasId = text(info.canvasId);
    if (!canvasId) throw new Error("PRERUN_CANVAS_MISSING: 本集尚未绑定画布，无法体检");
    const db = service.storageDatabase();
    if (options.execution?.manualSavedInput === true && agentEpisodeHeld(db.db, episodeId)) {
        options = { ...options, execution: { ...options.execution, executionOnly: true } };
    }
    const stores = createStores(db);
    const planner = new H3RunPlanner(stores);
    const derived = planner.projectWithDerivedStoryboard(canvasId);
    const { project, stale, missingTiming, scheduleIssues, dialogueWarnings } = derived;
    const defaults = planner.clips.defaults();
    const aiConfig = stores.settings.get("ai.config");
    if (!project) throw new Error(`PRERUN_CANVAS_MISSING: 画布不存在 ${canvasId}`);

    const catalog = list((project as any).referenceCatalog);
    const draft = readPrerunDraft(db, episodeId);
    const director = record(draft.director);
    const assets = record(director.assets);
    const order = new Map(list(record(director.source).segments).map((segment, index) => [text(segment.id), index]));
    const targets = options.targets && new Set(options.targets.map(target => clipKey(target.nodeId, target.segmentId)));
    if (targets && (!targets.size || targets.size !== options.targets!.length)) {
        throw new Error("PRERUN_TARGETS_INVALID: 请选择至少一个 Clip，且不能重复");
    }
    const requestedNodes = new Set(options.targets?.map(target => target.nodeId));
    const requestedClips = new Set(options.targets?.map(target => target.segmentId));
    const checked = new Set<string>();
    const segments: PrerunSegment[] = [];
    let skipped = 0;
    let episodeIndex = 0;

    for (const node of list(project.nodes)) {
        const type = text(node.type);
        const nodeId = text(node.id);
        const metadata = record(node.metadata);
        if (!(type === "minimax-h3:video" || (type.startsWith("minimax-h3:") && text(metadata.generationMode) === "video"))) continue;
        // 归档节点（Clip 重组/分集拆分保留的原视频）保留历史媒体，不参与当前制作稿的生成体检。
        if (metadata.productionArchiveLabel) continue;
        const clips = list(metadata.segments);
        for (const [index, raw] of clips.entries()) {
            const originalIndex = episodeIndex++;
            const segmentId = text(raw.id);
            const targetId = text(record(raw.productionClipProjection).targetId) || undefined;
            const key = clipKey(nodeId, segmentId);
            if (targets && !targets.has(key)) {
                // The existing H3 batch command takes nodeIds and segmentIds separately.
                // Across nodes a reused Clip ID could otherwise add an unrequested Clip.
                if (requestedNodes.has(nodeId) && requestedClips.has(segmentId)) {
                    throw new Error("PRERUN_TARGETS_INVALID: 不同节点有同名 Clip，无法精确批量提交。请按节点分别提交");
                }
                continue;
            }
            if (!targets && !options.includeAll && !needsPrerun(raw)) { skipped++; continue; }
            if (targets && checked.has(key)) throw new Error("PRERUN_TARGETS_INVALID: 所选 Clip 在画布中有重复身份，请刷新画布后重试");
            checked.add(key);
            let dependencyIssue: string | undefined;
            let dependencyWarning: string | undefined;
            const dependency = h3PreviousClip(project, nodeId, segmentId, clips[index - 1] as H3Segment | undefined);
            const previous = dependency.previous;
            // Exact execution preflight owns dependency diagnostics and warnings.
            // Legacy read-only checks still evaluate the same shared contract.
            if (!options.execution && targets && previous && (previous.tailFrameContinuation === true || previous.videoContinuation === true)) {
                const previousSelected = targets.has(clipKey(dependency.nodeId, text(previous.id)));
                // Tail-frame execution already waits on that exact predecessor in a live task.
                if (!previousSelected && !planner.clips.canWaitForTail(canvasId, dependency.nodeId, previous)) {
                    const archiveExists = (key: string) => planner.clips.hasSelectedArchive({ resultStorageKey: key });
                    const problem = h3SourceMediaProblem(previous, archiveExists);
                    const name = text(previous.title || previous.id || dependency.sourceTargetId || "未绑定");
                    if (problem) dependencyIssue = `本段依赖上一段「${name}」：${problem}。请先核对该段，再复查本段。`;
                    else {
                        const warning = h3SourceMediaWarning(previous, archiveExists);
                        if (warning) dependencyWarning = `本段依赖上一段「${name}」：${warning}`;
                    }
                }
            }
            const references: PrerunReference[] = [];
            const compilationIssues: string[] = [];
            const authoredPrompt = text(raw.prompt);
            let projectedPrompt = authoredPrompt;
            let taskMode: string | undefined;
            let runtimeImageCount = 0;
            let manifest = list(raw.referenceBindings);
            const params = extractParams(raw as H3Segment, options.execution?.params ?? {}, metadata, defaults);
            const trackKey = storyboardTargetKey(nodeId, segmentId);
            const dialogue = dialogueWarnings.get(trackKey) || [];
            const inputWarnings: string[] = [];
            if (dependencyWarning) inputWarnings.push(dependencyWarning);
            const schedule = scheduleIssues.get(trackKey);
            if (schedule) compilationIssues.push(schedule.message);
            if (stale.includes(trackKey)) compilationIssues.push("分镜槽已变化，请更新本段提示词后再生成");
            if (missingTiming.includes(trackKey)) compilationIssues.push("无法从正式镜头推导 Clip 时长，请核对镜头分组、帧数与帧率");
            try {
                const plan = projectH3Submission({ project, segment: raw as H3Segment, defaults,
                    sceneDigest: key => stores.media.meta(key)?.sha256 || undefined }, params, aiConfig, previous as H3Segment | undefined);
                const { selected, composite, editableReferences, useTailFrame } = plan;
                taskMode = useTailFrame ? "ref2va" : plan.taskMode;
                if (useTailFrame) inputWarnings.push("尾帧将作为 Ref2VA 运动参考提交，不会锁定首帧。请核对本段开场姿势、站位和持物。");
                manifest = [...selected.imageRefs, ...selected.videoRefs, ...selected.audioRefs];
                runtimeImageCount = useTailFrame ? 1 : 0;
                projectedPrompt = authoredPrompt.trim() ? plan.promptFor(useTailFrame ? selected.imageRefs.length + 1 : undefined) : authoredPrompt;
                if (composite) assertStoryboardPanelsAvailable(composite, editableReferences, stores.media);
            } catch (error) { compilationIssues.push((error as Error).message); }
            for (const binding of manifest) {
                const assetId = text(binding.assetId);
                let storageKey = text(binding.storageKey).trim();
                if (!storageKey && assetId) storageKey = text(catalog.find(asset => text(asset.id) === assetId)?.storageKey).trim();
                const asset = record(assets[assetId]);
                const assetStatus = text(asset.status);
                if (!storageKey) storageKey = text(asset.storageKey).trim();
                references.push({
                    id: text(binding.id || binding.bindingId),
                    label: text(binding.label || binding.id || binding.assetId || `参考 ${index + 1}`),
                    storageKey,
                    mediaType: text(binding.mediaType || binding.type || "image"),
                    enabled: binding.enabled !== false,
                    role: text(binding.role),
                    ...(binding.usage === "first_frame" || binding.usage === "last_frame" ? { usage: binding.usage } : {}),
                    media: mediaState(storageKey, assetStatus, resolveMedia),
                });
            }
            let resolutionIntent: PrerunSegment["resolutionIntent"];
            let resolutionRequest: PrerunSegment["resolutionRequest"];
            let submissionParams: PrerunSegment["submissionParams"];
            try {
                const settings = h3VideoSettings(raw as H3Segment, metadata, params, taskMode ?? "ref2va");
                submissionParams = { ...settings.params };
                const tier = settings.params[H3_WORKFLOW_RESOLUTION_TIER];
                if (isDramaVideoResolutionTier(tier)) resolutionIntent = { tier, aspectRatio: settings.params[H3_WORKFLOW_RESOLUTION_RATIO] };
                else resolutionRequest = parseVideoPixelSize(settings.params.size) ?? undefined;
            } catch { /* Formal timing diagnostics are emitted by the shared planner. */ }
            segments.push({
                nodeId,
                segmentId: segmentId || `${nodeId}:${index}`,
                clipId: segmentId || undefined,
                targetId,
                episodeIndex: (targetId ? order.get(targetId) : undefined) ?? originalIndex,
                dependencyIssue,
                compilationIssues, inputWarnings, dialogueWarnings: dialogue, taskMode, runtimeImageCount, resolutionIntent, resolutionRequest, submissionParams,
                sourceClipTiming: Boolean(targetId), promptMaxChars: videoCapabilitiesOf(aiConfig, text(params.selectedVideoModel)).promptMaxChars ?? null, videoContinuation: raw.videoContinuation === true || previous?.videoContinuation === true,
                title: text(raw.title || node.title),
                prompt: projectedPrompt,
                duration: Number(raw.duration || 0),
                // Even a read-only report must honor the current Clip defaults policy and exact channel,
                // not legacy cached modelName/model or a raw disabled Clip preference.
                model: text(params.selectedVideoModel) || undefined,
                aspectRatio: text(options.execution ? params.aspectRatio : raw.aspectRatio) || undefined,
                references,
            });
        }
    }

    if (targets && checked.size !== targets.size) {
        throw new Error("PRERUN_TARGETS_INVALID: 所选 Clip 已移除、改变归属或未同步，请刷新制作台后重试");
    }

    if (options.execution && !options.targets?.length) throw new Error("PRERUN_TARGETS_INVALID: 生成体检必须提供精确 Clip 范围");
    const execution = options.execution && options.targets ? planner.preview({
        projectId: canvasId,
        nodeIds: [...new Set(options.targets.map(target => target.nodeId))],
        segmentIds: [...new Set(options.targets.map(target => target.segmentId))],
        requireMatchingOutput: true,
        ...options.execution,
    }, undefined, derived) : undefined;
    if (execution) {
        const byTarget = new Map(segments.map(segment => [clipKey(segment.nodeId, segment.segmentId), segment]));
        const nodes = new Map(list(project.nodes).map(node => [text(node.id), list(record(node.metadata).segments)]));
        for (const clip of execution.clips) {
            const planned = clip.submissionVideo;
            const row = byTarget.get(clipKey(clip.nodeId, clip.segmentId));
            if (!row || !planned || (!row.resolutionIntent && (!planned.width || !planned.height))) continue;
            const segment = nodes.get(clip.nodeId)?.find(candidate => candidate.id === clip.segmentId);
            const key = text(segment?.resultStorageKey);
            const tx = segment?.generationLogId ? stores.logs.get(text(segment.generationLogId)) : null;
            const validReceipt = tx?.projectId === canvasId && tx.nodeId === clip.nodeId
                && tx.segmentId === clip.segmentId && tx.status === "success" && tx.outputs.some(item => item.storageKey === key);
            const prior = validReceipt && key ? stores.media.meta(key) : null;
            const previous: PrerunVideoGeometry["previous"] = prior?.mimeType.startsWith("video/") && prior.width && prior.height
                ? { width: prior.width, height: prior.height, durationMs: prior.durationMs } : null;
            row.videoGeometry = {
                requested: { width: planned.width ?? null, height: planned.height ?? null, mode: planned.mode, seconds: planned.durationSeconds,
                    ...(row.resolutionIntent ? { tier: row.resolutionIntent.tier } : {}) },
                previous,
            };
        }
        for (const warning of execution.warnings) {
            const segment = byTarget.get(clipKey(warning.nodeId, warning.segmentId));
            if (!segment) throw new Error("PRERUN_TARGETS_INVALID: 执行计划与所选 Clip 不一致");
            if (warning.dialogue) {
                const list = segment.dialogueWarnings ??= [];
                if (!list.some(row => row.code === warning.code && row.message === warning.message
                    && row.dialogue?.utteranceId === warning.dialogue?.utteranceId)) list.push(warning);
            } else if (!segment.inputWarnings?.includes(warning.message)) segment.inputWarnings?.push(warning.message);
        }
        for (const issue of execution.diagnostics) {
            const segment = byTarget.get(clipKey(issue.nodeId, issue.segmentId));
            if (!segment) throw new Error("PRERUN_TARGETS_INVALID: 执行计划与所选 Clip 不一致");
            if (!segment.compilationIssues?.includes(issue.message)) segment.compilationIssues?.push(issue.message);
        }
    }

    // 本集资产页是否有可用参考图：任一资产有 storageKey 且媒体就绪。
    // 传给纯函数，用于识别「图已就绪却没绑进段」的断链（T2VA+空绑定必须拦，真 T2V 放行）。
    const hasAvailableAssets = Object.values(assets).some((asset: any) => {
        const key = text(asset?.storageKey).trim();
        if (!key) return false;
        const state = mediaState(key, text(asset?.status), resolveMedia) as { fileExists?: boolean } | undefined;
        return Boolean(state?.fileExists);
    });

    // Cached/reused Clips need no new provider work. Keep the static material checks for those Clips.
    const toExecute = execution && new Set(execution.clips.map(clip => clipKey(clip.nodeId, clip.segmentId)));
    const checkedWorkflows = toExecute ? segments.filter(segment => toExecute.has(clipKey(segment.nodeId, segment.segmentId))) : segments;
    await checkPrerunEngineWorkflows(checkedWorkflows, aiConfig, options.execution?.executionOnly === true);
    const report = planVideoPrerun({
        episodeId,
        segments: options.executionOnly && toExecute ? checkedWorkflows : segments,
        mode: "video",
        model: options.model || undefined,
        // 本地没有计价/准入试算实现；显式标注跳过，绝不伪造报价或创建任务。
        pricingSkipped: true,
        hasAvailableAssets,
        aspectRatio: text(record(draft.settings).videoAspectRatio) || undefined,
    });
    if (checkedWorkflows.length) {
        report.notes.push("只读核对本段目标渠道公布的模型工作流和参考槽；实际执行实例及其已安装节点未核验，不代表已试跑。");
        report.next = report.ok ? "未发现已检查项目的阻断项；执行实例和必需节点仍需单独核验" : "请修正各段列出的失败项，或恢复目标引擎连接后重新体检";
    }
    if (skipped > 0) report.notes.push(`${skipped} 段已有成功结果，按 skipCompleted 口径跳过体检`);
    return report.ok && execution ? { ...report, planHash: execution.planHash, ...(options.execution?.executionOnly === true ? { executionOnly: true } : {}) } : report;
}

/** Fresh scheduler intents use the same read-only projection as Studio. An exact
 * existing task or tombstone must go to the original start/replay path without
 * consulting today's mutable draft or model, never to a new preflight. */
export async function assertScheduledVideoPrerun(
    service: EpisodeProductionService, command: CanvasGenerationCommand,
    ports: { hasReceipt: (id: string) => boolean; verify: () => void },
) {
    ports.verify();
    const key = command.idempotencyKey || command.clientTaskId;
    if (key && ports.hasReceipt(key)) return;
    const owner = command.projectId && service.storageDatabase().getDramaEpisodeByCanvasId(command.projectId);
    const clipIds = command.segmentIds?.length ? command.segmentIds : command.segmentId ? [command.segmentId] : [];
    if (!owner || !command.nodeId || !clipIds.length)
        throw new RejectedVideoSubmission("SEGMENT_VIDEO_PREFLIGHT_REJECTED: 缺少本集的明确画布 Clip");
    const scope = {
        projectId: command.projectId!, nodeIds: [command.nodeId], segmentIds: clipIds, requireMatchingOutput: true,
        skipCompleted: command.skipCompleted, forceRegenerate: command.forceRegenerate, params: command.params, executionOnly: command.executionOnly,
    };
    const stores = createStores(service.storageDatabase());
    const configBefore = JSON.stringify(stores.settings.get("ai.config"));
    const report = await collectVideoPrerunReport(service, owner.id, {
        targets: clipIds.map(segmentId => ({ nodeId: command.nodeId!, segmentId })),
        execution: { skipCompleted: command.skipCompleted, forceRegenerate: command.forceRegenerate, params: command.params, executionOnly: command.executionOnly },
        executionOnly: true,
    });
    // Receipt or review state may change while the descriptor GET is in flight.
    if (key && ports.hasReceipt(key)) return;
    ports.verify();
    const failures = report.items.filter(item => item.status === "error");
    // 引擎暂不可达只留可重试提示（warning）：体检放行，但调度准入不吞掉它，
    // 仍按依赖不可用退避重试，避免把"查不到描述符"误当成"输入已核验"。
    const transient = report.items.some(item => item.engineCheck?.retryable === true)
        && failures.every(item => item.engineCheck?.retryable === true);
    if (report.ok && !transient) {
        // The review hash covers editorial content, not every model field or
        // engine/channel configuration. Recheck the exact preview fingerprint
        // immediately before local admission; no extra provider GET or model call.
        return () => {
            ports.verify();
            if (JSON.stringify(stores.settings.get("ai.config")) !== configBefore
                || !report.planHash || new H3RunPlanner(stores).preview(scope).planHash !== report.planHash) {
                throw new RejectedVideoSubmission("SEGMENT_REVIEW_CHANGED: 体检期间实际生成参数或执行渠道已变化，请重新体检");
            }
        };
    }
    const prefix = transient ? "SEGMENT_VIDEO_PREFLIGHT_UNAVAILABLE" : "SEGMENT_VIDEO_PREFLIGHT_REJECTED";
    const details = report.items
        .filter(item => item.status === "error" || item.engineCheck?.retryable === true)
        .map(item => `第 ${item.index + 1} 段（${item.segmentId}）：${item.issues?.join("；") || "输入无法核验"}`).join("；");
    // No canvas/engine task was created. Retire the unsubmitted command so a
    // later legitimate repair can form a fresh immutable intent.
    throw new RejectedVideoSubmission(`${prefix}: ${details}`);
}

function handlePrerunError(res: Response, error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.startsWith("PRERUN_TARGETS_INVALID:")) {
        res.status(400).json({ ok: false, code: "PRERUN_TARGETS_INVALID", error: message.replace(/^PRERUN_TARGETS_INVALID:\s*/, "") });
        return;
    }
    if (message.includes("PRERUN_CANVAS_MISSING")) {
        res.status(400).json({ ok: false, code: "PRERUN_CANVAS_MISSING", error: message.replace(/^PRERUN_CANVAS_MISSING:\s*/, "") });
        return;
    }
    if (message.includes("CANVAS_MISSING") || message.includes("EPISODE_NOT_FOUND")) {
        res.status(404).json({ ok: false, code: "PRERUN_NOT_FOUND", error: message });
        return;
    }
    res.status(500).json({ ok: false, code: "PRERUN_FAILED", error: message });
}

export function registerDramaPrerunRoutes(router: Router, service: EpisodeProductionService) {
    const run = async (req: Request, res: Response) => {
        try {
            const source = req.method === "GET" ? record(req.query) : record(req.body);
            const model = text(source.model).slice(0, 200);
            const includeAll = source.includeAll === true || source.includeAll === "1" || source.includeAll === "true";
            const selection = source.targets === undefined ? undefined : explicitTargetsSchema.safeParse(source.targets);
            if (selection?.success === false) throw new Error("PRERUN_TARGETS_INVALID: 请选择有效的画布节点和 Clip");
            const execution = source.execution === undefined ? undefined : batchExecutionSchema.safeParse(source.execution);
            if (execution?.success === false || (execution && !selection)) throw new Error("PRERUN_TARGETS_INVALID: 生成体检参数或 Clip 范围无效");
            res.json(await collectVideoPrerunReport(service, String(req.params.episodeId || ""), {
                model: model || undefined, includeAll, targets: selection?.data, execution: execution?.data,
            }));
        } catch (error) {
            handlePrerunError(res, error);
        }
    };
    // 生成前只读体检：GET 便于人工查看，POST 便于制作台带参数调用；两者完全同一实现。
    router.get("/drama/episodes/:episodeId/prerun", run);
    router.post("/drama/episodes/:episodeId/prerun", run);
}

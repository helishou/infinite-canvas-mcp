import { writerQualityWarnings } from "@basketikun/canvas-agent/drama/segment-writer";
import { REFERENCE_PROMPT_IDENTITY_ISSUE } from "@basketikun/canvas-agent/reference-contract";
import { summarizeBatchPreflight, type H3PreflightCause, type H3PreflightIssue, type DialogueAwareWarning } from "@basketikun/canvas-agent/generation-contract";
import { exactH3TailFrameKey, selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { h3PreviousClip, h3SourceMediaProblem, h3SourceMediaWarning, indexH3Boundaries, unverifiedFormalHistoryTake, type H3BoundaryIndex } from "./h3-boundary-source.js";
import { videoCapabilitiesOf } from "./model-video-capability.js";
import { h3MotionGroup } from "@basketikun/canvas-agent/plugins/minimax-h3/runtime-params";
import type { CanvasProject, RuntimeTask } from "../db.js";
import { applyStoryboardTracks, splitStoryboardTracks, storyboardTargetKey } from "../drama/storyboard-track.js";
import type { Stores } from "../stores/types.js";
import { VIDEO_SUBMISSION_UNVERIFIED, videoSubmissionNeedsReconciliation } from "./video-submission-recovery.js";
import { h3ReferenceArchiveIdentity, h3ReferenceArchiveKeys } from "./h3-reference-identity.js";
import { archivedMediaDigest, selectedVideoArchiveDigest } from "./archived-media-digest.js";
import { stableH3Fingerprint } from "./h3-cache.js";
import { h3VideoSettings } from "./h3-video-request.js";
import { projectH3Submission } from "./h3-child-submission.js";
import { assertStoryboardPanelsAvailable } from "./storyboard-composite.js";
import { H3ClipInputs, type H3DraftSnapshot } from "./h3-clip-inputs.js";
import { H3_PARAM_KEYS, normalizeH3Params, randomH3Seed, estimateH3Dimensions, h3StoryboardIssues } from "./h3-params.js";
import {
    confirmationOf, effectiveH3Runtime, extractParams, h3MotionContextEdge, H3_OUTGOING_CONTEXT_KEYS, normalizeInput, recordOf,
    type H3DispatchOutcome, type H3Plan, type H3ResumeSeed, type H3RunInput, type H3RunPlan, type H3Segment,
} from "./h3-run-input.js";
import { FORMAL_CLIP_MAX_SECONDS } from "../drama/clip-timing.js";
import { archiveFrozenClipTiming } from "../drama/history-clip-inputs.js";
import type { CanvasOperation } from "./project-ops.js";

export type H3SelectedOutputReviewReason = "missing_timing" | "schedule_issue" | "missing_prompt" | "missing_fingerprint" | "incomplete_status" | "input_comparison_unavailable" | "selected_media_changed";
export type H3SelectedOutputState = "current" | "outdated" | "unverified" | "archive_missing" | "history_only";
type BlockedClip = { nodeId: string; segmentId: string; clipNumber: number; reason: string };

/** 用户确认证据绑定实际归档版本、选中 take 与当前输入；旧确认保留但不推断未知的视频字节。 */
function selectedOutputConfirmation(segment: Record<string, unknown>) {
    const value = recordOf(segment.outputConfirmation);
    const storageKey = typeof value.storageKey === "string" ? value.storageKey : "";
    const fingerprint = typeof value.fingerprint === "string" ? value.fingerprint : "";
    const outputSha256 = typeof value.outputSha256 === "string" ? value.outputSha256 : "";
    const takeIdentity = typeof value.takeIdentity === "string" ? value.takeIdentity : "";
    return storageKey && fingerprint ? { storageKey, fingerprint, outputSha256, takeIdentity } : null;
}

/** Identity of the selected producing receipt, excluding cosmetic result metadata. */
function selectedTakeIdentity(segment: H3Segment): string {
    const take = selectedH3Take(segment);
    return stableH3Fingerprint({
        generationLogId: take?.generationLogId ?? segment.generationLogId ?? null,
        taskId: take?.taskId ?? null,
        historySelectionId: segment.historySelectionId ?? null,
        ...(take?.source === "take" ? { takeVersion: take.adoptedVersion, takeSha256: take.sha256 } : {}),
    });
}

/**
 * 「这一段可以跳过吗」的唯一判定：有归档成片，且输入没有过期。
 *
 * 只看 `result/resultStorageKey` 会把制作台标着「需重新生成」（inputOutdated）的段当成已完成，
 * 批量生成就变成「都已有最新成片」的空跑，用户以为在重拍、实际拍的是旧参数。
 *
 * `inputChanged` 是权威输入指纹现算结果（有归档指纹且与当前输入不一致 → true）：手工保存提示词的
 * 编辑路径（applyCanvasProjectOperations 的 editorialBefore 对账）可能漏标 `inputOutdated`，
 * 只看标志位会把已改提示词的段误判成已完成而跳过。算不出指纹时回落标志位，不反转现有口径。
 */
export function h3SegmentCompleted(
    segment: Record<string, unknown> | undefined | null,
    inputChanged?: boolean,
): boolean {
    if (!segment) return false;
    if (!segment.result && !segment.resultStorageKey) return false;
    if (segment.inputOutdated === true || unverifiedFormalHistoryTake(segment)) return false;
    return inputChanged !== true;
}

/** Selection, preflight and canonicalization. Never creates tasks, logs or provider requests. */
export class H3RunPlanner {
    readonly clips: H3ClipInputs;

    constructor(private readonly stores: Stores, private readonly snapshot?: H3DraftSnapshot) {
        this.clips = new H3ClipInputs(stores, snapshot);
    }

    /** Public preview stays read-only and does not expose internal execution plans. */
    preview(input: H3RunInput, inspectedReferenceDigests?: Map<string, string>, derived?: ReturnType<H3RunPlanner["projectWithDerivedStoryboard"]>) {
        return this.inspect(normalizeInput(input), inspectedReferenceDigests, derived).preview;
    }

    private inspect(normalized: H3RunInput, inspectedReferenceDigests?: Map<string, string>, derived?: ReturnType<H3RunPlanner["projectWithDerivedStoryboard"]>) {
        const { project, stale: staleStoryboard, missingTiming, scheduleIssues, dialogueWarnings } = derived ?? this.projectWithDerivedStoryboard(normalized.projectId);
        if (!project) throw new Error(`画布不存在: ${normalized.projectId}`);
        const defaults = this.clips.defaults();
        const requirements = this.stores.projects.getH3ProductionRequirements?.(normalized.projectId) || null;
        const diagnostics: H3PreflightIssue[] = [];
        const predecessor = new Map<string, string>();
        const warnings: typeof diagnostics = [];
        const reused: H3DispatchOutcome[] = [];
        const plans = this.plansFor(normalized, project, new Set([...staleStoryboard, ...missingTiming, ...scheduleIssues.keys()]), reused);
        for (const plan of plans) {
            if (!staleStoryboard.includes(storyboardTargetKey(plan.nodeId, plan.segmentId))) continue;
            diagnostics.push({ code: 'STORYBOARD_TRACK_STALE', nodeId: plan.nodeId, segmentId: plan.segmentId,
                message: '该 Clip 的分镜已按新镜头变化（新增/删除镜头格），Picture 编号会重排；新版制作台不再编译，请重写本段提示词后再生成' });
        }
        const firstPlan = plans[0];
        if (firstPlan?.continuation && firstPlan.continuation.index > 1) {
            try { this.resolveResumeSeed(normalized, firstPlan, project, defaults); }
            catch (error) { diagnostics.push({ code: 'H3_LATENT_RESUME_UNAVAILABLE', nodeId: firstPlan.nodeId, segmentId: firstPlan.segmentId, message: (error as Error).message }); }
        }
        const planKeys = new Set(plans.map(plan => storyboardTargetKey(plan.nodeId, plan.segmentId)));
        // A predecessor whose selected output is reused by skipCompleted is still a valid
        // tail source for this batch even when a later failed attempt left its canvas
        // status as error/failed. The runner resolves that archived take from clip_reused.
        const reusedKeys = new Set((reused ?? []).map(row => storyboardTargetKey(row.nodeId, row.segmentId)));
        const hashedReferences = new Map<string, string | null>();
        const digestFor = (key: string) => {
            if (!hashedReferences.has(key)) {
                const digest = archivedMediaDigest(this.stores.media.meta(key));
                hashedReferences.set(key, digest);
                if (digest) inspectedReferenceDigests?.set(key, digest);
            }
            return hashedReferences.get(key) || undefined;
        };
        const inspected = plans.map(plan => {
            const node = (project.nodes as Array<Record<string, unknown>>).find(item => item.id === plan.nodeId)!;
            const metadata = recordOf(node.metadata);
            const segment = (metadata.segments as H3Segment[]).find(item => item.id === plan.segmentId)!;
            const effective = effectiveH3Runtime(segment, normalized.params || {}, metadata, defaults, true);
            const issue = (code: string, message: string) => diagnostics.push({ code, nodeId: plan.nodeId, segmentId: plan.segmentId, message });
            for (const warning of dialogueWarnings.get(storyboardTargetKey(plan.nodeId, plan.segmentId)) ?? []) warnings.push({ nodeId: plan.nodeId, segmentId: plan.segmentId, ...warning });
            const scheduleIssue = scheduleIssues.get(storyboardTargetKey(plan.nodeId, plan.segmentId));
            if (scheduleIssue) issue(scheduleIssue.code, scheduleIssue.message);
            // Every run must use the same saved values the Clip UI resolves. Execution
            // controls may travel in params, but settings cannot silently replace them:
            // a divergent params value used to be written back over the Clip, which let
            // an MCP call quietly change the panel and the produced footage.
            {
                // 老 Clip 没有自选模型时，基线也要按同一套默认值解析：否则「默认展开流」会被当成用户改了参数。
                const saved = effectiveH3Runtime(segment, {}, metadata, defaults, true).params;
                const changed = Object.keys(effective.params).filter(key => key !== 'referenceLimit' && (H3_PARAM_KEYS as readonly string[]).includes(key)
                    && stableH3Fingerprint(effective.params[key]) !== stableH3Fingerprint(saved[key]));
                if (changed.length) issue('H3_UI_PARAMETER_MISMATCH', `H3 参数必须与 Clip 保存值一致：${changed.join('、')}；请先保存 Clip 参数，再重新预检提交`);
            }
            if (recordOf(segment.productionClipProjection).targetId) {
                if (!String(segment.prompt ?? "").trim()) issue("CLIP_PROMPT_MISSING", "正式 Clip 尚无已保存的提示词，请先完成撰写。");
                const modelMax = videoCapabilitiesOf(this.stores.settings.get("ai.config"), String(effective.params.selectedVideoModel || "")).maxVideoSeconds;
                const max = Math.min(FORMAL_CLIP_MAX_SECONDS, modelMax ?? FORMAL_CLIP_MAX_SECONDS);
                const seconds = Number(segment.duration);
                if (missingTiming.includes(storyboardTargetKey(plan.nodeId, plan.segmentId)) || !(Number.isFinite(seconds) && seconds > 0)) issue("CLIP_TIMING_MISSING", "无法从正式镜头推导 Clip 时长，请核对镜头分组、帧数与帧率");
                else if (seconds > max) issue("CLIP_DURATION_UNSUPPORTED", `Clip 的镜头合计 ${seconds} 秒，超过本段允许的 ${max} 秒上限，请调整镜头分组`);
            }
            for (const message of effective.parameterIssues) issue('INVALID_H3_PARAMETERS', message);
            if (effective.params.selectedVideoModelEnabled === true && !String(effective.params.selectedVideoModel || "").trim()) issue("SELECTED_VIDEO_MODEL_REQUIRED", "已启用自选视频模型，请先选择一个已配置的视频模型");

            // Canvas runs consume the saved manual edit. Published prose and shot tracks
            // remain compilation baselines, not content locks on this generation entry.
            for (const message of h3StoryboardIssues(segment)) issue('STORYBOARD_MISMATCH', message);
            let projection: ReturnType<typeof projectH3Submission> | undefined;
            // A fallback hash from digestFor protects file integrity only. It must not
            // silently collapse additional Picture slots after the user previews a Clip.
            // Even a sheet without scene candidates uses the new authored-order mapping.
            plan.sceneIdentityVersion = 3;
            plan.auxiliaryReferenceVersion = 1;
            plan.audioCacheVersion = 1;
            plan.referenceArchiveVersion = 1;
            if (segment.storyboardCompositeEnabled === true) plan.sceneDigestKeys = [];
            const sceneDigestFor = (key: string) => {
                plan.sceneDigestKeys ??= [];
                const digest = this.stores.media.meta(key)?.sha256 || undefined;
                if (digest) {
                    plan.sceneDigestKeys.push(key);
                    hashedReferences.set(key, digest);
                    inspectedReferenceDigests?.set(key, digest);
                }
                return digest;
            };
            const dependency = h3PreviousClip(project, plan.nodeId, plan.segmentId, (metadata.segments as H3Segment[])[plan.segmentIndex - 1]);
            const previous = dependency.previous;
            if (previous?.tailFrameContinuation === true) warnings.push({ code: "H3_TAIL_SOFT_REFERENCE", nodeId: plan.nodeId, segmentId: plan.segmentId,
                message: "尾帧将作为 Ref2VA 运动参考提交，不会锁定首帧。请核对本段开场姿势、站位和持物。" });
            if (previous && (previous.tailFrameContinuation || previous.videoContinuation)) {
                const sourceKey = storyboardTargetKey(dependency.nodeId, previous.id);
                if (planKeys.has(sourceKey)) predecessor.set(storyboardTargetKey(plan.nodeId, plan.segmentId), sourceKey);
                else if (!(this.snapshot?.deferredPredecessor?.nodeId === dependency.nodeId && this.snapshot.deferredPredecessor.segmentId === previous.id)
                    && !reusedKeys.has(sourceKey)
                    && !this.clips.canWaitForTail(normalized.projectId, dependency.nodeId, previous)) {
                    const archiveExists = (key: string) => this.clips.hasSelectedArchive({ resultStorageKey: key });
                    const problem = h3SourceMediaProblem(previous, archiveExists);
                    const name = String(previous.title || previous.id || dependency.sourceTargetId || "未绑定");
                    if (problem) {
                        diagnostics.push({ code: "H3_CONTINUITY_SOURCE_UNAVAILABLE", nodeId: plan.nodeId, segmentId: plan.segmentId,
                            message: `本段依赖上一段「${name}」：${problem}。请先核对该段，再复查本段。`,
                            ...(previous.id ? { rootCause: { code: "H3_CONTINUITY_SOURCE_UNAVAILABLE", nodeId: dependency.nodeId, segmentId: previous.id, message: problem } } : {}) });
                    } else {
                        const warning = h3SourceMediaWarning(previous, archiveExists);
                        if (warning) warnings.push({ code: "H3_CONTINUITY_SOURCE_OUTDATED", nodeId: plan.nodeId, segmentId: plan.segmentId,
                            message: `本段依赖上一段「${name}」：${warning}` });
                    }
                }
            }
            try {
                projection = projectH3Submission({ project, segment, defaults, sceneDigest: sceneDigestFor }, effective.params,
                    this.stores.settings.get("ai.config"), previous);
                if (recordOf(segment.productionClipProjection).targetId) {
                    for (const message of writerQualityWarnings(String(segment.prompt || ""), projection.editableReferences.filter(ref => ref.mediaType === "image").length))
                        warnings.push({ code: "PROMPT_DIRECTOR_QUALITY", nodeId: plan.nodeId, segmentId: plan.segmentId, message });
                }
                plan.audioSelectionHash = projection.audioSelectionHash;
                plan.referenceArchiveHash = h3ReferenceArchiveIdentity(h3ReferenceArchiveKeys(projection), digestFor);
                if (projection.composite) assertStoryboardPanelsAvailable(projection.composite, projection.editableReferences, this.stores.media);
                for (const { storageKey } of [...projection.editableReferences, ...projection.selected.audioRefs]) if (storageKey) digestFor(storageKey);
            }
            catch (error) {
                const detail = error as { code?: string; issues?: Array<{ code: string; message: string }> };
                const identity = detail.issues?.filter(row => [REFERENCE_PROMPT_IDENTITY_ISSUE, "prompt_subject_reference_conflict", "shot_outfit_directive_conflict", "shot_outfit_prompt_stale"].includes(row.code)) || [];
                if (identity.length) identity.forEach(row => issue(row.code, row.message));
                else issue(detail.code && ['H3_PICTURE_LIMIT_CONFLICT', 'H3_AUDIO_REFERENCE_CONFLICT', 'H3_VIDEO_REFERENCE_CONFLICT'].includes(detail.code) ? detail.code : 'REFERENCE_INVALID', (error as Error).message);
            }
            if (plan.continuation && effective.params.latentUpscaleEnabled === true) issue('INCOMPATIBLE_PARAMETERS', '潜空间续写不能与潜空间放大二采混用');
            const { params, sources, policy } = effective;
            const media = projection?.selected;
            const submissionRefs = media ? [...media.imageRefs, ...media.videoRefs, ...media.audioRefs] : [];
            const projectedPrompt = projection?.promptFor(projection.useTailFrame && media ? media.imageRefs.length + 1 : undefined);
            let submissionVideo;
            if (projection) {
                try {
                    const { params: settings, seconds, runTarget } = h3VideoSettings(segment, metadata, params, projection.useTailFrame ? "ref2va" : projection.taskMode, plan.numbering?.duration);
                    submissionVideo = { width: settings.width, height: settings.height, durationSeconds: Number(seconds), mode: settings.taskMode, model: params.selectedVideoModelEnabled === true ? params.selectedVideoModel : undefined, runTarget };
                } catch (error) { issue("CLIP_TIMING_MISMATCH", (error as Error).message); }
            }
            const clip = { submissionVideo, nodeId: plan.nodeId, segmentId: plan.segmentId, savedRuntime: Object.fromEntries(H3_PARAM_KEYS.filter(key => segment[key] !== undefined).map(key => [key, segment[key]])), effectiveRuntime: params, parameterSources: sources, policy,
                expectedDimensions: { firstPass: estimateH3Dimensions(params), final: estimateH3Dimensions(params, params.latentUpscaleEnabled === true) },
                promptHash: stableH3Fingerprint(projectedPrompt ?? segment.prompt ?? ''), subjectMap: projection?.subjectMap ?? [], referenceMap: submissionRefs.map(ref => ({ id: ref.id, token: ref.token, role: ref.role, label: ref.label, usage: ref.usage, subjectId: ref.subjectId, sourceNodeId: ref.sourceNodeId, storageKey: ref.storageKey })) };
            const continuation = previous && (previous.tailFrameContinuation === true || previous.videoContinuation === true || plan.continuation)
                ? { nodeId: dependency.nodeId, id: previous.id, tail: previous.tailFrameContinuation === true, video: previous.videoContinuation === true,
                    result: previous.resultStorageKey || previous.result, sourceInputOutdated: previous.inputOutdated === true, anchor: previous.tailFrameContinuation === true ? exactH3TailFrameKey(previous) || undefined : undefined }
                : undefined;
            return { segment, clip, continuation, submissionRefs, referenceArchiveHash: plan.referenceArchiveHash };
        });
        // The duplicate-charge guard belongs to each planned engine POST. Reused
        // outputs need no POST; dependent cuts inherit the cause through the same
        // graph as other preflight failures. Preview and submit hash the same facts.
        for (const child of this.unresolvedVideoSubmissions(normalized.projectId, plans)) {
            const { nodeId, segmentId } = recordOf(child.params.canvasBinding);
            diagnostics.push({ nodeId: String(nodeId), segmentId: String(segmentId), code: VIDEO_SUBMISSION_UNVERIFIED,
                recoveryTaskId: child.id, message: `上次视频请求的回执待核实，本次不重复提交此段。原任务：${child.id}（可用 h3_reclaim_task 单独核对）` });
        }
        const clips = inspected.map(({ clip }) => clip);
        const fingerprintInput = { projectId: normalized.projectId,
            selection: { nodeId: normalized.nodeId, nodeIds: normalized.nodeIds, segmentId: normalized.segmentId, segmentIds: normalized.segmentIds,
                segmentIndex: normalized.segmentIndex, endSegmentId: normalized.endSegmentId, runFromCurrent: normalized.runFromCurrent,
                skipCompleted: normalized.skipCompleted, forceRegenerate: normalized.forceRegenerate, ...(normalized.executionOnly?{executionOnly:true}:{}) },
            clips: inspected.map(({ clip, segment, continuation, submissionRefs, referenceArchiveHash }) => {
                return { nodeId: clip.nodeId, segmentId: clip.segmentId, targetId: recordOf(segment.productionClipProjection).targetId,
                    promptHash: clip.promptHash, continuation, referenceArchiveHash,
                    params: Object.fromEntries(Object.entries(clip.effectiveRuntime).filter(([key]) => (H3_PARAM_KEYS as readonly string[]).includes(key) || key === "resolution")),
                    storyboard: segment.storyboardShots || [], composite: segment.storyboardCompositeEnabled === true,
                    references: clip.referenceMap.map((reference, index) => {
                        const key = String(reference.storageKey || "");
                        return { ...reference, url: key ? undefined : submissionRefs[index].url, sha256: key ? digestFor(key) || null : null };
                    }),
                };
            }),
        };
        // Collapse indivisible latent groups to one vertex. A group failure can
        // block a tail edge, and a tail failure can block a whole later group.
        const units = new Map(plans.map(plan => [storyboardTargetKey(plan.nodeId, plan.segmentId),
            plan.continuation ? JSON.stringify(["group", plan.nodeId, plan.continuation.group]) : storyboardTargetKey(plan.nodeId, plan.segmentId)]));
        const children = new Map<string, Set<string>>();
        for (const [target, source] of predecessor) {
            const from = units.get(source)!, to = units.get(target)!;
            if (from === to) continue;
            const group = children.get(from) ?? new Set<string>();
            group.add(to); children.set(from, group);
        }
        const direct = new Map<string, H3PreflightCause>();
        for (const issue of diagnostics) {
            const key = storyboardTargetKey(issue.nodeId, issue.segmentId);
            if (!direct.has(key)) direct.set(key, issue.rootCause ?? issue);
        }
        const resolved = new Map<string, H3PreflightCause>();
        for (const plan of plans) {
            const key = storyboardTargetKey(plan.nodeId, plan.segmentId);
            const cause = direct.get(key), unit = units.get(key)!;
            if (!cause || resolved.has(unit)) continue;
            const queue = [unit]; resolved.set(unit, cause);
            for (let i = 0; i < queue.length; i++) for (const child of children.get(queue[i]) ?? []) {
                if (resolved.has(child)) continue;
                resolved.set(child, cause); queue.push(child);
            }
        }
        for (const plan of plans) {
            const key = storyboardTargetKey(plan.nodeId, plan.segmentId);
            const cause = resolved.get(units.get(key)!);
            if (!cause || direct.get(key) === cause) continue;
            const source = predecessor.get(key);
            const latent = plan.continuation && (!source || !resolved.has(units.get(source)!));
            diagnostics.push({ code: latent ? "H3_LATENT_GROUP_BLOCKED" : "H3_CONTINUITY_SOURCE_BLOCKED", nodeId: plan.nodeId, segmentId: plan.segmentId,
                rootCause: cause, message: `${latent ? "潜空间连续组" : "接续链"}首先阻塞在 Clip「${cause.segmentId}」：${cause.message}。修正后复查该段及其后续接续段。` });
        }
        // Any saved parameter mismatch rejects the batch before dispatch.
        const parameterMismatch = diagnostics.find(issue => issue.code === "H3_UI_PARAMETER_MISMATCH");
        const blockedKeys = new Set(diagnostics.map(issue => storyboardTargetKey(issue.nodeId, issue.segmentId)));
        if (parameterMismatch) for (const plan of plans) {
            const key = storyboardTargetKey(plan.nodeId, plan.segmentId);
            if (blockedKeys.has(key)) continue;
            blockedKeys.add(key);
            diagnostics.push({ code: "H3_BATCH_PARAMETER_MISMATCH", nodeId: plan.nodeId, segmentId: plan.segmentId,
                rootCause: parameterMismatch, message: `本批次参数与片段 ${parameterMismatch.segmentId} 的保存值不符，须修正参数或重新选择片段。` });
        }
        const readyTargets = clips.filter(clip => !blockedKeys.has(storyboardTargetKey(clip.nodeId, clip.segmentId))).map(clip => ({ nodeId: clip.nodeId, segmentId: clip.segmentId }));
        const batch = summarizeBatchPreflight(readyTargets.length, blockedKeys.size);
        const reusedTargets = reused.map(({ nodeId, segmentId }) => ({ nodeId, segmentId }));
        const planHash = stableH3Fingerprint({ ...fingerprintInput, blockedTargets: diagnostics, reusedTargets });
        return { plans, reused, preview: { ready: batch.status === "ready", batch, readyTargets, reusedTargets, blockedTargets: diagnostics, warnings, revision: Number(project.revision || 0), planHash, requirements, clips, diagnostics } };
    }

    prepareFrozen(normalized: H3RunInput) {
        if (!this.snapshot || this.snapshot.project.id !== normalized.projectId) throw new Error("H3 执行快照与目标画布不一致");
        // A snapshot changes the source of inputs, not which Clips may run.
        return this.prepare(normalized, () => {}).runPlan;
    }

    prepare(normalized: H3RunInput, mark: (stage: string) => void) {
        const inspectedReferenceDigests = new Map<string, string>();
        const { preview, plans, reused } = this.inspect(normalized, inspectedReferenceDigests);
        mark("preview");
        if (normalized.expectedPlanHash && normalized.expectedPlanHash !== preview.planHash) throw Object.assign(new Error(this.snapshot ? '所选生成输入已变化，请刷新预览' : '生成预检已过期，请重新读取参数与预检'), { code: 'STALE_H3_PREVIEW', preview });
        const blocking = preview.diagnostics.filter(issue => issue.code !== 'REFERENCE_INVALID');
        if (blocking.length && (blocking.some(issue => issue.code === 'H3_UI_PARAMETER_MISMATCH') || !preview.readyTargets.length)) {
            const held = !preview.readyTargets.length && blocking.find(issue => issue.code === VIDEO_SUBMISSION_UNVERIFIED);
            if (held) throw Object.assign(new Error(`${VIDEO_SUBMISSION_UNVERIFIED}: ${held.message}`), {
                code: VIDEO_SUBMISSION_UNVERIFIED, taskId: held.recoveryTaskId, diagnostics: preview.diagnostics,
            });
            throw Object.assign(new Error(blocking.map(issue => `${issue.segmentId}: ${issue.message}`).join('；')), { code: 'H3_EXECUTION_CONTRACT_MISMATCH', diagnostics: blocking });
        }
        // Preview already validates every selected Clip against the execution projection.
        // A second pass over node defaults can inspect the first pending, unselected Clip.
        const blockedByTarget = new Map<string, BlockedClip>();
        for (const issue of preview.diagnostics) {
            const key = JSON.stringify([issue.nodeId, issue.segmentId]);
            if (blockedByTarget.has(key)) continue;
            const plan = plans.find(candidate => candidate.nodeId === issue.nodeId && candidate.segmentId === issue.segmentId);
            blockedByTarget.set(key, {
                nodeId: issue.nodeId, segmentId: issue.segmentId,
                clipNumber: plan?.numbering?.clipNumber ?? ((plan?.segmentIndex ?? -1) + 1), reason: issue.message,
            });
        }
        const blockedPlans = [...blockedByTarget.values()];
        mark("validate");
        mark("plansFor");
        const runPlan = this.buildRunPlan(normalized, blockedPlans, inspectedReferenceDigests, plans);
        if (normalized.requireMatchingOutput) {
            runPlan.dispatchOutcomes = [
                ...runPlan.plans.map(({ nodeId, segmentId }) => ({ nodeId, segmentId, status: "scheduled" as const })),
                ...reused,
                ...blockedPlans.map(({ nodeId, segmentId, reason }) => ({ nodeId, segmentId, status: "blocked" as const, reason })),
            ];
        }
        return { runPlan, blockedPlans };
    }

    /**
     * 幂等边界必须落在 H3 编排器，而不是依赖每个调用方传来的随机 key。
     * 浏览器刷新、MCP 重试、SSE 重连都可能产生不同的 key；只按 key 去重
     * 会再次创建父任务，进而再次创建 ComfyUI 子任务。
     */
    findActiveDuplicate(input: H3RunInput) {
        const project = this.clips.getProject(input.projectId);
        if (!project) return null;
        const requested = new Set(this.targetKeys(project, input));
        if (!requested.size) for (const key of this.targetKeys(project, { ...input, skipCompleted: false })) requested.add(key);
        if (!requested.size) return null;
        const active: RuntimeTask[] = [];
        for (const status of ["queued", "running", "awaiting_confirmation"] as const) {
            for (let offset = 0; ; offset += 500) {
                const page = this.stores.tasks.list({ kind: "canvas-h3-run", projectId: input.projectId, status, limit: 500, offset });
                active.push(...page);
                if (page.length < 500) break;
            }
        }
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
        return active.find((task) => {
                // A lost canvas projection can look terminal while the parent still owns
                // a first-pass decision. A released sibling in the same chain stays free.
                if (confirmationOf(task).pending.some(item => requested.has(`${item.nodeId}:${item.segmentId}`))) return true;
                const targets = task.result?.plans;
                const original = normalizeInput(task.input as H3RunInput);
                const keys = Array.isArray(targets) ? targets.map((plan) => `${String(recordOf(plan).nodeId || "")}:${String(recordOf(plan).segmentId || "")}`) : this.targetKeys(project, { ...original, skipCompleted: false });
                // 方案二：尾帧链一次规划整条链，但段是逐段绑定/释放的。已终态释放的段
                // （error/cancelled/success 且无 parentTaskId 与 runtimeTaskId）不再被该任务
                // 占用，允许单独重提；仍活动绑定的段继续拒绝，保障同段不被两个任务同时生成。
                // 段不存在或无法判定时保守算占用，保留刚创建未绑定段的并发保护。
                const occupied = keys.filter((key) => {
                    const split = key.indexOf(":");
                    const nodeId = key.slice(0, split), segmentId = key.slice(split + 1);
                    const node = nodes.find((item) => String(item.id || "") === nodeId);
                    const segments = Array.isArray(recordOf(node?.metadata).segments) ? recordOf(node?.metadata).segments as H3Segment[] : [];
                    const segment = segments.find((item) => String(item.id || "") === segmentId);
                    if (!segment) return true;
                    const released = ["error", "cancelled", "success", "succeeded", "ready"].includes(String(segment.status || "").toLowerCase())
                        && !String(segment.parentTaskId || "") && !String(segment.runtimeTaskId || "");
                    return !released;
                });
                return occupied.some((key) => requested.has(key));
            }) || null;
    }

    /** Local terminal status frees the UI and queue, but does not authorize a duplicate engine POST. */
    unresolvedVideoSubmissions(projectId: string, requested: readonly H3Plan[]) {
        const held: RuntimeTask[] = [];
        for (let start = 0; start < requested.length; start += 250) {
            const group = requested.slice(start, start + 250);
            const keys = new Set(group.map(plan => JSON.stringify([plan.nodeId, plan.segmentId])));
            const nodeIds = [...new Set(group.map(plan => plan.nodeId))];
            const segmentIds = [...new Set(group.map(plan => plan.segmentId))];
            for (let offset = 0; ; offset += 500) {
                const page = this.stores.tasks.list({ kind: "canvas-video", projectId, nodeIds, segmentIds, limit: 500, offset });
                for (const child of page) {
                    if (child.status === "succeeded") continue;
                    const binding = recordOf(child.params.canvasBinding);
                    const key = JSON.stringify([binding.nodeId, binding.segmentId]);
                    if (binding.projectId !== projectId || !keys.has(key)) continue;
                    if (videoSubmissionNeedsReconciliation(child, this.stores.tasks.events(child.id))) {
                        held.push(child);
                        keys.delete(key);
                    }
                }
                if (!keys.size || page.length < 500) break;
            }
        }
        return held;
    }

    private targetKeys(project: Record<string, unknown>, input: H3RunInput) {
        return this.selectPlans(project, input).map(plan => `${plan.nodeId}:${plan.segmentId}`);
    }

    plansForTask(task: RuntimeTask): H3Plan[] {
        const frozen = (task.input as H3RunInput).runPlan;
        if (frozen?.version === 1) return frozen.plans;
        const plans = task.result?.plans;
        if (Array.isArray(plans)) return plans as H3Plan[];
        return this.plansFor(normalizeInput(task.input as H3RunInput));
    }

    plansFor(input: H3RunInput, project = this.clips.getProject(input.projectId), staleStoryboard?: ReadonlySet<string>, reused?: H3DispatchOutcome[]) {
        if (!project) throw new Error("H3 画布不存在");
        const requirements = this.stores.projects.getH3DraftRequirements?.(input.projectId);
        const nodes = new Map((project.nodes as Array<Record<string, unknown>>).map(node => [String(node.id || ""), node]));
        const plans = this.selectPlans(project, input, staleStoryboard, reused).map(plan => {
            const segments = recordOf(nodes.get(plan.nodeId)?.metadata).segments as H3Segment[];
            const targetId = recordOf(segments[plan.segmentIndex]?.productionClipProjection).targetId;
            const numbering = requirements?.clips.find(clip => clip.nodeId === plan.nodeId && clip.segmentId === plan.segmentId)?.numbering;
            return { ...plan, ...(targetId ? { numbering: numbering || null } : {}) };
        });
        // Canvas storage order can differ from episode order after a scene is rebuilt.
        // Keep unnumbered canvases and single-node continuation chains in local order.
        if (plans.some(plan => plan.nodeId !== plans[0].nodeId) && plans.every(plan => Number.isInteger(plan.numbering?.clipNumber))) {
            plans.sort((a, b) => a.numbering!.clipNumber - b.numbering!.clipNumber);
        }
        // Partial/older numbering cannot put a consumer ahead of its selected
        // source. Reorder only when the proven formal edge actually requires it.
        if (!project.h3BoundaryIndex) return plans;
        const byKey = new Map(plans.map(plan => [storyboardTargetKey(plan.nodeId, plan.segmentId), plan]));
        const emitted = new Set<string>();
        const ordered: typeof plans = [];
        for (const target of plans) {
            const path = new Map<string, typeof target>();
            let plan: typeof target | undefined = target;
            while (plan) {
                const key = storyboardTargetKey(plan.nodeId, plan.segmentId);
                if (emitted.has(key)) break;
                if (path.has(key)) throw new Error(`Clip「${plan.segmentId}」的接续边界存在循环，请核对前置 Clip`);
                path.set(key, plan);
                const edge = h3PreviousClip(project, plan.nodeId, plan.segmentId);
                plan = edge.previous?.id && (edge.previous.tailFrameContinuation || edge.previous.videoContinuation)
                    ? byKey.get(storyboardTargetKey(edge.nodeId, edge.previous.id)) : undefined;
            }
            for (const [key, row] of [...path].reverse()) { emitted.add(key); ordered.push(row); }
        }
        return ordered;
    }

    /** Read-only counterpart of strict skip/reuse. Uses archived digests, not provider calls. */
    selectedOutputStates(project: CanvasProject, nodeId?: string) {
        const { project: derived, stale, missingTiming, scheduleIssues } = this.projectWithDerivedStoryboard(project.id, project);
        if (!derived) return [];
        const staleInputs = new Set(stale);
        const timingMissing = new Set(missingTiming);
        const snapshot = new H3ClipInputs(this.stores, { project: derived, defaults: this.clips.defaults() });
        const input: H3RunInput = { projectId: project.id, requireMatchingOutput: true };
        const states: Array<{ nodeId: string; segmentId: string; state: H3SelectedOutputState; reviewReason?: H3SelectedOutputReviewReason; reviewOutputSha256?: string; reviewTakeIdentity?: string }> = [];
        for (const node of (derived.nodes ?? []) as Array<Record<string, unknown>>) {
            const id = String(node.id || "");
            if (!id || (nodeId && id !== nodeId) || !String(node.type || "").includes("minimax")) continue;
            const metadata = recordOf(node.metadata);
            if (metadata.productionArchiveLabel || !Array.isArray(metadata.segments)) continue;
            const segments = metadata.segments as H3Segment[];
            segments.forEach((segment, segmentIndex) => {
                const segmentId = String(segment.id || "");
                if (!segmentId) return;
                if (!segment.resultStorageKey) {
                    const historical = Array.isArray(segment.results) && segment.results.some(item => {
                        const key = recordOf(item).storageKey;
                        return typeof key === "string" && this.stores.media.meta(key)?.mimeType.startsWith("video/");
                    });
                    if (historical) states.push({ nodeId: id, segmentId, state: "history_only" });
                    return;
                }
                const restoredTake = !!segment.historySelectionId && selectedH3Take(segment)?.source === "restore";
                const media = this.stores.media.meta(segment.resultStorageKey);
                if (!media?.mimeType.startsWith("video/") || !this.clips.hasSelectedArchive(segment)) {
                    states.push({ nodeId: id, segmentId, state: "archive_missing" });
                } else if (segment.inputOutdated === true || staleInputs.has(storyboardTargetKey(id, segmentId))) {
                    states.push({ nodeId: id, segmentId, state: "outdated" });
                } else if (!restoredTake && (segment.firstPassReady === true || ["loading", "queued", "running", "error", "failed", "cancelled", "awaiting_confirmation"].includes(String(segment.status)))) {
                    states.push({ nodeId: id, segmentId, state: "history_only" });
                } else {
                    const target = storyboardTargetKey(id, segmentId);
                    let reviewReason: H3SelectedOutputReviewReason | undefined =
                        timingMissing.has(target) ? "missing_timing"
                        : scheduleIssues.has(target) ? "schedule_issue"
                        : !segment.prompt?.trim() ? "missing_prompt"
                        : !restoredTake && segment.status !== "success" ? "incomplete_status"
                        : !segment.cacheFingerprint ? "missing_fingerprint"
                        : !this.matchesCompletedOutput(snapshot, input, { nodeId: id, segmentId, segmentIndex }, restoredTake ? { ...segment, firstPassReady: false } : segment, true) ? "input_comparison_unavailable"
                        : undefined;
                    // A human verdict is not transferable to replacement bytes or another producing take.
                    // Technical input equality remains independent when there is no human confirmation.
                    const confirmation = selectedOutputConfirmation(segment as Record<string, unknown>);
                    if (confirmation?.storageKey === String(segment.resultStorageKey || "")) {
                        try {
                            const sameOutput = !!confirmation.outputSha256 && confirmation.outputSha256 === selectedVideoArchiveDigest(media)
                                && confirmation.takeIdentity === selectedTakeIdentity(segment);
                            if (!sameOutput) reviewReason = "selected_media_changed";
                            else if (reviewReason) {
                                const current = snapshot.cacheState(input, { nodeId: id, segmentId, segmentIndex } as H3Plan, {}, new Map());
                                if (current.referenceArchivesMatch && current.fingerprint === confirmation.fingerprint) reviewReason = undefined;
                            }
                        } catch { reviewReason = "selected_media_changed"; }
                    }
                    if (reviewReason) {
                        const reviewOutputSha256 = selectedVideoArchiveDigest(media);
                        states.push({ nodeId: id, segmentId, state: "unverified", reviewReason,
                            ...(reviewOutputSha256 ? { reviewOutputSha256, reviewTakeIdentity: selectedTakeIdentity(segment) } : {}) });
                    } else states.push({ nodeId: id, segmentId, state: "current" });
                }
            });
        }
        return states;
    }

    /** 可被用户播放确认的已选视频：绑定现行输入、具体 take 和真实归档字节。 */
    confirmableOutput(project: CanvasProject, nodeId: string, segmentId: string): { storageKey: string; fingerprint: string; outputSha256: string; takeIdentity: string } | null {
        const { project: derived } = this.projectWithDerivedStoryboard(project.id, project);
        if (!derived) return null;
        const node = ((derived.nodes ?? []) as Array<Record<string, unknown>>).find(item => String(recordOf(item).id || "") === nodeId);
        const metadata = recordOf(node?.metadata);
        if (!node || !String(recordOf(node).type || "").includes("minimax") || metadata.productionArchiveLabel || !Array.isArray(metadata.segments)) return null;
        const segments = metadata.segments as H3Segment[];
        const segmentIndex = segments.findIndex(item => String(item.id || "") === segmentId);
        const segment = segments[segmentIndex];
        const storageKey = typeof segment?.resultStorageKey === "string" ? segment.resultStorageKey : "";
        if (!segment || !storageKey) return null;
        try {
            const snapshot = new H3ClipInputs(this.stores, { project: derived, defaults: this.clips.defaults() });
            const current = snapshot.cacheState({ projectId: project.id, requireMatchingOutput: true }, { nodeId, segmentId, segmentIndex } as H3Plan, {}, new Map());
            const media = this.stores.media.meta(storageKey);
            if (!current.referenceArchivesMatch || !media?.mimeType.startsWith("video/")) return null;
            const outputSha256 = selectedVideoArchiveDigest(media);
            return outputSha256 ? { storageKey, fingerprint: current.fingerprint, outputSha256, takeIdentity: selectedTakeIdentity(segment) } : null;
        } catch { return null; }
    }

    /** The same explicit selection drives preview, execution, and the active-task guard. */
    private selectPlans(project: Record<string, unknown>, input: H3RunInput, staleStoryboard?: ReadonlySet<string>, reused?: H3DispatchOutcome[]): H3Plan[] {
        const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, unknown>> : [];
        const wanted = input.nodeIds?.length ? new Set(input.nodeIds) : input.nodeId ? new Set([input.nodeId]) : null;
        const requested = input.segmentIds?.length ? new Set(input.segmentIds) : null;
        const strictSkip = input.skipCompleted && (input.requireMatchingOutput || Object.keys(input.params || {}).length > 0);
        const selectionInput = strictSkip ? { ...input, skipCompleted: false } : input;
        const snapshot = strictSkip ? new H3ClipInputs(this.stores, { project: project as CanvasProject, defaults: this.clips.defaults(input.runPlan?.defaults) }) : null;
        return nodes.filter(node => String(node.type || "").includes("minimax") && (!wanted || wanted.has(String(node.id || "")))).flatMap(node => {
            const segments = recordOf(node.metadata).segments as H3Segment[] | undefined;
            if (!segments?.length) return [];
            const collected = new Map<string, H3Plan>();
            if (!requested) {
                for (const plan of this.planNode(node, selectionInput)) collected.set(plan.segmentId, plan);
            } else {
                const nodeSegmentIds = new Set(segments.map(segment => String(segment.id || "")));
                for (const requestId of requested) {
                    if (!nodeSegmentIds.has(requestId)) continue;
                    for (const plan of this.planNode(node, { ...selectionInput, segmentId: requestId, segmentIds: undefined, endSegmentId: undefined })) {
                        // A motion group may be planned together, but explicit selection never authorizes extra Clip dispatches.
                        if (requested.has(plan.segmentId) && !collected.has(plan.segmentId)) collected.set(plan.segmentId, plan);
                    }
                }
            }
            const ordered = [...collected.values()].sort((a, b) => a.segmentIndex - b.segmentIndex);
            if (!snapshot) return ordered;
            const scheduled = new Set<number>();
            return ordered.filter(plan => {
                const segment = segments[plan.segmentIndex];
                const previous = segments[plan.segmentIndex - 1];
                const dependency = h3PreviousClip(project, plan.nodeId, plan.segmentId, previous);
                const adjacent = dependency.nodeId === plan.nodeId && previous && previous.id === dependency.previous?.id;
                const dependsOnFreshOutput = adjacent && scheduled.has(plan.segmentIndex - 1)
                    && (dependency.previous?.tailFrameContinuation === true || dependency.previous?.videoContinuation === true);
                const crossNode = dependency.formal && !adjacent
                    && (dependency.previous?.tailFrameContinuation === true || dependency.previous?.videoContinuation === true);
                // Across nodes, the actual source take is known only once the selected source
                // has run (or been reused). Let the runner prove reuse against that take.
                const awaitCrossNode = crossNode && (!wanted || wanted.has(dependency.nodeId))
                    && (!requested || requested.has(String(dependency.previous?.id || "")));
                if (!plan.continuation && !dependsOnFreshOutput && !awaitCrossNode && !staleStoryboard?.has(storyboardTargetKey(plan.nodeId, plan.segmentId))
                    && this.matchesCompletedOutput(snapshot, input, plan, segment, true)) {
                    reused?.push({ nodeId: plan.nodeId, segmentId: plan.segmentId, status: "reused" });
                    return false;
                }
                scheduled.add(plan.segmentIndex);
                return true;
            });
        });
    }

    /** Resolve only the task that produced the predecessor currently bound to this canvas Clip. */
    private resolveResumeSeed(input: H3RunInput, plan: H3Plan, project: Record<string, unknown>, defaults: Record<string, unknown>): H3ResumeSeed {
        const continuation = plan.continuation;
        if (!continuation || continuation.index < 2 || plan.segmentIndex < 1) throw new Error("H3 续跑缺少上一段身份");
        const node = (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId);
        const metadata = recordOf(node?.metadata);
        const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
        const previous = segments[plan.segmentIndex - 1];
        const selected = segments[plan.segmentIndex];
        const storageKey = String(previous?.resultStorageKey || "");
        if (!previous?.id) throw new Error(`H3_RESUME_PREVIOUS_CLIP_MISSING: Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 找不到上一段 Clip 身份`);
        if (!selected) throw new Error(`H3_RESUME_TARGET_CLIP_MISSING: Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 不在当前运行快照中`);
        if (!storageKey) throw new Error(`H3_RESUME_PREVIOUS_RESULT_MISSING: 上一段 Clip ${previous.id} 缺少已归档结果 storageKey；需从组首运行`);
        const selectedParams = extractParams(selected, input.params || {}, metadata, defaults);
        // A later Clip can fail after the predecessor archived its exact latent receipt.
        for (const status of ["succeeded", "cancelled", "failed"] as const) {
            for (let offset = 0; ; offset += 500) {
                const parents = this.stores.tasks.list({ kind: "canvas-h3-run", projectId: input.projectId, status, limit: 500, offset });
                for (const parent of parents) {
                    const completed = [...this.stores.tasks.events(parent.id)].reverse().find((event) => event.type === "clip_completed"
                        && event.payload.segmentId === previous.id
                        && String(recordOf(event.payload.output).storageKey || "") === storageKey);
                    if (!completed) continue;
                    const sourceNodeId = String(completed.payload.nodeId || "");
                    const sourcePlan = (parent.input as H3RunInput).runPlan?.plans.find((item) => item.nodeId === sourceNodeId && item.segmentId === previous.id);
                    if (sourcePlan?.continuation?.group !== continuation.group || sourcePlan?.continuation?.index !== continuation.index - 1) continue;
                    const child = this.stores.tasks.get(String(completed.payload.childTaskId || ""));
                    const binding = recordOf(child?.params.canvasBinding);
                    if (child?.status !== "succeeded" || child.parentTaskId !== parent.id || binding.projectId !== input.projectId
                        || binding.nodeId !== sourceNodeId || binding.segmentId !== previous.id) continue;
                    let descriptor: Record<string, unknown>;
                    try { descriptor = JSON.parse(String(child.params.continuationTask || "")) as Record<string, unknown>; } catch { continue; }
                    if (descriptor.workflow !== input.projectId || descriptor.node !== "nf_v15" || descriptor.group !== continuation.group
                        || descriptor.run !== parent.id || descriptor.index !== continuation.index - 1) continue;
                    for (const key of ["aspectRatio", "megapixels", "latentUpscaleAlign", "modelName", "videoVae", "audioVae"] as const) {
                        if (JSON.stringify(child.params[key]) !== JSON.stringify(selectedParams[key])) {
                            throw new Error(`Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 的 ${key} 与上一段潜变量不匹配，请恢复参数或从组首运行`);
                        }
                    }
                    return {
                        nodeId: plan.nodeId, sourceNodeId, group: continuation.group, previousIndex: continuation.index - 1,
                        sourceParentTaskId: parent.id, sourceChildTaskId: child.id, sourceSegmentId: String(previous.id), sourceStorageKey: storageKey,
                        contextParams: Object.fromEntries(H3_OUTGOING_CONTEXT_KEYS.filter((key) => child.params[key] !== undefined).map((key) => [key, child.params[key]])),
                    };
                }
                if (parents.length < 500) break;
            }
        }
        throw new Error(`Clip ${plan.numbering === null ? "?" : plan.numbering?.clipNumber ?? plan.segmentIndex + 1} 找不到与上一段当前成片匹配的潜空间续写任务，请从组首运行`);
    }

    /**
     * skipCompleted=true 且目标段的成片都已存在时，这是一次「全部已完成」的成功空跑：
     * 返回合法的空计划，让 start() 照常建任务并由 execute() 收口为 succeeded。
     * 只有目标确实存在（wanted 节点齐全且有段）、没有显式 segmentId 找不到、且没有
     * blockedPlans 时才成立；其余情况返回 null，交还原路径按原逻辑报错。
     */
    private completedSkipRunPlan(input: H3RunInput, blockedPlans: BlockedClip[]): H3RunPlan | null {
        if (!input.skipCompleted || blockedPlans.length) return null;
        const project = this.clips.getProject(input.projectId);
        const nodes = Array.isArray(project?.nodes) ? project!.nodes as Array<Record<string, unknown>> : [];
        const wanted = input.nodeIds?.length ? new Set(input.nodeIds.map(String)) : input.nodeId ? new Set([String(input.nodeId)]) : null;
        if (wanted?.size) {
            const matched = nodes.filter((node) => String(node.type || "").includes("minimax") && wanted.has(String(node.id || "")));
            if (matched.length !== wanted.size) return null;
            if (matched.some((node) => !(recordOf(node.metadata).segments as unknown[] | undefined)?.length)) return null;
        }
        let targets: H3Plan[];
        try {
            // 去掉 skipCompleted 重算目标：段已被过滤掉不等于「没有目标」。
            // 显式 segmentId 找不到等契约错误会在这里按原逻辑抛出，交回调用方继续抛出。
            targets = this.plansFor({ ...input, skipCompleted: false });
        } catch {
            return null;
        }
        if (!targets.length) return null;
        // Use the same fingerprint gate for the all-skipped success case.
        const derived = this.projectWithDerivedStoryboard(input.projectId);
        if (!derived.project || this.selectPlans(derived.project, input, new Set([...derived.stale, ...derived.missingTiming, ...derived.scheduleIssues.keys()])).length) return null;
        for (const plan of targets) {
            const node = nodes.find((item) => String(item.id || "") === plan.nodeId);
            const segments = Array.isArray(recordOf(node?.metadata).segments) ? recordOf(node!.metadata).segments as H3Segment[] : [];
            const segment = segments.find((item) => String(item.id || "") === plan.segmentId);
            // 过期段（inputOutdated）不算「全完成」：它必须真重拍，不能收口成空跑。
            if (!h3SegmentCompleted(segment)) return null;
        }
        const noOpPlan: H3RunPlan = {
            version: 1,
            plans: [],
            referenceDigests: {},
            project: { nodes: [], referenceCatalog: [] },
            defaults: this.clips.defaults(),
            requirements: this.stores.projects.getH3ProductionRequirements?.(input.projectId) || null,
        };
        return structuredClone(noOpPlan);
    }

    buildRunPlan(input: H3RunInput, blockedPlans: BlockedClip[] = [], inspectedReferenceDigests?: Map<string, string>, allPlans = this.plansFor(input)): H3RunPlan {
        const blockedKeys = new Set(blockedPlans.map((item) => `${item.nodeId}:${item.segmentId}`));
        const plans = allPlans.filter((plan) => !blockedKeys.has(`${plan.nodeId}:${plan.segmentId}`));
        if (!plans.length) {
            const completedNoOp = this.completedSkipRunPlan(input, blockedPlans);
            if (completedNoOp) return completedNoOp;
            throw new Error(blockedPlans.length
                ? `没有可运行的 H3 Clip：${blockedPlans.slice(0, 3).map((item) => `Clip ${item.clipNumber}：${item.reason}`).join("；")}`
                : "没有符合条件的 H3 Clip");
        }
        const derivedProject = this.projectWithDerivedStoryboard(input.projectId);
        const before = derivedProject.project!;
        const mismatch = plans.map(plan => derivedProject.scheduleIssues.get(storyboardTargetKey(plan.nodeId, plan.segmentId))).find(Boolean);
        if (mismatch) throw Object.assign(new Error(mismatch.message), { code: mismatch.code });
        if (plans.some(plan => derivedProject.missingTiming.includes(storyboardTargetKey(plan.nodeId, plan.segmentId)))) throw new Error("当前 Clip 的镜头时长无法解析，请核对镜头分组与帧率");
        const stalePlan = plans.find(plan => derivedProject.stale.includes(storyboardTargetKey(plan.nodeId, plan.segmentId)));
        if (stalePlan) throw new Error(`Clip ${stalePlan.numbering?.clipNumber ?? stalePlan.segmentIndex + 1} 的分镜已按新镜头变化（新增/删除镜头格），Picture 编号会重排；新版制作台不再编译，请重写本段提示词后再生成`);
        const defaults = this.clips.defaults();
        if (plans[0].continuation?.index && plans[0].continuation.index > 1 && new Set(plans.map((plan) => plan.nodeId)).size !== 1) {
            throw new Error("从组中间接入潜变量时只能选择一个 H3 节点");
        }
        const resumeSeed = plans[0].continuation && plans[0].continuation.index > 1
            ? this.resolveResumeSeed(input, plans[0], before, defaults)
            : undefined;
        const sizeOps = (before.nodes as Array<Record<string, unknown>>).flatMap((node) => {
            const groups = new Map<string, H3Plan[]>();
            for (const plan of plans.filter((item) => item.nodeId === node.id && item.continuation)) {
                const group = plan.continuation!.group;
                groups.set(group, [...(groups.get(group) || []), plan]);
            }
            if (!groups.size) return [];
            // A latent chain cannot skip its head or any middle clip, even if that clip's references are invalid.
            const metadata = recordOf(node.metadata);
            const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
            return [...groups.values()].flatMap((nodePlans) => {
                const firstIndex = resumeSeed && nodePlans[0].nodeId === resumeSeed.nodeId && nodePlans[0].continuation?.group === resumeSeed.group ? resumeSeed.previousIndex + 1 : 1;
                if (nodePlans[0].continuation?.index !== firstIndex || nodePlans.some((plan, index) => plan.continuation?.index !== firstIndex + index)) {
                    throw new Error("潜空间续写不能跳过连续组中的 Clip；请修复参考素材后从组首重新运行");
                }
                const head = segments.find((segment) => segment.id === nodePlans[0].segmentId);
                if (!head) throw new Error("潜空间续写组首 Clip 已不存在");
                const headParams = extractParams(head, input.params || {}, metadata, defaults);
                const aspectRatio = String(headParams.aspectRatio || "");
                const megapixels = Number(headParams.megapixels);
                const latentUpscaleAlign = Number(headParams.latentUpscaleAlign || 2);
                if (!aspectRatio || aspectRatio === "原图比例" || !Number.isFinite(megapixels) || megapixels <= 0 || !Number.isFinite(latentUpscaleAlign) || latentUpscaleAlign <= 0) {
                    throw new Error("潜空间续写需要组首 Clip 使用固定画幅和有效分辨率，才能让后续 Clip 继承同一潜变量尺寸");
                }
                if (nodePlans.some((plan) => {
                    const segment = segments.find((item) => item.id === plan.segmentId);
                    return segment && extractParams(segment, input.params || {}, metadata, defaults).latentUpscaleEnabled === true;
                })) throw new Error("潜空间续写当前不能与 H3 潜空间放大二采混用；二采会改变保存的潜变量尺寸");
                const inherited = { aspectRatio, megapixels, latentUpscaleAlign };
                return nodePlans.slice(1).flatMap((plan) => {
                    const segment = segments.find((item) => item.id === plan.segmentId);
                    if (!segment) throw new Error(`潜空间续写 Clip ${plan.segmentId} 已不存在`);
                    const patch = Object.fromEntries(Object.entries(inherited).filter(([key, value]) => segment[key] !== value));
                    return Object.keys(patch).length ? [{ type: "update_h3_segment", nodeId: plan.nodeId, segmentId: plan.segmentId, patch }] : [];
                });
            });
        });
        const canonicalOps = plans.flatMap((plan) => {
            const patch = this.canonicalSegmentPatch(before, plan, input.params || {}, true);
            return Object.keys(patch).length ? [{ type: "update_h3_segment", nodeId: plan.nodeId, segmentId: plan.segmentId, patch }] : [];
        });
        this.applyCanonicalEdits(input.projectId, before, [...canonicalOps, ...sizeOps]);
        const project = this.projectWithDerivedStoryboard(input.projectId).project!;
        const nodes = project.nodes as Array<Record<string, unknown>>;
        const selectedNodeIds = new Set(plans.map((plan) => plan.nodeId));
        const sourceNodeIds = new Set<string>();
        for (const plan of plans) {
            const dependency = h3PreviousClip(project, plan.nodeId, plan.segmentId);
            if (dependency.formal && dependency.previous) sourceNodeIds.add(dependency.nodeId);
        }
        const assetIds = new Set<string>();
        for (const node of nodes.filter((item) => selectedNodeIds.has(String(item.id)))) {
            const segments = recordOf(node.metadata).segments as H3Segment[];
            for (const plan of plans.filter((item) => item.nodeId === node.id)) {
                const segment = segments.find((item) => item.id === plan.segmentId);
                for (const binding of segment?.referenceBindings || []) {
                    if (binding.sourceNodeId) sourceNodeIds.add(String(binding.sourceNodeId));
                    if (binding.assetId) assetIds.add(String(binding.assetId));
                }
                for (const group of Object.values(recordOf(segment?.h3CharacterGroups))) {
                    const characterNodeId = recordOf(group).characterNodeId;
                    if (characterNodeId) sourceNodeIds.add(String(characterNodeId));
                }
            }
        }
        const catalog = Array.isArray(project.referenceCatalog) ? project.referenceCatalog as Array<Record<string, unknown>> : [];
        for (const asset of catalog) if (assetIds.has(String(asset.id)) && asset.sourceNodeId) sourceNodeIds.add(String(asset.sourceNodeId));
        // Live source nodes may replace a catalog key. Freeze even the resolved aliases
        // omitted from referenceMap, so changing their bytes invalidates the submission.
        const referenceDigests = Object.fromEntries(inspectedReferenceDigests ?? []);
        for (const asset of catalog) {
            if (!assetIds.has(String(asset.id))) continue;
            const key = String(asset.storageKey || "");
            if (!key || Object.hasOwn(referenceDigests, key)) continue;
            const digest = archivedMediaDigest(this.stores.media.meta(key));
            if (digest) referenceDigests[key] = digest;
        }
        Object.assign(referenceDigests, recordOf((before as any).canvasReferenceDigests));
        const draftRequirements = this.stores.projects.getH3DraftRequirements?.(input.projectId, project);
        const frozenPlans = plans.map(plan => {
            const meta = recordOf(nodes.find(node => node.id === plan.nodeId)?.metadata);
            const clip = (Array.isArray(meta.segments) ? meta.segments.map(recordOf) : []).find(row => row.id === plan.segmentId);
            const projection = recordOf(clip?.productionClipProjection);
            const entry = draftRequirements?.clips.find(row => row.nodeId === plan.nodeId && row.segmentId === plan.segmentId);
            const shotSnapshot = entry?.shotSnapshot;
            if (!clip || !shotSnapshot || !entry.sourceHash || projection.sourceHash !== entry.sourceHash
                || projection.targetId !== shotSnapshot.targetId || meta.productionOwnerId !== draftRequirements?.ownerId) return plan;
            const cuts = archiveFrozenClipTiming(shotSnapshot.targetId, clip, { fps_num: shotSnapshot.fpsNum, fps_den: shotSnapshot.fpsDen });
            if (!cuts || cuts.shots.length !== shotSnapshot.shots.length || !cuts.shots.every((shot, i) =>
                shot.id === shotSnapshot.shots[i].id && shot.frames === shotSnapshot.shots[i].frames)) return plan;
            return { ...plan, shotSnapshot };
        });
        return structuredClone({
            version: 1, plans: frozenPlans,
            referenceDigests,
            project: {
                nodes: nodes.filter((node) => selectedNodeIds.has(String(node.id)) || sourceNodeIds.has(String(node.id))),
                referenceCatalog: catalog.filter((asset) => assetIds.has(String(asset.id))),
                ...(project.h3BoundaryIndex ? { h3BoundaryIndex: project.h3BoundaryIndex as H3BoundaryIndex } : {}),
            },
            defaults,
            requirements: this.stores.projects.getH3ProductionRequirements?.(input.projectId) || null,
            ...(resumeSeed ? { resumeSeed } : {}),
        });
    }

    /** A batch edits only its own private snapshot; regular starts still use the versioned ops transaction. */
    private applyCanonicalEdits(projectId: string, before: CanvasProject, ops: CanvasOperation[]) {
        if (!ops.length) return;
        if (!this.snapshot) {
            this.stores.projects.applyOperations(projectId, Number(before.revision || 0), ops, {
                runtimeWrite: true, source: { clientId: "task:h3", kind: "task", label: "H3 参数规范化" },
            });
            return;
        }
        const nodes = this.snapshot.project.nodes as Record<string, unknown>[];
        for (const op of ops) {
            if (op.type !== "update_h3_segment") continue;
            const node = nodes.find(node => node.id === op.nodeId);
            const segments = recordOf(node?.metadata).segments as H3Segment[] | undefined;
            const segment = segments?.find(segment => segment.id === op.segmentId);
            if (segment) Object.assign(segment, op.patch);
        }
    }

    /**
     * 分镜格是制作稿 `shot.keyframes` 的派生视图：生成准备（预检 / 计划 / 快照）按 owner 现算。
     * 只吸收「同槽位换图」——槽位或绑定身份变了会重排 `<Picture N>`，必须重新编译后才行；
     * 这类 Clip 进 `stale`，由调用方给诊断而不是拿旧提示词配新参考出片。
     */
    projectWithDerivedStoryboard(projectId: string, project = this.clips.getProject(projectId)): { project: CanvasProject | undefined; stale: string[]; missingTiming: string[]; scheduleIssues: Map<string, { code: string; message: string }>; dialogueWarnings: Map<string, DialogueAwareWarning[]> } {
        const scheduleIssues = new Map<string, { code: string; message: string }>();
        const dialogueWarnings = new Map<string, DialogueAwareWarning[]>();
        if (!project) return { project: undefined, stale: [], missingTiming: [], scheduleIssues, dialogueWarnings };
        const resolve = this.stores.projects.getStoryboardTrackResolver?.(projectId);
        const stale: string[] = [], missingTiming: string[] = [];
        const nodes = (project.nodes as Record<string, any>[]).map(node => {
            const segments = recordOf(node.metadata).segments;
            if (!Array.isArray(segments) || !segments.length) return node;
            const tracks = resolve?.(segments) ?? {};
            const key = (id: unknown) => storyboardTargetKey(node.id, id);
            for (const segment of segments) {
                if (recordOf(segment.productionClipProjection).targetId && !Object.hasOwn(tracks, segment.id)) missingTiming.push(key(segment.id));
                const issue = tracks[segment.id]?.promptScheduleIssue;
                if (issue) scheduleIssues.set(key(segment.id), issue);
                if (tracks[segment.id]?.dialogueWarnings?.length) dialogueWarnings.set(key(segment.id), tracks[segment.id].dialogueWarnings!);
            }
            const split = splitStoryboardTracks(segments, tracks);
            stale.push(...split.stale.map(key));
            if (!Object.keys(split.applicable).length) return node;
            const copy = structuredClone(node);
            applyStoryboardTracks({ nodes: [copy] }, split.applicable);
            return copy;
        });
        const derived = { ...project, nodes };
        const requirements = this.stores.projects.getH3DraftRequirements?.(projectId, derived);
        const edges = requirements?.boundaries;
        // A production batch freezes formal boundary intent at acceptance. Never
        // re-index a pruned snapshot against later editorial boundaries.
        return { project: this.snapshot && project.h3BoundaryIndex ? derived : requirements && edges?.length ? { ...derived, h3BoundaryIndex: indexH3Boundaries(derived, edges, { id: requirements.ownerId, kind: requirements.ownerId === projectId ? "canvas" : "episode" }) } : derived, stale, missingTiming, scheduleIssues, dialogueWarnings };
    }

    planNode(node: Record<string, unknown>, input: H3RunInput): H3Plan[] {
        const metadata = recordOf(node.metadata);
        const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
        if (!segments.length) return [];
        const firstPending=segments.findIndex(s=>s.archived!==true&&!s.result);
        const firstActive=segments.findIndex(s=>s.archived!==true);
        if(!input.segmentId&&input.segmentIndex===undefined&&firstActive<0)return [];
        const selected = input.segmentId
            ? segments.findIndex((segment) => String(segment.id || "") === input.segmentId)
            : input.segmentIndex ?? (firstPending>=0?firstPending:firstActive);
        if (selected < 0) throw new Error("找不到所选 Clip，请刷新画布后重试");
        if(segments[selected]?.archived===true&&(input.segmentId||input.segmentIndex!==undefined))throw Error("段已归档，只读；请先取消归档："+segments[selected].id);
        let end = input.endSegmentId ? segments.findIndex(segment => segment.id === input.endSegmentId) : segments.length - 1;
        if (end < selected) throw new Error("连续组结束 Clip 不存在或早于起点");
        const defaults = this.clips.defaults(input.runPlan?.defaults);
        // Group boundaries must match the effective settings shown by the UI,
        // including inherited defaults. Never conceal conflicting saved switches.
        const motionContext = (index: number) => {
            const segment = segments[index];
            const edge = h3MotionContextEdge(segment, segments[index + 1], input.params || {}, metadata, defaults);
            if (edge.conflict) throw new Error(`Clip ${String(segment.id)} 尾帧参考与潜空间续写的保存值同时开启，请先选择一种衔接方式并保存`);
            return edge.enabled;
        };
        const resumesGroup = selected > 0 && motionContext(selected - 1);
        // Running the group head authorizes the whole connected group, bounded by
        // the first disabled outgoing edge. Explicit run-from-current keeps its range.
        const group = !input.runFromCurrent && !resumesGroup ? h3MotionGroup(segments.length, selected, motionContext) : null;
        const runGroup = Boolean(group && group.head === selected);
        if (runGroup) end = Math.min(end, group!.tail);
        const runSequence = input.runFromCurrent === true || runGroup;
        const indices = runSequence ? segments.map((_, index) => index).filter((index) => index >= selected && index <= end) : [selected];
        if(indices.some(i=>segments[i]?.archived===true&&(motionContext(i)||i>0&&motionContext(i-1))))throw Error("连续组包含归档段，请先取消归档或调整生成范围");
        if (runSequence && input.skipCompleted && indices.some((index) => index < end && motionContext(index))) {
            throw new Error("V15 潜空间续写不能跳过已完成 Clip，请从连续组首段重新运行。");
        }
        let groupHead = -1;
        let continuationIndex = 0;
        if (resumesGroup) {
            groupHead = selected;
            while (groupHead > 0 && motionContext(groupHead - 1)) groupHead--;
            continuationIndex = selected - groupHead;
        }
        return indices.filter((index) => segments[index]&&segments[index].archived!==true).filter((index) => !input.skipCompleted || !this.matchesCompletedOutput(
            this.clips, input, { nodeId: String(node.id || ""), segmentId: String(segments[index].id || ""), segmentIndex: index }, segments[index], false,
        )).map((segmentIndex) => {
            const segment = segments[segmentIndex];
            if (!segment.id) throw new Error(`H3 Clip ${segmentIndex + 1} 缺少身份标识`);
            const incoming = (segmentIndex === selected && resumesGroup) || (runSequence && segmentIndex > selected && motionContext(segmentIndex - 1));
            const outgoing = runSequence && segmentIndex < end && motionContext(segmentIndex);
            if (!incoming && !outgoing) {
                groupHead = -1;
                continuationIndex = 0;
                return { nodeId: String(node.id || ""), segmentId: String(segment.id), segmentIndex };
            }
            if (!incoming) {
                groupHead = segmentIndex;
                continuationIndex = 0;
            }
            if (groupHead < 0) throw new Error("潜空间续写缺少连续组首段，请从组首重新运行");
            const head = segments[groupHead];
            const group = `${String(head.continuationGroupId || "h3-chain")}:${String(head.id)}`;
            return { nodeId: String(node.id || ""), segmentId: String(segment.id), segmentIndex, continuation: { group, index: ++continuationIndex } };
        });
    }

    private matchesCompletedOutput(clips: H3ClipInputs, input: H3RunInput, plan: H3Plan, segment: H3Segment | undefined, requireProof: boolean): boolean {
        if (!h3SegmentCompleted(segment) || !segment) return false;
        const stored = typeof segment.cacheFingerprint === "string" ? segment.cacheFingerprint.trim() : "";
        if (!plan.segmentId || !stored) return !requireProof;
        try {
            const cache = clips.cacheState(input, plan, input.params || {}, new Map());
            return cache.referenceArchivesMatch && clips.selectedOutputMatches(segment, cache.matchingOutputFingerprint, requireProof);
        } catch {
            return !requireProof;
        }
    }

    canonicalSegmentPatch(project: Record<string, unknown>, plan: H3Plan, override: Record<string, unknown>, newRun = false) {
        const node = project && (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId);
        const metadata = node ? recordOf(node.metadata) : {};
        const segments = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
        const segment = segments.find((item) => String(item.id || "") === plan.segmentId);
        if (!segment) return {};
        const defaults = this.clips.defaults();
        const normalized = normalizeH3Params(extractParams(segment, override, metadata, defaults), true);
        if (newRun && normalized.noiseSeedMode === "random") {
            normalized.seed = randomH3Seed();
            normalized.noiseSeed = normalized.seed;
        }
        const patch: Record<string, unknown> = {};
        for (const key of ["mode", "taskMode", "noiseSeedMode", "seed", "noiseSeed", "loraSlots"] as const) {
            if (JSON.stringify(segment[key]) !== JSON.stringify(normalized[key])) patch[key] = normalized[key];
        }
        return patch;
    }
}

import { exactH3TailFrameKey, H3_TAIL_CAPTURE_METHOD, selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { h3PreviousClip, h3SourceMediaProblem, h3TailSourceTask } from "./h3-boundary-source.js";
import { assertReferenceCompilation } from "@basketikun/canvas-agent/reference-contract";
import { isH3StyleTemplateId } from "@basketikun/canvas-agent/plugins/minimax-h3/style-templates";
import type { RuntimeTask } from "../db.js";
import type { BackendEventBus } from "../events.js";
import { createLogger } from "../logger.js";
import type { Stores } from "../stores/types.js";
import { h3ConfirmationKind, h3ConfirmationPhaseParams, stableH3Fingerprint } from "./h3-cache.js";
import { H3ChildMedia } from "./h3-child-media.js";
import { assertPromptBodyInvariant, compileH3Submission, h3ScenePrompt, withTailFramePrompt } from "./h3-clip-compilation.js";
import { storyboardCompositeDirective } from "./storyboard-composite.js";
import type { H3ClipInputs } from "./h3-clip-inputs.js";
import {
    confirmationOf, extractParams, normalizeTaskMode, recordOf,
    type H3Plan, type H3Ref, type H3RunInput, type H3Segment,
} from "./h3-run-input.js";
import { continuationFields, h3VideoSettings, projectH3Pictures, projectH3AuxiliaryReferences, selectH3References, h3AudioModel, h3AudioSelectionHash, videoModelReferences } from "./h3-video-request.js";
import { assertVideoPromptWithinLimit } from "./model-video-capability.js";
import type { CanvasVideoDispatcher } from "./video-dispatcher.js";
import { BLACK_TAIL_REASON, inspectTailFrame } from "../engine-contract/tail-frame.js";
import { workflowPinFor } from "./workflow-revision-pin.js";

const logger = createLogger("h3-runner");

type RunHooks = {
    assertActive: (parentId: string) => void;
    patchSegment: (projectId: string, nodeId: string, segmentId: string, patch: Record<string, unknown>, expectedResultStorageKey?: string) => void;
    waitForTailFrameSource: (parentId: string, projectId: string, nodeId: string, snapshot: H3Segment) => Promise<H3Segment>;
    captureTailFrame: (videoPath: string, name: string) => Promise<ReturnType<Stores["media"]["store"]>>;
};

/** Pure projection shared by read-only Studio copy and dispatch. No media preparation or writes. */
export function projectH3Submission(
    { project, segment, defaults, sceneDigest, legacyCompositeSlots, legacySceneIdentity, legacyMirroredSlots, legacyAuxiliaryReferences }: Pick<ReturnType<H3ClipInputs["read"]>, "project" | "segment" | "defaults" | "sceneDigest"> & { legacyCompositeSlots?: boolean; legacySceneIdentity?: boolean; legacyMirroredSlots?: boolean; legacyAuxiliaryReferences?: boolean },
    params: Record<string, unknown>, aiConfigForAudioLimit: unknown, previous?: H3Segment,
) {
    if (project.h3BoundaryIndex && recordOf(segment.productionClipProjection).targetId &&
        segment.referenceBindings?.some(ref => ref.enabled !== false && String(ref.id).startsWith("anchor-") &&
            ref.role === "continuity_anchor" && ref.usage === "continuity_reference" && ref.sourceSegmentId)) {
        throw new Error("发现旧版固化尾帧参考，请重新同步参考图和提示词后再生成，避免重复或引用旧成片");
    }
    const taskMode = normalizeTaskMode(params.taskMode || params.mode || segment.taskMode || segment.mode);
    // 影策 profile.MaxAudios 真值链：按本段实际选用的视频模型读 maxAudios，
    // 节点 selectedVideoModel 已由 extractParams 解析（含制作设置/默认值回落）；
    // 非 reference_to_video 模式上限 0。整个执行链不再写死 3/0。
    const selectedVideoModelForLimit = h3AudioModel(params, aiConfigForAudioLimit);
    const { compilation, composite, editableReferences } = compileH3Submission(project, segment, taskMode, sceneDigest, legacyCompositeSlots, legacySceneIdentity, legacyMirroredSlots);
    assertReferenceCompilation(compilation);
    const submittedCompilationReferences = compilation.references;
    const scenePrompt = h3ScenePrompt(project, segment, compilation);
    // 模型 promptMaxChars 真值：登记了上限才按码点硬拦（超限抛 PROMPT_TOO_LONG），
    // 缺省/非法上限保持原行为。对齐影策 RuneCount 口径，不静默截断（截断会毁台词/时间码）。
    assertVideoPromptWithinLimit(aiConfigForAudioLimit, selectedVideoModelForLimit, scenePrompt);
    const styleTemplates = defaults.styleTemplates;
    // 风格正文已在撰写期写入可见正文；运行时只校验显式选择的模板 ID，不再反推或注入文字。
    const styleTemplateId = params.styleTemplateId;
    if (styleTemplateId && !isH3StyleTemplateId(styleTemplateId, styleTemplates)) throw new Error(`无效的 H3 视觉风格模板：${styleTemplateId}`);
    const refs = submittedCompilationReferences.map((reference) => ({ ...reference, type: reference.mediaType, name: reference.label } as H3Ref));
    const modelSelection = selectH3References(segment, refs, taskMode, selectedVideoModelForLimit, aiConfigForAudioLimit);
    const useTailFrame = previous?.tailFrameContinuation === true;
    const preserveImages = useTailFrame || previous?.videoContinuation === true
        || (Boolean(previous?.result) && h3SeamNeedsPrevious(params));
    const pictures = projectH3Pictures(modelSelection.imageRefs, scenePrompt, taskMode, Number(params.referenceLimit || 0), preserveImages);
    if (useTailFrame && pictures.images.length >= 9) {
        throw new Error("追加尾帧参考后图片超过 MiniMax H3 的 9 张上限，请减少下一段的其他图片参考");
    }
    const auxiliary = projectH3AuxiliaryReferences(refs, modelSelection, pictures.prompt);
    if (legacyAuxiliaryReferences && auxiliary.prompt !== pictures.prompt) {
        throw Object.assign(new Error("旧排队任务的音视频编号与实际提交槽位不一致，请重新预检后生成此 Clip"),
            { code: "H3_AUXILIARY_REFERENCE_CONFLICT" });
    }
    const selected = { ...modelSelection, imageRefs: pictures.images, audioRefs: auxiliary.audioRefs, videoRefs: auxiliary.videoRefs };
    const imageSlots = new Map(selected.imageRefs.map((ref, index) => [ref.id, index + 1]));
    const subjectMap = compilation.subjectMap.flatMap(row => {
        const actualPictures = row.pictures.flatMap(slot => {
            const source = submittedCompilationReferences.find(ref => ref.mediaType === "image" && ref.ordinal === slot);
            const effective = source ? imageSlots.get(source.id) : undefined;
            return effective === undefined ? [] : [effective];
        });
        return actualPictures.length ? [{ ...row, pictures: actualPictures }] : [];
    });
    // 保存正文即最终正文：尾帧首状态、视觉风格与场景色卡已在撰写期写入，
    // 运行时只做引用编号映射与显式合图槽位说明，其余文字改写一律拒绝。
    assertPromptBodyInvariant(String(segment.prompt || ""), auxiliary.prompt,
        composite ? storyboardCompositeDirective(composite) : undefined);
    // 尾帧参考在运行时才追成最后一个图片槽位；保存正文里没有写它的承接文字时，按实际槽位补尾帧三件套。
    // 撰写期已经写好（无 <Picture N> 的承接段，或已补过的三件套）则原样保留，不重复。
    const promptFor = (tailImageOrdinal?: number) => {
        if (tailImageOrdinal === undefined || previous?.tailFrameContinuation !== true) return auxiliary.prompt;
        return withTailFramePrompt(auxiliary.prompt, tailImageOrdinal);
    };
    // Pin the result of applying the model cap, not the mutable channel configuration.
    // An irrelevant cap change can still run; a different media list or driver cannot.
    const audioSelectionHash = h3AudioSelectionHash(selectedVideoModelForLimit, selected.audioRefs, params);
    return { taskMode, compilation, composite, editableReferences, selected, subjectMap, promptFor, useTailFrame, audioSelectionHash };
}

function h3SeamNeedsPrevious(params: Record<string, unknown>) {
    return params.faceRefineEnabled === true && (Number(params.seamFaceFadeFrames || 0) > 0 || Number(params.seamColourMatch || 0) > 0 || Number(params.seamAudioCrossfadeMs || 0) > 0);
}

/** Only reached once the parent has claimed the Clip and persisted its deterministic child intent. */
export class H3ChildSubmission {
    constructor(
        private readonly stores: Stores,
        private readonly events: BackendEventBus,
        private readonly videoDispatcher: CanvasVideoDispatcher | undefined,
        private readonly hooks: RunHooks,
    ) {}

    async start(
        parent: RuntimeTask, plan: H3Plan, override: Record<string, unknown>, childId: string,
        completedByKey: Map<string, Record<string, unknown>>, clip: ReturnType<H3ClipInputs["read"]>,
        canvasBatch?: import("./engine-batch-journal.js").EngineBatchBinding,
        localQueue?: import("./h3-local-queue.js").H3LocalQueue,
        assertSelectedSource?: () => void,
    ) {
        const media = new H3ChildMedia(this.stores);
        try {
            const input = parent.input as H3RunInput;
            const { project, metadata, segment, defaults } = clip;
            let params = extractParams(segment, override, metadata, defaults);
            const confirmingSecondPass = override.confirmSecondPass === true;
            if (confirmingSecondPass) {
                const pending = confirmationOf(parent).pending.find((item) => item.nodeId === plan.nodeId && item.segmentId === plan.segmentId);
                if (!h3ConfirmationKind(segment, params) || !pending?.firstPassResult) throw new Error("当前 Clip 没有匹配生成模式的待确认一采缓存");
                await media.resolveRef({ url: pending.firstPassResult, storageKey: pending.firstPassStorageKey, name: `first-pass-${plan.segmentId}.mp4`, type: "video" });
            }
            params = h3ConfirmationPhaseParams(segment, params, confirmingSecondPass);
            const dependency = h3PreviousClip(project, plan.nodeId, plan.segmentId, clip.segments[plan.segmentIndex - 1]);
            const { taskMode, compilation, composite, editableReferences, selected, subjectMap, promptFor, audioSelectionHash } =
                projectH3Submission(clip, params, this.stores.settings.get("ai.config"), dependency.previous);
            if (plan.audioSelectionHash !== undefined && plan.audioSelectionHash !== audioSelectionHash) {
                throw new Error("参考音频验证失败：所选模型实际可提交的音频或驱动与排队时不一致，请重新预检后生成此 Clip");
            }
            const submittedCompilationReferences = compilation.references;
            const { imageRefs, videoRefs, audioRefs, changedVoiceNotes } = selected;
            let { audioLimitNote } = selected;
            if (audioLimitNote) logger.warn(`[h3-runner] ${audioLimitNote}`);
            if (changedVoiceNotes) {
                this.hooks.patchSegment(input.projectId, plan.nodeId, plan.segmentId, { voiceReferenceNotes: changedVoiceNotes });
            }
            if (params.audioDrive === true) {
                const driverIndex = audioRefs.findIndex((ref) => String(ref.id || ref.bindingId || "") === String(params.audioDriveFile || ""));
                if (driverIndex < 0) {
                    // 被上限截断的驱动参考同样按 Note 跳过；本来就没选中的才视为错误。
                    if (audioLimitNote) {
                        params.audioDrive = false;
                        audioLimitNote += "；音频驱动参考一并跳过";
                    } else throw new Error("音频驱动文件必须从当前 Clip 的参考音频中选择");
                } else params.audioDriveFile = await media.resolveRef(audioRefs[driverIndex]);
            }
            const frozenReferences = [...submittedCompilationReferences, ...editableReferences, ...imageRefs, ...videoRefs, ...audioRefs];
            // The source of a derived sheet must be verified before assembly as
            // well as after it. Ordinary archives are checked at the final wire boundary.
            if (composite) await media.verifyFrozenReferences(input, frozenReferences);
            const prepared = await media.prepare(project, segment, taskMode, composite, imageRefs, audioRefs, videoRefs, input.runPlan?.referenceDigests);
            const continuation = await this.continueClip(parent, plan, media, clip, params, completedByKey);
            const { previousPath, previous, useTailFrame, usePreviousAsReference, previousChildId } = continuation;
            const references = prepared.actualReferences;
            const routed = useTailFrame && previous
                ? await this.routeTail(parent, plan, media, previous, dependency.nodeId, previousPath, taskMode, prepared.images, references)
                : undefined;
            if (useTailFrame && !routed) throw new Error("已开启尾帧接续，但未取得有效的尾帧参考");
            const runtimeTaskMode = routed?.taskMode ?? taskMode;
            const actualReferences = routed?.actualReferences ?? references;
            const prompt = promptFor(routed?.tailImageOrdinal);
            const selectedVideoModel = String(params.selectedVideoModel || "").trim();
            if (!selectedVideoModel) throw new Error("已启用自选视频模型，请先在参数设置标题旁选择一个模型");
            if (!this.videoDispatcher) throw new Error("自选视频模型执行器未初始化");
            const wireParams = params;
            const { seconds, params: selectedVideoParams, runTarget } = h3VideoSettings(segment, metadata, wireParams, runtimeTaskMode, plan.numbering?.duration);
            await media.verifyFrozenReferences(input, frozenReferences);
            // Reference preparation and tail extraction can yield while the user cancels.
            this.hooks.assertActive(parent.id);
            const submission = {
                ...(plan.numbering ? { numbering: plan.numbering } : {}),
                ...(plan.shotSnapshot ? { shotSnapshot: plan.shotSnapshot, shotSnapshotSourceHash: recordOf(segment.productionClipProjection).sourceHash } : {}),
                authoredPrompt: String(segment.prompt || ""),
                editableReferences,
                semanticPrompt: compilation.semanticPrompt,
                compiledPrompt: prompt,
                subjectMap,
                bindingMap: [...imageRefs, ...videoRefs, ...audioRefs].map((reference) => ({ id: reference.id, assetId: reference.assetId, label: reference.label, role: reference.role, mediaType: reference.mediaType, ordinal: reference.ordinal, token: reference.token, usage: reference.usage, ...("runtime" in reference && reference.runtime ? { runtime: true } : {}) })),
                actualReferences,
                ...(composite ? { storyboardComposite: { rows: composite.rows, columns: composite.columns, sourceBindingIds: composite.sourceBindingIds, panels: composite.panels } } : {}),
                sourceHash: String(segment.directorSourceHash || ""), authoredPromptHash: stableH3Fingerprint(segment.prompt || ""), compiledPromptHash: stableH3Fingerprint(prompt),
                warnings: [
                    ...compilation.issues.filter((issue) => issue.severity === "warning"),
                    ...(audioLimitNote ? [{ severity: "warning" as const, code: "audio_reference_limit", message: audioLimitNote }] : []),
                ],
                continuation: { tailFrame: useTailFrame, previousVideo: previous?.videoContinuation === true, motionContext: Boolean(plan.continuation), requestedMode: taskMode, runtimeMode: runtimeTaskMode },
            };
            const pin = workflowPinFor(input.expectedWorkflowRevisions, plan.segmentId) ?? localQueue?.pin;
            const continuationSource = previous?.videoContinuation === true && previous.result
                ? { storageKey: previous.resultStorageKey, url: previous.result,
                    taskId: String(previousChildId || selectedH3Take(previous)?.taskId || "") } : undefined;
            const continuationIntent = h3ContinuationIntent(segment, continuationSource);
            const request = { model: selectedVideoModel, prompt, seconds, ...(input.executionOnly ? { executionOnly: true } : {}), ...(continuationIntent ? { continuation: continuationIntent } : {}), ...(recordOf(segment.productionClipProjection).targetId ? { sourceClipTiming: true } : {}),
                workflowReferenceCount: actualReferences.length, params: selectedVideoParams, ...(pin ? { workflowRevisionPin: pin } : {}) };
            const generationSettings = this.videoDispatcher.generationSettings(request);
            assertSelectedSource?.();
            const log = this.stores.logs.create({
                projectId: input.projectId, nodeId: plan.nodeId, segmentId: plan.segmentId,
                status: "queued", platform: "selected-video-model", source: "pipeline", workflow: selectedVideoModel,
                model: selectedVideoModel, taskMode: runtimeTaskMode, prompt, references: actualReferences,
                inputCounts: { image: (routed?.images ?? prepared.images).length, video: prepared.videoCount, audio: prepared.audioCount },
                startedAt: new Date().toISOString(), durationMs: 0, outputs: [], params: { submission, generationSettings },
            });
            this.events.publish({ type: "generation-log.created", entityId: log.id, payload: log });
            const started = this.videoDispatcher.start({
                ...request,
                ...(canvasBatch?{canvasBatch}:{}),
                ...(localQueue?{fixedLocalPromptQueue:localQueue.id}:{}),
                ...videoModelReferences(actualReferences),
                runTarget,
                params: {
                    ...selectedVideoParams, parentTaskId: parent.id,
                    ...(plan.canvasInputHash ? { canvasInputHash: plan.canvasInputHash } : {}),
                    ...(plan.ordinaryH3ControlHash ? { ordinaryH3ControlHash: plan.ordinaryH3ControlHash } : {}),
                    canvasBinding: { projectId: input.projectId, nodeId: plan.nodeId, segmentId: plan.segmentId, generationLogId: log.id },
                },
                clientTaskId: childId,
            }, created => this.bindChild(parent.id, plan, created.id, log.id));
            const child = this.stores.tasks.get(started.taskId);
            if (!child) throw new Error("自选视频模型执行器创建任务后未返回任务记录");
            media.releaseAfter(child.id);
            this.stores.tasks.addEvent(parent.id, "child_started", { nodeId: plan.nodeId, segmentId: plan.segmentId, segmentIndex: plan.segmentIndex, childTaskId: child.id, generationLogId: log.id });
            return child;
        } finally {
            const cleanup = media.dispose();
            if (cleanup) await cleanup;
        }
    }

    private async continueClip(
        parent: RuntimeTask, plan: H3Plan, media: H3ChildMedia, clip: ReturnType<H3ClipInputs["read"]>,
        params: Record<string, unknown>, completedByKey: Map<string, Record<string, unknown>>,
    ) {
        const { segments, segment, project } = clip;
        const input = parent.input as H3RunInput;
        const { previous: previousSnapshot, nodeId: sourceNodeId } = h3PreviousClip(project, plan.nodeId, plan.segmentId, segments[plan.segmentIndex - 1]);
        const sourceId = String(previousSnapshot?.id || "");
        const completed = completedByKey.get(`${sourceNodeId}:${sourceId}`);
        const previousOutput = completed?.specification ? {} : recordOf(completed?.output);
        const selectedSource = input.runPlan?.plans.find(item => item.nodeId === sourceNodeId && item.segmentId === sourceId);
        if (selectedSource && previousSnapshot && (previousSnapshot.tailFrameContinuation || previousSnapshot.videoContinuation) && !previousOutput.url) {
            throw new Error("本次批次的上一段还没有成功成片，不能取旧视频继续生成。请先完成上一段。");
        }
        const pinnedTask = previousSnapshot && h3TailSourceTask(previousSnapshot);
        const previous = previousOutput.url && previousSnapshot
            ? { ...previousSnapshot, result: String(previousOutput.url), resultStorageKey: String(previousOutput.storageKey || "") }
            : pinnedTask && previousSnapshot?.id
                ? await this.hooks.waitForTailFrameSource(parent.id, input.projectId, sourceNodeId, previousSnapshot)
                : previousSnapshot;
        if (!previousOutput.url && !pinnedTask && previous && (previous.tailFrameContinuation || previous.videoContinuation)) {
            const problem = h3SourceMediaProblem(previous, key => !!this.stores.media.meta(key));
            if (problem) throw new Error(`无法接续 Clip「${sourceId}」：${problem}`);
        }
        // Previous output is read only for tail extraction or post-processing; AV latent carries Motion Context.
        const chained = parent.input.runFromCurrent === true && plan.segmentIndex > 0;
        const { usePreviousAsReference, useTailFrame, useVideoContinuation, needsPreviousVideo } = resolveClipContinuation(segment, previous, chained, params);
        const seamNeedsPrevious = h3SeamNeedsPrevious(params);
        if (useTailFrame && !previous?.result) throw new Error(`Clip ${plan.segmentIndex} 已开启尾帧参考，但上一段没有可用成品视频`);
        if (useVideoContinuation && !previous?.result) throw new Error(`上一段（Clip ${plan.segmentIndex - 1}）已开启视频续写、对本段生效，但上一段没有可用成品视频，请先生成上一段`);
        if (previous && (needsPreviousVideo || seamNeedsPrevious)) {
            await media.verifyFrozenReferences(input, [{ storageKey: previous.resultStorageKey, url: previous.result }, ...(exactH3TailFrameKey(previous) ? [{ storageKey: exactH3TailFrameKey(previous) }] : [])]);
        }
        const previousPath = (needsPreviousVideo || seamNeedsPrevious) && previous?.result
            ? await media.resolveRef({ url: previous.result, storageKey: previous.resultStorageKey, name: `clip-${plan.segmentIndex}.mp4`, type: "video" })
            : "";
        const previousChildId = completed?.childTaskId;
        params.selectedVideoModelFieldValues = continuationFields(plan, params, segment.videoContinuation === true, previous, previousSnapshot, previousChildId);
        return { previousPath, previous, useTailFrame, usePreviousAsReference, previousChildId };
    }

    private async routeTail(
        parent: RuntimeTask, plan: H3Plan, media: H3ChildMedia, previous: H3Segment, sourceNodeId: string, previousPath: string,
        taskMode: string, images: string[], actualReferences: Record<string, unknown>[],
    ) {
        // 尾帧锚点写在「上一段」（previous），不是当前段：影策 TailFrameResourceID 口径——
        // 视频就绪时尾帧已抽出并持久化，下一段直接消费；没有才现场从成片截帧（兼容存量画布）。
        // CAS 保护：锚点必须绑定上一段「当前」视频（sourceStorageKey），视频换过则旧尾帧作废重抽，
        // 对齐影策 WHERE video_resource_id=? AND tail_frame_resource_id='' 的迟到旧尾帧防护。
        const persistedTailKey = exactH3TailFrameKey(previous);
        if (persistedTailKey || previousPath) {
            let tailStorageKey = persistedTailKey;
            let tailUrl = persistedTailKey ? `/media/${encodeURIComponent(persistedTailKey)}` : "";
            let tailResolved = "";
            let visualEvidence: "black" | "visible";
            if (persistedTailKey) {
                tailResolved = await media.resolveRef({ url: tailUrl, storageKey: persistedTailKey, name: `clip-${plan.segmentIndex - 1}-tail.png`, type: "image" });
                visualEvidence = await inspectTailFrame(tailResolved);
                this.hooks.assertActive(parent.id);
                if (!previous.tailFrameAnchor?.visualEvidence && previous.id && previous.resultStorageKey) {
                    this.hooks.patchSegment(String(parent.input.projectId), sourceNodeId, previous.id, {
                        tailFrameAnchor: { ...previous.tailFrameAnchor, visualEvidence },
                    }, previous.resultStorageKey);
                }
            } else {
                // 存量兼容：上一段还没抽出尾帧，现场截帧并写回持久槽。
                const tail = await this.hooks.captureTailFrame(previousPath, `h3-tail-${parent.id}-${plan.segmentIndex}.png`);
                this.hooks.assertActive(parent.id);
                visualEvidence = await inspectTailFrame(tail.filePath);
                this.hooks.assertActive(parent.id);
                if (previous.id && previous.resultStorageKey) this.hooks.patchSegment(String(parent.input.projectId), sourceNodeId, previous.id, {
                    tailFrameAnchor: { captureMethod: H3_TAIL_CAPTURE_METHOD, storageKey: tail.storageKey, sourceStorageKey: previous.resultStorageKey, capturedAt: Date.now(), visualEvidence },
                }, previous.resultStorageKey);
                tailStorageKey = tail.storageKey;
                tailUrl = this.stores.media.url(tail);
                tailResolved = tail.filePath;
            }
            // Extraction success is not an approval of the source video. Reject
            // objectively black or undecodable motion anchors, never replace the
            // formal identity images or silently switch the selected source.
            if (visualEvidence === "black") throw new Error(BLACK_TAIL_REASON);
            if (tailResolved) {
                return routeTailFrameInput(taskMode, images, actualReferences, {
                    id: `runtime-tail-${plan.segmentId}`, name: "开场站位姿势参考（上一段尾帧）", type: "image", role: "motion_reference", usage: "continuity_reference",
                    runtime: true, sourceNodeId, sourceSegmentId: previous?.id, sourceResultStorageKey: previous?.resultStorageKey, resolved: tailResolved, url: tailUrl, storageKey: tailStorageKey, sha256: tailStorageKey ? this.stores.media.meta(tailStorageKey)?.sha256 : undefined,
                });
            }
        }
    }

    private bindChild(parentId: string, plan: { nodeId: string; segmentId: string }, childId: string, generationLogId: string) {
        const parent = this.stores.tasks.get(parentId)!;
        const projectId = String(parent.input.projectId);
        const project = this.stores.projects.get(projectId)!;
        const node = (project.nodes as Array<Record<string, unknown>>).find((item) => String(item.id || "") === plan.nodeId)!;
        if (!node) throw new Error(`找不到 H3 节点: ${plan.nodeId}`);
        this.stores.projects.applyOperations(projectId, Number(project.revision || 0), [
            { type: "update_node", id: plan.nodeId, metadata: { runtimeTaskId: parentId, status: "loading" } },
            { type: "update_h3_segment", nodeId: plan.nodeId, segmentId: plan.segmentId, patch: { parentTaskId: parentId, runtimeTaskId: childId, status: "loading", progress: 0 }, patchDelete: ["errorDetails"] },
        ], { runtimeWrite: true, source: { clientId: `task:${childId}`, kind: "task", label: "H3 任务" } });
        const log = this.stores.logs.update(generationLogId, { status: "running", runtimeTaskId: childId });
        this.events.publish({ type: "generation-log.updated", entityId: log.id, payload: log });
    }
}

/** Append a soft continuity reference without replacing saved keyframes or renumbering images. */
export function routeTailFrameInput(
    taskMode: string,
    images: readonly string[],
    actualReferences: readonly Record<string, unknown>[],
    tailReference: Record<string, unknown>,
) {
    const tailPath = String(tailReference.resolved || "");
    if (!tailPath) throw new Error("尾帧参考缺少截取后的图片路径");
    const routedImages = [...images, tailPath];
    if (routedImages.length > 9) throw new Error("追加尾帧参考后图片超过 MiniMax H3 的 9 张上限，请减少下一段的其他图片参考");
    const routedTail: Record<string, unknown> = {
        ...tailReference,
        role: "motion_reference", usage: "continuity_reference",
    };
    return {
        images: routedImages,
        actualReferences: [...actualReferences.slice(0, images.length), routedTail, ...actualReferences.slice(images.length)],
        // A reference image is not a forced first/last keyframe. Persisted mode
        // remains unchanged; the effective runtime mode is logged by the caller.
        taskMode: "ref2va",
        tailImageOrdinal: routedImages.length,
    };
}

/** Incoming video continuation only. The outgoing switch on the current
 *  segment exports latent for the next segment (latent_save) and must not
 *  demand a predecessor video: a sourceless continuation used to fail Tela
 *  runs with "no tail-frame or ordinary-reference fallback is allowed". */
export function h3ContinuationIntent(segment: H3Segment, continuationSource: { storageKey?: string; url: string; taskId?: string } | undefined) {
    return continuationSource
        ? { saveLatent: segment.videoContinuation === true, source: continuationSource }
        : segment.videoContinuation === true ? {saveLatent:true} : undefined;
}

/** Tail-frame extraction is independent of latent continuation; legacy video flags are inert. */
export function resolveClipContinuation(
    segment: Record<string, unknown>,
    previous: Record<string, unknown> | undefined,
    chained: boolean,
    override: Record<string, unknown>,
) {
    const usePreviousAsReference = false; // Legacy flags are preserved in history but never consumed.
    // 尾帧是上一段到下一段的首状态锚点，单独运行当前 Clip 时仍可生效。
    const useTailFrame = previous?.tailFrameContinuation === true;
    // 视频续写走工作流原生续段分支：上一段成片作为“上一段视频”输入，像素帧 + 音频都做引导。
    // 与尾帧参考同为边界语义：开关挂在源段上，由下一段运行时消费（2026-11-08 修复，
    // 此前误读当前段自己的开关，导致第一段挂开关后运行报“上一段没有可用成品视频”）。
    const useVideoContinuation = previous?.videoContinuation === true;
    return {
        usePreviousAsReference,
        useTailFrame,
        useVideoContinuation,
        needsPreviousVideo: (usePreviousAsReference || useTailFrame || useVideoContinuation) && Boolean(previous?.result),
    };
}

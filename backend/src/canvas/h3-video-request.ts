import { FORMAL_CLIP_MAX_SECONDS } from "../drama/clip-timing.js";
import { selectedH3Take } from "@basketikun/canvas-agent/runtime-fields";
import { mapH3PromptOutsideDialogue } from "@basketikun/canvas-agent/reference-contract";
import { hasH3WorkflowOutputOverride } from "./h3-run-input.js";
import { H3_WORKFLOW_RESOLUTION_TIER, H3_WORKFLOW_RESOLUTION_RATIO, dramaVideoPixels, dramaVideoResolutionToH3, isDramaVideoResolutionTier, parseVideoPixelSize, savedH3ResolutionTier } from "@basketikun/canvas-agent/drama/video-resolution";
import { voiceSkipNotesFromRefs, mergeVoiceReferenceNotes, normalizeVoiceOverrides, applyVoiceOverridesToRefs } from "../drama/auto-voice.js";
import { capAudioReferences, effectiveAudioLimit, resolveModelMaxAudios } from "./model-audio-capability.js";
import { estimateH3Dimensions } from "./h3-params.js";
import { H3_DEFAULT_SELECTED_VIDEO_MODEL, recordOf, type H3Ref, type H3Plan, type H3Segment } from "./h3-run-input.js";
import { stableH3Fingerprint } from "./h3-cache.js";
import type { CanvasVideoGenerationInput } from "./video-dispatcher.js";

/** Choose references before any media is read. Only the caller persists voice diagnostics. */
export function selectH3References(segment: H3Segment, refs: H3Ref[], taskMode: string, model: string, aiConfig: unknown) {
    const audioLimit = effectiveAudioLimit(name => resolveModelMaxAudios(aiConfig, name), model, taskMode);
    const isT2v = taskMode === "t2v";
    const isI2v = taskMode === "i2v";
    const isFl2v = taskMode === "fl2v";
    const imageRefs = isT2v ? [] : refs.filter((ref) => ref.type === "image");
    // 「按对白自动音色」真消费点：auto 只发送编译期从台词派生的 autoVoiceGroupIds，
    // custom 只发送用户逐组打开的 voiceEnabled 组。无法归组的历史/独立音频引用原样保留。
    const voiceMode = String(segment.audioReferenceMode || "auto");
    const autoVoiceGroupIds = new Set((Array.isArray(segment.autoVoiceGroupIds) ? segment.autoVoiceGroupIds : []).map(String));
    const characterGroups = recordOf(segment.h3CharacterGroups);
    const customVoiceGroupIds = new Set(Object.values(characterGroups)
        .map(recordOf)
        .filter(group => group.voiceEnabled === true)
        .map(group => String(group.id || "")));
    const allowedVoiceGroupIds = voiceMode === "custom" ? customVoiceGroupIds : autoVoiceGroupIds;
    // 段级音色覆写（用户真值）：指定音色的角色即使自动派生未命中（未重编译的历史 Clip /
    // 本体无声线但手指派了样本）也纳入候选，仍受下方 profile.MaxAudios 上限截断。
    const voiceOverrides = normalizeVoiceOverrides(segment.voiceOverrides);
    for (const groupId of Object.keys(voiceOverrides)) allowedVoiceGroupIds.add(groupId);
    let audioRefs = isT2v || isI2v || isFl2v ? [] : refs.filter((ref) => {
        if (ref.type !== "audio") return false;
        const groupId = String(ref.groupId || "");
        return !groupId || allowedVoiceGroupIds.has(groupId);
    });
    // 真消费点：有覆写用指定 voiceStorageKey，无覆写沿用编译期本体音色（自动）。
    audioRefs = applyVoiceOverridesToRefs(audioRefs, voiceOverrides);
    // 影策 dramaSegmentAudioReferences 的做法：超出 profile.MaxAudios 的参考音频
    // 写 Note 后跳过，不发送也不抛错。按当前模型上限截断，保留开口顺序在前的引用。
    let audioLimitNote = "";
    const capped = capAudioReferences(audioRefs, audioLimit);
    if (capped.skipped.length) {
        const skipped = capped.skipped.map(ref => String(ref.label || ref.name || ref.id || "参考音频"));
        audioRefs = capped.kept;
        audioLimitNote = `所选视频模型「${model}」每段最多 ${audioLimit} 段参考音频，已跳过 ${skipped.length} 条超出上限的音色（${skipped.join("、")}），未随请求发送`;
    }
    // 影策式段级持久 Note：本次运行实际跳过的音色写进 metadata.segments[].voiceReferenceNotes，
    // 随段详情可查；生成日志 warnings（上方 audioLimitNote）照旧保留，两者互补而非替代。
    // runtimeWrite 与结果回写同一通道；合并保留编译期写入的无样本/模式不支持原因，
    // 只以本次实际超限覆盖旧的 audio_reference_limit，避免"旧数据/派生变化"留下过期 Note。
    const runtimeVoiceNotes = voiceSkipNotesFromRefs({ skipped: capped.skipped, characterGroups, maxAudios: audioLimit });
    const previousVoiceNotes = segment.voiceReferenceNotes;
    const persistedVoiceNotes = mergeVoiceReferenceNotes(previousVoiceNotes, runtimeVoiceNotes);
    const videoRefs = isT2v || isI2v || isFl2v ? [] : refs.filter((ref) => ref.type === "video");
    return {
        imageRefs, videoRefs, audioRefs, audioLimitNote,
        changedVoiceNotes: JSON.stringify(persistedVoiceNotes) !== JSON.stringify(previousVoiceNotes ?? []) ? persistedVoiceNotes : undefined,
    };
}

/** Keep the accepted voice selection and cache comparison on the same facts. */
export function h3AudioModel(params: Record<string, unknown>, aiConfig: unknown) {
    return String(params.selectedVideoModel || "").trim()
        || String(recordOf(aiConfig).videoModel || "").trim()
        || H3_DEFAULT_SELECTED_VIDEO_MODEL;
}

export function h3AudioSelectionHash(model: string, audioRefs: H3Ref[], params: Record<string, unknown>) {
    return stableH3Fingerprint({
        model,
        references: audioRefs.map(ref => [ref.id || ref.bindingId, ref.storageKey || ref.url]),
        driver: params.audioDrive === true ? String(params.audioDriveFile || "") : null,
    });
}

function limitH3Images<T extends H3Ref>(actualReferences: T[], referenceLimit: number) {
    // 在同一份提交投影里按人物优先缩减普通参考；保留图之间的相对顺序。
    if (referenceLimit > 0) {
        const roleRank = (ref: Record<string, unknown>) => {
            const role = String(ref.role || "");
            if (/identity|character|人物|角色/.test(role)) return 0;
            if (/prop|道具/.test(role)) return 1;
            if (/scene|environment|场景|环境/.test(role)) return 2;
            return 3;
        };
        const imageRefsAll = actualReferences.filter(ref => String(ref.type || "image") === "image");
        if (imageRefsAll.length > referenceLimit) {
            const kept = new Set([...imageRefsAll].sort((a, b) => roleRank(a) - roleRank(b)).slice(0, referenceLimit));
            actualReferences = actualReferences.filter(ref => kept.has(ref) || String(ref.type || "image") !== "image");
        }
    }
    return actualReferences;
}

/**
 * Apply the optional Ref2VA cap to the same numbered image list the compiler used.
 * A named, removed image cannot be recovered by changing its ordinal: stop before
 * preparing any media. Images never inherit a different binding's Picture tag.
 */
export function projectH3Pictures(imageRefs: H3Ref[], prompt: string, taskMode: string, referenceLimit: number, preserveImages: boolean): { images: H3Ref[]; prompt: string } {
    if (taskMode !== "ref2va" || preserveImages || !Number.isFinite(referenceLimit) || referenceLimit < 1) {
        return { images: imageRefs, prompt };
    }
    const limited = limitH3Images(imageRefs, Math.floor(referenceLimit));
    if (limited.length === imageRefs.length) return { images: imageRefs, prompt };
    // limitH3Images filters these very rows, preserving input identity even when two
    // semantic slots intentionally map to the same archive key.
    const ordinals = new Map(limited.map((ref, index) => [ref, index + 1]));
    const removed = new Set<number>();
    const mapped = mapH3PromptOutsideDialogue(prompt, part => part.replace(/<Picture\s+(\d+)>/giu, (tag, number: string) => {
        const ordinal = Number(number);
        const newOrdinal = ordinals.get(imageRefs[ordinal - 1]);
        if (newOrdinal === undefined) { removed.add(ordinal); return tag; }
        return newOrdinal === ordinal ? tag : `<Picture ${newOrdinal}>`;
    }));
    if (removed.size) {
        const labels = [...removed].map(n => `<Picture ${n}>（${imageRefs[n - 1]?.label || imageRefs[n - 1]?.name || "无有效图"}）`);
        throw Object.assign(new Error(`参考图上限会移除正文所用的 ${labels.join("、")}；请提高本次上限，或先修改提示词并重新体检。`), { code: "H3_PICTURE_LIMIT_CONFLICT" });
    }
    return { images: limited.map((ref, index) => ({ ...ref, ordinal: index + 1, token: `<Picture ${index + 1}>`,
        label: ref.label?.replace(/<Picture\s+\d+>/giu, `<Picture ${index + 1}>`),
        name: ref.name?.replace(/<Picture\s+\d+>/giu, `<Picture ${index + 1}>`) })), prompt: mapped };
}

/** Rebase typed references after model/voice policy filtering, using stable
 * binding IDs rather than media keys (one sample may serve distinct slots).
 * An omitted, uncited sample can still be skipped; an explicit citation cannot
 * be silently redirected to a different speaker or an absent video. */
export function projectH3AuxiliaryReferences(original: H3Ref[], selected: ReturnType<typeof selectH3References>, prompt: string) {
    const remap = (kind: "Audio" | "Video", retained: H3Ref[], current: string) => {
        const type = kind.toLowerCase();
        const before = original.filter(ref => ref.type === type);
        const idOf = (ref: H3Ref) => String(ref.id || ref.bindingId || "");
        const positions = new Map<string, number>();
        for (const [index, ref] of retained.entries()) {
            const id = idOf(ref);
            positions.set(id, positions.has(id) ? 0 : index + 1);
        }
        const removed = new Set<number>();
        const text = mapH3PromptOutsideDialogue(current, part => part.replace(
            new RegExp(`<${kind}\\s+(\\d+)>`, "giu"), (tag, value: string) => {
                const ordinal = Number(value), source = before[ordinal - 1];
                const next = source && positions.get(idOf(source));
                if (!next) { removed.add(ordinal); return tag; }
                return next === ordinal ? tag : `<${kind} ${next}>`;
            }));
        if (removed.size) {
            const labels = [...removed].map(n => `<${kind} ${n}>（${before[n - 1]?.label || "无有效引用"}）`);
            throw Object.assign(new Error(`当前模型或参考策略不会提交正文引用的 ${labels.join("、")}；请调整模型、引用或提示词后重新体检。`),
                { code: `H3_${kind.toUpperCase()}_REFERENCE_CONFLICT` });
        }
        return { prompt: text, refs: retained.map<H3Ref>((ref, index) => {
            const token = `<${kind} ${index + 1}>`;
            const tag = new RegExp(`<${kind}\\s+\\d+>`, "giu");
            return { ...ref, ordinal: index + 1, token, label: ref.label?.replace(tag, token), name: ref.name?.replace(tag, token) };
        }) };
    };
    const audio = remap("Audio", selected.audioRefs, prompt);
    const video = remap("Video", selected.videoRefs, audio.prompt);
    return { prompt: video.prompt, audioRefs: audio.refs, videoRefs: video.refs };
}

export function continuationFields(
    plan: H3Plan, params: Record<string, unknown>, latentSave: boolean,
    previous: H3Segment | undefined, previousSnapshot: H3Segment | undefined, previousChildId: unknown,
) {
    const useVideoContinuation = previous?.videoContinuation === true;
    // 视频续写：把上一段成片当作工作流的“上一段视频”输入，并让工作流按续段分支执行。
    // 逻辑完全走工作流原生路径（像素尾帧 → AddGuide → 裁头），这里只补输入与段号。
    // 潜空间续写同边界语义：本段开关 → 本次运行导出 latent（latent_save）；上一段开关 →
    // 本次运行携带上一段运行 ID（latent_prev_task），执行器探测到 H3 AV 结构时优先无损续写，
    // 探测不到或种子缺失才回落到这里的 mp4 输入。批内来源取 completedByKey 的 childTaskId
    // （runPlan 冻结快照看不到本批回写），跨批/缓存复用只取当前选中的成片回执 taskId。
    const latentPrevTask = String(previousChildId || selectedH3Take(previous)?.taskId || "");
    if ((useVideoContinuation && previous?.result) || latentSave) {
        const clipNumber = plan.numbering?.clipNumber ?? plan.segmentIndex + 1;
        const configured = recordOf(params.selectedVideoModelFieldValues);
        const keys = Object.keys(configured).length ? Object.keys(configured) : [String(params.selectedVideoModel || "")];
        const nextValues: Record<string, unknown> = {};
        for (const key of keys) {
            if (!key) continue;
            nextValues[key] = {
                ...recordOf(configured[key]),
                ...(latentSave ? { latent_save: true } : {}),
                ...(useVideoContinuation && previous?.result ? {
                    prev_video: String(previous.result),
                    resume_prev: true,
                    start_segment: clipNumber,
                    end_segment: clipNumber,
                    ...(latentPrevTask ? { latent_prev_task: latentPrevTask } : {}),
                } : {}),
            };
        }
        if (Object.keys(nextValues).length) return nextValues;
    }
    return params.selectedVideoModelFieldValues;
}

/** The log and the provider receive the same resolved duration, dimensions and workflow values. */
export function h3VideoSettings(
    segment: H3Segment, metadata: Record<string, unknown>, params: Record<string, unknown>, runtimeTaskMode: string,
    numberedDuration?: number,
) {
    const sourceBacked = Boolean(recordOf(segment.productionClipProjection).targetId);
    const frozenSeconds = Number(segment.duration);
    if (sourceBacked && (!(Number.isFinite(frozenSeconds) && frozenSeconds > 0)
        || (numberedDuration !== undefined && (!Number.isFinite(numberedDuration) || Math.abs(frozenSeconds - numberedDuration) > 1e-6)))) {
        throw new Error("CLIP_TIMING_MISMATCH: 本次运行快照的 Clip 时长与正式镜头时长不一致，请重新预检后提交");
    }
    if (sourceBacked && frozenSeconds > FORMAL_CLIP_MAX_SECONDS) throw new Error(`CLIP_DURATION_UNSUPPORTED: 正式 Clip 时长 ${frozenSeconds} 秒超过 ${FORMAL_CLIP_MAX_SECONDS} 秒上限`);
    // Only standalone H3 can fall back to saved manual parameters or storyboard timing.
    const storyboardSeconds = Array.isArray(segment.storyboardShots)
        ? (segment.storyboardShots as Array<Record<string, unknown>>)
            .reduce((sum: number, shot) => sum + Number(shot?.duration || 0), 0) : 0;
    const selectedVideoDuration = sourceBacked ? frozenSeconds
        : Number(params.duration) || frozenSeconds || (storyboardSeconds > 0 ? Number(storyboardSeconds.toFixed(3)) : 5);
    const requestedEngine = String(params.minimaxEngine || params.engine || metadata.minimaxEngine || "auto");
    // 本次运行的分辨率档位（标准 resolution）优先于 Clip 保存值：
    // 只往顶层发 size 会被引擎 fields 里的显式 width/height 覆盖（custom 通道最后写），
    // 所以在这里按共享换算得到 H3 对齐尺寸，直接决定真正写入工作流字段的 width/height。
    const ignoreDramaSize = params.dramaResolutionFallback === true && hasH3WorkflowOutputOverride(params);
    const requestedResolution = ignoreDramaSize ? "" : String(params.resolution ?? "").trim();
    const savedTier = savedH3ResolutionTier(params.selectedVideoModelFieldValues, String(params.selectedVideoModel || ""));
    const tierIntent = typeof savedTier === "string"
        ? (isDramaVideoResolutionTier(requestedResolution) ? requestedResolution : savedTier)
        : savedTier === null && !requestedResolution ? null : undefined;
    const resolutionTier = requestedResolution ? dramaVideoResolutionToH3(requestedResolution, params.aspectRatio) : null;
    const resolutionDims = resolutionTier ? dramaVideoPixels(resolutionTier.aspectRatio, resolutionTier.megapixels) : null;
    const pixelSize = ignoreDramaSize ? null : parseVideoPixelSize(params.size);
    // A named user tier is authoritative. A numeric resolution next to an
    // already resolved size (Studio pipeline) is a label, not a second tier.
    const requestedSize = (/p$/i.test(requestedResolution) ? resolutionDims : pixelSize) || resolutionDims || pixelSize;
    const sizeDims = tierIntent !== undefined ? null : requestedSize || estimateH3Dimensions(params);
    const selectedVideoParams: { [H3_WORKFLOW_RESOLUTION_TIER]?: import("@basketikun/canvas-agent/drama/video-resolution").DramaVideoResolutionTier | null;
        [H3_WORKFLOW_RESOLUTION_RATIO]?: unknown; width?: number; height?: number; size?: string; resolution?: string;
        mode: string; taskMode: string; duration: number; selectedVideoModelFieldValues: unknown } = {
        mode: runtimeTaskMode, taskMode: runtimeTaskMode, duration: selectedVideoDuration,
        selectedVideoModelFieldValues: params.selectedVideoModelFieldValues,
        // 自选视频模型工作流只认 width/height（不认 aspectRatio/megapixels），缺了就
        // 回落引擎默认 9:16，段上写 16:9 也不生效。
        ...(sizeDims ? { width: sizeDims.width, height: sizeDims.height } : {}),
        // size/resolution 非 H3_PARAM_KEYS，随请求下发到自选模型工作流
        // （video-dispatcher 的 workflowValues → engine.createVideo）供日志与标准字段映射使用。
        ...(tierIntent !== undefined ? { [H3_WORKFLOW_RESOLUTION_TIER]: tierIntent,
            [H3_WORKFLOW_RESOLUTION_RATIO]: params.aspectRatio,
            ...(typeof tierIntent === "string" ? { resolution: tierIntent } : {}) }
            : requestedSize ? { size: `${requestedSize.width}x${requestedSize.height}` }
            : !ignoreDramaSize && params.size !== undefined ? { size: String(params.size) } : {}),
        ...(tierIntent === undefined && !ignoreDramaSize && params.resolution !== undefined ? { resolution: requestedResolution } : {}),
    };
    const runTarget: CanvasVideoGenerationInput["runTarget"] = requestedEngine === "auto" ? "hybrid" : requestedEngine === "runninghub" ? "cloud" : "local";
    return { seconds: String(selectedVideoDuration), params: selectedVideoParams, runTarget };
}

export function videoModelReferences(actualReferences: Record<string, unknown>[]) {
    return {
        references: actualReferences.filter((reference) => String(reference.mediaType || reference.type || "image").startsWith("image")).map(videoModelReference),
        videoReferences: actualReferences.filter((reference) => String(reference.mediaType || reference.type || "").startsWith("video")).map(videoModelReference),
        audioReferences: actualReferences.filter((reference) => String(reference.mediaType || reference.type || "").startsWith("audio")).map(videoModelReference),
    };
}

function videoModelReference(reference: Record<string, unknown>) {
    const stringValue = (key: string) => typeof reference[key] === "string" && reference[key] ? String(reference[key]) : undefined;
    const usage = reference.usage === "first_frame" ? "first_frame" as const : reference.usage === "last_frame" ? "last_frame" as const : undefined;
    return {
        ...(usage ? { usage } : {}),
        ...(stringValue("id") ? { id: stringValue("id") } : {}),
        name: String(reference.name || reference.label || reference.id || "H3 reference"),
        ...(stringValue("url") ? { url: stringValue("url") } : {}),
        ...(stringValue("storageKey") ? { storageKey: stringValue("storageKey") } : {}),
        ...(stringValue("mimeType") ? { mimeType: stringValue("mimeType") } : {}),
        ...(stringValue("sha256") ? { sha256: stringValue("sha256") } : {}),
    };
}

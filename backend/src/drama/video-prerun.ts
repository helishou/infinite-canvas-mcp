import { FORMAL_CLIP_MAX_SECONDS } from "./clip-timing.js";
/**
 * 视频批量生成前的只读体检（纯算法层，忠实移植影策 cloudAgentHandleCanvasPreflight 的静态检查）。
 *
 * 影策在批量提交前做一次「只读体检」：不创建任务、不预留积分，结果只是建议。
 * 本模块对应它的静态检查部分：
 *   1. 参考连线可用性（media_files 是否入库、文件是否存在/非空）；
 *   2. 提示词 <Picture N> 标签与参考图绑定的一致性（影策 @图片N 的本地形式）；
 *   3. 提示词空 / 超过 16000 字符；
 *   4. video 无参考图=警告、image 无参考=警告；
 *   5. 时长/参数是否合理；
 *   6. 带模型时的无扣费准入：本地没有计价实现，显式标注跳过，绝不伪造报价或创建任务。
 *
 * 纯函数：不 import DB / fs / service，媒体就绪状态由调用方（路由层）注入，便于单测穷举分支。
 */
import { noDialogue } from "@basketikun/canvas-agent/reference-contract";
import type { DialogueAwareWarning } from "@basketikun/canvas-agent/generation-contract";

export const PRERUN_PROMPT_MAX_CHARS = 16000;
/** H3 单段时长上限（秒）；超出只警告，不阻止生成。 */
export const PRERUN_MAX_DURATION_SECONDS = 60;

export type PrerunMediaState = {
    /** media_files 里是否登记了该 storageKey。 */
    found: boolean;
    /** 物理文件存在且大小 > 0。 */
    fileExists: boolean;
    bytes?: number;
    mimeType?: string;
    /** 不可读时的补充原因（如文件路径）。 */
    detail?: string;
};

export type PrerunReference = {
    id?: string;
    label: string;
    storageKey: string;
    /** image / video / audio；缺省按 image（H3 的 <Picture N> 槽位）。 */
    mediaType?: string;
    enabled?: boolean;
    role?: string;
    usage?: "first_frame" | "last_frame";
    /** 调用方注入的媒体就绪状态；缺省视为未提供（error）。 */
    media?: PrerunMediaState;
};

export type PrerunVideoGeometry = {
    requested: { width: number | null; height: number | null; mode: string; seconds: number; tier?: string; firstPassEstimate?: { width: number; height: number } };
    previous: { width: number; height: number; durationMs: number | null } | null;
};

export type PrerunEngineCheck = {
    blockerCode?: string;
    model: string;
    status: "verified_model" | "missing" | "unverified" | "incompatible";
    resolvedModel?: string;
    /** Transient descriptor lookup failure; no provider submission was attempted. */
    retryable?: boolean;
    workflowRevision?: string;
    /** A model descriptor does not attest the installed node set of the eventual execution worker. */
    runner: "not_verified";
};

export type PrerunSegment = {
    engineCheck?: PrerunEngineCheck;
    /** Position in the episode, independent of the requested subset. */
    episodeIndex?: number;
    dependencyIssue?: string;
    compilationIssues?: string[];
    inputWarnings?: string[];
    dialogueWarnings?: DialogueAwareWarning[];
    videoGeometry?: PrerunVideoGeometry;
    resolutionIntent?: { tier: import("@basketikun/canvas-agent/drama/video-resolution").DramaVideoResolutionTier; aspectRatio: unknown };
    /** Concrete size supplied by an explicit episode/batch request, not a default estimate. */
    resolutionRequest?: { width: number; height: number };
    /** Exact h3VideoSettings projection used by dispatch, never serialized in the report. */
    submissionParams?: Record<string, unknown>;
    sourceClipTiming?: boolean;
    /** null means the configured model declares no limit (no invented cap). */
    promptMaxChars?: number | null;
    videoContinuation?: boolean;
    /** A planned runtime tail frame already owns its final slot, before upload exists. */
    runtimeImageCount?: number;
    taskMode?: string;
    nodeId: string;
    segmentId: string;
    /** 画布 Clip 段 id（与 segmentId 不同源时可分别定位制作台段卡与画布节点）。 */
    clipId?: string;
    /** 制作稿段目标 id（director segment / clipGroup id）；制作台定位用它对齐段卡。 */
    targetId?: string;
    title?: string;
    prompt: string;
    /** 秒。0/undefined/非有限值视为未设置（warning）。 */
    duration?: number;
    model?: string;
    /** 段保存的画幅（如 16:9 / 9:16）。 */
    aspectRatio?: string;
    references: PrerunReference[];
};

export type PrerunItem = {
    engineCheck?: PrerunEngineCheck;
    index: number;
    nodeId: string;
    segmentId: string;
    /** 画布 Clip 段 id；前端定位段卡时优先用 targetId 对齐制作稿段，缺失时回退 segmentId。 */
    clipId?: string;
    /** 制作稿段目标 id（director segment / clipGroup）；制作台段卡定位键。 */
    targetId?: string;
    episodeId?: string;
    /** 本段启用的参考图绑定数（ Picture 标签缺失类失败项的定位信息）。 */
    referenceCount?: number;
    videoGeometry?: PrerunVideoGeometry;
    title: string;
    status: "ok" | "warning" | "error";
    issues?: string[];
    /** Exact original lines and internal locator IDs accompany shortened display issues. */
    dialogueWarnings?: DialogueAwareWarning[];
    /** 影策 spec：模型 + 时长等可读规格。 */
    spec?: string;
    /** 影策 quote：本地无计价，标注跳过，不伪造数字。 */
    quote?: string;
    note?: string;
};

export type PrerunReport = {
    /** Exact batch execution identity, issued only for a successful Studio preflight. */
    planHash?: string;
    executionOnly?: boolean;
    ok: boolean;
    failed: number;
    warnings: number;
    total: number;
    items: PrerunItem[];
    episodeId?: string;
    notes: string[];
    summary: string;
    next: string;
};

export type PrerunInput = {
    episodeId?: string;
    segments: PrerunSegment[];
    mode?: "video" | "image";
    /** 段级模型未单独给出时的兜底模型（带模型触发跳过试算标注）。 */
    model?: string;
    /** 本地无计价/准入试算，显式标注；不影响体检结论。 */
    pricingSkipped?: boolean;
    /** 仅测试/兼容用：覆盖提示词字符上限，默认 16000。 */
    maxPromptChars?: number;
    /**
     * 本集资产页是否已有可用参考图（director.assets 存在 storageKey 且媒体就绪）。
     * 用于识别「参考图已就绪却没绑进段」的断链：此时 video 段 0 绑定不能再只警告放行，
     * 必须判 error，否则 T2VA + 空绑定会一路走到生成，参考图永远不进视频。
     * 真·纯 T2V 剧目（资产页本就没有图）不受影响，仍按警告处理。
     */
    hasAvailableAssets?: boolean;
    /**
     * 剧目级交付画幅（settings.videoAspectRatio，如 16:9 / 9:16）。
     * 影策把它当单一来源，段画幅只能是它的派生值；这里用于检出两者漂移。
     */
    aspectRatio?: string;
};

const truncateRunes = (text: string, limit: number) => {
    const chars = Array.from(String(text ?? ""));
    return chars.length <= limit ? chars.join("") : `${chars.slice(0, limit).join("")}…`;
};

const isImage = (reference: PrerunReference) => !reference.mediaType || String(reference.mediaType).toLowerCase() === "image";

/** 与 web 端 pictureReferenceUsage 同一口径：<Picture\s*(\d+)\s*>，忽略大小写。 */
export function pictureOrdinals(prompt: string): number[] {
    const used = new Set<number>();
    for (const match of noDialogue(String(prompt ?? "")).matchAll(/<Picture\s*(\d+)\s*>/gi)) used.add(Number(match[1]));
    return [...used].sort((a, b) => a - b);
}

/**
 * 影策式逐段体检。返回新对象，不修改输入；error 优先于 warning（与 fail/warn 的 level 语义一致）。
 */
export function planVideoPrerun(input: PrerunInput): PrerunReport {
    const limit = Number.isFinite(input.maxPromptChars) ? Number(input.maxPromptChars) : PRERUN_PROMPT_MAX_CHARS;
    const mode = input.mode || "video";
    const items: PrerunItem[] = [];
    let failed = 0;
    let warned = 0;

    for (const [index, segment] of input.segments.entries()) {
        let level: "ok" | "warning" | "error" = "ok";
        const issues: string[] = [];
        const dialogueMessages = new Set(segment.dialogueWarnings?.map(row => row.message));
        const seen = new Set<string>();
        const recordIssue = (message: string) => {
            if (seen.has(message) || dialogueMessages.has(message)) return;
            seen.add(message);
            issues.push(truncateRunes(message, 160));
        };
        const fail = (message: string) => { recordIssue(message); level = "error"; };
        const warn = (message: string) => {
            recordIssue(message);
            if (level === "ok") level = "warning";
        };

        if (segment.dependencyIssue) fail(segment.dependencyIssue);
        segment.compilationIssues?.forEach(fail);
        segment.inputWarnings?.forEach(warn);
        // Preserve the old warning level, even if another hard issue makes
        // this entire segment red. Structured warnings render separately.
        if (segment.dialogueWarnings?.length && level === "ok") level = "warning";

        const references = (Array.isArray(segment.references) ? segment.references : []).filter(ref => ref && ref.enabled !== false);
        const runtimeImageCount = segment.runtimeImageCount || 0;
        const imageReferenceCount = references.filter(isImage).length + runtimeImageCount;

        // 1. 参考连线可用性：与影策 cloudAgentMediaReference 同款，失败即 error。
        //    只为「可用」的引用计数，与影策 counts[field]++ 只在成功分支执行一致。
        const fieldCounts = { images: runtimeImageCount, videos: 0, audios: 0 };
        for (const reference of references) {
            const label = truncateRunes(String(reference.label || reference.storageKey || "未命名参考"), 30);
            const media = reference.media;
            let reason = "";
            if (!media) reason = "未提供媒体就绪状态";
            else if (!String(reference.storageKey || "").trim()) reason = "没有 storageKey";
            else if (!media.found) reason = `媒体文件未入库（${reference.storageKey}）`;
            else if (!media.fileExists) reason = `文件不存在${media.detail ? `：${media.detail}` : ""}`;
            else if (!(Number(media.bytes) > 0)) reason = "文件为空";
            if (reason) fail(`参考《${label}》还不能用：${reason}`);
            else if (isImage(reference)) fieldCounts.images++;
            else if (String(reference.mediaType).toLowerCase() === "video") fieldCounts.videos++;
            else fieldCounts.audios++;
        }

        // 2. 画幅一致性（对齐影策：交付画幅是剧目级单一来源，段不得各存一份漂移）。
        //    剧目已设画幅而段值不同 = error，必须在跑视频前修正。
        //    剧目未设画幅的情况不逐段刷警告（老剧目全没设，会把有效信息淹掉），只在报告 notes 提示一次。
        const segmentAspect = String(segment.aspectRatio ?? "").trim();
        const dramaAspect = String(input.aspectRatio ?? "").trim();
        if (dramaAspect) {
            if (segmentAspect && segmentAspect !== dramaAspect) {
                fail(`段画幅 ${segmentAspect} 与剧目交付画幅 ${dramaAspect} 不一致，出片比例会与剧目设定不符`);
            } else if (!segmentAspect) {
                warn(`段没有保存画幅，将按剧目交付画幅 ${dramaAspect} 执行`);
            }
        }

        // 3. <Picture N> 标签与参考图绑定一致性（影策扫 @图片N/@视频N/@音频N 的本地形式）。
        const prompt = String(segment.prompt ?? "");
        const used = pictureOrdinals(prompt);
        for (const ordinal of used) {
            if (ordinal < 1 || ordinal > fieldCounts.images) fail(`提示词里的 <Picture ${ordinal}> 没有对应的参考连线`);
        }
        if (imageReferenceCount && used.length < imageReferenceCount) {
            const unused = Array.from({ length: imageReferenceCount }, (_, i) => i + 1).filter(ordinal => !used.includes(ordinal));
            warn(`提示词未点名 <Picture ${unused.join(">、<Picture ")}>；这些图仍会随请求提交，建议说明各图用途。`);
        }

        // 3. 提示词长度（影策阈值 16000 字符，按 Unicode 码点计）。
        if (!prompt.trim()) fail("提示词为空");
        const modelLimit = input.maxPromptChars !== undefined ? limit : segment.promptMaxChars === null ? undefined : segment.promptMaxChars ?? limit;
        if (modelLimit !== undefined && Array.from(prompt).length > modelLimit) fail(`提示词超过 ${modelLimit} 字符`);

        // 4. 无参考图判定（影策 video/image 两种 mode）。
        if (mode === "video" && imageReferenceCount === 0 && segment.taskMode !== "t2v") {
            if (input.hasAvailableAssets) {
                // 资产页已有可用参考图，段却 0 绑定 = 「参考图就绪但没绑进段」断链。
                // 这是最该拦截的组合：放行会让参考图永远不进视频（对齐用户"参考图压根没进视频"投诉）。
                fail("本集已有可用参考图，但本段没有绑定任何参考图；参考图不会进入视频，请先在画布为本段绑定参考资产后重新体检");
            } else {
                warn("没有参考图，将按文生视频提交，人物和场景一致性靠提示词");
            }
        }
        if (mode === "image" && references.length === 0) warn("没有资产参考，跨镜头一致性可能不稳定");

        // 5. 时长/参数合理性：只警告，不伪造限制。
        const duration = Number(segment.duration || 0);
        const formal = Boolean(segment.sourceClipTiming || segment.targetId);
        if (!Number.isFinite(duration) || duration <= 0) {
            if (formal) fail("正式 Clip 无有效镜头时长，请调整镜头分组");
            else warn("时长未设置或无效，将使用默认值");
        } else if (formal && duration > FORMAL_CLIP_MAX_SECONDS) fail(`正式 Clip 时长 ${duration} 秒超过 ${FORMAL_CLIP_MAX_SECONDS} 秒上限，请拆段`);
        else if (duration > PRERUN_MAX_DURATION_SECONDS) warn(`时长 ${duration} 秒超出常见范围（${PRERUN_MAX_DURATION_SECONDS} 秒），请确认`);

        const model = String(segment.model || input.model || "");
        const spec = [model, duration > 0 && Number.isFinite(duration) ? `${duration}秒` : ""].filter(Boolean).join(" · ");
        const item: PrerunItem = {
            ...(segment.engineCheck ? { engineCheck: segment.engineCheck } : {}),
            index: segment.episodeIndex ?? index,
            nodeId: String(segment.nodeId || ""),
            segmentId: String(segment.segmentId || ""),
            ...(segment.clipId ? { clipId: String(segment.clipId) } : {}),
            ...(segment.targetId ? { targetId: String(segment.targetId) } : {}),
            ...(input.episodeId ? { episodeId: String(input.episodeId) } : {}),
            referenceCount: imageReferenceCount,
            ...(segment.videoGeometry ? { videoGeometry: segment.videoGeometry } : {}),
            title: truncateRunes(String(segment.title || `第 ${index + 1} 段`), 60),
            status: level,
        };
        if (issues.length) item.issues = issues;
        if (segment.dialogueWarnings?.length) {
            const unique = new Map(segment.dialogueWarnings.map(row => [JSON.stringify([row.code, row.dialogue?.utteranceId, row.dialogue?.shots, row.message]), row]));
            item.dialogueWarnings = [...unique.values()];
        }
        if (spec) item.spec = spec;
        if (model) item.quote = "跳过：本地无计价准入，不产生费用";
        if (model || input.pricingSkipped) item.note = "本地无计价/准入试算，跳过；体检不创建任务、不扣费";
        items.push(item);
        const finalStatus: string = level;
        if (finalStatus === "error") failed++;
        else if (finalStatus === "warning") warned++;
    }

    const notes: string[] = [];
    if (input.model || input.pricingSkipped) notes.push("本地无计价/准入试算，已跳过（不创建任务、不预留积分、不扣费）");
    if (!String(input.aspectRatio ?? "").trim()) notes.push("剧目未设置交付画幅（settings.videoAspectRatio），各段沿用各自保存值，可能出现比例不一致");
    const summary = `体检：${failed} 失败 / ${warned} 警告（共 ${items.length} 条）`;
    const next = failed === 0
        ? "可以生成：先用少量段试跑；条目多或模型新时建议先只选一段生成"
        : "先修正失败项（补提示词、补参考图绑定、等待参考图生成完成），再重新体检";
    return { ok: failed === 0, failed, warnings: warned, total: items.length, items, episodeId: input.episodeId, notes, summary, next };
}

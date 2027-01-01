/** 队列详情纯逻辑：成功终态当前错误、精确日志认领、输入项归一化（从 index.tsx 抽离以便单测）。 */
export type QueueDetailLogLike = {
    id?: string;
    runtimeTaskId?: string;
    status?: string;
    segmentId?: string;
    startedAt?: string;
    createdAt?: string;
    params?: unknown;
};

/** 队列详情是否显示「当前错误信息」：终态成功绝不把历史失败当当前错误（尝试历史里另有留痕）。 */
export function queueDetailCurrentError(input: { status?: string; error?: string | null; exactLogError?: string | null; exactTaskError?: string | null }): string {
    const status = String(input.status || "").toLowerCase();
    const error = [input.error, input.exactLogError, input.exactTaskError].map(value => String(value || "").trim()).find(value => value && value !== "[object Object]") || "";
    if (!error) return "";
    if (!["failed", "error", "retry", "rejected"].includes(status)) return "";
    return error;
}

function logContradictsJob(log: QueueDetailLogLike, jobStatus?: string): boolean {
    const js = String(jobStatus || "").toLowerCase();
    const ls = String(log.status || "").toLowerCase();
    if (["succeeded", "success", "done", "completed"].includes(js) && ["failed", "error"].includes(ls)) return true;
    if (js === "failed" && ["success", "succeeded"].includes(ls)) return true;
    return false;
}

/** params.submission.numbering.segmentId（制作稿段 id）或顶层 segmentId（画布段 id）。 */
export function queueDetailCanvasSegmentOf(log: QueueDetailLogLike | undefined | null): string {
    if (!log) return "";
    const params = (log.params || {}) as Record<string, unknown>;
    const submission = params.submission && typeof params.submission === "object" && !Array.isArray(params.submission)
        ? params.submission as Record<string, unknown> : {};
    const numberingRaw = submission.numbering;
    if (typeof numberingRaw === "string" && numberingRaw.trim()) {
        try {
            const numbering = JSON.parse(numberingRaw) as Record<string, unknown>;
            const seg = String(numbering.segmentId || "");
            if (seg) return seg;
        } catch { /* numbering 不是 JSON 时走顶层 segmentId */ }
    }
    return String(log.segmentId || "");
}

/** 按段认领最新日志（numbering.segmentId===制作稿段 id 或顶层 segmentId 命中）。 */
export function queueDetailLogForSegment<T extends QueueDetailLogLike>(
    logs: readonly T[] | null | undefined,
    productionSegmentId: string,
): T | undefined {
    if (!logs?.length || !productionSegmentId) return undefined;
    const matched = [...logs].filter((l) => queueDetailCanvasSegmentOf(l) === productionSegmentId
        || String(l.segmentId || "") === productionSegmentId);
    if (!matched.length) return undefined;
    return matched.slice().sort((a, b) => String(b.startedAt || b.createdAt || "").localeCompare(String(a.startedAt || a.createdAt || "")))[0];
}

/** 认领详情日志：精确 runtimeTaskId 优先；认领结果与作业终态矛盾（成功认到失败日志）时拒绝。 */
export function pickQueueDetailLog<T extends QueueDetailLogLike>(
    logs: readonly T[] | null | undefined,
    options: { logId?: string; runtimeTaskId?: string; segmentId?: string; jobStatus?: string },
): T | undefined {
    if (!logs?.length) return undefined;
    if (options.logId) {
        const exact = logs.find(l => l.id === options.logId);
        return exact && !logContradictsJob(exact, options.jobStatus) ? exact : undefined;
    }
    const taskId = String(options.runtimeTaskId || "");
    if (taskId) {
        const exact = logs.find((l) => String(l.runtimeTaskId || "") === taskId);
        if (exact) return logContradictsJob(exact, options.jobStatus) ? undefined : exact;
        return undefined;
    }
    const seg = String(options.segmentId || "");
    if (!seg) return undefined;
    const found = queueDetailLogForSegment(logs, seg);
    if (!found) return undefined;
    return logContradictsJob(found, options.jobStatus) ? undefined : found;
}

/** 归一化后的输入项：url 由调用方用 backendMediaUrl(storageKey) 补齐（纯逻辑不依赖浏览器配置）。 */
export type QueueDetailInput = {
    label: string;
    role: string;
    storageKey: string;
    url: string;
    mimeType: string;
    name: string;
    /** 是否图片输入：mimeType/type/mediaType/storageKey 前缀任一命中 image 即真。 */
    isImage: boolean;
    /** 有 storageKey/url 却判不出图片类型时为真，渲染层须明确提示而非空白占位。 */
    ambiguous: boolean;
};

/**
 * 输入项类型判定：references 的 type/mediaType 恒为 image|video|audio（见
 * canvas-agent reference-contract），role 是用途（scene/character_identity/
 * motion_reference 等）不是媒体类型。旧日志缺 mimeType/url 时（次角色共享绑定、
 * runtime 尾帧拼接项）必须靠 type/storageKey 前缀兜底，不能只看 mimeType 与 role。
 */
export function queueDetailInputIsImage(item: {
    mimeType?: unknown; type?: unknown; mediaType?: unknown; storageKey?: unknown;
}): boolean {
    const mime = String(item.mimeType || "").toLowerCase();
    if (mime.startsWith("image/")) return true;
    if (mime.startsWith("video/") || mime.startsWith("audio/")) return false;
    const type = String(item.type || item.mediaType || "").toLowerCase();
    if (type === "image") return true;
    if (type === "video" || type === "audio") return false;
    return String(item.storageKey || "").startsWith("image:");
}

/** references/outputs 原始项 → 展示项；mediaUrlFor 只在 storageKey 存在时被调用。 */
export function normalizeQueueDetailInputs(
    source: readonly Record<string, unknown>[] | null | undefined,
    mediaUrlFor: (storageKey: string) => string,
): QueueDetailInput[] {
    if (!Array.isArray(source)) return [];
    return source.map((item) => {
        const sk = String(item.storageKey || "");
        const rawUrl = String(item.url || "");
        const url = sk ? mediaUrlFor(sk) : (/^(https?:\/\/|\/)/.test(rawUrl) ? rawUrl : "");
        const mimeType = String(item.mimeType || "");
        const isImage = queueDetailInputIsImage({ mimeType, type: item.type, mediaType: item.mediaType, storageKey: sk });
        return {
            label: String(item.label || item.token || item.name || item.filename || item.assetId || item.subjectId || item.id || ""),
            role: String(item.role || item.mediaType || item.type || ""),
            storageKey: sk,
            url,
            mimeType,
            name: String(item.name || item.filename || ""),
            isImage,
            ambiguous: Boolean(url) && !isImage,
        };
    }).filter((item) => item.label || item.storageKey || item.url);
}

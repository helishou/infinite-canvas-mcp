/** H3 字段归属的公共定义：前端过滤编辑命令，后台强制保护已存在实体的运行状态。 */
/** Clip 起点由数组顺序和时长派生，不能作为用户配置提交。 */
export function compactH3SegmentStarts<T extends Record<string, unknown>>(segments: T[], fallbackDuration: unknown = 5): T[] {
    let start = 0;
    return segments.map((segment) => {
        const next = { ...segment, start };
        const duration = Number(segment.duration || fallbackDuration || 5);
        start += Number.isFinite(duration) ? Math.max(0.5, Math.min(60, duration)) : 5;
        return next;
    });
}

export const H3_RUNTIME_NODE_FIELDS = [
    "status", "runProgress", "runtimeTaskId", "runtimeRunId", "runRequestId", "runRequestConsumedId",
    "cancelRequested", "errorDetails", "content", "storageKey",
] as const;
export const H3_RUNTIME_SEGMENT_FIELDS = [
    "status", "progress", "runtimeTaskId", "parentTaskId", "recoverableVideoTaskId", "result", "resultStorageKey", "generationLogId", "results", "errorDetails",
    "historySelectionId", "inputOutdated", "firstPassReady", "firstPassResult", "firstPassStorageKey", "firstPassFingerprint", "cacheFingerprint", "archivedResultOrigin", "tailFrameAnchor", "referencePromptBaseline", "outputConfirmation",
] as const;
export const H3_LOCAL_VIEW_FIELDS = [
    "playhead", "selectedSegmentId", "h3PlaybackAll", "h3PlayRequest", "h3Scrubbing", "h3FocusRequest", "h3FocusHandled",
    "h3TimelineFocusRequest", "h3TimelineFocusHandled",
    "timelineScrollLeft", "minimaxOutputFilter", "minimaxPreviewH", "minimaxPreviewW",
    "minimaxPromptW", "minimaxTimelineH", "minimaxRefLaneH", "nanFengExpandedSections",
    "h3SigmaPresetName", "h3SettingsScope", "promptEnhancing", "promptEnhanceError",
] as const;

/** 普通生成节点在任务绑定期间由 Backend 独占的瞬态字段。媒体正文与结果槽仍允许细粒度用户操作。 */
export const CANVAS_ACTIVE_TASK_NODE_FIELDS = [
    "status", "runProgress", "runtimeTaskId", "errorDetails", "generationTaskId", "recoverableVideoTaskId",
] as const;

/** A storage key identifies bytes, not a take. Older Clips without a receipt
 * pointer may use a unique matching item, but not an arbitrary duplicate. */
export function selectedH3Take(clip: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    const key = clip?.resultStorageKey;
    if (!clip || !key) return;
    const logId = clip.generationLogId;
    const rows = Array.isArray(clip.results) ? clip.results as Record<string, unknown>[] : [];
    const matches = rows.filter(row => row?.storageKey === key && (!logId || row.generationLogId === logId));
    const origin = clip.archivedResultOrigin as Record<string, unknown> | undefined;
    if (origin?.storageKey === key && !logId && origin.source === "take" && takeSelectionEvidence(origin).takeVersion !== undefined
        && !matches.some(row => row.generationLogId)) return { ...matches[0], ...origin };
    if (origin?.storageKey === key && origin.generationLogId && (!logId || logId === origin.generationLogId)
        && !matches.some(row => row.generationLogId && row.generationLogId !== origin.generationLogId)) {
        return { ...matches[0], ...origin };
    }
    return matches.length === 1 ? matches[0] : undefined;
}

/** Non-generation provenance is deliberately distinct from model-input freshness. */
export function takeSelectionEvidence(origin: Record<string, unknown> | undefined): {takeVersion?: number; takeSha256?: string} {
    return origin?.source === "take" && typeof origin.adoptedVersion === "number" && Number.isInteger(origin.adoptedVersion)
        && origin.adoptedVersion > 0 && typeof origin.sha256 === "string" && /^[a-f0-9]{64}$/i.test(origin.sha256)
        ? { takeVersion: origin.adoptedVersion, takeSha256: origin.sha256 } : {};
}

/** Unmarked old anchors were sampled at a guessed near-end timestamp. Keep their media
 * and receipts, but only reuse a verified extraction for the currently selected video. */
export const H3_TAIL_CAPTURE_METHOD = "last-decoded-v1";
export function exactH3TailFrameKey(clip: Record<string, unknown> | undefined): string {
    const anchor = clip?.tailFrameAnchor as Record<string, unknown> | undefined;
    return anchor?.captureMethod === H3_TAIL_CAPTURE_METHOD && typeof clip?.resultStorageKey === "string"
        && !!clip.resultStorageKey && anchor.sourceStorageKey === clip.resultStorageKey && typeof anchor.storageKey === "string"
        ? anchor.storageKey : "";
}

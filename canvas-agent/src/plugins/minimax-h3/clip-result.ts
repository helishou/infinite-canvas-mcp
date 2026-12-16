import { selectedH3Take } from "../../canvas/runtime-fields.js";
import type { PluginMcpContext } from "../../server/plugin-mcp.js";

function record(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function records(value: unknown): Record<string, unknown>[] {
    return Array.isArray(value) ? value.map(record) : [];
}
function mismatch(message: string, details?: Record<string, unknown>): never {
    throw Object.assign(new Error(message), { code: "MEDIA_IDENTITY_MISMATCH", ...(details ? { details } : {}) });
}

/** 结构化回执：expected 是该 Clip 真正归属的任务/媒体，actual 是调用方传入值，供一次纠错。 */
function expectedTaskDetails(projectId: string, nodeId: string, segmentId: string, expectedTaskId: string, expectedStorageKey: string, actualTaskId: string, actualStorageKey: string) {
    return {
        projectId, nodeId, segmentId,
        expected: { taskId: expectedTaskId || null, storageKey: expectedStorageKey || null },
        actual: { taskId: actualTaskId || null, storageKey: actualStorageKey || null },
    };
}

/** Resolve an archived output from its authoritative task, never from a directory or a flat parent result. */
export async function readClipResult(context: PluginMcpContext, input: Record<string, unknown>, segment: Record<string, unknown>) {
    const projectId = String(input.projectId || ""), nodeId = String(input.nodeId || ""), segmentId = String(input.segmentId || "");
    const storageKey = String(input.storageKey || segment.resultStorageKey || "");
    const selected = selectedH3Take(segment);
    const history = storageKey === segment.resultStorageKey ? selected
        : selectedH3Take({ resultStorageKey: storageKey, results: segment.results });
    const archivedOrigin = record(segment.archivedResultOrigin);
    const hasArchivedOrigin = Boolean(selected?.sourceNodeId && selected.generationLogId === archivedOrigin.generationLogId);
    const sourceNodeId = String(archivedOrigin.sourceNodeId || "");
    const sourceSegmentId = String(archivedOrigin.sourceSegmentId || "");
    const sourceTaskId = String(hasArchivedOrigin ? archivedOrigin.taskId || "" : history?.taskId || "");
    const sourceLogId = String(archivedOrigin.generationLogId || "");
    const sourceStorageKey = String(archivedOrigin.storageKey || storageKey);
    if (hasArchivedOrigin && (!sourceNodeId || !sourceSegmentId || !sourceTaskId || !sourceLogId || !sourceStorageKey || sourceStorageKey !== storageKey)) mismatch("迁移视频来源标识不完整或与活动结果不一致");
    if (hasArchivedOrigin && input.taskId !== undefined && String(input.taskId) !== sourceTaskId) mismatch("指定任务与迁移归档来源不一致", expectedTaskDetails(projectId, nodeId, segmentId, sourceTaskId, sourceStorageKey, String(input.taskId), storageKey));
    if (hasArchivedOrigin && input.storageKey !== undefined && String(input.storageKey) !== sourceStorageKey) mismatch("指定媒体与迁移归档来源不一致", expectedTaskDetails(projectId, nodeId, segmentId, sourceTaskId, sourceStorageKey, String(input.taskId || ""), String(input.storageKey)));
    const taskId = String(input.taskId || history?.taskId || sourceTaskId || segment.runtimeTaskId || segment.parentTaskId || "");
    if (!storageKey || !taskId) {
        if (input.taskId || input.storageKey) mismatch("指定任务与媒体必须同时可确定；不能从最新文件猜测结果", expectedTaskDetails(projectId, nodeId, segmentId, String(segment.runtimeTaskId || segment.parentTaskId || history?.taskId || sourceTaskId || ""), String(segment.resultStorageKey || ""), String(input.taskId || ""), String(input.storageKey || "")));
        return { available: false, reason: "NO_VERIFIABLE_ARCHIVED_RESULT", projectId, nodeId, segmentId };
    }
    const { task, events } = await context.backend.getTask(taskId);
    if (task.id !== taskId) mismatch(`返回的任务 ID 与请求不符:${taskId}`);
    const params = record(task.params), taskInput = record(task.input), binding = record(params.canvasBinding);
    const identityNodeId = hasArchivedOrigin ? sourceNodeId : nodeId;
    const identitySegmentId = hasArchivedOrigin ? sourceSegmentId : segmentId;
    // Conflicting identity fields are not aliases: reject rather than letting a fallback hide a mismatch.
    for (const value of [task.projectId, taskInput.projectId, params.projectId, binding.projectId]) {
        if (value !== undefined && value !== "" && value !== projectId) mismatch(`任务不属于画布:${projectId}`, expectedTaskDetails(projectId, nodeId, segmentId, String(segment.runtimeTaskId || segment.parentTaskId || history?.taskId || ""), String(segment.resultStorageKey || ""), String(input.taskId || taskId), storageKey));
    }
    if (![task.projectId, taskInput.projectId, params.projectId, binding.projectId].some((value) => value === projectId)) mismatch("任务缺少可核对的画布归属", expectedTaskDetails(projectId, nodeId, segmentId, String(segment.runtimeTaskId || segment.parentTaskId || history?.taskId || ""), String(segment.resultStorageKey || ""), String(input.taskId || taskId), storageKey));
    let media: Record<string, unknown> | undefined;
    if (task.kind === "canvas-h3-run") {
        // A multi-Clip parent's unlabelled media array cannot prove which Clip owns the file.
        const candidates = (events || []).filter((event) => event.type === "clip_completed" || event.type === "clip_reused")
            .map((event) => record(event.payload))
            .filter((event) => event.nodeId === identityNodeId && event.segmentId === identitySegmentId)
            .map((event) => record(event.output))
            .filter((output) => output.storageKey === storageKey);
        media = candidates.at(-1);
        if (!media) mismatch(`父任务没有此 Clip 与媒体的完成记录:${segmentId}`, expectedTaskDetails(projectId, nodeId, segmentId, taskId, String(segment.resultStorageKey || ""), String(input.taskId || taskId), storageKey));
    } else {
        const nodeValues = [task.nodeId, taskInput.nodeId, params.nodeId, binding.nodeId];
        const segmentValues = [task.segmentId, taskInput.segmentId, params.segmentId, binding.segmentId];
        for (const value of nodeValues) if (value !== undefined && value !== "" && value !== identityNodeId) mismatch(`任务不属于节点:${identityNodeId}`, expectedTaskDetails(projectId, nodeId, segmentId, String(segment.runtimeTaskId || segment.parentTaskId || history?.taskId || ""), String(segment.resultStorageKey || ""), String(input.taskId || taskId), storageKey));
        for (const value of segmentValues) if (value !== undefined && value !== "" && value !== identitySegmentId) mismatch(`任务不属于 Clip:${identitySegmentId}`, expectedTaskDetails(projectId, nodeId, segmentId, String(segment.runtimeTaskId || segment.parentTaskId || history?.taskId || ""), String(segment.resultStorageKey || ""), String(input.taskId || taskId), storageKey));
        if (!nodeValues.includes(identityNodeId) || !segmentValues.includes(identitySegmentId)) mismatch("任务缺少精确节点或 Clip 归属", expectedTaskDetails(projectId, nodeId, segmentId, String(segment.runtimeTaskId || segment.parentTaskId || history?.taskId || ""), String(segment.resultStorageKey || ""), String(input.taskId || taskId), storageKey));
        if (task.status !== "succeeded") mismatch(`任务尚无成功归档结果:${taskId}`, expectedTaskDetails(projectId, nodeId, segmentId, taskId, String(segment.resultStorageKey || ""), String(input.taskId || taskId), storageKey));
        const result = record(task.result);
        const outputs = [...records(task.outputs), ...records(result.media), ...records(result.images)];
        media = outputs.find((output) => output.storageKey === storageKey);
        if (!media) mismatch(`媒体不属于指定任务:${storageKey}`, expectedTaskDetails(projectId, nodeId, segmentId, taskId, String(segment.resultStorageKey || outputs[0]?.storageKey || ""), String(input.taskId || taskId), storageKey));
    }
    for (const [field, expected] of [["projectId", projectId], ["nodeId", identityNodeId], ["segmentId", identitySegmentId]] as const) {
        if (media[field] !== undefined && media[field] !== expected) mismatch(`任务输出的 ${field} 与目标不符`);
    }
    if (!storageKey.startsWith("video:") || (media.mimeType && !String(media.mimeType).startsWith("video/"))) mismatch("指定归档媒体不是视频");
    return {
        available: true,
        identity: { projectId, nodeId, segmentId, taskId, storageKey, ...(hasArchivedOrigin ? { sourceNodeId, sourceSegmentId, generationLogId: sourceLogId } : {}) },
        currentOutput: storageKey === segment.resultStorageKey && taskId === selected?.taskId,
        taskStatus: task.status,
        media: {
            storageKey, url: `/media/${encodeURIComponent(storageKey)}`,
            ...(typeof media.filename === "string" ? { filename: media.filename } : {}),
            mimeType: typeof media.mimeType === "string" ? media.mimeType : "video/mp4",
        },
    };
}

import { randomUUID } from "node:crypto";
import type { RuntimeTask } from "../db.js";
import type { BackendEventBus } from "../events.js";
import type { Stores } from "../stores/types.js";

type Binding = { projectId?: string; nodeId?: string; segmentId?: string; generationLogId?: string };

function bindingOf(task: RuntimeTask): Binding | null {
    const value = task.params?.canvasBinding;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Binding : null;
}

function resultVideo(task: RuntimeTask) {
    const media = task.result && Array.isArray(task.result.media) ? task.result.media as Array<Record<string, unknown>> : [];
    return media.find((item) => String(item.mimeType || "").startsWith("video/")) || media[0];
}

function mediaRef(item: Record<string, unknown> | undefined) {
    if (!item) return null;
    const storageKey = String(item.storageKey || "").trim();
    const raw = String(item.url || "").trim();
    return {
        ...(storageKey ? { url: `/media/${encodeURIComponent(storageKey)}`, storageKey } : { url: raw }),
        type: "video",
        mimeType: String(item.mimeType || "video/mp4"),
    } as { url: string; storageKey?: string; type: string; mimeType: string };
}

/** ComfyUI 任务终态统一回写 H3 Clip；不依赖 MCP 进程存活。 */
export async function writeBackH3Task(stores: Stores, events: BackendEventBus, task: RuntimeTask, completion?: { cacheFingerprint?: string; firstPassReady?: boolean }) {
    const binding = bindingOf(task);
    if (!binding?.projectId || !binding.nodeId || !binding.segmentId) return false;
    const output = mediaRef(resultVideo(task));
    // 注意：segments[i].results[] 不再承载「生成时刻输入快照」（prompt/refs/params），
    // 否则单节点 metadata 可达 MB 级（MCP canvas_get_state 会被截断）。
    // 生成时刻的输入快照已持久化在 generation_logs.prompt + references_json + params_json，
    // 还原 Clip 时按 generationLogId 查回来即可（见 buildRestoreParamsPatch）。
    const persistedOutput = output;
    const saved = stores.projects.writeBackH3Task(task, {
        projectId: binding.projectId,
        nodeId: binding.nodeId,
        segmentId: binding.segmentId,
        ...(binding.generationLogId ? { generationLogId: binding.generationLogId } : {}),
    }, persistedOutput, completion);
    if (!saved) {
        return false;
    }
    if (saved.log) events.publish({ type: "generation-log.updated", entityId: saved.log.id, payload: saved.log });
    return true;
}

/** Keep same-byte takes distinct; only an exact receipt may replace its own entry. */
export function h3ResultHistory(clip: Record<string, unknown>, next: Record<string, unknown>, prepend = false) {
    const history = Array.isArray(clip.results) ? clip.results as Record<string, unknown>[] : [];
    const same = (item: Record<string, unknown>) => item?.storageKey === next.storageKey &&
        (next.generationLogId ? item.generationLogId === next.generationLogId
            : !item.generationLogId && item.taskId === next.taskId);
    const result = { ...history.find(same), ...next };
    const kept = history.filter(item => !same(item));
    return prepend ? [result, ...kept] : [...kept, result];
}

/** The frozen run and the selected take are independent. Never compare by bytes or timestamps. */
export function selectionAtStart(task: RuntimeTask | null | undefined, nodeId: string, segmentId: string): string {
    const plan = task?.input?.runPlan as { project?: { nodes?: Array<{ id?: string; metadata?: { segments?: Array<{ id?: string; historySelectionId?: string }> } }> } } | undefined;
    return String(plan?.project?.nodes?.find(n => n.id === nodeId)?.metadata?.segments?.find(s => s.id === segmentId)?.historySelectionId || "");
}
export function manualSelectionWins(segment: Record<string, unknown>, original: string): boolean {
    if(segment.archived===true)return true;
    return Boolean(segment.historySelectionId && segment.resultStorageKey && segment.historySelectionId !== original);
}
/** Common runtime patch for verified restores; do not infer a task from the node's live state. */
export function restoredH3Output(clip: Record<string, unknown>, output: Record<string, unknown>) {
    const url = `/media/${encodeURIComponent(String(output.storageKey))}`;
    const hasOwner = Boolean(clip.runtimeTaskId || clip.parentTaskId);
    return {
        historySelectionId: randomUUID(), cacheFingerprint: "",
        result: url, resultStorageKey: output.storageKey, generationLogId: output.generationLogId || "",
        results: h3ResultHistory(clip, { ...output, url, source: "restore" }, true),
        ...(hasOwner ? {} : { status: "success", progress: 1, runtimeTaskId: "", parentTaskId: "", errorDetails: "",
            firstPassReady: false, firstPassResult: "", firstPassStorageKey: "", firstPassFingerprint: "" }),
    };
}

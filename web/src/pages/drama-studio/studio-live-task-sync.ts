import type { QueryClient } from "@tanstack/react-query";
import { studioEpisodeCanvasQuery, studioEpisodeKey, studioProductionQuery, type StudioScope } from "./studio-queries";

type TaskRow = Record<string, unknown> & { id: string };
type UnknownRecord = Record<string, unknown>;
export type StudioCanvasTaskCache = { tasks: TaskRow[]; complete: boolean };

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const record = (value: unknown): UnknownRecord => value && typeof value === "object" && !Array.isArray(value) ? value as UnknownRecord : {};

/** RuntimeTask 的事件 payload 不带重序列化列时 projectId 可能只在 input / params / binding 中。 */
export function studioTaskEventProjectId(task: unknown): string {
    const row = record(task);
    const input = record(row.input);
    const params = record(row.params);
    const binding = record(params.canvasBinding);
    return text(row.projectId) || text(input.projectId) || text(params.projectId) || text(binding.projectId);
}

/**
 * 把 task.* 事件就地合入制作台逐段任务缓存，让段卡与 busyNow 立即感知外部（MCP / 其他窗口）发起的任务。
 * changed 表示任务新增或状态流转，需要再回读一次制作稿与画布段真值；纯进度变化不触发整集回读。
 */
export function projectStudioTaskEvent(
    cache: StudioCanvasTaskCache | undefined,
    type: unknown,
    task: unknown,
): { next: StudioCanvasTaskCache | undefined; changed: boolean } {
    const eventType = text(type);
    const payload = record(task);
    const id = text(payload.id);
    const status = text(payload.status);
    if (!eventType.startsWith("task.") || !id || !status) return { next: cache, changed: false };
    const row: TaskRow = { ...payload, id };
    if (!cache) return { next: cache, changed: true };
    const tasks = cache.tasks.slice();
    const index = tasks.findIndex((item) => text(item.id) === id);
    const previousStatus = index >= 0 ? text(tasks[index].status).toLowerCase() : "";
    const terminal = ["cancelled", "succeeded", "failed"];
    if (index >= 0 && terminal.includes(previousStatus) && !terminal.includes(status.toLowerCase())
        && text(tasks[index].updatedAt) >= text(payload.updatedAt)) return { next: cache, changed: false };
    const changed = index < 0
        || eventType === "task.created" || eventType === "task.completed" || eventType === "task.failed"
        || status.toLowerCase() !== previousStatus;
    if (index < 0) tasks.unshift(row);
    else {
        const previous = tasks[index];
        const merged: TaskRow = { ...previous, ...row };
        // JSON 省略 undefined 字段；若某事件不带顶层归属字段则沿用已缓存归属，避免段匹配丢失。
        for (const key of ["nodeId", "segmentId", "parentTaskId", "projectId"]) {
            if (row[key] === undefined && previous[key] !== undefined) merged[key] = previous[key];
        }
        tasks[index] = merged;
    }
    return { next: { ...cache, tasks: tasks.slice(0, 2000) }, changed };
}

/** 取消早于本次事件的在途读取，并刷新当前集制作稿、画布段与任务列表；其他分集不受影响。 */
export async function refreshStudioLiveTaskQueries(client: QueryClient, scope: StudioScope, episodeId: string, canvasId: string) {
    const keys = [
        studioProductionQuery(scope, episodeId).queryKey,
        studioEpisodeCanvasQuery(scope, episodeId, canvasId).queryKey,
        studioEpisodeKey(scope, episodeId, "canvas-tasks", canvasId),
    ];
    const filters = keys.map((queryKey) => ({ queryKey, exact: true as const }));
    await Promise.all(filters.map((filter) => client.cancelQueries(filter)));
    await Promise.all(filters.map((filter) => client.invalidateQueries(filter)));
}

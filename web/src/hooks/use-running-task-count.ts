import { useEffect, useMemo, useState } from "react";

import { type BackendGenerationLog, type BackendRuntimeTask } from "@/services/backend-api";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { CANVAS_ACTIVE_TASK_STATUSES, CANVAS_TASK_POLL_MS, canvasTaskPageQuery, canvasTimingLogsQuery, subscribeCanvasTaskEvents } from "@/lib/canvas/canvas-task-queries";
import { frameInterpolationTiming, isFrameInterpolationTask, taskProgress } from "@/lib/canvas/task-progress";
import { useBackendStore } from "@/stores/use-backend-store";
import { useTaskConfirmationStore } from "@/stores/use-task-confirmation-store";
import { taskConfirmationReminders } from "@/lib/confirmation-reminders";

type ActiveTaskGroup = { parent: BackendRuntimeTask; children: BackendRuntimeTask[] };

/** 父任务和子任务只组成一个角标任务，状态与总进度均按父任务展示。 */
export function groupActiveTasks(tasks: BackendRuntimeTask[]): ActiveTaskGroup[] {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const groups = new Map<string, ActiveTaskGroup>();
    for (const task of tasks) {
        const parent = task.parentTaskId ? byId.get(task.parentTaskId) : undefined;
        const groupParent = parent || task;
        const group = groups.get(groupParent.id) || { parent: groupParent, children: [] };
        if (task.id !== groupParent.id) group.children.push(task);
        groups.set(groupParent.id, group);
    }
    return [...groups.values()];
}

/** 同一画布的运行状态查询同时供角标、节点计时和任务中心状态筛选。 */
function useCanvasActiveTasks(projectId: string) {
    const client = useQueryClient();
    const backendUrl = useBackendStore(state => state.url);
    const connected = useBackendStore(state => state.connected);
    useEffect(() => connected ? subscribeCanvasTaskEvents(client, backendUrl) : undefined, [client, backendUrl, connected]);
    const pages = useQueries({
        queries: CANVAS_ACTIVE_TASK_STATUSES.map((status) => ({
            ...canvasTaskPageQuery(backendUrl, projectId, status),
            enabled: connected && Boolean(projectId),
            refetchInterval: CANVAS_TASK_POLL_MS,
        })),
        combine: (queries) => queries.map((query) => query.data),
    });
    return useMemo(() => {
        const active = new Map<string, BackendRuntimeTask>();
        if (connected && projectId) for (const page of pages) for (const task of page || []) active.set(task.id, task);
        return active;
    }, [connected, projectId, pages]);
}

/** 画布顶栏角标按父任务显示；实时任务与定期对账均由共享查询处理。 */
export function useRunningTaskCount(projectId: string) {
    const active = useCanvasActiveTasks(projectId);
    const [progressHistory, setProgressHistory] = useState<Record<string, number>>({});
    useEffect(() => {
        useTaskConfirmationStore.getState().setSnapshot(projectId, taskConfirmationReminders([...active.values()], projectId));
    }, [active, projectId]);
    useEffect(() => () => useTaskConfirmationStore.getState().clear(projectId), [projectId]);

    const groups = useMemo(() => groupActiveTasks([...active.values()]), [active]);

    // 插帧任务后端进度会长时间停滞；用最早一个运行中插帧任务的 createdAt 作锚，
    // 复用 useElapsedSeconds 的 1s tick 给角标进度补一条随时间前进的下限。
    const interpolationAnchor = useMemo(() => {
        let earliest: string | undefined;
        for (const group of groups) {
            const createdAt = group.parent.createdAt;
            if (group.parent.status !== "running" || !createdAt || !isFrameInterpolationTask(group.parent)) continue;
            if (!earliest || Date.parse(createdAt) < Date.parse(earliest)) earliest = createdAt;
        }
        return earliest;
    }, [groups]);
    const interpolationElapsedSeconds = useElapsedSeconds(interpolationAnchor, Boolean(interpolationAnchor));

    useEffect(() => {
        setProgressHistory((current) => {
            let changed = false;
            const next = { ...current };
            for (const group of groups) {
                const progress = taskProgress(group.parent, group.children, current[group.parent.id]);
                if (next[group.parent.id] !== progress) {
                    next[group.parent.id] = progress;
                    changed = true;
                }
            }
            return changed ? next : current;
        });
    }, [groups]);

    let running = 0;
    let queued = 0;
    let awaiting = 0;
    const runningProgresses: number[] = [];
    for (const group of groups) {
        if (group.parent.status === "running") {
            running += 1;
            runningProgresses.push(taskProgress(group.parent, group.children, progressHistory[group.parent.id], frameInterpolationTiming(group.parent, interpolationElapsedSeconds)));
        } else if (group.parent.status === "queued") {
            queued += 1;
        } else if (group.parent.status === "awaiting_confirmation") {
            awaiting += 1;
        }
    }
    return { running, queued, awaiting, active: running + queued, runningProgresses };
}

// 计时锚取 tasks.created_at；实际终态生成耗时取 generation_logs.duration_ms/finished_at。
const EMPTY_LOGS: BackendGenerationLog[] = [];

export function useCanvasTaskTiming(projectId: string): { active: Map<string, BackendRuntimeTask>; logs: BackendGenerationLog[] } {
    const active = useCanvasActiveTasks(projectId);
    const backendUrl = useBackendStore(state => state.url);
    const connected = useBackendStore(state => state.connected);
    const logPage = useQuery({
        ...canvasTimingLogsQuery(backendUrl, projectId),
        enabled: connected && Boolean(projectId),
        refetchInterval: CANVAS_TASK_POLL_MS,
    });
    return { active, logs: connected && projectId ? logPage.data ?? EMPTY_LOGS : EMPTY_LOGS };
}

/** 活跃任务中最早的创建时间：总计时从第一个任务创建起算（排队时间计入）。 */
export function earliestActiveCreatedAt(active: Map<string, BackendRuntimeTask>): string | undefined {
    let earliest: BackendRuntimeTask | undefined;
    for (const task of active.values()) {
        if (!task.createdAt) continue;
        if (!earliest || Date.parse(task.createdAt) < Date.parse(earliest.createdAt!)) earliest = task;
    }
    return earliest?.createdAt;
}

/** 某节点最早仍在活跃的任务创建时间：本卡计时锚点。 */
export function nodeActiveCreatedAt(active: Map<string, BackendRuntimeTask>, nodeId: string): string | undefined {
    let earliest: BackendRuntimeTask | undefined;
    for (const task of active.values()) {
        if (task.nodeId !== nodeId || !task.createdAt) continue;
        if (!earliest || Date.parse(task.createdAt) < Date.parse(earliest.createdAt!)) earliest = task;
    }
    return earliest?.createdAt;
}

/** 某节点最近一条终态生成日志的 durationMs（真值，直接读，不再计算）。 */
export function nodeLastLogDurationMs(logs: BackendGenerationLog[], nodeId: string): number | undefined {
    let latest: BackendGenerationLog | undefined;
    for (const log of logs) {
        if (log.nodeId !== nodeId || log.status === "running" || log.status === "queued") continue;
        if (!Number.isFinite(Date.parse(log.finishedAt || log.createdAt))) continue;
        if (!latest || Date.parse(log.finishedAt || log.createdAt) >= Date.parse(latest.finishedAt || latest.createdAt)) latest = log;
    }
    return latest && Number.isFinite(latest.durationMs) ? Math.max(0, latest.durationMs) : undefined;
}

/** 与生成日志弹窗一致的耗时格式：毫秒取整到秒。 */
export function formatDurationMs(ms: number): string {
    return `${Math.round(ms / 1000)}s`;
}

/**
 * 秒级跳动计时。以服务端 createdAt 为锚：仅在锚点变化（含刷新后按后端 createdAt 重新锚定）
 * 时算一次基线并 clamp 到 >=0；其间用本地单调时钟推进，避免无校准端点下的负数/跳变与归零。
 */
export function useElapsedSeconds(createdAt: string | undefined, enabled = true): number {
    const [elapsedMs, setElapsedMs] = useState(0);
    useEffect(() => {
        if (!enabled || !createdAt) { setElapsedMs(0); return undefined; }
        const serverMs = Date.parse(createdAt);
        const baseMs = Number.isFinite(serverMs) ? Math.max(0, Date.now() - serverMs) : 0;
        const startedAt = performance.now();
        setElapsedMs(baseMs);
        const id = window.setInterval(() => setElapsedMs(baseMs + Math.max(0, performance.now() - startedAt)), 1000);
        return () => window.clearInterval(id);
    }, [createdAt, enabled]);
    return Math.floor(elapsedMs / 1000);
}

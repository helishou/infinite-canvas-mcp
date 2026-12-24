import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { projectStudioTaskEvent, refreshStudioLiveTaskQueries, studioTaskEventProjectId, type StudioCanvasTaskCache } from "./studio-live-task-sync";
import { buildClipTaskIndex, resolveEffectiveClipStatus } from "./studio-clip-task-state";
import { studioEpisodeCanvasQuery, studioEpisodeKey, studioProductionQuery } from "./studio-queries";

const taskPayload = (patch: Record<string, unknown> = {}) => ({
    id: "child-1",
    kind: "canvas-video",
    status: "running",
    projectId: "canvas-1",
    nodeId: "node-1",
    segmentId: "clip-1",
    parentTaskId: "parent-1",
    createdAt: "2026-12-24T04:00:00.000Z",
    updatedAt: "2026-12-24T04:00:01.000Z",
    input: { projectId: "canvas-1", nodeId: "node-1", segmentId: "clip-1", parentTaskId: "parent-1" },
    params: { parentTaskId: "parent-1", canvasBinding: { projectId: "canvas-1", nodeId: "node-1", segmentId: "clip-1" } },
    ...patch,
});

function effectiveStatus(cache: StudioCanvasTaskCache, clipStatus = "idle", clipParentTaskId?: string) {
    const index = buildClipTaskIndex(cache.tasks as Parameters<typeof buildClipTaskIndex>[0]);
    const entry = index.latestByLocation.get(JSON.stringify(["node-1", "clip-1"]));
    const parent = clipParentTaskId ? index.activeParents.find((item) => item.taskId === clipParentTaskId) : undefined;
    const useParent = parent && (!entry || entry.parentTaskId !== parent.taskId || !["queued", "running", "loading", "awaiting_confirmation", "pending", "generating"].includes(entry.status));
    return resolveEffectiveClipStatus({ clipStatus, taskStatus: useParent ? parent.status : entry?.status || "", taskLookupComplete: true, hasVideo: false });
}

test("idle Studio clip turns running immediately from external task.* events and settles on terminal events", () => {
    const initial: StudioCanvasTaskCache = { tasks: [{ id: "old-1", kind: "canvas-video", status: "succeeded", segmentId: "clip-1", nodeId: "node-1", updatedAt: "2026-12-24T03:00:00.000Z" }], complete: true };
    const parent = projectStudioTaskEvent(initial, "task.created", taskPayload({ id: "parent-1", kind: "canvas-h3-run", status: "running", nodeId: undefined, segmentId: undefined, parentTaskId: undefined }));
    assert.equal(parent.changed, true);
    const queued = projectStudioTaskEvent(parent.next, "task.created", taskPayload({ status: "queued" }));
    assert.equal(queued.changed, true);
    assert.equal(effectiveStatus(queued.next!, "idle", "parent-1"), "queued");

    const running = projectStudioTaskEvent(queued.next, "task.updated", taskPayload({ status: "running" }));
    assert.equal(effectiveStatus(running.next!, "loading", "parent-1"), "running");
    // 仅进度更新不改变状态时不触发整集制作稿/画布回读。
    const progress = projectStudioTaskEvent(running.next, "task.updated", taskPayload({ progress: 0.42, updatedAt: "2026-12-24T04:00:05.000Z" }));
    assert.equal(progress.changed, false);
    assert.equal(progress.next?.tasks.find((row) => row.id === "child-1")?.progress, 0.42);

    // 子任务终态后后端会同时释放画布段的 parentTaskId，段卡回落到子任务终态。
    const failed = projectStudioTaskEvent(progress.next, "task.failed", taskPayload({ status: "failed" }));
    assert.equal(failed.changed, true);
    assert.equal(effectiveStatus(failed.next!, "error"), "error");
    const parentFailed = projectStudioTaskEvent(failed.next, "task.failed", taskPayload({ id: "parent-1", kind: "canvas-h3-run", status: "failed" }));
    assert.equal(effectiveStatus(parentFailed.next!, "error"), "error");
});

test("task event projectId falls back to input / params / canvasBinding so non-matching events are skipped", () => {
    assert.equal(studioTaskEventProjectId(taskPayload({ projectId: undefined })), "canvas-1");
    assert.equal(studioTaskEventProjectId({ id: "t1", params: { canvasBinding: { projectId: "canvas-2" } } }), "canvas-2");
    const otherCanvasTask = taskPayload({ projectId: "other-canvas", input: { projectId: "other-canvas" }, params: {} });
    assert.notEqual(studioTaskEventProjectId(otherCanvasTask), "canvas-1");
    const cache: StudioCanvasTaskCache = { tasks: [], complete: false };
    assert.equal(projectStudioTaskEvent(cache, "canvas.updated", taskPayload()).changed, false);
    assert.equal(projectStudioTaskEvent(undefined, "task.created", taskPayload()).changed, true);
});

test("refreshStudioLiveTaskQueries cancels stale reads and refreshes only the current episode's task and canvas inputs", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    const scope = ["http://backend", "drama"] as const;
    const production = studioProductionQuery(scope, "ep").queryKey;
    const canvas = studioEpisodeCanvasQuery(scope, "ep", "canvas").queryKey;
    const tasks = studioEpisodeKey(scope, "ep", "canvas-tasks", "canvas");
    const otherEpisodeTasks = studioEpisodeKey(scope, "other-ep", "canvas-tasks", "canvas");
    for (const key of [production, canvas, tasks, otherEpisodeTasks]) client.setQueryData(key, ["before"]);
    const inFlight: Array<{ signal: AbortSignal; resolve: (value: string[]) => void }> = [];
    const tasksObserver = new QueryObserver(client, {
        queryKey: tasks,
        queryFn: ({ signal }) => new Promise<string[]>((resolve) => inFlight.push({ signal, resolve })),
    });
    const productionObserver = new QueryObserver(client, { queryKey: production, queryFn: async () => ["fresh-production"] });
    const cleanup = [tasksObserver.subscribe(() => {}), productionObserver.subscribe(() => {})];
    try {
        const stale = tasksObserver.refetch();
        await new Promise<void>((resolve) => setImmediate(resolve));
        const refresh = refreshStudioLiveTaskQueries(client, scope, "ep", "canvas");
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(inFlight.length, 2);
        assert.equal(inFlight[0].signal.aborted, true);
        inFlight[0].resolve(["stale"]);
        inFlight[1].resolve(["fresh-task"]);
        await Promise.all([stale, refresh]);
        assert.deepEqual(client.getQueryData(tasks), ["fresh-task"]);
        assert.deepEqual(client.getQueryData(production), ["fresh-production"]);
        assert.deepEqual(client.getQueryData(otherEpisodeTasks), ["before"]);
        assert.equal(client.getQueryState(otherEpisodeTasks)?.isInvalidated, false);
    } finally {
        cleanup.forEach((unsubscribe) => unsubscribe());
        client.clear();
    }
});

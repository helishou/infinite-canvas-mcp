import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { fetchBackendGenerationLogs, fetchBackendTasks, type BackendRuntimeTask } from "@/services/backend-api";

export const CANVAS_TASK_PAGE_SIZE = 100;
export const CANVAS_TASK_POLL_MS = 15_000;
export const CANVAS_ACTIVE_TASK_STATUSES = ["running", "queued", "awaiting_confirmation"] as const;
const taskOwner = (backendUrl: string, projectId: string) => ["canvas-runtime-tasks", backendUrl, projectId] as const;

export function sortCanvasTasks(rows: BackendRuntimeTask[]) {
    return rows.sort((a, b) => (Date.parse(b.createdAt || "") || 0) - (Date.parse(a.createdAt || "") || 0));
}

/** The modal, active badge and timer use the same scoped page when their requested status matches. */
export const canvasTaskPageQuery = (backendUrl: string, projectId: string, status: string) => queryOptions({
    queryKey: [...taskOwner(backendUrl, projectId), status] as const,
    staleTime: CANVAS_ACTIVE_TASK_STATUSES.some((value) => value === status) ? CANVAS_TASK_POLL_MS : 0,
    queryFn: async ({ signal }) => {
        const result = await fetchBackendTasks({ projectId, status: status || undefined, limit: CANVAS_TASK_PAGE_SIZE }, signal);
        return (result.tasks || []).filter((row) => !row.projectId || row.projectId === projectId)
            .map((row) => row.projectId ? row : { ...row, projectId });
    },
});

export const canvasTimingLogsQuery = (backendUrl: string, projectId: string) => queryOptions({
    queryKey: ["canvas-timing-logs", backendUrl, projectId] as const,
    staleTime: CANVAS_TASK_POLL_MS,
    queryFn: async ({ signal }) => (await fetchBackendGenerationLogs({ projectId, limit: 200 }, signal)).logs || [],
});

export async function refreshCanvasTasks(client: QueryClient, backendUrl: string, projectId: string) {
    const filter = { queryKey: taskOwner(backendUrl, projectId) };
    await client.cancelQueries(filter);
    await client.invalidateQueries(filter);
}

/** Apply a committed runtime event to this backend/canvas only, before any pre-event GET can commit. */
function applyCanvasTaskEvent(client: QueryClient, backendUrl: string, task: BackendRuntimeTask & { projectId: string }) {
    const prefix = { queryKey: taskOwner(backendUrl, task.projectId) };
    const pages = client.getQueryCache().findAll(prefix);
    if (!pages.length) return;
    // cancelQueries calls retryer.cancel (and reverts state) synchronously before resolving.
    void client.cancelQueries(prefix);
    for (const page of pages) {
        const status = page.queryKey[3];
        if (typeof status !== "string") continue;
        const key = canvasTaskPageQuery(backendUrl, task.projectId, status).queryKey;
        const rows = client.getQueryData<BackendRuntimeTask[]>(key);
        if (!rows || !page.isActive()) {
            // An event alone is not a complete first page, nor does it freshen an inactive page.
            void client.invalidateQueries({ queryKey: key, exact: true });
            continue;
        }
        const previous = rows.find((row) => row.id === task.id);
        if (previous?.updatedAt && task.updatedAt && previous.updatedAt > task.updatedAt) continue;
        const other = rows.filter((row) => row.id !== task.id);
        if (!status || status === task.status) {
            client.setQueryData(key, sortCanvasTasks([...other, { ...previous, ...task }]).slice(0, CANVAS_TASK_PAGE_SIZE));
        } else if (previous) {
            client.setQueryData(key, other);
        }
    }
}

const subscriptions = new WeakMap<QueryClient, Map<string, { references: number; stop: () => void }>>();

/** One listener per backend and query cache, even when several task or timing views are open. */
export function subscribeCanvasTaskEvents(client: QueryClient, backendUrl: string) {
    let backends = subscriptions.get(client);
    if (!backends) { backends = new Map(); subscriptions.set(client, backends); }
    let listener = backends.get(backendUrl);
    if (!listener) {
        const readEvent = (event: Event) => {
            const { type, payload } = (event as CustomEvent<{ type?: string; payload?: BackendRuntimeTask }>).detail || {};
            if (!type?.startsWith("task.") || !payload?.projectId || !payload.id || !payload.status) return;
            applyCanvasTaskEvent(client, backendUrl, { ...payload, projectId: payload.projectId });
            if (payload.status === "succeeded" || payload.status === "failed" || payload.status === "cancelled") {
                // The media log has its own identity; a task event only invalidates its projection.
                const filter = { queryKey: canvasTimingLogsQuery(backendUrl, payload.projectId).queryKey, exact: true };
                void client.cancelQueries(filter).then(() => client.invalidateQueries(filter));
            }
        };
        window.addEventListener("backend-event", readEvent);
        listener = { references: 0, stop: () => window.removeEventListener("backend-event", readEvent) };
        backends.set(backendUrl, listener);
    }
    listener.references++;
    return () => {
        if (--listener.references > 0) return;
        listener.stop();
        backends.delete(backendUrl);
    };
}

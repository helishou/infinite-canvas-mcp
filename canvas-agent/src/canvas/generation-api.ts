export const CANVAS_GENERATION_PATH = "/canvas/generation" as const;
/** 一次请求提交多个 Clip 的 H3 任务：避免 N 段各发一次请求、各自解析整张画布。 */
export const CANVAS_GENERATION_BATCH_PATH = "/canvas/generation/batch" as const;
export const H3_EXECUTION_PREVIEW_PATH = "/canvas/generation/h3-preview" as const;
export const CANVAS_LOOP_PREPARE_PATH = "/canvas/generation/prepare-loop" as const;
export const CANVAS_TASKS_PATH = "/tasks" as const;
export const CANVAS_TASK_ROUTE = `${CANVAS_TASKS_PATH}/:id` as const;
export const CANVAS_TASK_ACTIONS = ["cancel", "reclaim", "retry"] as const;

export type CanvasTaskAction = (typeof CANVAS_TASK_ACTIONS)[number];

export function canvasTaskPath(id: string) {
    return `${CANVAS_TASKS_PATH}/${encodeURIComponent(id)}`;
}
export function h3ConfirmationPath(id: string) {
    return `${canvasTaskPath(id)}/h3-confirmation`;
}

export function canvasTaskActionPath(id: string, action: CanvasTaskAction) {
    return `${canvasTaskPath(id)}/${action}`;
}

export function canvasTaskActionRoute(action: CanvasTaskAction) {
    return `${CANVAS_TASK_ROUTE}/${action}`;
}

export const GENERATION_API_CONTRACT_VERSION = 2;
export const CANVAS_TASK_STATUS_ROUTE = `${CANVAS_TASK_ROUTE}/status` as const;
export const H3_CONFIRMATION_ROUTE = `${CANVAS_TASK_ROUTE}/h3-confirmation` as const;
export function canvasTaskStatusPath(id: string) { return canvasTaskPath(id) + "/status"; }
export function canvasTaskReceiptPath(id: string) { return canvasTaskPath(id) + "?view=receipt"; }

export type CanvasTaskQuery = {
    projectId?: string; nodeIds?: string[]; segmentIds?: string[];
    scope?: "all" | "canvas" | "image" | "video"; status?: string; kind?: string; model?: string;
    taskId?: string; taskIds?: string[]; limit?: number; offset?: number; summary?: boolean;
};
export function canvasTaskListPath(options: CanvasTaskQuery = {}) {
    const query = new URLSearchParams();
    for (const key of ["status", "kind", "model", "scope", "projectId", "nodeIds", "segmentIds", "taskId", "taskIds", "limit", "offset", "summary"] as const) {
        const value = options[key];
        if (Array.isArray(value) ? value.length : value) query.set(key, Array.isArray(value) ? value.join(",") : String(value));
    }
    return CANVAS_TASKS_PATH + (query.size ? "?" + query : "");
}

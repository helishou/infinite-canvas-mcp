import { canvasTaskActionPath } from "@basketikun/canvas-agent/generation-api";
import type { H3ReleasedBinding } from "@basketikun/canvas-agent/generation-contract";
import type { CanvasPluginAi, LocalH3Task } from "@/types/canvas-plugin";
import { fetchBackendTaskStatus, request } from "../backend-api";

/** Stop and reconcile strictly against the local Backend, never a live engine preview. */
export function canvasH3TaskControl(projectId: string): Pick<CanvasPluginAi, "getCanvasH3TaskStatus" | "cancelCanvasH3Task"> {
    return {
        getCanvasH3TaskStatus: async (id) => {
            const { task } = await fetchBackendTaskStatus(id);
            if (task?.id !== id || !task.status) throw new Error("未收到原 H3 任务的状态");
            return task;
        },
        cancelCanvasH3Task: async (id, binding) => {
            const data = await request<{ task?: Pick<LocalH3Task, "id" | "status">; releasedBinding?: H3ReleasedBinding }>(
                "POST", canvasTaskActionPath(id, "cancel"), binding ? { binding: { ...binding, projectId } } : undefined,
            );
            const released = data.releasedBinding;
            if (released && binding && released.taskId === id && released.projectId === projectId
                && released.nodeId === binding.nodeId && released.segmentId === binding.segmentId) return { id, status: "binding_released" };
            if (!data.task) throw new Error("未收到 H3 任务的停止回执");
            return data.task;
        },
    };
}

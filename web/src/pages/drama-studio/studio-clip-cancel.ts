import type { BackendRuntimeTask } from "@/services/backend-api";
import type { StudioClipMedia } from "./use-studio-data";
import { findSegmentTarget } from "./studio-segment-targets";

const active = (task: BackendRuntimeTask) => task.status === "running" || task.status === "queued";
type OwnerField = "projectId" | "nodeId" | "segmentId" | "parentTaskId";

function taskOwnerClaims(task: BackendRuntimeTask, field: OwnerField) {
    const values = [task[field], task.input?.[field], task.params?.[field]];
    return new Set(values.filter((value): value is string => typeof value === "string" && Boolean(value)));
}
function taskOwnerField(task: BackendRuntimeTask, field: OwnerField) {
    const claims = taskOwnerClaims(task, field);
    return claims.size === 1 ? [...claims][0] : "";
}

export type StudioClipStopIntent = {
    projectId: string;
    nodeId: string;
    segmentId: string;
    childTaskId: string;
};
export type StudioClipStopTarget = { taskId: string; batch: boolean; plannedClips?: number; scope: "parent" | "child" };

export function studioClipStopIntent(
    projectId: string, productionSegmentId: string, clipGroups: unknown, clips: readonly StudioClipMedia[],
): StudioClipStopIntent | undefined {
    const formal = findSegmentTarget({ clipGroups }, productionSegmentId, "panel");
    const matches = formal
        ? clips.filter(clip => clip.nodeId === formal.nodeId && clip.id === formal.segmentId)
        : clips.filter(clip => clip.targetId === productionSegmentId);
    if (!projectId || matches.length !== 1) return;
    const clip = matches[0];
    if (!clip.nodeId || !clip.id || !clip.canvasTaskId) return;
    return { projectId, nodeId: clip.nodeId, segmentId: clip.id, childTaskId: clip.canvasTaskId };
}

type ReadTasks = (taskId: string, summary: boolean) => Promise<readonly BackendRuntimeTask[]>;

/** Revalidate the selected Clip's runtime identity. Never replace it with another active task. */
export async function verifyStudioClipStopTarget(intent: StudioClipStopIntent, readTasks: ReadTasks): Promise<StudioClipStopTarget | undefined> {
    const children = await readTasks(intent.childTaskId, true);
    if (children.length !== 1) return;
    const child = children[0];
    if (child.id !== intent.childTaskId || taskOwnerField(child, "projectId") !== intent.projectId) return;
    if (child.kind === "canvas-h3-run") {
        const exact = await readTasks(child.id, false);
        return exact.length === 1 ? verifyParent(intent, exact[0], child.id, true) : undefined;
    }
    if (child.kind !== "canvas-video"
        || taskOwnerField(child, "nodeId") !== intent.nodeId || taskOwnerField(child, "segmentId") !== intent.segmentId) return;

    const parentId = taskOwnerField(child, "parentTaskId");
    if (!parentId) {
        // Contradictory parent claims must not silently turn a batch task into a single task.
        if (taskOwnerClaims(child, "parentTaskId").size) return;
        if (active(child)) return { taskId: child.id, batch: false, scope: "child" };
        return;
    }
    const parents = await readTasks(parentId, false);
    if (parents.length !== 1) return;
    return verifyParent(intent, parents[0], parentId);
}

function verifyParent(intent: StudioClipStopIntent, parent: BackendRuntimeTask, parentId: string, requirePlan = false): StudioClipStopTarget | undefined {
    if (parent.id !== parentId || parent.kind !== "canvas-h3-run" || (!active(parent) && parent.status !== "awaiting_confirmation")
        || taskOwnerField(parent, "projectId") !== intent.projectId) return;
    const runPlan = parent.input?.runPlan as { plans?: unknown } | undefined;
    const result = parent.result as { plans?: unknown } | null | undefined;
    const plans = Array.isArray(runPlan?.plans) ? runPlan.plans : Array.isArray(result?.plans) ? result.plans : undefined;
    if (requirePlan && !plans) return;
    if (plans && !plans.some(plan => plan?.nodeId === intent.nodeId && plan?.segmentId === intent.segmentId)) return;
    return { taskId: parent.id, batch: !plans || plans.length > 1, plannedClips: plans?.length, scope: "parent" };
}

type StudioStopReceipt = { id?: unknown; status?: unknown; stopAfterCurrent?: unknown };

export async function settleStudioClipStop(
    taskId: string,
    receipt: StudioStopReceipt | undefined,
    readStatus: (taskId: string) => Promise<StudioStopReceipt | undefined>,
): Promise<"cancelled" | "already_terminal" | "legacy_pending"> {
    if (receipt?.id !== taskId) throw new Error("后端未返回原任务的停止回执");
    if (receipt.status === "cancelled") return "cancelled";
    if (receipt.status === "succeeded" || receipt.status === "failed") return "already_terminal";
    // Read Backend's own persisted state; don't contact the engine or take an old HTTP 200 as proof.
    const current = await readStatus(taskId);
    if (current?.id !== taskId) throw new Error("无法核对原任务的停止状态");
    if (current.status === "cancelled") return "cancelled";
    if (current.status === "succeeded" || current.status === "failed") return "already_terminal";
    if (receipt.status === "running" && receipt.stopAfterCurrent === true && current.status === "running") return "legacy_pending";
    throw new Error("Backend 尚未取消此任务，当前任务状态：" + String(current.status ?? "未知"));
}

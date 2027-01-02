import { h3StopBindingSchema } from "@basketikun/canvas-agent/generation-contract";
import { isH3NodeType } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import type { RuntimeTask } from "../db.js";
import type { Stores } from "../stores/types.js";
import { effectiveCanvasNodeType } from "./image-references.js";
import { recordOf } from "./h3-run-input.js";
import type { CanvasOperation } from "./project-ops.js";

const active = new Set(["queued", "loading", "awaiting_confirmation"]);
const changed = () => Object.assign(new Error("Clip 的任务绑定已变化，未停止或重投其他任务"), { code: "TASK_BINDING_CHANGED" });

/** A missing parent row is not a cancelled task. Release only the observed orphan Clip via normal revisioned ops. */
export function checkH3StopBinding(stores: Stores, taskId: string, task: RuntimeTask | null, input: unknown) {
    const parsed = h3StopBindingSchema.safeParse(input);
    if (!parsed.success) throw changed();
    const { projectId, nodeId, segmentId, childTaskId, scope } = parsed.data;
    if (scope !== "child" && task && (task.kind !== "canvas-h3-run" || task.input?.projectId !== projectId)) throw changed();
    const project = stores.projects.get(projectId);
    const node = Array.isArray(project?.nodes) ? project.nodes.map(recordOf).find(n => n.id === nodeId) : undefined;
    const meta = recordOf(node?.metadata);
    const segments = Array.isArray(meta.segments) ? meta.segments.map(recordOf) : [];
    const clip = segments.find(s => s.id === segmentId);
    if (!project || !node || !isH3NodeType(effectiveCanvasNodeType(node)) || !clip) throw changed();
    // The child path must match the observed Clip at the commit boundary. A
    // missing child is not an orphan-parent release, and no implicit promotion.
    if (scope === "child") {
        if (!task || task.kind === "canvas-h3-run" || taskId !== childTaskId || String(clip.runtimeTaskId || "") !== childTaskId) throw changed();
        const binding = recordOf(task.params?.canvasBinding);
        const taskProjectId = String(task.projectId || task.input?.projectId || binding.projectId || "");
        const taskNodeId = String(task.nodeId || task.input?.nodeId || binding.nodeId || "");
        const taskSegmentId = String(task.segmentId || task.input?.segmentId || binding.segmentId || "");
        if (taskProjectId !== projectId || taskNodeId !== nodeId || taskSegmentId !== segmentId) throw changed();
        const parent = String(task.parentTaskId || task.params?.parentTaskId || "");
        if (parent && parent !== String(clip.parentTaskId || "")) throw changed();
        return;
    }
    // Normal terminal races can be rechecked locally. No binding is mutated in that case.
    if (task && ["succeeded", "failed", "cancelled"].includes(task.status)) return;
    if (clip.parentTaskId !== taskId && !(clip.status === "awaiting_confirmation" && clip.runtimeTaskId === taskId)) throw changed();
    if (task && scope === "parent" && childTaskId !== taskId && String(clip.runtimeTaskId || "") !== childTaskId) throw changed();
    if (task) return;

    // Never detach a still-owned child or abandon a pending first-pass decision.
    if (!["loading", "queued"].includes(String(clip.status)) || String(clip.runtimeTaskId || "") !== childTaskId) throw changed();
    const child = childTaskId && stores.tasks.get(childTaskId);
    if (child && !["succeeded", "cancelled", "failed"].includes(child.status)) throw changed();
    const operations: CanvasOperation[] = [{
        type: "update_h3_segment", nodeId, segmentId,
        expectedFields: { parentTaskId: taskId, runtimeTaskId: clip.runtimeTaskId, status: clip.status },
        patch: { status: "idle", parentTaskId: "", runtimeTaskId: "", progress: 0 },
        patchDelete: ["errorDetails", "failureLayer"],
    }];
    if (meta.runtimeTaskId === taskId) {
        const next = segments.find(s => s !== clip && active.has(String(s.status)) && (s.parentTaskId || s.runtimeTaskId));
        operations.push({ type: "update_node", id: nodeId, metadata: {
            status: next?.status || "idle", runtimeTaskId: next?.parentTaskId || next?.runtimeTaskId || "",
            runProgress: next?.progress || 0, cancelRequested: false,
        } });
    }
    stores.projects.applyOperations(projectId, Number(project.revision || 0), operations, {
        runtimeWrite: true, source: { clientId: "task:h3-orphan", kind: "task", label: "解除失效 H3 任务绑定" },
    });
    return { taskId, projectId, nodeId, segmentId };
}

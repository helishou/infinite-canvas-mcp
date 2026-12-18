import { h3MotionContextEdge, recordOf, type H3Segment } from "../../canvas/h3-run-input.js";
import { segmentExecutionTargets, type SegmentExecutionOwner } from "../segment-execution.js";

/** Null proves independence. Missing entries must not authorize a run. */
type SegmentVideoDependency = {
    previousSegmentId: string;
    previousCanvasSegmentId: string;
    previousActive: boolean;
    previousReady: boolean;
};
export type SegmentVideoDependencies = ReadonlyMap<string, SegmentVideoDependency | null>;

/** The prior physical Clip in the same H3 node owns the outgoing switch.
 * Episode indexes are display order, so they cannot identify this edge. */
export function readSegmentVideoDependencies(nodes: unknown, owner: SegmentExecutionOwner,
    defaults: Record<string, unknown>, isTaskActive: (id: string) => boolean): SegmentVideoDependencies {
    const targets = segmentExecutionTargets(nodes, owner);
    const result = new Map<string, SegmentVideoDependency | null>();
    const byNode = new Map<string, WeakMap<H3Segment, H3Segment | undefined>>();
    for (const target of targets.values()) {
        const metadata = recordOf(target.node.metadata);
        let predecessors = byNode.get(target.nodeId);
        if (!predecessors) {
            const clips = Array.isArray(metadata.segments) ? metadata.segments as H3Segment[] : [];
            predecessors = new WeakMap();
            clips.forEach((clip, index) => { if (clip && typeof clip === "object") predecessors!.set(clip, clips[index - 1]); });
            byNode.set(target.nodeId, predecessors);
        }
        if (!predecessors.has(target.clip)) continue;
        const previous = predecessors.get(target.clip);
        if (!previous) { result.set(target.targetId, null); continue; }
        const motion = h3MotionContextEdge(previous, target.clip, {}, metadata, defaults).enabled;
        if (!motion && previous.tailFrameContinuation !== true && previous.videoContinuation !== true) {
            result.set(target.targetId, null);
            continue;
        }
        const previousSegmentId = String(recordOf(previous.productionClipProjection).targetId || "");
        const previousCanvasSegmentId = String(previous.id || "");
        const previousTarget = targets.get(previousSegmentId);
        const ownsPrevious = !previousSegmentId || (previousTarget?.nodeId === target.nodeId && previousTarget?.clip === previous);
        const previousReady = ownsPrevious && Boolean(previousCanvasSegmentId) && previous.inputOutdated !== true
            && previous.firstPassReady !== true && (motion ? Boolean(previous.resultStorageKey) : Boolean(previous.result));
        const previousActive = [previous.runtimeTaskId, previous.runtimeRunId, previous.parentTaskId]
            .some(id => typeof id === "string" && id !== "" && isTaskActive(id));
        result.set(target.targetId, { previousSegmentId, previousCanvasSegmentId, previousReady, previousActive });
    }
    return result;
}

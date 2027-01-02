import { h3PreviousClip, unverifiedFormalHistoryTake, type H3BoundaryIndex } from "../../canvas/h3-boundary-source.js";
import { h3MotionContextEdge, recordOf, type H3Segment } from "../../canvas/h3-run-input.js";
import { segmentExecutionTargets, type SegmentExecutionOwner } from "../segment-execution.js";

/** Null proves independence. Missing entries must not authorize a run. */
export type SegmentVideoDependency = {
    previousSegmentId: string;
    previousCanvasSegmentId: string;
    previousActive: boolean;
    previousReady: boolean;
    /** The actual incoming edge consumes native latent continuation. */
    motionContext?: true;
    /** Available only for a media edge with an exact, currently selected take. */
    previousCompletionTime?: () => number | undefined;
};
export type SegmentVideoDependencies = ReadonlyMap<string, SegmentVideoDependency | null>;

/** The prior physical Clip in the same H3 node owns the outgoing switch.
 * Episode indexes are display order, so they cannot identify this edge. */
export function readSegmentVideoDependencies(nodes: unknown, owner: SegmentExecutionOwner,
    defaults: Record<string, unknown>, isTaskActive: (id: string) => boolean,
    selectedCompletionTime?: (nodeId: string, clipId: string, logId: string, storageKey: string) => number | undefined, h3BoundaryIndex?: H3BoundaryIndex): SegmentVideoDependencies {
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
        const physical = predecessors.get(target.clip);
        const dependency = h3PreviousClip({ nodes, h3BoundaryIndex }, target.nodeId, String(target.clip.id), physical);
        const motion = physical ? h3MotionContextEdge(physical, target.clip, {}, metadata, defaults).enabled : false;
        const previous = motion ? physical : dependency.previous;
        const sourceNodeId = motion ? target.nodeId : dependency.nodeId;
        if (!previous) { result.set(target.targetId, null); continue; }
        if (!motion && previous.tailFrameContinuation !== true && previous.videoContinuation !== true) {
            result.set(target.targetId, null);
            continue;
        }
        const previousSegmentId = String(recordOf(previous.productionClipProjection).targetId || "");
        const previousCanvasSegmentId = String(previous.id || "");
        const previousTarget = targets.get(previousSegmentId);
        const ownsPrevious = !previousSegmentId || (previousTarget?.nodeId === sourceNodeId && previousTarget?.clip.id === previous.id);
        // An archived selected take is a usable media reference for tail frame and
        // video continuation whatever its editorial freshness: an edited prompt,
        // a failed retry or a take restored from an older version leave real media
        // bytes behind. Native latent resume (Motion Context) still needs the exact
        // current inputs, so it keeps the strict test. The planner verifies that the
        // referenced archive actually exists.
        const previousReady = ownsPrevious && Boolean(previousCanvasSegmentId) && previous.firstPassReady !== true
            && Boolean(previous.resultStorageKey || previous.result)
            && (motion ? previous.inputOutdated !== true && !unverifiedFormalHistoryTake(previous) : true);
        const previousActive = [previous.runtimeTaskId, previous.runtimeRunId, previous.parentTaskId]
            .some(id => typeof id === "string" && id !== "" && isTaskActive(id));
        const logId = typeof previous.generationLogId === "string" ? previous.generationLogId : "";
        const storageKey = String(previous.resultStorageKey || "");
        // A recent MP4 is sufficient evidence for a media edge, never a
        // substitute for the exact resume seed required by native Motion Context.
        result.set(target.targetId, {
            previousSegmentId, previousCanvasSegmentId, previousReady, previousActive,
            ...(motion ? { motionContext: true } : {}),
            ...(!motion && previousReady && logId && storageKey && selectedCompletionTime
                ? { previousCompletionTime: () => selectedCompletionTime(sourceNodeId, previousCanvasSegmentId, logId, storageKey) }
                : {}),
        });
    }
    return result;
}

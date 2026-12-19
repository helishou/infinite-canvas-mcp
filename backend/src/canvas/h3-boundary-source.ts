import { isOwnedH3ExecutionNode, type SegmentExecutionOwner } from "@basketikun/canvas-agent/drama/segment-execution-targets";
import { recordOf, type H3Segment } from "./h3-run-input.js";

export type H3FormalBoundary = { from: string; to: string; tailFrame: boolean; videoContinuation: boolean };
type ClipLocation = { nodeId: string; segmentId: string };
export type H3BoundaryIndex = Record<string, {
    source?: ClipLocation;
    sourceClipNumber?: number;
    tailFrame: boolean;
    videoContinuation: boolean;
}>;
export const h3BoundaryKey = (nodeId: string, segmentId: string) => JSON.stringify([nodeId, segmentId]);

/** Resolve formal Clip edges by owner target ID, not by H3 node adjacency or canvas order. */
export function indexH3Boundaries(project: Record<string, unknown>, edges: readonly H3FormalBoundary[], owner?: SegmentExecutionOwner): H3BoundaryIndex {
    const locations = new Map<string, ClipLocation[]>();
    for (const node of records(project.nodes)) {
        if (recordOf(node.metadata).productionArchiveLabel || (owner && !isOwnedH3ExecutionNode(node, owner))) continue;
        for (const segment of records(recordOf(node.metadata).segments)) {
            const target = String(recordOf(segment.productionClipProjection).targetId || "");
            if (!target || !node.id || !segment.id) continue;
            const values = locations.get(target) ?? [];
            values.push({ nodeId: String(node.id), segmentId: String(segment.id) });
            locations.set(target, values);
        }
    }
    const index: H3BoundaryIndex = {};
    for (const [offset, edge] of edges.entries()) {
        const sources = locations.get(edge.from);
        for (const destination of locations.get(edge.to) ?? []) {
            index[h3BoundaryKey(destination.nodeId, destination.segmentId)] = {
                sourceClipNumber: offset + 1,
                source: sources?.length === 1 ? sources[0] : undefined,
                tailFrame: edge.tailFrame,
                videoContinuation: edge.videoContinuation,
            };
        }
    }
    return index;
}

function records(value: unknown) {
    return Array.isArray(value) ? value.map(recordOf) : [];
}

/** Previous frozen runs and unowned H3 clips retain their physical-neighbor contract. */
export function h3PreviousClip(project: Record<string, unknown>, nodeId: string, segmentId: string, local?: H3Segment) {
    const edge = (project.h3BoundaryIndex as H3BoundaryIndex | undefined)?.[h3BoundaryKey(nodeId, segmentId)];
    if (!edge) return { nodeId, sourceClipNumber: undefined, previous: local, formal: false as const };
    const source = edge.source;
    const sourceNode = source && records(project.nodes).find(node => node.id === source.nodeId);
    const clip = source && records(recordOf(sourceNode?.metadata).segments).find(item => item.id === source.segmentId);
    // Keep an enabled but unresolved dependency visible. Falling back to an unrelated
    // neighbor or treating it as disabled makes the UI lie and can feed the wrong take.
    const fallback = edge.tailFrame || edge.videoContinuation ? {} : undefined;
    return { nodeId: source?.nodeId ?? nodeId, formal: true as const, sourceClipNumber: edge.sourceClipNumber,
        previous: (clip || fallback) ? { ...clip, tailFrameContinuation: edge.tailFrame, videoContinuation: edge.videoContinuation } as H3Segment : undefined };
}

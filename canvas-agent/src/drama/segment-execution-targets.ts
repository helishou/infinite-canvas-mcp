const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
const str = (value: unknown) => typeof value === "string" ? value : "";

// H3 节点类型前缀（与前端 isH3Node / node-definition.ts 保持一致）
const H3_NODE_TYPE_PATTERN = /^minimax|^smart-minimax/;

/** 识别 H3 节点（含历史 smart-minimax 变体）。 */
export function isH3CanvasNode(node: Record<string, unknown> | null | undefined): boolean {
    if (!node) return false;
    return H3_NODE_TYPE_PATTERN.test(String(node.type || ""));
}

export type SegmentExecutionOwner = { kind: "episode" | "canvas"; id: string };
export type SegmentExecutionTarget = { targetId: string; nodeId: string; segmentId: string; taskId: string; parentTaskId: string; nodeTaskId: string };

/** The production owner and archive gate apply before resolving task or receipt identity. */
export function isOwnedH3ExecutionNode(node: Record<string, unknown>, owner: SegmentExecutionOwner): boolean {
    return !object(node.metadata).productionArchiveLabel && isH3ProductionNodeForOwner(node, owner);
}

/** Archive history can retain same-owner nodes even though execution excludes them. */
export function isH3ProductionNodeForOwner(node: Record<string, unknown>, owner: SegmentExecutionOwner): boolean {
    if (!isH3CanvasNode(node)) return false;
    const metadata = object(node.metadata);
    return (!metadata.productionOwnerKind || metadata.productionOwnerKind === owner.kind)
        && (!metadata.productionOwnerId || metadata.productionOwnerId === owner.id);
}

/** Resolve the Clip and its execution identity together: a later copy cannot supply
 * the prompt, references or media for another Clip's live task. Bare physical IDs
 * are only for legacy canvas summaries without a formal source. */
export function segmentExecutionIndex(nodes: unknown, owner: SegmentExecutionOwner,
    options: { targetIds?: ReadonlySet<string>; allowUnprojected?: boolean } = {}) {
    const byTarget = new Map<string, SegmentExecutionTarget & { clip: Record<string, unknown>; node: Record<string, unknown> }>();
    const ambiguous = new Set<string>();
    const locations = new Map<string, number>();
    const locationKey = (nodeId: string, segmentId: string) => JSON.stringify([nodeId, segmentId]);
    for (const node of rows(nodes)) {
        if (!isOwnedH3ExecutionNode(node, owner)) continue;
        const metadata = object(node.metadata), nodeId = str(node.id);
        if (!nodeId) continue;
        for (const clip of rows(metadata.segments)) {
            const segmentId = str(clip.id);
            if (!segmentId) continue;
            const address = locationKey(nodeId, segmentId);
            locations.set(address, (locations.get(address) || 0) + 1);
            const targetId = str(object(clip.productionClipProjection).targetId) || (options.allowUnprojected ? segmentId : "");
            if (!targetId || ambiguous.has(targetId) || (options.targetIds && !options.targetIds.has(targetId))) continue;
            if (byTarget.has(targetId)) { byTarget.delete(targetId); ambiguous.add(targetId); continue; }
            byTarget.set(targetId, { targetId, nodeId, segmentId, clip, node, taskId: str(clip.runtimeTaskId) || str(clip.runtimeRunId),
                parentTaskId: str(clip.parentTaskId), nodeTaskId: str(metadata.runtimeTaskId) });
        }
    }
    // The exact editor/runtime address must be unambiguous as well, even if
    // malformed rows sharing that address claim two different production IDs.
    for (const [targetId, { nodeId, segmentId }] of byTarget) {
        if (locations.get(locationKey(nodeId, segmentId)) === 1) continue;
        byTarget.delete(targetId);
        ambiguous.add(targetId);
    }
    return { byTarget, ambiguous };
}

export function segmentExecutionTargets(...args: Parameters<typeof segmentExecutionIndex>) {
    return segmentExecutionIndex(...args).byTarget;
}

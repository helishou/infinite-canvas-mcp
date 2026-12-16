import { isH3CanvasNode, isH3ProductionNodeForOwner, segmentExecutionIndex } from "@basketikun/canvas-agent/drama/segment-execution-targets";
import type { LegacyH3Segment } from "./studio-legacy-history";

type Row = Record<string, unknown>;
const object = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : [];
const text = (value: unknown) => typeof value === "string" ? value : "";

/** Current Studio Clips have the same binding identity and eligibility as a production dispatch. */
export function studioLiveClipIndex(nodes: unknown, episodeId: string, draft?: Row) {
    const segments = object(object(draft?.director).source).segments;
    const groups = Array.isArray(segments) ? segments : rows(draft?.clipGroups);
    const targetIds = Array.isArray(segments) || groups.length
        ? new Set(groups.map(group => text(group?.id)).filter(Boolean))
        : undefined;
    return segmentExecutionIndex(nodes, { kind: "episode", id: episodeId }, {
        targetIds, allowUnprojected: Boolean(draft) && !Array.isArray(segments),
    });
}

export function requireStudioLiveClip(index: ReturnType<typeof studioLiveClipIndex>, targetId: string) {
    const target = index.byTarget.get(targetId);
    if (target) return target;
    if (index.ambiguous.has(targetId)) throw new Error("本段关联了多个画布 Clip，无法安全定位。请先确认画布绑定");
    throw new Error("该段尚未同步到本集画布 H3 节点，请先在画布中打开本集");
}

/** History stays read-only and separate from current card/task/editor selection. */
export function studioClipHistoryRows(nodes: unknown, episodeId: string): LegacyH3Segment[] {
    return rows(nodes).flatMap(node => {
        const nodeId = text(node.id);
        if (!nodeId || !isH3ProductionNodeForOwner(node, { kind: "episode", id: episodeId })) return [];
        const meta = object(node.metadata);
        return rows(meta.segments).map(segment => ({ nodeId, segment, archived: Boolean(meta.productionArchiveLabel) }));
    });
}

export function uniqueClipMediaByTarget<T extends { targetId?: string }>(clips: readonly T[]) {
    const unique = new Map<string, T>(), ambiguous = new Set<string>();
    for (const clip of clips) {
        const id = clip.targetId;
        if (!id || ambiguous.has(id)) continue;
        if (unique.has(id)) { unique.delete(id); ambiguous.add(id); }
        else unique.set(id, clip);
    }
    return unique;
}


/** Node-less legacy task receipts count all physical contenders, including archived/foreign copies. */
export function studioPhysicalClipIdCounts(nodes: unknown) {
    const counts = new Map<string, number>();
    for (const node of rows(nodes)) {
        if (!isH3CanvasNode(node)) continue;
        for (const clip of rows(object(node.metadata).segments)) {
            const id = text(clip.id);
            if (id) counts.set(id, (counts.get(id) || 0) + 1);
        }
    }
    return counts;
}

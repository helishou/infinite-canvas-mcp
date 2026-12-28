import type { CanvasConnection, CanvasNodeData, Position } from "@/types/canvas";
import { nodeBounds } from "./canvas-node-geometry";
import type { CanvasClipboard } from "./canvas-clipboard";

export function copyCanvasSelection(
    nodes: CanvasNodeData[],
    connections: CanvasConnection[],
    selected: ReadonlySet<string>,
    canReference: (node: CanvasNodeData) => boolean,
): CanvasClipboard {
    const byId = new Map(nodes.map(node => [node.id, node]));
    const copyable=new Set(nodes.filter(node=>selected.has(node.id)&&!node.metadata?.sharedAssetHistoricalAlias).map(node=>node.id));
    return {
        nodes: nodes.filter(node => copyable.has(node.id)).map(node => ({
            ...node,
            position: { ...node.position },
            metadata: node.metadata ? structuredClone(node.metadata) : undefined,
        })),
        connections: connections.filter(edge => {
            if (!copyable.has(edge.toNodeId)) return false;
            if (copyable.has(edge.fromNodeId)) return true;
            const input = byId.get(edge.fromNodeId);
            return input && canReference(input);
        }).map(edge => ({ ...edge })),
    };
}

/** Rebind groups and incoming references to a fresh copy. Old payloads may contain outgoing edges. */
export function pasteCanvasSelection(
    clipboard: CanvasClipboard,
    currentNodes: CanvasNodeData[],
    canReference: (node: CanvasNodeData) => boolean,
    place: (size: { width: number; height: number }) => Position,
): CanvasClipboard {
    clipboard={...clipboard,nodes:clipboard.nodes.filter(node=>!node.metadata?.sharedAssetHistoricalAlias)};
    if (!clipboard.nodes.length) return { nodes: [], connections: [] };
    const bounds = nodeBounds(clipboard.nodes);
    const placement = place({ width: bounds.right - bounds.left, height: bounds.bottom - bounds.top });
    const dx = placement.x - bounds.left;
    const dy = placement.y - bounds.top;
    const idMap = new Map(clipboard.nodes.map((node, index) =>
        [node.id, `${node.type}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`]));
    const copiedById = new Map(clipboard.nodes.map(node => [node.id, node]));
    const nodes = clipboard.nodes.map(node => {
        const metadata = node.metadata ? structuredClone(node.metadata) : undefined;
        if (metadata?.groupId) metadata.groupId = idMap.get(metadata.groupId);
        if (node.type === "group" && Array.isArray(metadata?.groupSlots)) {
            // Slot IDs are a second membership representation. Old IDs can still
            // resolve on a same-canvas paste, silently linking the copy to originals.
            const copiedSlots = new Set<string>();
            for (const id of metadata.groupSlots) {
                const member = copiedById.get(id);
                if (!member || member === node || member.type === "group") continue;
                const copyId = idMap.get(id);
                if (copyId) copiedSlots.add(copyId);
            }
            metadata.groupSlots = [...copiedSlots];
        }
        return {
            ...node,
            id: idMap.get(node.id)!,
            title: node.title.endsWith(" Copy") ? node.title : node.title + " Copy",
            position: { x: node.position.x + dx, y: node.position.y + dy },
            metadata,
        };
    });
    const byId = new Map(currentNodes.map(node => [node.id, node]));
    const connections = clipboard.connections.flatMap((edge, index) => {
        const toNodeId = idMap.get(edge.toNodeId);
        if (!toNodeId) return [];
        const fromCopy = idMap.get(edge.fromNodeId);
        if (!fromCopy) {
            const input = byId.get(edge.fromNodeId);
            if (!input || !canReference(input)) return [];
        }
        return [{
            ...edge,
            id: `conn-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
            fromNodeId: fromCopy || edge.fromNodeId,
            toNodeId,
        }];
    });
    return { nodes, connections };
}

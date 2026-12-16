import { constrainToLockedGroup, findGroupDropTarget, snapNodesIntoGroup } from "./canvas-node-geometry";
import type { CanvasDragTargets } from "./canvas-node-drag";
import { orderedGroupColumnCount, orderedGroupDisplaySlots, orderedGroupMemberBounds } from "./ordered-group";
import type { CanvasNodeData, Position } from "@/types/canvas";

/** The same hit test drives the preview and the drop. No second geometry pass
 * can accidentally assign a free node to a locked group. */
export function buildCanvasNodeDragCommit(targets: CanvasDragTargets, positions: ReadonlyMap<string, Position>): CanvasNodeData[] {
    const { nodes, hasMovedGroup, orderedSlots, lockedParents, orderedParents } = targets;
    const target = findGroupDropTarget(targets, positions);
    const free = new Set<string>();
    const departed = new Set<CanvasNodeData>();
    const moved = nodes.map(node => {
        const position = positions.get(node.id);
        if (!position) return node;
        const locked = lockedParents.get(node.id);
        // Locked members can move with their frame. Otherwise only an in-group
        // slot swap or insert may move a locked ordered member.
        if (locked && !positions.has(locked.id)) {
            return locked.metadata?.orderedGroup ? node : constrainToLockedGroup({ ...node, position }, locked);
        }
        if (hasMovedGroup) {
            // Translate the frame and its members without reassigning membership.
            // Materialize missing legacy slots only on a moving group.
            const slots = orderedSlots.get(node.id);
            if (slots && !node.metadata?.groupSlots?.length) {
                return { ...node, position, metadata: { ...node.metadata, groupSlots: slots } };
            }
            return { ...node, position };
        }
        free.add(node.id);
        const source = orderedParents.get(node.id);
        if (source) departed.add(source);
        if (!target && node.metadata?.groupId) return { ...node, position, metadata: { ...node.metadata, groupId: undefined } };
        return { ...node, position };
    });
    const grouped = target ? snapNodesIntoGroup(free, moved, target) : moved;
    if (!departed.size) return grouped;

    // Resolve the members once per affected group, not once per canvas node.
    const replacements = new Map<string, CanvasNodeData>();
    for (const group of departed) {
        const slots = orderedSlots.get(group.id)!.filter(id => !free.has(id));
        const count = orderedGroupDisplaySlots(slots, orderedGroupColumnCount(group)).length;
        replacements.set(group.id, { ...group, metadata: { ...group.metadata, groupSlots: slots } });
        slots.forEach((id, index) => {
            const member = targets.graph.nodeById.get(id)!;
            replacements.set(id, { ...member, ...orderedGroupMemberBounds(group, index, member, count) });
        });
    }
    return grouped.map(node => replacements.get(node.id) || node);
}

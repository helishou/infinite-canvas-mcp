import {
    insertOrderedGroupSlot,
    moveOrderedGroupSlot,
    orderedGroupColumnCount,
    orderedGroupDisplaySlots,
    orderedGroupDropTarget,
    orderedGroupMemberBounds,
    orderedGroupLayout,
    orderedGroupDraggedCenter,
    replaceOrderedGroupSlot,
    swapOrderedGroupSlot,
} from "@/lib/canvas/ordered-group";
import type { CanvasNodeData, Position } from "@/types/canvas";
import { buildCanvasDragTargets, type CanvasDragTargets } from "./canvas-node-drag";

export type CanvasOrderedGroupDrop = NonNullable<ReturnType<typeof orderedGroupDropTarget>>;

export type CanvasOrderedGroupDragCommit = {
    nodes: CanvasNodeData[];
    inheritedOutputSourceId?: string;
};

/** Hit-test the node center, including during release before the last frame has painted. */
export function findOrderedGroupDrop(targets: CanvasDragTargets, positions: ReadonlyMap<string, Position>) {
    if (targets.hasMovedGroup || targets.movedIds.size !== 1) return null;
    const dragged = targets.movingNodes[0];
    const position = dragged && positions.get(dragged.id);
    if (!position) return null;
    const point = orderedGroupDraggedCenter(position, { x: 0, y: 0 }, dragged);
    const locked = targets.lockedParents.get(dragged.id);
    // A locked ordered group still permits its own members to swap slots.
    let group = locked;
    for (let i = targets.groupDropCandidates.length - 1; !group && i >= 0; i--) {
        const candidate = targets.groupDropCandidates[i];
        if (candidate.metadata?.orderedGroup && point.x >= candidate.position.x && point.x <= candidate.position.x + candidate.width &&
            point.y >= candidate.position.y && point.y <= candidate.position.y + candidate.height) group = candidate;
    }
    if (!group?.metadata?.orderedGroup) return null;
    const slots = targets.orderedSlots.get(group.id)!;
    const displaySlots = orderedGroupDisplaySlots(slots, orderedGroupColumnCount(group));
    const areas = orderedGroupLayout(group, displaySlots.length).map((cell, index) => {
        const id = displaySlots[index];
        const member = id && targets.graph.nodeById.get(id);
        return member
            ? { index, x: member.position.x, y: member.position.y, width: member.width, height: member.height }
            : { ...cell, x: group.position.x + cell.x, y: group.position.y + cell.y };
    });
    const drop = orderedGroupDropTarget(group, displaySlots.length, point, areas);
    return drop ? { group, dragged, drop } : null;
}

/** Purely calculate an ordered-group drop; callers own node and connection persistence. */
export function buildOrderedGroupDragCommit(
    previous: CanvasNodeData[],
    dragged: CanvasNodeData,
    targetGroupId: string,
    drop: CanvasOrderedGroupDrop,
    targets = buildCanvasDragTargets(previous, new Set([dragged.id])),
): CanvasOrderedGroupDragCommit {
    const sourceGroup = targets.orderedParents.get(dragged.id);
    const target = targets.graph.nodeById.get(targetGroupId);
    const targetSlots = targets.orderedSlots.get(targetGroupId);
    if (!target || !targetSlots) return { nodes: previous };
    if (target !== sourceGroup && (target.metadata?.groupLocked || targets.lockedParents.has(dragged.id))) return { nodes: previous };
    const sourceSlots = sourceGroup ? targets.orderedSlots.get(sourceGroup.id) : undefined;
    const sourceIndex = sourceSlots?.indexOf(dragged.id) ?? -1;
    const targetIndex = Math.max(0, Math.min(drop.index, targetSlots.length));
    let nextTargetSlots = [...targetSlots];
    let nextSourceSlots = sourceSlots ? [...sourceSlots] : null;
    let displacedId: string | undefined;
    let inheritedOutputSourceId: string | undefined;

    if (sourceGroup?.id === target.id && sourceIndex >= 0) {
        if (drop.kind === "slot" && nextTargetSlots[targetIndex] && nextTargetSlots[targetIndex] !== dragged.id) {
            nextTargetSlots = swapOrderedGroupSlot(nextTargetSlots, sourceIndex, targetIndex);
        } else {
            nextTargetSlots = moveOrderedGroupSlot(nextTargetSlots, sourceIndex, targetIndex);
        }
    } else if (drop.kind === "slot" && targetIndex < nextTargetSlots.length) {
        const replacement = replaceOrderedGroupSlot(nextTargetSlots, dragged.id, targetIndex);
        nextTargetSlots = replacement.slots;
        displacedId = replacement.displacedId;
        inheritedOutputSourceId = displacedId;
        if (nextSourceSlots && sourceIndex >= 0 && displacedId) nextSourceSlots[sourceIndex] = displacedId;
    } else {
        if (nextSourceSlots && sourceIndex >= 0) nextSourceSlots = nextSourceSlots.filter((id) => id !== dragged.id);
        nextTargetSlots = insertOrderedGroupSlot(nextTargetSlots, dragged.id, targetIndex);
    }

    const targetSlotIndex = nextTargetSlots.indexOf(dragged.id);
    const sourceSlotMap = new Map((nextSourceSlots || []).map((id, index) => [id, index]));
    const targetSlotMap = new Map(nextTargetSlots.map((id, index) => [id, index]));
    const targetDisplayCount = orderedGroupDisplaySlots(nextTargetSlots, orderedGroupColumnCount(target)).length;
    const sourceDisplayCount = orderedGroupDisplaySlots(nextSourceSlots || [], sourceGroup ? orderedGroupColumnCount(sourceGroup) : 4).length;
    const nodes = previous.map((item) => {
        if (item.id === target.id) return { ...item, metadata: { ...item.metadata, orderedGroup: true, groupSlots: nextTargetSlots } };
        if (sourceGroup && item.id === sourceGroup.id && sourceGroup.id !== target.id) return { ...item, metadata: { ...item.metadata, groupSlots: nextSourceSlots || [] } };
        if (item.id === dragged.id) {
            return { ...item, metadata: { ...item.metadata, groupId: target.id }, ...orderedGroupMemberBounds(target, targetSlotIndex, item, targetDisplayCount) };
        }
        if (item.id === displacedId && !sourceGroup) {
            const { groupId: _groupId, ...metadata } = item.metadata || {};
            return { ...item, metadata, position: dragged.position };
        }
        const targetSlot = targetSlotMap.get(item.id);
        if (targetSlot !== undefined) {
            return { ...item, metadata: { ...item.metadata, groupId: target.id }, ...orderedGroupMemberBounds(target, targetSlot, item, targetDisplayCount) };
        }
        const sourceSlot = sourceSlotMap.get(item.id);
        if (sourceGroup && sourceGroup.id !== target.id && sourceSlot !== undefined) {
            return { ...item, metadata: { ...item.metadata, groupId: sourceGroup.id }, ...orderedGroupMemberBounds(sourceGroup, sourceSlot, item, sourceDisplayCount) };
        }
        return item;
    });
    return { nodes, inheritedOutputSourceId };
}

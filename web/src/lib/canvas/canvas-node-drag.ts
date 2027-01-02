import { CanvasNodeType, type CanvasNodeData, type Position } from "@/types/canvas";
import { buildCanvasGraphIndex, type CanvasGraphIndex } from "./canvas-graph-index";
import { orderedGroupSlots } from "@/lib/canvas/ordered-group";

export type CanvasReferenceRole = "character_turnaround" | "storyboard" | "scene" | "motion_reference" | "audio_reference";
export type CanvasReferenceDrag = { nodeId: string; url: string; type: "image"; name: string; storageKey?: string; mimeType?: string; role?: CanvasReferenceRole; subjectId?: string };
// 角色派发：H3 端按 characterGroupInput 建/复用角色组，由 group 派生 outfit image refs + voice audio ref
export type CharacterReferenceDrag = {
    nodeId: string;
    type: "character";
    kind: "character";
    characterAssetId?: string;
    characterNodeId?: string;
    characterName: string;
    characterImages: Array<{ url: string; name: string; storageKey?: string; mimeType?: string }>;
    characterPrimaryIndex?: number;
    characterVoiceUrl?: string;
    characterVoiceName?: string;
    characterVoiceDescription?: string;
    characterVoiceStorageKey?: string;
    characterVoiceAssetId?: string;
    voice?: string;
    voiceName?: string;
    voiceDescription?: string;
    voiceAssetId?: string;
};
export type AnyReferenceDrag = CanvasReferenceDrag | CharacterReferenceDrag;

export function buildCanvasReferenceDragPayload(node: CanvasNodeData | undefined): AnyReferenceDrag | undefined {
    if (!node) return undefined;
    if (node.type === CanvasNodeType.Image) {
        const url = String(node.metadata?.content || "").trim();
        if (!url) return undefined;
        const role = canvasReferenceRole(node);
        return {
            nodeId: node.id,
            url,
            type: "image",
            name: node.title || "图片",
            storageKey: node.metadata?.storageKey,
            mimeType: node.metadata?.mimeType,
            role,
            subjectId: role === "character_turnaround" ? node.id : undefined,
        };
    }
    if (node.type === CanvasNodeType.Character) {
        const images = (node.metadata?.characterImages || []).filter((image) => image.url);
        return {
            nodeId: node.id,
            type: "character",
            kind: "character",
            characterNodeId: node.id,
            characterName: node.title || "角色",
            characterImages: images.map((image) => ({ url: image.url, name: image.outfit || image.name || "outfit", storageKey: image.storageKey, mimeType: image.mimeType })),
            characterPrimaryIndex: node.metadata?.characterPrimaryIndex || 0,
            characterVoiceUrl: node.metadata?.characterVoiceUrl,
            characterVoiceName: node.metadata?.characterVoiceName,
            characterVoiceDescription: node.metadata?.characterVoiceDescription,
            characterVoiceStorageKey: node.metadata?.characterVoiceStorageKey,
            characterVoiceAssetId: node.metadata?.characterVoiceAssetId,
        };
    }
    if (node.type === CanvasNodeType.Scene) {
        const image = node.metadata?.sceneImage;
        return image && (image.url || image.storageKey)
            ? { nodeId: node.id, url: image.url || "", type: "image", name: node.title || "场景", storageKey: image.storageKey, mimeType: image.mimeType, role: "scene" }
            : undefined;
    }
    return undefined;
}

function canvasReferenceRole(node: CanvasNodeData): CanvasReferenceRole | undefined {
    const value = `${node.type} ${node.title || ""}`.toLowerCase();
    // 角色节点是身份资产，不是四视图；拖到 ref 槽时只展开为普通 image ref。
    if (/四视图|turnaround/.test(value)) return "character_turnaround";
    if (/分镜|storyboard/.test(value)) return "storyboard";
    if (/场景|scene/.test(value)) return "scene";
    return undefined;
}

// Reuse the mounted graph's lookup tables. Only a document change during a
// gesture may invalidate these candidates, not each pointer move or preview.
export function buildCanvasDragTargets(nodes: CanvasNodeData[], movedIds: Set<string>, graph: CanvasGraphIndex = buildCanvasGraphIndex(nodes, [])) {
    const orderedSlots = new Map<string, string[]>();
    const orderedParents = new Map<string, CanvasNodeData>();
    const lockedParents = new Map<string, CanvasNodeData>();
    const groupDropCandidates: CanvasNodeData[] = [];
    for (const group of nodes) {
        if (group.type !== CanvasNodeType.Group) continue;
        if (!group.metadata?.groupLocked && !movedIds.has(group.id)) groupDropCandidates.push(group);
        if (!group.metadata?.orderedGroup) continue;
        const slots = orderedGroupSlots(group, nodes, graph);
        orderedSlots.set(group.id, slots);
        for (const id of slots) {
            if (movedIds.has(id) && !orderedParents.has(id)) orderedParents.set(id, group);
        }
    }
    const movingNodes: CanvasNodeData[] = [];
    let hasMovedGroup = false;
    for (const id of movedIds) {
        const node = graph.nodeById.get(id);
        if (!node) continue;
        if (node.type === CanvasNodeType.Group) { hasMovedGroup = true; continue; }
        movingNodes.push(node);
        // Explicit ordered slots win over old or absent groupId values.
        const parent = node.metadata?.groupId ? graph.nodeById.get(node.metadata.groupId) : undefined;
        const owner = orderedParents.get(id) ?? (parent?.type === CanvasNodeType.Group && !parent.metadata?.orderedGroup ? parent : undefined);
        if (owner?.metadata?.groupLocked) lockedParents.set(id, owner);
    }
    return { nodes, movedIds, graph, hasMovedGroup, movingNodes, groupDropCandidates, orderedSlots, orderedParents, lockedParents };
}

export type CanvasDragTargets = ReturnType<typeof buildCanvasDragTargets>;

export function buildCanvasNodeDragSelection(nodes: CanvasNodeData[], selectedNodeIds: ReadonlySet<string>, graph: CanvasGraphIndex = buildCanvasGraphIndex(nodes, [])) {
    const movedIds = new Set(selectedNodeIds);
    for (const id of selectedNodeIds) {
        const group = graph.nodeById.get(id);
        if (group?.type !== CanvasNodeType.Group) continue;
        const childIds = group.metadata?.orderedGroup
            ? orderedGroupSlots(group, nodes, graph)
            : (graph.groupChildrenById.get(id) || []).map(child => child.id);
        childIds.forEach(childId => movedIds.add(childId));
    }
    const initialSelectedNodes = new Map<string, Position>();
    for (const id of movedIds) {
        const node = graph.nodeById.get(id);
        if (node) initialSelectedNodes.set(id, node.position);
    }
    return { ...buildCanvasDragTargets(nodes, movedIds, graph), initialSelectedNodes };
}

export function canvasNodeDragOffset(start: Position, pointer: Position, zoom: number): Position {
    return {
        x: (pointer.x - start.x) / zoom,
        y: (pointer.y - start.y) / zoom,
    };
}

export function hasCanvasNodeDragMoved(start: Position, pointer: Position, threshold = 3) {
    return Math.abs(pointer.x - start.x) > threshold || Math.abs(pointer.y - start.y) > threshold;
}

export function canvasNodeDragPreviewPositions(initialPositions: ReadonlyMap<string, Position>, offset: Position) {
    return new Map([...initialPositions].map(([id, initial]) => [id, { x: initial.x + offset.x, y: initial.y + offset.y }]));
}

import { nanoid } from "nanoid";
import { useCallback, useState, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";

import { isCanvasImageNode, isEntityAssetNode } from "@/lib/canvas/canvas-image-renderability";
import { nodeResourceItems } from "@/lib/canvas/canvas-resource-references";
import { applyCharacterEdit, dropEntityResource, savePictureEntityEdit, type CharacterEdit, type EntityDrop, type PropEdit, type SceneEdit } from "@/lib/canvas/entity-node-edit";
import { backendMediaUrl } from "@/services/backend-api";
import { flushCanvasProjectBeforeGeneration, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { CanvasNodeType, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";

type Slot = "image" | "colorCard";
type EntityEditor = { nodeId: string; picking?: Slot } & (
    | { type: CanvasNodeType.Character; pick?: { id: string; image: NonNullable<CanvasNodeMetadata["characterImages"]>[number] } }
    | { type: CanvasNodeType.Scene; pick?: { id: string; slot: Slot; image: NonNullable<CanvasNodeMetadata["sceneImage"]> } }
    | { type: CanvasNodeType.Prop; pick?: { id: string; image: NonNullable<CanvasNodeMetadata["propImage"]> } }
);

// Use the same resource for the hover affordance and the accepted click. This follows
// the node's reference policy; converting an image to a new entity follows its displayed result.
export function entityImageResource(node: CanvasNodeData) {
    return nodeResourceItems(node).find(item => item.kind === "image" && item.url);
}

export function pickEntityImage(editor: EntityEditor, source: CanvasNodeData, fallbackName: string): EntityEditor {
    if (!editor.picking || source.id === editor.nodeId) return editor;
    const resource = entityImageResource(source);
    if (!resource?.url) return editor;
    const id = nanoid();
    const image = {
        url: resource.storageKey ? backendMediaUrl(resource.storageKey) : resource.url,
        storageKey: resource.storageKey,
        name: source.title || fallbackName,
        width: source.metadata?.naturalWidth || source.width,
        height: source.metadata?.naturalHeight || source.height,
        bytes: source.metadata?.bytes || 0,
        mimeType: source.metadata?.mimeType || "image/png",
    };
    const { nodeId, type } = editor;
    switch (type) {
        case CanvasNodeType.Scene:
            return { nodeId, type, pick: { id, image, slot: editor.picking } };
        case CanvasNodeType.Prop:
            return { nodeId, type, pick: { id, image } };
        case CanvasNodeType.Character: {
            const smart = source.type === CanvasNodeType.Config && isCanvasImageNode(source);
            const outfit = { ...image, outfit: "", outfitDescription: "", ...(smart ? { sourceNodeId: source.id } : {}) };
            return { nodeId, type, pick: { id, image: outfit } };
        }
    }
}

type EntityEditorOptions = {
    projectId: string;
    setNodes: (action: SetStateAction<CanvasNodeData[]>) => void;
    setSelectedNodeIds: (ids: Set<string>) => void;
    setSelectedConnectionId: (id: string | null) => void;
    setDialogNodeId: (id: string | null) => void;
};

/** Only one entity dialog owns the picker. Keep the dialog mounted while picking so edits survive cancellation. */
export function useCanvasEntityEditor({ projectId, setNodes, setSelectedNodeIds, setSelectedConnectionId, setDialogNodeId }: EntityEditorOptions) {
    const { t } = useTranslation();
    const [editor, setEditor] = useState<EntityEditor | null>(null);
    const open = useCallback((node: CanvasNodeData) => {
        if (isEntityAssetNode(node) && !node.metadata?.sharedAssetHistoricalAlias) setEditor({ type: node.type, nodeId: node.id });
    }, []);
    const close = useCallback(() => setEditor(null), []);

    const beginPick = useCallback((slot: Slot) => {
        if (!editor || (slot === "colorCard" && editor.type !== CanvasNodeType.Scene)) return;
        setEditor({ ...editor, picking: slot });
        setSelectedNodeIds(new Set([editor.nodeId]));
        setSelectedConnectionId(null);
        setDialogNodeId(null);
    }, [editor, setDialogNodeId, setSelectedConnectionId, setSelectedNodeIds]);

    const cancelPick = useCallback(() => {
        if (!editor?.picking) return;
        setEditor({ ...editor, picking: undefined });
        setSelectedNodeIds(new Set([editor.nodeId]));
    }, [editor, setSelectedNodeIds]);

    const selectImage = useCallback((source: CanvasNodeData | undefined) => {
        if (!editor?.picking || !source) return;
        const fallback = editor.type === CanvasNodeType.Character ? t("canvas.configNode.image") : t(`canvas.${editor.type}.image`);
        setEditor(pickEntityImage(editor, source, fallback));
    }, [editor, t]);

    const drop = useCallback((node: CanvasNodeData, ref: EntityDrop) => {
        setNodes(nodes => nodes.map(item => item.id === node.id && item.type === node.type ? dropEntityResource(item, ref) : item));
    }, [setNodes]);

    const save = useCallback((patch: CharacterEdit | SceneEdit | PropEdit) => {
        if (!editor) return;
        const update = (apply: (current: CanvasNodeData) => CanvasNodeData) =>
            setNodes(nodes => nodes.map(item => item.id === editor.nodeId && item.type === editor.type ? apply(item) : item));
        if ("characterName" in patch) {
            if (editor.type === CanvasNodeType.Character) update(node => applyCharacterEdit(node, patch));
            return;
        }
        const current = useCanvasStore.getState().projects.find(project => project.id === projectId)?.nodes.find(node => node.id === editor.nodeId);
        if (current?.type !== editor.type) return;
        return savePictureEntityEdit(projectId, current, patch, update, flushCanvasProjectBeforeGeneration);
    }, [editor, projectId, setNodes]);

    return { editor, open, close, beginPick, cancelPick, selectImage, drop, save };
}

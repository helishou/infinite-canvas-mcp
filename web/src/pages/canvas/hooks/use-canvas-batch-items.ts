import { useCallback, useState } from "react";
import { backendMediaUrl } from "@/services/backend-api";
import { nanoid } from "nanoid";
import { fitImageNodeSize, fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { smartImagePrimaryPatch } from "@/components/canvas/smart-image-history";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { NODE_STATUS_SUCCESS } from "@/lib/canvas/canvas-node-status";
import { primaryOutfit, removeBatchItem, restoreOutfitVersion } from "@/lib/canvas/canvas-batch-items";
import type { CanvasInsertionTarget } from "./use-canvas-file-import";

export function useCanvasBatchItems(
    { nodesRef, setNodes, setSelectedNodeIds, setSelectedConnectionId, setDialogNodeId }: CanvasInsertionTarget,
    handleRetryNode: (node: CanvasNodeData, itemId: string) => void,
) {
    const [expandedBatchNodeIds, setExpandedBatchNodeIds] = useState<Set<string>>(new Set());

    const collapseBatches = useCallback((ids: ReadonlySet<string>) => {
        setExpandedBatchNodeIds(current => new Set([...current].filter(id => !ids.has(id))));
    }, []);

    const toggleBatchExpanded = useCallback((nodeId: string) => {
        setExpandedBatchNodeIds((current) => {
            const next = new Set(current);
            if (next.has(nodeId)) next.delete(nodeId);
            else next.add(nodeId);
            return next;
        });
    }, []);

    /** 角色节点：选定「生成替换目标」造型并持久化，同时同步主图便于核对。
     *  生成完成后后端按 characterGenerationTargetIndex 把结果写回该造型槽（见 entityNodeImageUpdates）。 */
    const setCharacterGenerationTarget = useCallback((nodeId: string, index: number) => {
        setNodes((prev) => prev.map((node) => {
            if (node.id !== nodeId || node.type !== CanvasNodeType.Character) return node;
            const images = node.metadata?.characterImages || [];
            if (!images.length) return node;
            const nextIndex = Math.min(Math.max(Math.trunc(index), 0), images.length - 1);
            const target = images[nextIndex];
            return {
                ...node,
                metadata: {
                    ...node.metadata,
                    characterGenerationTargetIndex: nextIndex,
                    characterPrimaryIndex: nextIndex,
                    ...(target ? primaryOutfit(target) : {}),
                },
            };
        }));
    }, [setNodes]);

    const switchCharacterOutfitVersion = useCallback((nodeId: string, outfitIndex: number, versionIndex: number) => {
        setNodes(prev => prev.map(node => node.id === nodeId ? restoreOutfitVersion(node, outfitIndex, versionIndex) : node));
    }, [setNodes]);

    /**
     * 角色节点：新增一套造型。追加一个只有占位 id 的空槽并把「生成替换目标」指向它。
     * 之后用户用提示词生成，结果回来时后端 entityNodeImageUpdates 发现该槽没有媒体，
     * 就地填充而不是覆盖已有造型，从而得到新造型。
     */
    const addCharacterOutfitSlot = useCallback((nodeId: string, outfitName?: string) => {
        setNodes((prev) => prev.map((node) => {
            if (node.id !== nodeId || node.type !== CanvasNodeType.Character) return node;
            const images = Array.isArray(node.metadata?.characterImages) ? [...node.metadata.characterImages] : [];
            // 已存在一个空的待填槽时直接复用它，避免连点「+」堆出多个空槽。
            let index = images.findIndex((image) => !image?.storageKey && !image?.url);
            if (index < 0) {
                index = images.length;
                images.push({ id: `pending-outfit-${Date.now()}`, name: outfitName?.trim() || "",
                    outfit: outfitName?.trim() || "", role: "character_turnaround" } as (typeof images)[number]);
            }
            return {
                ...node,
                metadata: {
                    ...node.metadata,
                    characterImages: images,
                    characterGenerationTargetIndex: index,
                    characterPrimaryIndex: index,
                    ...(outfitName?.trim() ? { characterPendingOutfitName: outfitName.trim() } : {}),
                },
            };
        }));
    }, [setNodes]);

    const setBatchPrimary = useCallback((nodeId: string, itemId: string) => {
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                if (node.type === CanvasNodeType.Character) {
                    const images = node.metadata?.characterImages || [];
                    const nextIndex = images.findIndex((_, idx) => String(idx) === itemId);
                    if (nextIndex < 0) return node;
                    const primary = images[nextIndex];
                    return {
                        ...node,
                        metadata: {
                            ...node.metadata,
                            characterPrimaryIndex: nextIndex,
                            ...primaryOutfit(primary),
                        },
                    };
                }
                if (node.type === CanvasNodeType.Text) {
                    const text = node.metadata?.texts?.find((item) => item.id === itemId);
                    return text?.content ? { ...node, metadata: { ...node.metadata, content: text.content, primaryTextId: text.id } } : node;
                }
                const image = node.metadata?.images?.find((item) => item.id === itemId);
                if (!image?.content && !image?.storageKey) return node;
                const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                // A smart generation node is a persistent workspace node, not a disposable
                // image result node. Keep its geometry when changing which result it shows.
                // Older result slots may also omit dimensions; preserve the current node size
                // rather than passing undefined through fitNodeSize (which collapses it to 1x1).
                const preserveNodeSize = node.metadata?.freeResize || (node.type === CanvasNodeType.Config && node.metadata?.smart);
                const naturalWidth = image.naturalWidth || node.metadata?.naturalWidth || node.width;
                const naturalHeight = image.naturalHeight || node.metadata?.naturalHeight || node.height;
                // 与换图自动适配共用同一套规则：默认尺寸内接，其余按面积换形，手动缩放过就只沿用当前面积。
                const fitted = preserveNodeSize ? null : fitImageNodeSize({
                    width: node.width,
                    height: node.height,
                    mediaWidth: naturalWidth,
                    mediaHeight: naturalHeight,
                    defaultWidth: imageConfig.width,
                    defaultHeight: imageConfig.height,
                    userSized: node.metadata?.userSized === true,
                });
                const size = fitted || { width: node.width, height: node.height };
                return {
                    ...node,
                    position: { x: node.position.x + node.width / 2 - size.width / 2, y: node.position.y + node.height / 2 - size.height / 2 },
                    ...size,
                    metadata: {
                        ...node.metadata,
                        content: image.content || (image.storageKey ? backendMediaUrl(image.storageKey) : ""),
                        storageKey: image.storageKey,
                        naturalWidth: image.naturalWidth,
                        naturalHeight: image.naturalHeight,
                        bytes: image.bytes,
                        mimeType: image.mimeType,
                        primaryImageId: image.id,
                        ...(node.type === CanvasNodeType.Config && node.metadata?.smart ? smartImagePrimaryPatch(image) : {}),
                    },
                };
            }),
        );
    }, [setNodes]);

    // 图槽可能没有 naturalWidth/naturalHeight（导入图、老数据），先回落节点自身的自然尺寸，
    // 再由 fitNodeSize 兜底到默认包围盒，避免算式产出 NaN 坐标。
    const imageSizeOf = (node: CanvasNodeData, image: { naturalWidth?: number; naturalHeight?: number }) =>
        fitNodeSize(image.naturalWidth || node.metadata?.naturalWidth || 0, image.naturalHeight || node.metadata?.naturalHeight || 0, NODE_DEFAULT_SIZE[CanvasNodeType.Image].width, NODE_DEFAULT_SIZE[CanvasNodeType.Image].height);

    const duplicateBatchImage = useCallback((node: CanvasNodeData, imageId: string) => {
        const image = node.metadata?.images?.find((item) => item.id === imageId);
        if (!image?.content && !image?.storageKey) return;
        const id = nanoid();
        const size = imageSizeOf(node, image);
        const copy: CanvasNodeData = {
            id,
            type: CanvasNodeType.Image,
            title: node.title,
            position: { x: node.position.x + node.width * 2 + 96, y: node.position.y + node.height / 2 - size.height / 2 },
            ...size,
            metadata: {
                content: image.content || (image.storageKey ? backendMediaUrl(image.storageKey) : ""),
                storageKey: image.storageKey,
                naturalWidth: image.naturalWidth,
                naturalHeight: image.naturalHeight,
                bytes: image.bytes,
                mimeType: image.mimeType,
                status: NODE_STATUS_SUCCESS,
                prompt: node.metadata?.prompt,
                generationType: node.metadata?.generationType,
                model: node.metadata?.model,
                size: node.metadata?.size,
                quality: node.metadata?.quality,
                background: node.metadata?.background,
                references: node.metadata?.references,
            },
        };
        setNodes((prev) => [...prev, copy]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        setDialogNodeId(id);
    }, [setNodes, setDialogNodeId, setSelectedConnectionId, setSelectedNodeIds]);

    const deleteBatchImage = useCallback((nodeId: string, imageId: string) => {
        const node = nodesRef.current.find((item) => item.id === nodeId);
        if (node?.type !== CanvasNodeType.Character && (node?.metadata?.images?.length || 0) <= 2) {
            collapseBatches(new Set([nodeId]));
        }
        setNodes(prev => prev.map(item => item.id === nodeId ? removeBatchItem(item, imageId) : item));
    }, [collapseBatches, nodesRef, setNodes]);

    const retryBatchImage = useCallback((node: CanvasNodeData, imageId: string) => void handleRetryNode(node, imageId), [handleRetryNode]);

    return {
        expandedBatchNodeIds, collapseBatches, toggleBatchExpanded, setCharacterGenerationTarget,
        switchCharacterOutfitVersion, addCharacterOutfitSlot, setBatchPrimary, duplicateBatchImage, deleteBatchImage, retryBatchImage,
    };
}

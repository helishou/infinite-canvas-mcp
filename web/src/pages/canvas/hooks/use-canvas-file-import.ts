import { useCallback, useRef, type RefObject } from "react";
import type { ChangeEvent as ReactChangeEvent, DragEvent as ReactDragEvent } from "react";
import { useTranslation } from "react-i18next";
import { uploadImage, isImageFile, isSvgFile } from "@/services/image-storage";
import { uploadMediaFile } from "@/services/file-storage";
import { nanoid } from "nanoid";
import { isCanvasImageNode } from "@/lib/canvas/canvas-image-renderability";
import { fitNodeSize, fitVideoNodeSize } from "@/lib/canvas/canvas-node-size";
import { App } from "antd";
import { NODE_DEFAULT_SIZE, getNodeSpec } from "@/constant/canvas";
import type { useCanvasDocument } from "@/pages/canvas/hooks/use-canvas-document";
import { audioMetadata, createCanvasNode, imageMetadata, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { findFreeNodePosition, placementObstacles, NODE_PLACEMENT_GAP, type PlacementRect } from "@/lib/canvas/canvas-node-placement";
import { isAudioFile } from "@/lib/canvas/canvas-generation-helpers";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { CanvasNodeType, type CanvasNodeData, type Position } from "@/types/canvas";
import { NODE_STATUS_LOADING, NODE_STATUS_SUCCESS, NODE_STATUS_ERROR } from "@/lib/canvas/canvas-node-status";
import { droppedCanvasNode, type DroppedCanvasReference } from "./canvas-reference-drop";

/** Capture the document setters once at the surface. Clipboard, drop and upload all use its insertion geometry. */
export type CanvasInsertionTarget = {
    nodesRef: RefObject<CanvasNodeData[]>;
    setNodes: ReturnType<typeof useCanvasDocument>["setNodes"];
    setSelectedNodeIds: (ids: Set<string>) => void;
    setSelectedConnectionId: (id: string | null) => void;
    setDialogNodeId: (id: string | null) => void;
    placeNewNodeAt: (position: Position | undefined, size: { width: number; height: number }) => Position;
};

type ImportOptions = {
    containerRef: RefObject<HTMLDivElement | null>;
    screenToCanvas: (x: number, y: number) => Position;
    getViewportBounds: () => PlacementRect;
    size: { width: number; height: number };
    setReferencePickerNodeId: (nodeId: string | null) => void;
};

export function useCanvasFileImport(
    { nodesRef, setNodes, setSelectedNodeIds, setSelectedConnectionId, setDialogNodeId, placeNewNodeAt }: CanvasInsertionTarget,
    { containerRef, screenToCanvas, getViewportBounds, size, setReferencePickerNodeId }: ImportOptions,
) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const imageInputRef = useRef<HTMLInputElement>(null);
    const uploadTargetRef = useRef<{ nodeId?: string; position?: Position } | null>(null);

    // Update the live graph immediately so successive files see one another as obstacles.
    const insert = useCallback((node: CanvasNodeData, dialog: "open" | "close" | "keep") => {
        nodesRef.current = [...nodesRef.current, node];
        setNodes(prev => [...prev, node]);
        setSelectedNodeIds(new Set([node.id]));
        setSelectedConnectionId(null);
        if (dialog !== "keep") setDialogNodeId(dialog === "open" ? node.id : null);
    }, [nodesRef, setNodes, setSelectedNodeIds, setSelectedConnectionId, setDialogNodeId]);

    const createImageFileNode = useCallback(async (file: File, position: Position) => {
        if (isSvgFile(file) && getNodeDefinition("svg:vector")) {
            try {
                const source = await file.text();
                const document = new DOMParser().parseFromString(source, "image/svg+xml");
                if (document.querySelector("parsererror") || document.documentElement.localName !== "svg" || document.documentElement.namespaceURI !== "http://www.w3.org/2000/svg") {
                    throw new Error("invalid SVG");
                }
                const spec = getNodeSpec("svg:vector");
                const placement = placeNewNodeAt(position, spec);
                const node = createCanvasNode("svg:vector", { x: placement.x + spec.width / 2, y: placement.y + spec.height / 2 }, { content: source });
                node.title = file.name;
                insert(node, "close");
                return true;
            } catch {
                void message.error(t("canvas.projectPage.svgFileInvalid"));
                return false;
            }
        }
        if (isSvgFile(file)) void message.warning(t("canvas.projectPage.svgPluginUnavailable"));
        const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const previewUrl = URL.createObjectURL(file);
        const initialSize = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
        const placement = placeNewNodeAt(position, initialSize);
        const newNode: CanvasNodeData = {
            id,
            type: CanvasNodeType.Image,
            title: file.name,
            position: { x: placement.x, y: placement.y },
            width: initialSize.width,
            height: initialSize.height,
            metadata: { content: previewUrl, status: NODE_STATUS_LOADING, bytes: file.size, mimeType: file.type || "image/*" },
        };

        insert(newNode, "open");
        try {
            const image = await uploadImage(file);
            const size = fitNodeSize(image.width, image.height);
            setNodes((prev) =>
                prev.map((node) => {
                    if (node.id !== id) return node;
                    // 真实尺寸可能比占位尺寸大，等比替换后重新寻位，避免压住邻居。
                    const nextPlacement = findFreeNodePosition({
                        desired: { x: node.position.x, y: node.position.y },
                        size,
                        obstacles: placementObstacles(prev),
                        bounds: getViewportBounds(),
                        gap: NODE_PLACEMENT_GAP,
                        excludeIds: [id],
                    });
                    return { ...node, position: { x: nextPlacement.x, y: nextPlacement.y }, width: size.width, height: size.height, metadata: { ...node.metadata, ...imageMetadata(image) } };
                }),
            );
            URL.revokeObjectURL(previewUrl);
            return true;
        } catch (error) {
            const errorDetails = error instanceof Error ? error.message : "图片上传失败";
            setNodes((prev) => prev.map((node) => (node.id === id ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node)));
            return false;
        }
    }, [getViewportBounds, insert, message, placeNewNodeAt, setNodes, t]);

    const createVideoFileNode = useCallback(async (file: File, position: Position) => {
        const video = await uploadMediaFile(file, "video");
        const size = fitVideoNodeSize(video.width || 1280, video.height || 720);
        const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const placement = placeNewNodeAt(position, size);
        const node = {
            id,
            type: CanvasNodeType.Video,
            title: file.name,
            position: { x: placement.x, y: placement.y },
            width: size.width,
            height: size.height,
            metadata: videoMetadata(video),
        };
        insert(node, "open");
    }, [insert, placeNewNodeAt]);

    const createAudioFileNode = useCallback(async (file: File, position: Position) => {
        const audio = await uploadMediaFile(file, "audio");
        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
        const id = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const placement = placeNewNodeAt(position, spec);
        const node = {
            id,
            type: CanvasNodeType.Audio,
            title: file.name,
            position: { x: placement.x, y: placement.y },
            width: spec.width,
            height: spec.height,
            metadata: audioMetadata(audio),
        };
        insert(node, "keep");
    }, [insert, placeNewNodeAt]);

    const importFiles = useCallback((files: File[], base: Position, startIndex = 0) => {
        files.forEach((file, index) => {
            const offset = (index + startIndex) * 40;
            const position = { x: base.x + offset, y: base.y + offset };
            if (isAudioFile(file)) void createAudioFileNode(file, position);
            else if (file.type.startsWith("video/")) void createVideoFileNode(file, position);
            else void createImageFileNode(file, position);
        });
    }, [createAudioFileNode, createImageFileNode, createVideoFileNode]);

    const handleUploadRequest = useCallback((nodeId?: string, position?: Position) => {
        // 上传入口可能从“添加参考”状态下触发；先退出参考选择，避免上传后仍被锁在选择模式。
        setReferencePickerNodeId(null);
        uploadTargetRef.current = { nodeId, position };
        if (imageInputRef.current) {
            const target = nodeId ? nodesRef.current.find((node) => node.id === nodeId) : null;
            imageInputRef.current.accept = target && isCanvasImageNode(target) ? "image/*,.svg" : "image/*,.svg,video/*,audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav";
        }
        imageInputRef.current?.click();
    }, [nodesRef, setReferencePickerNodeId]);

    const handleImageInputChange = useCallback(
        async (event: ReactChangeEvent<HTMLInputElement>) => {
            const uploadTargetNode = nodesRef.current.find((node) => node.id === uploadTargetRef.current?.nodeId);
            const imageTarget = Boolean(uploadTargetNode && isCanvasImageNode(uploadTargetNode));
            const files = Array.from(event.target.files || []).filter((f) => imageTarget ? isImageFile(f) : isImageFile(f) || f.type.startsWith("video/") || isAudioFile(f));
            if (!files.length) {
                uploadTargetRef.current = null;
                event.target.value = "";
                return;
            }

            const target = uploadTargetRef.current;
            const basePosition = target?.position || screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);

            // When replacing a target node, use the first file as the replacement and create the rest nearby.
            if (target?.nodeId) {
                const [first, ...rest] = files;

                // Replace the target node with the first file.
                if (isAudioFile(first)) {
                    const audio = await uploadMediaFile(first, "audio");
                    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === target.nodeId
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Audio,
                                      title: first.name,
                                      position: { x: node.position.x + node.width / 2 - spec.width / 2, y: node.position.y + node.height / 2 - spec.height / 2 },
                                      width: spec.width,
                                      height: spec.height,
                                      metadata: { ...node.metadata, ...audioMetadata(audio), errorDetails: undefined },
                                  }
                                : node,
                        ),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionId(null);
                } else if (first.type.startsWith("video/")) {
                    const video = await uploadMediaFile(first, "video");
                    const nextSize = fitVideoNodeSize(video.width || 1280, video.height || 720);
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === target.nodeId
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Video,
                                      title: first.name,
                                      position: { x: node.position.x + node.width / 2 - nextSize.width / 2, y: node.position.y + node.height / 2 - nextSize.height / 2 },
                                      width: nextSize.width,
                                      height: nextSize.height,
                                      metadata: { ...node.metadata, ...videoMetadata(video), errorDetails: undefined },
                                  }
                                : node,
                        ),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionId(null);
                } else {
                    const previewUrl = URL.createObjectURL(first);
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === target.nodeId
                                ? { ...node, title: first.name, metadata: { ...node.metadata, content: previewUrl, storageKey: undefined, status: NODE_STATUS_LOADING, errorDetails: undefined, bytes: first.size, mimeType: first.type || "image/*",
                                    ...(isCanvasImageNode(node) && node.type === CanvasNodeType.Config ? { images: node.metadata?.images?.map((item) => item.id === (node.metadata?.primaryImageId || node.metadata?.images?.[0]?.id) ? { ...item, content: previewUrl, storageKey: undefined, status: NODE_STATUS_LOADING } : item) } : {}) } }
                                : node,
                        ),
                    );
                    try {
                        const image = await uploadImage(first);
                        const s = fitNodeSize(image.width, image.height);
                        const replacementImageId = nanoid();
                        const replacementSlot = { id: replacementImageId, content: image.url, storageKey: image.storageKey, status: NODE_STATUS_SUCCESS, naturalWidth: image.width, naturalHeight: image.height, bytes: image.bytes, mimeType: image.mimeType };
                        setNodes((prev) =>
                            prev.map((node) =>
                                node.id === target.nodeId
                                    ? isCanvasImageNode(node) && node.type === CanvasNodeType.Config ? {
                                          ...node,
                                          title: first.name,
                                          metadata: {
                                              ...node.metadata,
                                              ...imageMetadata(image),
                                              images: node.metadata?.images?.length
                                                  ? node.metadata.images.map((item) => item.id === (node.metadata?.primaryImageId || node.metadata?.images?.[0]?.id)
                                                      ? { ...item, ...replacementSlot, id: item.id, generationSnapshot: undefined } : item)
                                                  : [replacementSlot],
                                              primaryImageId: node.metadata?.primaryImageId || node.metadata?.images?.[0]?.id || replacementImageId,
                                              activeImageHistoryId: null,
                                              activeImageHistoryExplicit: false,
                                          },
                                      } : {
                                          ...node,
                                          type: CanvasNodeType.Image,
                                          title: first.name,
                                          width: s.width,
                                          height: s.height,
                                          metadata: {
                                              ...node.metadata,
                                              ...imageMetadata(image),
                                              errorDetails: undefined,
                                              freeResize: false,
                                              images: undefined,
                                              generationType: undefined,
                                              model: undefined,
                                              size: undefined,
                                              quality: undefined,
                                              count: undefined,
                                              references: undefined,
                                              primaryImageId: undefined,
                                          },
                                      }
                                    : node,
                            ),
                        );
                        URL.revokeObjectURL(previewUrl);
                        setSelectedNodeIds(new Set([target.nodeId]));
                        setSelectedConnectionId(null);
                    } catch (error) {
                        setNodes((prev) => prev.map((node) => (node.id === target.nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails: error instanceof Error ? error.message : "图片上传失败" } } : node)));
                    }
                }

                // Create the remaining files near the target node.
                importFiles(rest, basePosition, 1);
            } else {
                importFiles(files, basePosition);
            }

            uploadTargetRef.current = null;
            event.target.value = "";
        },
        [containerRef, importFiles, nodesRef, screenToCanvas, setNodes, setSelectedConnectionId, setSelectedNodeIds, size.height, size.width],
    );

    const handleDrop = useCallback(
        (event: ReactDragEvent<HTMLDivElement>) => {
            event.preventDefault();
            if (event.dataTransfer.types.includes("application/x-smart-storyboard-slot")) return;

            // 内部引用拖拽：H3 输出视频 / 侧边栏素材 → 直接落库生成节点（复用 storageKey，不重新上传）
            const refPayload = event.dataTransfer.getData("application/x-infinite-canvas-ref");
            if (refPayload) {
                try {
                    const ref = JSON.parse(refPayload) as DroppedCanvasReference;
                    if (ref.type === "character" || ref.kind === "character" || ref.url || ref.dataUrl || ref.storageKey) {
                        const node = droppedCanvasNode(ref, screenToCanvas(event.clientX, event.clientY), placeNewNodeAt);
                        if (node) insert(node, node.type === CanvasNodeType.Character || node.type === CanvasNodeType.Scene ? "keep" : "open");
                        return;
                    }
                } catch {
                    // 解析失败则继续走外部文件逻辑
                }
            }

            const files = Array.from(event.dataTransfer.files).filter((item) => isImageFile(item) || item.type.startsWith("video/") || isAudioFile(item));
            if (!files.length) return;
            importFiles(files, screenToCanvas(event.clientX, event.clientY));
        },
        [importFiles, insert, placeNewNodeAt, screenToCanvas],
    );

    return { imageInputRef, handleUploadRequest, handleImageInputChange, handleDrop, media: { createImageFileNode, createVideoFileNode, createAudioFileNode } };
}

import { CANVAS_CLIPBOARD_FORMAT, findClipboardMediaType, isLegacyCanvasClipboardText, parseCanvasClipboard, serializeCanvasClipboard, type CanvasClipboard } from "@/lib/canvas/canvas-clipboard";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import copyToClipboard from "copy-to-clipboard";
import { useTranslation } from "react-i18next";
import { isImageFile } from "@/services/image-storage";
import { getMediaBlob } from "@/services/file-storage";
import { backendMediaUrl } from "@/services/backend-api";
import { nanoid } from "nanoid";
import { canvasNodePrimaryImage } from "@/lib/canvas/canvas-image-renderability";
import { App } from "antd";
import { getNodeSpec } from "@/constant/canvas";
import type { useCanvasDocument } from "@/pages/canvas/hooks/use-canvas-document";
import { isCanvasReferenceNode, type CanvasGraphIndex } from "@/lib/canvas/canvas-resource-references";
import { createCanvasNode } from "@/lib/canvas/canvas-node-factory";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData, type Position } from "@/types/canvas";
import { copyCanvasSelection, pasteCanvasSelection } from "@/lib/canvas/canvas-clipboard-graph";
import { NODE_STATUS_SUCCESS } from "@/lib/canvas/canvas-node-status";
import type { CanvasInsertionTarget, useCanvasFileImport } from "./use-canvas-file-import";

type CanvasClipboardContent = {
    kind: "image" | "video" | "audio" | "text";
    value: string;
};

function getCanvasClipboardContent(node: CanvasNodeData): CanvasClipboardContent | null {
    const metadata = node.metadata;
    const smartMode = node.type === CanvasNodeType.Config && metadata?.smart ? metadata.generationMode || "image" : null;
    const kind = smartMode || (node.type === CanvasNodeType.Image ? "image" : node.type === CanvasNodeType.Video || node.type === "minimax-h3:video" ? "video" : node.type === CanvasNodeType.Audio ? "audio" : node.type === CanvasNodeType.Text ? "text" : null);
    if (!kind) return null;
    const image = kind === "image" ? canvasNodePrimaryImage(node) : null;
    const value = kind === "image" ? (image?.content?.trim() || (image?.storageKey ? backendMediaUrl(image.storageKey) : "")) : metadata?.content?.trim();
    return value ? { kind, value } : null;
}

async function readCanvasClipboardBlob(node: CanvasNodeData) {
    const image = canvasNodePrimaryImage(node);
    const storageKey = image?.storageKey || node.metadata?.storageKey;
    if (storageKey) {
        const stored = await getMediaBlob(storageKey);
        if (stored) return stored;
    }
    const content = image?.content || node.metadata?.content;
    if (!content) return null;
    const response = await fetch(content);
    return response.ok ? response.blob() : null;
}

async function writeCanvasClipboardBlob(blob: Promise<Blob | null>, kind: CanvasClipboardContent["kind"], mimeType: string | undefined, canvasClipboard: string) {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") return false;
    const fallbackType = kind === "image" ? "image/png" : kind === "video" ? "video/mp4" : "audio/mpeg";
    const type = mimeType && !mimeType.endsWith("/*") ? mimeType : fallbackType;
    const clipboardType = typeof ClipboardItem.supports === "function" && ClipboardItem.supports(type) ? type : `web ${type}`;
    await navigator.clipboard.write([
        new ClipboardItem({
            [clipboardType]: blob.then((value) => value || Promise.reject(new Error("clipboard content unavailable"))),
            [`web ${CANVAS_CLIPBOARD_FORMAT}`]: canvasClipboard,
        }),
    ]);
    return true;
}

async function readCanvasClipboardItem(items: ClipboardItems) {
    for (const item of items) {
        const type = item.types.find((value) => value === CANVAS_CLIPBOARD_FORMAT || value === `web ${CANVAS_CLIPBOARD_FORMAT}`);
        if (!type) continue;
        const clipboard = parseCanvasClipboard(await (await item.getType(type)).text());
        if (clipboard) return clipboard;
    }
    return null;
}

type ClipboardOptions = {
    activeRef: RefObject<boolean>;
    connectionsRef: RefObject<CanvasConnection[]>;
    selectedNodeIdsRef: RefObject<Set<string>>;
    setConnections: ReturnType<typeof useCanvasDocument>["setConnections"];
    setContextMenu: (value: null) => void;
    getCanvasCenter: () => Position;
    graphIndex: CanvasGraphIndex;
    media: ReturnType<typeof useCanvasFileImport>["media"];
};

/** Native paste and fallback data live as long as this surface. Keydown stays with the shortcut owner. */
export function useCanvasClipboard(
    { nodesRef, setNodes, setSelectedNodeIds, setSelectedConnectionId, setDialogNodeId, placeNewNodeAt }: CanvasInsertionTarget,
    { activeRef, connectionsRef, selectedNodeIdsRef, setConnections, setContextMenu, getCanvasCenter, graphIndex, media }: ClipboardOptions,
) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const { createImageFileNode, createAudioFileNode, createVideoFileNode } = media;
    const clipboardRef = useRef<CanvasClipboard | null>(null);
    const localMultiClipboardFallbackRef = useRef(false);

    const duplicateNode = useCallback((nodeId: string) => {
        const currentNodes = nodesRef.current;
        const source = currentNodes.find((node) => node.id === nodeId);
        if (!source || source.metadata?.sharedAssetHistoricalAlias) return;

        const id = `${source.type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const next: CanvasNodeData = {
            ...source,
            id,
            title: `${source.title} Copy`,
            position: { x: source.position.x + 36, y: source.position.y + 36 },
            metadata: source.metadata ? structuredClone(source.metadata) : undefined,
        };
        if (next.metadata?.sharedLibraryAssetId) {
            delete next.metadata.sharedLibraryAssetId;
            delete next.metadata.characterAssetId;
            delete next.metadata.sceneAssetId;
            delete next.metadata.propAssetId;
        }
        const nextConnections = connectionsRef.current.flatMap((connection) => {
            if (connection.toNodeId === nodeId) {
                const input = currentNodes.find((node) => node.id === connection.fromNodeId);
                if (input && isCanvasReferenceNode(input, currentNodes)) return [{ ...connection, id: nanoid(), toNodeId: id }];
            }
            return [];
        });

        setNodes((prev) => [...prev, next]);
        if (nextConnections.length) setConnections((prev) => [...prev, ...nextConnections]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        if (next.type !== CanvasNodeType.Group) setDialogNodeId(id);
    }, [connectionsRef, nodesRef, setNodes, setConnections, setSelectedNodeIds, setSelectedConnectionId, setDialogNodeId]);

    const copySelectedNodes = useCallback(async () => {
        const selectedIds = selectedNodeIdsRef.current;
        if (!selectedIds.size) return;

        const currentNodes = nodesRef.current;
        const clipboard = copyCanvasSelection(currentNodes, connectionsRef.current, selectedIds,
            input => isCanvasReferenceNode(input, currentNodes, graphIndex));
        const copiedNodes = clipboard.nodes;
        if (!copiedNodes.length) return;
        clipboardRef.current = clipboard;
        localMultiClipboardFallbackRef.current = copiedNodes.length > 1;
        const serialized = serializeCanvasClipboard(clipboard);
        // 富格式（媒体二进制 + 画布 JSON）写入失败时的兜底：把画布 JSON 以纯文本写进系统剪贴板，
        // 粘贴端会识别该 JSON 并按节点复制还原（不会误建文字节点）。
        // 应用内剪贴板 clipboardRef 无论如何都已设置，画布内 Ctrl+V 不依赖系统剪贴板。
        const writeSystemTextFallback = async () => {
            if (navigator.clipboard?.writeText) {
                try {
                    await navigator.clipboard.writeText(serialized);
                    return true;
                } catch {
                    // 降级到 execCommand 兜底
                }
            }
            return copyToClipboard(serialized);
        };
        if (copiedNodes.length > 1) {
            try {
                if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") throw new Error("clipboard write unsupported");
                await navigator.clipboard.write([
                    new ClipboardItem({
                        "text/plain": new Blob([copiedNodes.map((node) => node.title).join("\n")], { type: "text/plain" }),
                        [`web ${CANVAS_CLIPBOARD_FORMAT}`]: new Blob([serialized], { type: CANVAS_CLIPBOARD_FORMAT }),
                    }),
                ]);
                localMultiClipboardFallbackRef.current = false;
            } catch {
                if (!(await writeSystemTextFallback())) void message.error(t("canvas.projectPage.clipboardCopyFailed"));
            }
            return;
        }
        const content = getCanvasClipboardContent(copiedNodes[0]);
        if (!content) {
            // 未生成 / 生成失败的节点没有媒体内容可写（此前在这里静默返回，表现为 Ctrl+C 毫无反应），
            // 现在把节点结构（提示词、模型配置、连线）作为画布 JSON 复制，粘贴可原样重建。
            if (!(await writeSystemTextFallback())) void message.error(t("canvas.projectPage.clipboardCopyFailed"));
            return;
        }

        try {
            if (content.kind === "text") {
                if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
                    await navigator.clipboard.write([
                        new ClipboardItem({ "text/plain": content.value, [`web ${CANVAS_CLIPBOARD_FORMAT}`]: serialized }),
                    ]);
                    return;
                }
                if (navigator.clipboard?.writeText) {
                    try {
                        await navigator.clipboard.writeText(content.value);
                        return;
                    } catch {
                        // Fall through to the execCommand-based fallback.
                    }
                }
                if (!(await copyToClipboard(content.value))) throw new Error("clipboard write failed");
                return;
            }
            if (!(await writeCanvasClipboardBlob(readCanvasClipboardBlob(copiedNodes[0]), content.kind, (content.kind === "image" ? canvasNodePrimaryImage(copiedNodes[0])?.mimeType : copiedNodes[0].metadata?.mimeType), serialized))) throw new Error("clipboard write failed");
        } catch {
            if (await writeSystemTextFallback()) return;
            void message.error(t("canvas.projectPage.clipboardCopyFailed"));
        }
    }, [connectionsRef, graphIndex, message, nodesRef, selectedNodeIdsRef, t]);

    const pasteCopiedNodes = useCallback(() => {
        const clipboard = clipboardRef.current;
        if (!clipboard?.nodes.length) return false;

        const currentNodes = nodesRef.current;
        const { nodes: pastedNodes, connections: nextConnections } = pasteCanvasSelection(
            clipboard, currentNodes,
            input => isCanvasReferenceNode(input, currentNodes),
            size => placeNewNodeAt(undefined, size),
        );

        setNodes((prev) => [...prev, ...pastedNodes]);
        nodesRef.current = [...nodesRef.current, ...pastedNodes];
        setConnections((prev) => [...prev, ...nextConnections]);
        setSelectedNodeIds(new Set(pastedNodes.map((node) => node.id)));
        setSelectedConnectionId(null);
        setContextMenu(null);
        setDialogNodeId(pastedNodes[0]?.type === CanvasNodeType.Group ? null : pastedNodes[0]?.id || null);
        return true;
    }, [nodesRef, placeNewNodeAt, setNodes, setConnections, setSelectedNodeIds, setSelectedConnectionId, setContextMenu, setDialogNodeId]);

    const createTextNodeFromClipboard = useCallback(
        (text: string) => {
            const trimmed = text.trim();
            if (!trimmed) return false;

            const spec = getNodeSpec(CanvasNodeType.Text);
            const placement = placeNewNodeAt(undefined, spec);
            const node = {
                ...createCanvasNode(CanvasNodeType.Text, { x: placement.x + spec.width / 2, y: placement.y + spec.height / 2 }, { content: trimmed, status: NODE_STATUS_SUCCESS }),
                title: trimmed.slice(0, 32) || t("canvas.projectPage.clipboardText"),
            };

            nodesRef.current = [...nodesRef.current, node];
            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionId(null);
            setContextMenu(null);
            setDialogNodeId(node.id);
            return true;
        },
        [nodesRef, placeNewNodeAt, setNodes, setSelectedNodeIds, setSelectedConnectionId, setContextMenu, setDialogNodeId, t],
    );

    const pasteSystemClipboard = useCallback(async () => {
        if (!navigator.clipboard) return false;

        try {
            const items = await navigator.clipboard.read();
            const canvasClipboard = await readCanvasClipboardItem(items);
            if (canvasClipboard) {
                clipboardRef.current = canvasClipboard;
                pasteCopiedNodes();
                return true;
            }
            const imageItem = items.find((item) => findClipboardMediaType(item, "image"));
            if (imageItem) {
                const imageType = findClipboardMediaType(imageItem, "image");
                if (!imageType) return false;
                const blob = await imageItem.getType(imageType);
                const mimeType = imageType.replace(/^web /, "");
                const extension = mimeType.split("/")[1] || "png";
                const file = new File([blob], `clipboard-image.${extension}`, { type: mimeType });
                if (!await createImageFileNode(file, getCanvasCenter())) return false;
                message.success(t("canvas.projectPage.clipboardImageAdded"));
                return true;
            }

            const videoItem = items.find((item) => findClipboardMediaType(item, "video"));
            if (videoItem) {
                const videoType = findClipboardMediaType(videoItem, "video");
                if (!videoType) return false;
                const blob = await videoItem.getType(videoType);
                const mimeType = videoType.replace(/^web /, "");
                try {
                    const extension = mimeType.split("/")[1] || "mp4";
                    await createVideoFileNode(new File([blob], `clipboard-video.${extension}`, { type: mimeType }), getCanvasCenter());
                    message.success(t("canvas.projectPage.clipboardVideoAdded"));
                } catch {
                    message.error(t("canvas.projectPage.clipboardPasteFailed"));
                }
                return true;
            }

            const audioItem = items.find((item) => findClipboardMediaType(item, "audio"));
            if (audioItem) {
                const audioType = findClipboardMediaType(audioItem, "audio");
                if (!audioType) return false;
                const blob = await audioItem.getType(audioType);
                const mimeType = audioType.replace(/^web /, "");
                try {
                    const extension = mimeType.split("/")[1] || "mp3";
                    await createAudioFileNode(new File([blob], `clipboard-audio.${extension}`, { type: mimeType }), getCanvasCenter());
                    message.success(t("canvas.projectPage.clipboardAudioAdded"));
                } catch {
                    message.error(t("canvas.projectPage.clipboardPasteFailed"));
                }
                return true;
            }

            const text = await navigator.clipboard.readText();
            if (isLegacyCanvasClipboardText(text)) {
                // 画布剪贴板 JSON（复制兜底时以纯文本进入系统剪贴板）：转成应用内剪贴板后
                // 交给 pasteCopiedNodes 按节点粘贴，绝不能当成普通文本创建文字节点。
                const parsed = parseCanvasClipboard(text);
                if (parsed) clipboardRef.current = parsed;
                return false;
            }
            if (createTextNodeFromClipboard(text)) message.success(t("canvas.projectPage.clipboardTextAdded"));
            return Boolean(text.trim());
        } catch {
            return false;
        }
    }, [createAudioFileNode, createImageFileNode, createTextNodeFromClipboard, createVideoFileNode, getCanvasCenter, message, pasteCopiedNodes, t]);

    const pasteEventClipboard = useCallback(async (files: File[], text: string) => {
        const file = files.find((item) => isImageFile(item) || /^(video|audio)\//.test(item.type));
        if (file) {
            const position = getCanvasCenter();
            try {
                if (isImageFile(file)) {
                    if (!await createImageFileNode(file, position)) return false;
                    message.success(t("canvas.projectPage.clipboardImageAdded"));
                } else if (file.type.startsWith("video/")) {
                    await createVideoFileNode(file, position);
                    message.success(t("canvas.projectPage.clipboardVideoAdded"));
                } else {
                    await createAudioFileNode(file, position);
                    message.success(t("canvas.projectPage.clipboardAudioAdded"));
                }
            } catch {
                message.error(t("canvas.projectPage.clipboardPasteFailed"));
            }
            return true;
        }

        if (isLegacyCanvasClipboardText(text)) {
            const parsed = parseCanvasClipboard(text);
            if (parsed) {
                clipboardRef.current = parsed;
                return pasteCopiedNodes();
            }
            return false;
        }
        if (createTextNodeFromClipboard(text)) {
            message.success(t("canvas.projectPage.clipboardTextAdded"));
            return true;
        }
        return false;
    }, [createAudioFileNode, createImageFileNode, createTextNodeFromClipboard, createVideoFileNode, getCanvasCenter, message, pasteCopiedNodes, t]);

    useEffect(() => {
        const handlePaste = (event: ClipboardEvent) => {
            const data = event.clipboardData;
            if (!data) return;

            // ClipboardEvent 的 DataTransfer 只在事件期间可读，先保存文件和文本。
            const files = Array.from(data.files);
            if (!files.length) {
                for (const item of Array.from(data.items)) {
                    const file = item.kind === "file" ? item.getAsFile() : null;
                    if (file) files.push(file);
                }
            }
            const text = data.getData("text/plain");

            // 粘贴被丢弃时必须说明原因，否则用户只能看到「按了没反应」。
            // 但只有本次剪贴板真的带图片/视频/音频时才提示：普通文字粘贴与空剪贴板保持静默。
            const mediaPasted = files.some((file) => /^(image|video|audio)\//.test(file.type));
            const explainSkipped = (reason: "hidden" | "overlay" | "editor") => {
                if (!mediaPasted) return;
                message.warning({
                    content: reason === "hidden"
                        ? t("canvas.projectPage.pasteSkipCanvasHidden")
                        : reason === "overlay"
                            ? t("canvas.projectPage.pasteSkipPanelOpen")
                            : t("canvas.projectPage.pasteSkipEditorFocus"),
                    key: "canvas-paste-skipped",
                    duration: 4,
                });
            };

            if (!activeRef.current) {
                explainSkipped("hidden");
                return;
            }
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest(".canvas-blocking-overlay")) {
                explainSkipped("overlay");
                return;
            }
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true'],[data-canvas-no-zoom],[data-canvas-shortcuts-ignore]")) {
                explainSkipped("editor");
                return;
            }
            const canvasText = data.getData(CANVAS_CLIPBOARD_FORMAT) || data.getData(`web ${CANVAS_CLIPBOARD_FORMAT}`);
            const canvasClipboard = parseCanvasClipboard(canvasText || text);
            event.preventDefault();

            if (canvasClipboard) {
                clipboardRef.current = canvasClipboard;
                pasteCopiedNodes();
                return;
            }
            // 原生粘贴已提供媒体文件时直接导入；额外读取剪贴板可能等待权限/焦点，
            // 不应阻塞当前事件里的图片，也不能让后续剪贴板内容替换本次粘贴。
            if (files.some((file) => /^(image|video|audio)\//.test(file.type))) {
                void pasteEventClipboard(files, text);
                return;
            }
            void pasteSystemClipboard().then(async (handled) => {
                if (handled) return;
                if (await pasteEventClipboard(files, text)) return;
                if (localMultiClipboardFallbackRef.current) { pasteCopiedNodes(); return; }
                // 剪贴板里有东西，但浏览器没给出任何媒体文件和文本（典型是从资源管理器复制的图片文件）：
                // 这类「按了没反应」必须解释，否则用户无从自查。
                if (!mediaPasted && !text.trim() && data.types.length) message.warning({ content: t("canvas.projectPage.pasteSkipNoMedia"), key: "canvas-paste-skipped", duration: 4 });
            });
        };
        const handleWindowBlur = () => {
            localMultiClipboardFallbackRef.current = false;
        };
        window.addEventListener("paste", handlePaste);
        window.addEventListener("blur", handleWindowBlur);
        return () => {
            window.removeEventListener("paste", handlePaste);
            window.removeEventListener("blur", handleWindowBlur);
        };
    }, [activeRef, message, pasteCopiedNodes, pasteEventClipboard, pasteSystemClipboard, t]);

    return { copySelectedNodes, duplicateNode };
}

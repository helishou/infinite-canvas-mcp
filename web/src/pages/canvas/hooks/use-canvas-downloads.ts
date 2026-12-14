import { useCallback, type RefObject, useState } from "react";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";
import { getMediaBlob } from "@/services/file-storage";
import { backendMediaUrl } from "@/services/backend-api";
import { canvasNodePrimaryImage } from "@/lib/canvas/canvas-image-renderability";
import { canvasNodeDownloadPlan } from "@/lib/canvas/canvas-media-download";
import { App } from "antd";
import { exportCanvasNodes } from "@/lib/canvas/canvas-export";
import { audioExtension, imageExtension } from "@/lib/canvas/canvas-generation-helpers";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

export function useCanvasDownloads(nodesRef: RefObject<CanvasNodeData[]>, selectedNodeIdsRef: RefObject<Set<string>>) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [batchDownloading, setBatchDownloading] = useState(false);

    const downloadNodeImage = useCallback((node: CanvasNodeData) => {
        const isSmartGenerationNode = node.type === CanvasNodeType.Config && node.metadata?.smart === true;
        if (node.type !== CanvasNodeType.Image && !isSmartGenerationNode && node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio) return;
        const outputType = isSmartGenerationNode ? node.metadata?.generationMode || "image" : node.type;
        const image = outputType === "image" ? canvasNodePrimaryImage(node) : null;
        const extension = outputType === "video" ? "mp4" : outputType === "audio" ? audioExtension(node.metadata?.mimeType) : outputType === "text" ? "txt" : imageExtension(image?.mimeType || node.metadata?.content || "");
        const plan = canvasNodeDownloadPlan(node, outputType, extension);
        if (!plan) return;
        // 归档媒体按 storageKey 取 Blob 再保存：把原始 URL 交给浏览器下载会依赖代理链路、
        // 跨域探测和下载策略，失败时只在浏览器里留一条记录；取不到媒体时在页面上明确报错。
        void (async () => {
            if (plan.storageKey) {
                const blob = await getMediaBlob(plan.storageKey);
                if (!blob) throw new Error("canvas media is unavailable");
                return saveAs(blob, plan.filename);
            }
            if (!plan.url) throw new Error("canvas media is unavailable");
            saveAs(plan.url, plan.filename);
        })().catch(() => message.error(t("common.downloadFailed")));
    }, [message, t]);

    const downloadBatchImage = useCallback((node: CanvasNodeData, imageId: string) => {
        const image = node.metadata?.images?.find((item) => item.id === imageId);
        if (!image?.content && !image?.storageKey) return;
        const url = image.storageKey ? backendMediaUrl(image.storageKey) : image.content;
        saveAs(url, `canvas-image-${node.id}-${image.id}.${imageExtension(image.mimeType || url)}`);
    }, []);

    const batchDownloadSelectedNodes = useCallback(async () => {
        const targets = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id));
        if (!targets.length) return;
        setBatchDownloading(true);
        const hide = message.loading(t("canvas.toolbar.batchDownloading"), 0);
        try {
            const result = await exportCanvasNodes(targets, t("canvas.toolbar.batchDownload"));
            if (result.success > 0) {
                message.success(t("canvas.toolbar.batchDownloadSuccess", { count: result.success, failed: result.failed }));
            } else {
                message.error(t("canvas.toolbar.batchDownloadFailed"));
            }
        } catch (error) {
            console.error(error);
            message.error(t("canvas.toolbar.batchDownloadFailed"));
        } finally {
            hide();
            setBatchDownloading(false);
        }
    }, [message, nodesRef, selectedNodeIdsRef, t]);

    return { batchDownloading, downloadNodeImage, downloadBatchImage, batchDownloadSelectedNodes };
}

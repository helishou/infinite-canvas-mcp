import { useCallback, type RefObject, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { resolveBackendAgentEndpoint, runVideoAudioExtractTask } from "@/services/api/comfyui";
import { uploadImage } from "@/services/image-storage";
import { backendMediaUrl, createBackendGenerationLog, createBackendTask, detectVideoSceneCuts, resolveComfyMediaUrl, updateBackendGenerationLog, updateBackendTask } from "@/services/backend-api";
import { nanoid } from "nanoid";
import { captureVideoFrame, type VideoFramePosition } from "@/lib/canvas/canvas-video-frame";
import { extractShotKeyframes } from "@/lib/canvas/video-shot-keyframes";
import { App } from "antd";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import type { useCanvasDocument } from "@/pages/canvas/hooks/use-canvas-document";
import { imageMetadata } from "@/lib/canvas/canvas-node-factory";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { fitVideoNodeSize } from "@/lib/canvas/canvas-node-size";
import type { CanvasInsertionTarget } from "./use-canvas-file-import";

type ExtractionOptions = {
    projectId: string;
    containerRef: RefObject<HTMLDivElement | null>;
    setConnections: ReturnType<typeof useCanvasDocument>["setConnections"];
    setContextMenu: (value: null) => void;
    setToolbarNodeId: (id: string | null) => void;
};

function outputPosition(nodes: CanvasNodeData[], source: CanvasNodeData, size: { width: number; height: number }) {
    const x = source.position.x + source.width + 96;
    let y = source.position.y + source.height / 2 - size.height / 2;
    while (nodes.some(item => item.id !== source.id && item.position.x < x + size.width && item.position.x + item.width > x
        && item.position.y < y + size.height && item.position.y + item.height > y)) {
        y += size.height + 24;
    }
    return { x, y };
}

export function useCanvasVideoExtraction(
    { nodesRef, setNodes, setSelectedNodeIds, setSelectedConnectionId, setDialogNodeId }: CanvasInsertionTarget,
    { projectId, containerRef, setConnections, setContextMenu, setToolbarNodeId }: ExtractionOptions,
) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    // 视频批量抽首帧：同一时间只允许一个节点在跑，避免并发解码把浏览器卡死。
    const [extractingKeyframeNodeId, setExtractingKeyframeNodeId] = useState<string | null>(null);
    const [extractingAudioNodeIds, setExtractingAudioNodeIds] = useState<Set<string>>(() => new Set());
    const extractingAudioNodeIdsRef = useRef(new Set<string>());

    const findVideo = useCallback((nodeId: string) =>
        Array.from(containerRef.current?.querySelectorAll<HTMLVideoElement>("video[data-canvas-video]") || [])
            .find(video => video.dataset.canvasVideo === nodeId), [containerRef]);

    const captureVideoNodeFrame = useCallback(
        async (nodeId: string, position: VideoFramePosition) => {
            setContextMenu(null);
            const node = nodesRef.current.find((item) => item.id === nodeId);
            const video = findVideo(nodeId);
            if (node?.type !== CanvasNodeType.Video || !node.metadata?.content || !video) return message.error(t("canvas.videoFrames.failed"));
            try {
                const image = await uploadImage(await captureVideoFrame(node.metadata.content, position, video.currentTime));
                const size = fitVideoNodeSize(image.width, image.height);
                const id = nanoid();
                const child: CanvasNodeData = {
                    id,
                    type: CanvasNodeType.Image,
                    title: t(`canvas.videoFrames.${position}Title`, { name: node.title || t("assets.kinds.video") }),
                    position: outputPosition(nodesRef.current, node, size),
                    ...size,
                    metadata: imageMetadata(image),
                };
                setNodes((prev) => [...prev, child]);
                setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: id }]);
                setSelectedNodeIds(new Set([id]));
                setSelectedConnectionId(null);
                setDialogNodeId(id);
                message.success(t("canvas.videoFrames.captured"));
            } catch {
                message.error(t("canvas.videoFrames.failed"));
            }
        },
        [findVideo, message, nodesRef, setConnections, setContextMenu, setDialogNodeId, setNodes, setSelectedConnectionId, setSelectedNodeIds, t],
    );

    const extractVideoNodeKeyframes = useCallback(
        async (nodeId: string) => {
            setContextMenu(null);
            const node = nodesRef.current.find((item) => item.id === nodeId);
            if (node?.type !== CanvasNodeType.Video || !node.metadata?.content) return message.error(t("canvas.videoFrames.failed"));
            if (extractingKeyframeNodeId) return;
            setExtractingKeyframeNodeId(nodeId);
            // 组壳的 id 必须在 try 外声明：catch 分支要靠它把空壳清掉。
            const groupId = nanoid();
            // 抽首帧也要进生成日志和任务中心：否则用户关掉弹窗就再也看不到这次跑了多久、抽了多少。
            const logStartedAtMs = Date.now();
            let logId: string | null = null;
            // 先建一条 running 记录拿到 id，之后所有状态变化都走更新，不会刷出一串重复日志。
            void createBackendGenerationLog({
                projectId,
                platform: "canvas-video",
                status: "running",
                model: "shot-keyframe-extract",
                prompt: node.metadata.content,
                nodeId: node.id,
                taskMode: "extract-keyframes",
                references: [],
                inputCounts: { video: 1 },
                startedAt: new Date(logStartedAtMs).toISOString(),
                durationMs: 0,
                outputs: [],
                params: { sourceVideoNodeId: node.id },
            })
                .then((created) => {
                    logId = created.log?.id || null;
                })
                .catch(() => {
                    // 日志写失败不该让抽帧本身失败。
                });
            const finishLog = (patch: Record<string, unknown>) => {
                if (!logId) return;
                void updateBackendGenerationLog(logId, { ...patch, durationMs: Date.now() - logStartedAtMs }).catch(() => {});
            };
            // 任务中心读的是 tasks 表，不是日志表，所以再登记一条任务让用户能在那里看到进度。
            // kind 沿用 workbench:* 的纯前端任务形态：只做记录，实际执行在浏览器里。
            const taskId = `extract-keyframes-${nanoid()}`;
            void createBackendTask("workbench:extract-keyframes", { sourceNodeId: node.id }, { projectId, nodeId: node.id }, taskId)
                .then(() => {
                    void updateBackendTask(taskId, { status: "running", progress: 0 }).catch(() => {});
                })
                .catch(() => {});
            const finishTask = (status: "succeeded" | "failed" | "cancelled", progress: number, error?: string) => {
                void updateBackendTask(taskId, { status, progress, ...(error ? { error } : {}) }).catch(() => {});
            };
            try {
                // 先落地一个 loading 状态的组壳：切点检测 + 逐帧上传可能要几十秒，
                // 全程没有任何节点出现的话，用户只能对着画布干等。
                const baseTitle = node.title || t("assets.kinds.video");
                const shell: CanvasNodeData = {
                    id: groupId,
                    type: CanvasNodeType.Group,
                    title: baseTitle,
                    position: { x: node.position.x + node.width + 120, y: node.position.y },
                    width: 280,
                    height: 120,
                    metadata: { status: "loading", runProgress: 0, sourceVideoNodeId: node.id },
                };
                setNodes((prev) => [...prev, shell]);
                setSelectedNodeIds(new Set([groupId]));
                setSelectedConnectionId(null);
                const patchShell = (patch: Partial<CanvasNodeData["metadata"]>) =>
                    setNodes((prev) => prev.map((item) => (item.id === groupId ? { ...item, metadata: { ...item.metadata, ...patch } } : item)));

                const { cuts: sceneCuts } = await detectVideoSceneCuts(projectId, node.id);
                const result = await extractShotKeyframes(node.metadata.content, {
                    sceneCuts,
                    onProgress: (ratio) => {
                        // 检测阶段占前 60%，与后续抽帧上传共用同一条进度条。
                        patchShell({ runProgress: ratio * 0.6 });
                        void updateBackendTask(taskId, { progress: ratio * 0.6 }).catch(() => {});
                    },
                });
                if (!result.blobs.length) {
                    // 什么都没抽到就别留一个空壳在画布上。
                    setNodes((prev) => prev.filter((item) => item.id !== groupId));
                    finishLog({ status: "failed", error: t("canvas.videoFrames.noShots") });
                    finishTask("failed", 0, t("canvas.videoFrames.noShots"));
                    message.warning(t("canvas.videoFrames.noShots"));
                    return;
                }

                const images = await Promise.all(
                    result.blobs.map(async (blob, index) => {
                        const image = await uploadImage(blob);
                        const ratio = 0.6 + ((index + 1) / result.blobs.length) * 0.4;
                        patchShell({ runProgress: ratio });
                        void updateBackendTask(taskId, { progress: ratio }).catch(() => {});
                        return image;
                    }),
                );
                const memberIds = images.map(() => nanoid());
                const columns = Math.min(4, Math.max(1, Math.ceil(Math.sqrt(images.length))));
                const rows = Math.ceil(images.length / columns);
                const cell = fitVideoNodeSize(result.width, result.height);
                const cellWidth = cell.width;
                const cellHeight = cell.height;
                const groupWidth = 48 + columns * cellWidth + Math.max(0, columns - 1) * 14;
                const groupHeight = 52 + rows * cellHeight + Math.max(0, rows - 1) * 14;
                const groupX = node.position.x + node.width + 120;
                const groupY = node.position.y;

                const group: CanvasNodeData = {
                    id: groupId,
                    type: CanvasNodeType.Group,
                    title: t("canvas.videoFrames.shotGroupTitle", { name: baseTitle, count: images.length }),
                    position: { x: groupX, y: groupY },
                    width: groupWidth,
                    height: groupHeight,
                    metadata: {
                        orderedGroup: true,
                        orderedGroupColumns: columns,
                        groupSlots: memberIds,
                        sourceVideoNodeId: node.id,
                        shotCount: images.length,
                    },
                };

                const members: CanvasNodeData[] = images.map((image, index) => {
                    const column = index % columns;
                    const row = Math.floor(index / columns);
                    return {
                        id: memberIds[index],
                        type: CanvasNodeType.Image,
                        title: t("canvas.videoFrames.shotTitle", { index: index + 1 }),
                        position: {
                            x: groupX + 24 + column * (cellWidth + 14),
                            y: groupY + 52 + row * (cellHeight + 14),
                        },
                        width: cellWidth,
                        height: cellHeight,
                        metadata: {
                            ...imageMetadata(image),
                            docType: "shotKeyframe",
                            shotNumber: index + 1,
                            shotTime: result.cuts[index]?.time ?? 0,
                            shotScore: result.cuts[index]?.score ?? 0,
                            sourceVideoNodeId: node.id,
                            // 成员归属必须在建组时一起写：只写 groupSlots 时，任何一次复制/拖拽都会让账本和归属漂开。
                            groupId,
                        },
                    };
                });

                // 组壳已经占位，这里是替换而不是追加，否则会多出一个空壳。
                setNodes((prev) => [...prev.filter((item) => item.id !== groupId), group, ...members]);
                setConnections((prev) => [
                    ...prev.filter((connection) => connection.toNodeId !== groupId),
                    { id: nanoid(), fromNodeId: node.id, toNodeId: groupId },
                    ...memberIds.map((memberId) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: memberId })),
                ]);
                setSelectedNodeIds(new Set([groupId]));
                setSelectedConnectionId(null);
                finishLog({
                    status: "success",
                    outputs: result.cuts.map((cut, index) => ({ type: "image", shotIndex: index + 1, time: cut.time, score: cut.score, nodeId: memberIds[index] })),
                    params: { sourceVideoNodeId: node.id, shotCount: images.length, groupNodeId: groupId },
                });
                finishTask("succeeded", 1);
                message.success(t("canvas.videoFrames.extracted", { count: images.length }));
            } catch (error) {
                // 失败时清掉壳，别在画布上留一个永远转圈的组。
                setNodes((prev) => prev.filter((item) => item.id !== groupId || item.metadata?.orderedGroup));
                const reason = error instanceof Error ? error.message : String(error);
                finishLog({ status: "failed", error: reason });
                finishTask("failed", 0, reason);
                message.error(t("canvas.videoFrames.failed"));
            } finally {
                setExtractingKeyframeNodeId(null);
            }
        },
        [extractingKeyframeNodeId, message, nodesRef, projectId, setConnections, setContextMenu, setNodes, setSelectedConnectionId, setSelectedNodeIds, t],
    );

    const extractVideoAudio = useCallback(async (sourceNode: CanvasNodeData) => {
        if (extractingAudioNodeIdsRef.current.has(sourceNode.id)) return;
        const latest = sourceNode.metadata?.loopOutputHistory?.at(-1);
        const storageKey = sourceNode.metadata?.storageKey || latest?.storageKey || "";
        const videoElement = findVideo(sourceNode.id);
        const content = sourceNode.metadata?.content || sourceNode.metadata?.url || latest?.content || latest?.url || "";
        const url = storageKey ? backendMediaUrl(storageKey) : videoElement?.currentSrc || videoElement?.src || resolveComfyMediaUrl(content);
        if (!url) {
            message.error(t("canvas.videoAudioExtract.failed", { error: t("canvas.videoAudioExtract.missingVideo") }));
            return;
        }

        extractingAudioNodeIdsRef.current.add(sourceNode.id);
        setExtractingAudioNodeIds(new Set(extractingAudioNodeIdsRef.current));
        videoElement?.pause();
        try {
            const { endpoint, token } = resolveBackendAgentEndpoint();
            const result = await runVideoAudioExtractTask(endpoint, token, {
                storageKey: storageKey || undefined,
                url,
                name: sourceNode.title || t("assets.kinds.video"),
                projectId,
                nodeId: sourceNode.id,
                taskId: `canvas-video-audio-${nanoid()}`,
            });
            const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
            const position = outputPosition(nodesRef.current, sourceNode, spec);
            const id = `audio-${nanoid()}`;
            const baseName = (sourceNode.title || t("assets.kinds.video")).replace(/\.[^.]+$/, "");
            setNodes((previous) => [...previous, {
                id,
                type: CanvasNodeType.Audio,
                title: `${baseName}.mp3`,
                position,
                width: spec.width,
                height: spec.height,
                metadata: {
                    content: result.url,
                    storageKey: result.storageKey,
                    status: "success",
                    bytes: result.bytes || 0,
                    mimeType: result.mimeType,
                    durationMs: result.durationMs,
                },
            }]);
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionId(null);
            setToolbarNodeId(id);
            message.success(t("canvas.videoAudioExtract.done"));
        } catch (error) {
            message.error(t("canvas.videoAudioExtract.failed", { error: error instanceof Error ? error.message : String(error) }));
        } finally {
            extractingAudioNodeIdsRef.current.delete(sourceNode.id);
            setExtractingAudioNodeIds(new Set(extractingAudioNodeIdsRef.current));
        }
    }, [findVideo, message, nodesRef, projectId, setNodes, setSelectedConnectionId, setSelectedNodeIds, setToolbarNodeId, t]);

    return { extractingKeyframeNodeId, extractingAudioNodeIds, captureVideoNodeFrame, extractVideoNodeKeyframes, extractVideoAudio };
}

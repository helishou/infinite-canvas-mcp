import { useMobileBack } from "@/hooks/use-mobile-back";
import { useCanvasHost, useCanvasTransientEscape } from "@/lib/canvas/canvas-host";
import { createPortal } from "react-dom";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import type { ReactNode } from "react";
import { ChevronRight, X, Copy, Download, FileText, Image as ImageIcon, ListRestart, MapPinned, Move, Music2, Package, Plus, Puzzle, RefreshCw, Settings2, Star, Trash2, User, Video, CircleAlert, Check } from "lucide-react";

import { isH3NodeType } from "@/lib/canvas/canvas-delta";
import { canvasThemes, type CanvasTheme } from "@/lib/canvas-theme";
import { formatBytes } from "@/lib/image-utils";
import { pickImageSource } from "@/lib/image-thumbnail";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { buildNodeContext } from "@/lib/canvas/plugin-node-context";
import { useThemeStore } from "@/stores/use-theme-store";
import { useBackendStore } from "@/stores/use-backend-store";
import { CanvasCollaborativeText } from "./canvas-collaborative-text";
import { CanvasNodeType, type CanvasNodeData, type CanvasNodeImage, type CanvasNodeText, type Position } from "@/types/canvas";
import type { CanvasNodeContext, CanvasPluginHost } from "@/types/canvas-plugin";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { ensureImagePreview, getImagePreviewRevisionFor, previewUrlFor, resolveImageUrl, subscribeImagePreview } from "@/services/image-storage";
import { useTranslation } from "react-i18next";
import { useCanvasNodePreview } from "@/lib/canvas/canvas-drag-preview";
import { ensureVideoPreview, getVideoPreviewRevision, subscribeVideoPreview, videoPreviewUrlFor } from "@/lib/canvas/canvas-video-frame";
import { getPluginNodeView } from "@/stores/canvas/plugin-node-view";
import { orderedGroupColumnCount, orderedGroupDisplaySlots, orderedGroupLayout } from "@/lib/canvas/ordered-group";
import type { EntityDrop } from "@/lib/canvas/entity-node-edit";
import { canvasNodeImage, hasRenderableCanvasImage, isEntityAssetNode } from "@/lib/canvas/canvas-image-renderability";
import { SmartImageHistoryActions } from "./smart-image-history-actions";
import { fitImageNodeSize, IMAGE_NODE_MIN_SIDE, isAspectLockedImageNode } from "@/lib/canvas/canvas-node-size";
import { TOUCH_DRAG_THRESHOLD } from "@/lib/canvas/canvas-gesture";
import { shouldStartCanvasNodeDrag } from "./canvas-node-drag";
import { CanvasNodePanelFrame } from "./canvas-node-panel-frame";
import { useCanvasNodeLivePreview, type CanvasNodeLivePreview } from "@/services/canvas-node-live-preview";
import { productionReadinessStore } from "@/stores/canvas/production-readiness";
import { GenRing } from "./canvas-gen-indicator";
import { nodeActiveCreatedAt, useCanvasTaskTiming, useElapsedSeconds } from "@/hooks/use-running-task-count";

type ResizeCorner = "top-left" | "top-right" | "bottom-left" | "bottom-right";
// 选中态取画布主题：浅色 #2f80ff / 深色 #60a5fa。写死亮蓝会让暗色主题下的
// canvasThemes.canvas.selectionStroke 形同虚设，缩略壳与主卡片也会用不同的蓝。
const selectionStroke = (theme: CanvasTheme) => theme.canvas.selectionStroke;
// 只有节点确实缩到难以承载编辑内容时才切换概览，避免常用缩放区间过早换壳。
const NODE_DETAIL_MODE_ENTER_SCREEN_SIZE = 180;
const NODE_OVERVIEW_MODE_ENTER_SCREEN_SIZE = 100;
// 角色节点折叠时底部缩略条只展示前几张；只为这几张生成画布预览，
// 避免多套 outfit 的角色节点把整套原图都下载并解码进内存。
const CHARACTER_VISIBLE_THUMB_COUNT = 5;
const emptyPluginView: Record<string, unknown> = {};
const subscribeNoPluginView = () => () => undefined;

export type CanvasNodeProps = {
    projectId: string;
    data: CanvasNodeData;
    // 由画布统一传入，供远处概览壳复用，避免每个概览节点单独订阅主题状态。
    theme: CanvasTheme;
    previewPosition?: Position;
    previewBounds?: { width: number; height: number; position: Position };
    scale: number;
    isSelected: boolean;
    isRelated: boolean;
    isFocusRelated: boolean;
    isConnectionTarget: boolean;
    isConnecting: boolean;
    isConnectionSource?: boolean;
    referenceSelectionState?: "target" | "disabled" | "available";
    selectionPurpose?: "reference" | "video-compare";
    showPanel: boolean;
    showImageInfo: boolean;
    /** Hide canvas-only gestures when a project adapter does not expose those writes. */
    hideResizeHandles?: boolean;
    hideConnectionHandles?: boolean;
    titleEditable?: boolean;
    mentionReferences?: CanvasResourceReference[];
    pluginHost?: CanvasPluginHost;
    registryVersion?: number;
    renderPanel?: (node: CanvasNodeData) => ReactNode;
    panelContainer?: HTMLElement | null;
    onClosePanel?: () => void;
    renderNodeContent?: (node: CanvasNodeData) => ReactNode;
    groupChildCount?: number;
    isGroupDropTarget?: boolean;
    batchExpanded?: boolean;
    isHovered?: boolean;
    overviewMode?: boolean;
    onMouseDown: (event: React.MouseEvent, nodeId: string) => void;
    onSelectCapture?: (event: React.MouseEvent, nodeId: string) => void;
    onHoverStart: (nodeId: string) => void;
    onHoverEnd: (nodeId: string) => void;
    onConnectStart: (event: React.MouseEvent, nodeId: string, handleType: "source" | "target") => void;
    onResizeStart: (nodeId: string) => void;
    onResize: (nodeId: string, width: number, height: number, position?: Position) => void;
    // Omitted bounds commit the manual preview; null discards it; explicit bounds auto-fit media.
    onResizeEnd: (nodeId: string, bounds?: { width: number; height: number; position: Position } | null) => void;
    onEditEntity?: (node: CanvasNodeData) => void;
    onEntityDrop?: (node: CanvasNodeData, ref: EntityDrop) => void;
    onTitleChange: (nodeId: string, title: string) => void;
    onToggleBatch?: (nodeId: string) => void;
    onSetBatchPrimary?: (nodeId: string, itemId: string) => void;
    /** 角色节点：选中某个造型作为「生成替换目标」，选择持久化到 metadata.characterGenerationTargetIndex。 */
    onSetCharacterGenerationTarget?: (nodeId: string, index: number) => void;
    /** 角色节点：追加一个空的造型槽并把生成目标指向它，随后用新提示词生成即得到新造型。 */
    onAddCharacterOutfitSlot?: (nodeId: string, outfitName: string) => void;
    onSwitchCharacterVersion?: (nodeId: string, outfitIndex: number, versionIndex: number) => void;
    onDuplicateBatchImage?: (node: CanvasNodeData, imageId: string) => void;
    onDownloadBatchImage?: (node: CanvasNodeData, imageId: string) => void;
    onRetryBatchImage?: (node: CanvasNodeData, imageId: string) => void;
    onDeleteBatchImage?: (nodeId: string, imageId: string) => void;
    onRetry?: (node: CanvasNodeData) => void;
    onViewImage?: (node: CanvasNodeData, imageId?: string) => void;
    onSelectReference?: (nodeId: string) => void;
    onContextMenu: (event: React.MouseEvent, nodeId: string) => void;
};

function nodeTypeIcon(node: CanvasNodeData) {
    if (node.type.includes("minimax-h3") || node.type === CanvasNodeType.Video) return Video;
    if (node.type === CanvasNodeType.Image) return ImageIcon;
    if (node.type === CanvasNodeType.Audio) return Music2;
    if (node.type === CanvasNodeType.Text) return FileText;
    if (node.type === CanvasNodeType.Character) return User;
    if (node.type === CanvasNodeType.Scene) return MapPinned;
    if (node.type === CanvasNodeType.Prop) return Package;
    if (node.type === CanvasNodeType.Loop) return ListRestart;
    if (node.type === CanvasNodeType.Config) {
        const mode = node.metadata?.generationMode || (node.metadata?.smart ? "image" : undefined);
        if (mode === "video") return Video;
        if (mode === "audio") return Music2;
        if (mode === "text") return FileText;
        if (mode === "image") return ImageIcon;
    }
    return Settings2;
}

function nodeAccentColor(node: CanvasNodeData, theme: CanvasTheme) {
    if (node.type === CanvasNodeType.Character) return theme.node.typeStroke.character;
    if (node.type === CanvasNodeType.Scene) return theme.node.typeStroke.scene;
    if (node.type === CanvasNodeType.Prop) return theme.node.typeStroke.prop;
    if (node.type === CanvasNodeType.Group) return theme.node.typeStroke.group;
    if (node.type.includes("minimax-h3")) return theme.node.linkActive;
    return theme.node.muted;
}

/**
 * 生成中判定：节点级 status 或任一产出（图片 / 文本 / H3 分镜）仍在排队或生成。
 * 概览壳与紧凑壳都据此补上活动标记，避免缩小后和普通节点长得一样。
 */
function isNodeGenerating(node: CanvasNodeData) {
    const pending = (status: unknown) => status === "loading" || status === "queued";
    const metadata = node.metadata as (CanvasNodeData["metadata"] & { segments?: Array<{ status?: string }> }) | undefined;
    if (!metadata) return false;
    if (pending(metadata.status)) return true;
    if (metadata.images?.some((image) => pending(image.status)) || metadata.texts?.some((text) => pending(text.status))) return true;
    return Array.isArray(metadata.segments) && metadata.segments.some((segment) => pending(segment.status));
}

/**
 * 生成完成揭幕（对齐影策 useGenerationReveal）：节点从 loading/queued 变为 success 时，
 * 一次性返回 true（约 2.4s），用于播放「已完成」徽章的弹出→淡出动画。
 */
function useGenerationDoneReveal(generating: boolean, status: unknown) {
    const prev = useRef<{ generating: boolean; status: unknown }>({ generating, status });
    const [revealing, setRevealing] = useState(false);
    const effectiveStatus = status === "success" || status === "error" ? status : undefined;
    if (prev.current.generating && !generating && effectiveStatus === "success" && !revealing) {
        setRevealing(true);
    }
    prev.current = { generating, status };
    useEffect(() => {
        if (!revealing) return;
        const timer = window.setTimeout(() => setRevealing(false), 2400);
        return () => window.clearTimeout(timer);
    }, [revealing]);
    return revealing;
}

/** 后端回写的运行进度（0–1）；生成中但进度未知时返回 undefined，角标只显示转圈。 */
function nodeRunProgress(node: CanvasNodeData) {
    const progress = node.metadata?.runProgress;
    return typeof progress === "number" && progress > 0.01 && progress < 1 ? Math.round(progress * 100) : undefined;
}

/**
 * 生成态的实时预览帧覆盖层。帧来自工作流里用户选中的预览桥节点，
 * 只在任务运行期间出现；不写节点 metadata，正式产物仍由原有回写链路落库。
 * 画布节点处在父级 scale 变换层内，角标字号要按 scale 反向补偿。
 */
function NodeLivePreviewLayer({ frame, theme, scale }: { frame: CanvasNodeLivePreview; theme: CanvasTheme; scale: number }) {
    const stepLabel = Number.isFinite(frame.step) && Number.isFinite(frame.total) ? ` ${frame.step}/${frame.total}` : "";
    const label = frame.source === "step" ? `实时预览${stepLabel}` : "节点完成帧";
    const fontSize = Math.max(9, Math.min(11 / Math.max(scale, 0.01), 18));
    return (
        <div
            className="pointer-events-none absolute inset-0 z-40 overflow-hidden rounded-[inherit]"
            style={{ background: "rgba(0,0,0,0.72)" }}
            data-canvas-live-preview={frame.nodeId || "unknown"}
        >
            {frame.mime?.startsWith("video/") || frame.dataUrl.startsWith("data:video/")
                ? <video src={frame.dataUrl} autoPlay loop muted playsInline className="h-full w-full select-none object-contain" />
                : <img src={frame.dataUrl} alt="" draggable={false} className="h-full w-full select-none object-contain" />}
            <div
                className="absolute left-1 top-1 flex items-center gap-1 rounded-full px-1.5 py-0.5 font-medium text-white"
                style={{ background: "rgba(0,0,0,0.62)", fontSize, lineHeight: 1.2 }}
            >
                <span className="inline-block shrink-0 rounded-full" style={{ width: fontSize * 0.55, height: fontSize * 0.55, background: theme.node.generating }} />
                <span className="whitespace-nowrap">{label}</span>
                {frame.nodeId ? <span className="whitespace-nowrap opacity-70">#{frame.nodeId}</span> : null}
            </div>
        </div>
    );
}

type OverviewImage = Pick<CanvasNodeImage, "content" | "storageKey" | "naturalWidth" | "naturalHeight">;

function overviewImageForNode(node: CanvasNodeData): OverviewImage | undefined {
    if (node.type === CanvasNodeType.Character) {
        const images = node.metadata?.characterImages || [];
        const image = images[Math.min(Math.max(node.metadata?.characterPrimaryIndex || 0, 0), Math.max(images.length - 1, 0))];
        return image ? { content: image.url, storageKey: image.storageKey, naturalWidth: image.width, naturalHeight: image.height } : undefined;
    }
    if (node.type === CanvasNodeType.Scene) {
        const image = node.metadata?.sceneImage;
        return image ? { content: image.url, storageKey: image.storageKey, naturalWidth: image.width, naturalHeight: image.height } : undefined;
    }
    if (node.type === CanvasNodeType.Prop) {
        const image = node.metadata?.propImage;
        return image ? { content: image.url, storageKey: image.storageKey, naturalWidth: image.width, naturalHeight: image.height } : undefined;
    }
    const images = node.metadata?.images || [];
    const primary = images.find((image) => image.id === node.metadata?.primaryImageId) || images[0];
    if (primary) return primary;
    // Backend 单图结果可直接存于智能节点 metadata，概览与完整视图使用同一解析。
    return canvasNodeImage(node) || undefined;
}

function overviewSummary(node: CanvasNodeData) {
    const metadata = node.metadata;
    if (metadata?.folderProjectNode && typeof metadata.prompt === "string" && metadata.prompt.trim()) return metadata.prompt;
    if (node.type === CanvasNodeType.Character) return `${metadata?.characterName || node.title || "角色"} · ${metadata?.characterImages?.length || 0} 张参考图`;
    if (node.type === CanvasNodeType.Scene) return `${metadata?.sceneName || node.title || "场景"}${metadata?.sceneDescription ? ` · ${metadata.sceneDescription}` : ""}`;
    if (node.type === CanvasNodeType.Prop) return `${metadata?.propName || node.title || "道具"}${metadata?.propDescription ? ` · ${metadata.propDescription}` : ""}`;
    if (node.type === CanvasNodeType.Text || metadata?.generationMode === "text") return metadata?.content || metadata?.prompt || metadata?.texts?.[0]?.content || node.title || "文本";
    if (node.type === CanvasNodeType.Audio || metadata?.generationMode === "audio") return `${node.title || "音频"}${metadata?.durationMs ? ` · ${Math.round(metadata.durationMs / 1000)} 秒` : ""}`;
    if (node.type === CanvasNodeType.Video || metadata?.generationMode === "video") return `${node.title || "视频"}${metadata?.status ? ` · ${metadata.status}` : ""}`;
    if (node.type === CanvasNodeType.Group) return `${node.title || "分组"} · ${metadata?.groupLocked ? "已锁定" : "分组"}`;
    if (node.type === CanvasNodeType.Loop) return node.title || "循环";
    return metadata?.prompt || metadata?.content || node.title || node.type;
}

function videoSourceFromSegment(segment: Record<string, unknown> | undefined) {
    const result = segment?.result;
    if (typeof result === "string") return result;
    if (result && typeof result === "object") {
        const value = result as Record<string, unknown>;
        return typeof value.url === "string" ? value.url : typeof value.video_url === "string" ? value.video_url : undefined;
    }
    const first = Array.isArray(segment?.results) ? segment.results[0] : undefined;
    if (first && typeof first === "object") {
        const value = first as Record<string, unknown>;
        return typeof value.url === "string" ? value.url : typeof value.video_url === "string" ? value.video_url : undefined;
    }
    return undefined;
}

function overviewVideoSource(node: CanvasNodeData, selectedSegmentId?: string) {
    if (node.type === CanvasNodeType.Video || node.metadata?.generationMode === "video") return node.metadata?.content;
    if (!node.type.includes("minimax-h3")) return undefined;
    const segments = Array.isArray((node.metadata as Record<string, unknown> | undefined)?.segments) ? ((node.metadata as Record<string, unknown>).segments as Array<Record<string, unknown>>) : [];
    // selectedSegmentId 由插件窗口私有 view 提供；metadata 仅兼容没有打开过插件的旧节点。
    const selectedId = selectedSegmentId || String((node.metadata as Record<string, unknown> | undefined)?.selectedSegmentId || "");
    const segment = segments.find((item) => String(item.id || "") === selectedId) || segments[0];
    return videoSourceFromSegment(segment);
}

function OverviewImagePreview({ image, label, theme, generating }: { image: OverviewImage; label: string; theme: CanvasTheme; generating?: boolean }) {
    const backendConnected = useBackendStore((state) => state.connected);
    const backendToken = useBackendStore((state) => state.token);
    const subscribe = useCallback((listener: () => void) => subscribeImagePreview(image.storageKey, listener), [image.storageKey]);
    const getRevision = useCallback(() => getImagePreviewRevisionFor(image.storageKey), [image.storageKey]);
    useSyncExternalStore(subscribe, getRevision, () => 0);
    const [source, setSource] = useState(image.storageKey ? "" : image.content || "");

    useEffect(() => {
        let cancelled = false;
        if (image.storageKey) {
            // Keep full-resolution archive media out of overview <img> elements.
            // A large canvas can mount hundreds of nodes at once; decode only the cached WebP thumbnail.
            void ensureImagePreview(image.storageKey);
        } else {
            void resolveImageUrl(undefined, image.content || "")
                .then((url) => {
                    if (!cancelled) setSource(url || image.content || "");
                })
                .catch(() => {
                    if (!cancelled) setSource(image.content || "");
                });
        }
        return () => {
            cancelled = true;
        };
    }, [backendConnected, backendToken, image.content, image.storageKey]);

    // Archived images wait for the small local preview instead of decoding the original at overview scale.
    const src = image.storageKey ? previewUrlFor(image.storageKey) : source;
    return src ? (
        <img src={src} alt={label} draggable={false} loading="lazy" decoding="async" fetchPriority="low" className="pointer-events-none h-full w-full select-none object-cover" />
    ) : generating ? (
        <div className="flex h-full w-full items-center justify-center" style={{ background: theme.toolbar.activeBg }}>
            <GenRing theme={theme} size={28} compact />
        </div>
    ) : (
        <div className="flex h-full w-full items-center justify-center" style={{ background: theme.toolbar.activeBg }}>
            <ImageIcon className="size-5 opacity-35" />
        </div>
    );
}

function OverviewVideoPreview({ source, label, theme, iconSize = 20 }: { source: string; label: string; theme: CanvasTheme; iconSize?: number }) {
    const subscribe = useCallback((listener: () => void) => subscribeVideoPreview(source, listener), [source]);
    const getRevision = useCallback(() => getVideoPreviewRevision(source), [source]);
    useSyncExternalStore(subscribe, getRevision, () => 0);
    useEffect(() => {
        ensureVideoPreview(source);
    }, [source]);
    const src = videoPreviewUrlFor(source);
    return src ? (
        <img src={src} alt={label} draggable={false} className="pointer-events-none h-full w-full select-none object-cover" />
    ) : (
        <div className="flex h-full w-full items-center justify-center">
            <Video style={{ width: iconSize, height: iconSize, color: theme.node.linkActive, opacity: 0.78 }} />
        </div>
    );
}

function OverviewH3Preview({ data, projectId, label, theme, iconSize }: { data: CanvasNodeData; projectId: string; label: string; theme: CanvasTheme; iconSize: number }) {
    const view = useMemo(() => getPluginNodeView(projectId, data.id), [data.id, projectId]);
    const viewState = useSyncExternalStore(view.subscribe, view.getSnapshot, () => emptyPluginView);
    const selectedSegmentId = typeof viewState.selectedSegmentId === "string" ? viewState.selectedSegmentId : undefined;
    const source = overviewVideoSource(data, selectedSegmentId);
    return source ? (
        <OverviewVideoPreview source={source} label={label} theme={theme} iconSize={iconSize} />
    ) : (
        <div className="flex h-full w-full items-center justify-center">
            <Video style={{ width: iconSize, height: iconSize, color: theme.node.linkActive, opacity: 0.78 }} />
        </div>
    );
}

function useImagePreviewRevision(storageKey?: string) {
    const subscribe = useCallback((listener: () => void) => subscribeImagePreview(storageKey, listener), [storageKey]);
    const getRevision = useCallback(() => getImagePreviewRevisionFor(storageKey), [storageKey]);
    useSyncExternalStore(subscribe, getRevision, () => 0);
}

/** 缩小时保留真实媒体缩略图或信息卡，只卸载编辑器、播放器和插件详情。 */
export const CanvasNodeOverview = React.memo(function CanvasNodeOverview({
    data,
    projectId,
    theme,
    previewPosition,
    previewBounds,
    scale,
    isSelected,
    isConnectionTarget,
    isRelated,
    isFocusRelated,
    onMouseDown,
    onSelectCapture,
    onHoverStart,
    onHoverEnd,
    onContextMenu,
}: CanvasNodeProps) {
    const Icon = nodeTypeIcon(data);
    const position = previewBounds?.position || previewPosition || data.position;
    const width = previewBounds?.width || data.width;
    const height = previewBounds?.height || data.height;
    const active = isSelected || isConnectionTarget || isFocusRelated;
    const image = overviewImageForNode(data);
    const isH3 = !image && isH3NodeType(data.type);
    const videoSource = !image && !isH3 ? overviewVideoSource(data) : undefined;
    const isGroup = data.type === CanvasNodeType.Group;
    const isCharacter = data.type === CanvasNodeType.Character;
    const isScene = data.type === CanvasNodeType.Scene;
    const isProp = data.type === CanvasNodeType.Prop;
    // 实体节点（角色/场景/道具）缩小后统一用左下大名牌：原先只有角色有大名牌，
    // 场景与道具共用小字底条，缩小时分不出来。名牌尺寸沿用角色角标的屏幕恒定算法。
    const isEntityBadge = isCharacter || isScene || isProp;
    const isSmartGenerationNode = data.type === CanvasNodeType.Config && data.metadata?.smart === true;
    const isTextOverview = data.type === CanvasNodeType.Text || (isSmartGenerationNode && data.metadata?.generationMode === "text");
    const textOverviewTitle = data.title || "文本";
    // 字号在低倍率时维持约 14px 屏幕高度，但必须同时受节点宽高和两行标题容量约束，不能用 transform 放大后溢出。
    const textOverviewFontSize = Math.max(12, Math.min(14 / Math.max(scale, 0.01), (width * 0.8) / Math.max(1, Math.ceil(Array.from(textOverviewTitle).length / 2)), height * 0.28));
    const overviewIconSize = Math.min(44 / Math.max(scale, 0.01), Math.min(width, height) * 0.42);
    const characterBadgeFontSize = Math.min(15 / Math.max(scale, 0.01), width * 0.22, height * 0.3);
    const characterBadgeIconSize = Math.min(17 / Math.max(scale, 0.01), Math.min(width, height) * 0.38);
    const characterBadgePaddingX = Math.min(8 / Math.max(scale, 0.01), width * 0.05);
    const characterBadgePaddingY = Math.min(4 / Math.max(scale, 0.01), height * 0.04);
    const hasMediaPreview = Boolean(image || videoSource || isH3);
    const generating = isNodeGenerating(data);
    // H3 节点走插件自己的 /comfy/tasks/:id 预览通道，别让这里多起一个轮询。
    const livePreview = useCanvasNodeLivePreview(String(data.metadata?.runtimeTaskId || ""), generating && !isH3);
    const generatingPercent = generating ? nodeRunProgress(data) : undefined;
    // 概览壳处在父级 scale 变换层内，边框会细到看不见，标记只能靠「够大的色块 + 屏幕恒定尺寸的角标」表达。
    const generatingAccent = theme.node.generating;
    const generatingBadgeSize = Math.max(4, Math.min(16 / Math.max(scale, 0.01), Math.min(width, height) * 0.26));
    const generatingBadgeFontSize = Math.max(9, Math.min(11 / Math.max(scale, 0.01), width * 0.06));
    const generatingBadgePad = Math.max(1, generatingBadgeSize * 0.26);
    // 节点在屏幕上不够宽时只留标记点：百分比数字挤在小卡片上反而看不清。
    const showGeneratingPercent = generatingPercent !== undefined && width * scale >= 96 && height * scale >= 44;
    const generatingTint = `color-mix(in srgb, ${generatingAccent} 16%, transparent)`;
    // 生成中的节点用活动色铺底/着色，缩小后和一个橙块一样好认，不依赖被 scale 压扁的边框。
    const generatingBaseFill = `color-mix(in srgb, ${generatingAccent} 16%, ${theme.node.fill})`;
    const borderColor = active ? selectionStroke(theme) : generating ? generatingAccent : isRelated ? theme.node.muted : nodeAccentColor(data, theme);
    const summary = overviewSummary(data);
    const readinessRollups = useSyncExternalStore(productionReadinessStore.subscribe, productionReadinessStore.getNodeRollupMap);
    const readiness = !generating && isH3 ? readinessRollups[data.id] : undefined;
    const readinessColor = readiness === "ready" ? "#22c55e" : readiness === "attention" ? "#f59e0b" : undefined;
    const nodeStatus = (data.metadata as { status?: string } | undefined)?.status;
    const doneReveal = useGenerationDoneReveal(generating, nodeStatus);

    return (
        <div
            data-node-id={data.id}
            className={`node-element group/node absolute flex select-none overflow-hidden rounded-[var(--ui-radius-overlay)] cursor-grab active:cursor-grabbing ${isH3 ? "border" : "border-2"} ${isGroup ? "z-[5]" : isSelected ? "z-50" : "z-10"} ${generating && !active ? "canvas-node-generating" : ""}`}
            style={{
                transform: `translate(${position.x}px, ${position.y}px)`,
                width,
                height,
                color: theme.node.text,
                background: isGroup || isH3 || hasMediaPreview ? "transparent" : generating ? generatingBaseFill : theme.node.fill,
                borderColor,
                borderWidth: isGroup ? 3 : undefined,
                borderStyle: isGroup ? "dashed" : "solid",
                // 选中只换 borderColor，不再叠一圈 1px ring：边框处于 scale 变换层内，
                // 两道描边叠在一起就是肉眼看到的「双边框」。
                boxShadow: isRelated ? "var(--canvas-node-shadow)" : undefined,
                ...(generating ? ({ "--canvas-generating": generatingAccent, "--canvas-generating-ring": `${Math.max(3, 6 / Math.max(scale, 0.01))}px` } as React.CSSProperties) : null),
                // 画布节点处于父级 scale 变换层内；content-visibility:auto 在缩放到 24% 以下时
                // 会被部分浏览器误判为视口外，从而把概览节点整块跳过绘制。轻量壳本身已足够省开销，
                // 这里不再启用会影响可见性的浏览器跳过绘制。
                contain: "layout style",
            }}
            onMouseEnter={() => onHoverStart(data.id)}
            onMouseLeave={() => onHoverEnd(data.id)}
            onDoubleClick={(event) => event.stopPropagation()}
            onMouseDownCapture={(event) => {
                if (event.button !== 0) return;
                // Selection swaps the overview for the detailed renderer. The
                // overview's bubble handler can disappear before the same press.
                onSelectCapture?.(event, data.id);
                if (!event.defaultPrevented) onMouseDown(event, data.id);
            }}
            onContextMenu={(event) => onContextMenu(event, data.id)}
        >
            {livePreview ? <NodeLivePreviewLayer frame={livePreview} theme={theme} scale={scale} /> : null}
            {image ? (
                <OverviewImagePreview image={image} label={data.title || data.type} theme={theme} generating={generating} />
            ) : isH3 ? (
                <OverviewH3Preview data={data} projectId={projectId} label={data.title || data.type} theme={theme} iconSize={overviewIconSize} />
            ) : videoSource ? (
                <OverviewVideoPreview source={videoSource} label={data.title || data.type} theme={theme} iconSize={overviewIconSize} />
            ) : isTextOverview ? (
                <div className="flex h-full w-full items-center justify-center px-6 text-center" style={{ background: generating ? generatingBaseFill : theme.node.fill }}>
                    <span className="line-clamp-2 font-semibold leading-snug opacity-85" style={{ fontSize: textOverviewFontSize }}>
                        {textOverviewTitle}
                    </span>
                </div>
            ) : (
                <div className="relative flex h-full w-full min-w-0 flex-col justify-between overflow-hidden p-3" style={{ background: generating ? generatingBaseFill : theme.node.fill }}>
                    {!isGroup ? (
                        <Icon
                            aria-hidden="true"
                            className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
                            style={{ width: overviewIconSize, height: overviewIconSize, color: generating ? generatingAccent : nodeAccentColor(data, theme), opacity: generating ? 0.34 : 0.22 }}
                        />
                    ) : null}
                    <div className="relative flex min-w-0 items-center gap-2">
                        {!isGroup ? <Icon className="size-4 shrink-0 opacity-80" style={{ color: generating ? generatingAccent : nodeAccentColor(data, theme) }} /> : null}
                        <span className="truncate text-[11px] font-medium opacity-90">{data.title || data.type}</span>
                    </div>
                    <span className="relative line-clamp-2 text-[10px] leading-4 opacity-75">{summary}</span>
                </div>
            )}
            {/* 缩略图/文本会盖住底色，生成中再叠一层活动色，保证缩小后整块仍然泛橙。 */}
            {generating && (hasMediaPreview || isTextOverview) ? <div className="pointer-events-none absolute inset-0" style={{ background: generatingTint }} /> : null}
            {image || videoSource || isH3 ? (
                <div
                    className={`pointer-events-none absolute bottom-0 flex min-w-0 items-center text-white ${isEntityBadge ? "left-0 max-w-full rounded-tr-lg bg-[var(--canvas-media-scrim)] font-semibold" : "inset-x-0 gap-1 bg-[var(--canvas-media-scrim-soft)] px-2 py-1 text-[10px]"}`}
                    style={isEntityBadge ? { gap: Math.min(5 / Math.max(scale, 0.01), width * 0.03), padding: `${characterBadgePaddingY}px ${characterBadgePaddingX}px`, fontSize: characterBadgeFontSize, lineHeight: 1.15 } : undefined}
                >
                    <Icon className={isEntityBadge ? "shrink-0" : "size-3 shrink-0"} style={isEntityBadge ? { width: characterBadgeIconSize, height: characterBadgeIconSize } : undefined} />
                    <span className="min-w-0 truncate">{isEntityBadge ? (isCharacter ? data.metadata?.characterName || data.title || summary : isScene ? data.metadata?.sceneName || data.title || summary : data.metadata?.propName || data.title || summary) : data.title || summary}</span>
                </div>
            ) : null}
            {/* 场景/道具补一道类型色内描边：边框在 scale 变换层里会被压细，内描边贴边显示，
                缩小时靠颜色块即可区分三类实体；角色已有大名牌承载类型色，不再重复加描边。 */}
            {!active && !generating && (isScene || isProp) ? (
                <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 rounded-[inherit]"
                    style={{ boxShadow: `inset 0 0 0 ${Math.max(2, Math.min(4 / Math.max(scale, 0.01), Math.min(width, height) * 0.05))}px ${nodeAccentColor(data, theme)}` }}
                />
            ) : null}
            {/* 本卡计时：生成卡左上角 chip，与右上角状态点/百分比 chip 并存，按 nodeId 关联活跃任务。 */}
            {generating ? <NodeElapsedChip projectId={projectId} nodeId={data.id} theme={theme} pad={generatingBadgePad} fontSize={generatingBadgeFontSize} /> : null}
            {generating ? (
                <div
                    className="pointer-events-none absolute right-1 top-1 z-20 flex items-center gap-1 rounded-full font-medium"
                    style={{ background: theme.toolbar.panel, color: theme.node.text, padding: `${generatingBadgePad}px ${generatingBadgePad * 1.7}px` }}
                >
                    {/* 生成中角标：状态点脉冲（对齐影策 canvas-node-status-chip-dot，1.4s 呼吸）。 */}
                    <span
                        aria-hidden="true"
                        className="canvas-node-status-chip-dot block shrink-0 rounded-full"
                        style={{ width: generatingBadgeSize, height: generatingBadgeSize, background: generatingAccent }}
                    />
                    {showGeneratingPercent ? <span style={{ fontSize: generatingBadgeFontSize, lineHeight: 1 }}>{generatingPercent}%</span> : null}
                </div>
            ) : null}
            {/* 生成失败徽章：对齐影策 NodeStatusBadge[data-tone=error]，红色常驻角标。 */}
            {!generating && nodeStatus === "error" ? (
                <div
                    className="canvas-node-status-chip pointer-events-none absolute right-1 top-1 z-20 flex items-center gap-1 rounded-full bg-rose-500/90 font-medium text-white"
                    style={{ padding: `${generatingBadgePad}px ${generatingBadgePad * 1.7}px` }}
                >
                    <CircleAlert aria-hidden="true" style={{ width: generatingBadgeSize, height: generatingBadgeSize }} />
                    {width * scale >= 96 ? <span style={{ fontSize: generatingBadgeFontSize, lineHeight: 1 }}>生成失败</span> : null}
                </div>
            ) : null}
            {/* 生成完成徽章：对齐影策 NodeStatusBadge[data-tone=success]，弹出→停留→淡出一次性动画。 */}
            {!generating && doneReveal ? (
                <div
                    className="canvas-node-done-chip pointer-events-none absolute right-1 top-1 z-20 flex items-center gap-1 rounded-full bg-emerald-500/90 font-medium text-white"
                    style={{ padding: `${generatingBadgePad}px ${generatingBadgePad * 1.7}px` }}
                    role="status"
                >
                    <Check aria-hidden="true" style={{ width: generatingBadgeSize, height: generatingBadgeSize }} strokeWidth={2.5} />
                    {width * scale >= 96 ? <span style={{ fontSize: generatingBadgeFontSize, lineHeight: 1 }}>已完成</span> : null}
                </div>
            ) : null}
            {readinessColor ? (
                <div
                    className="pointer-events-none absolute right-1 top-1 z-20 flex items-center gap-1 rounded-full font-medium"
                    style={{ background: theme.toolbar.panel, color: theme.node.text, padding: `${generatingBadgePad}px ${generatingBadgePad * 1.7}px` }}
                >
                    <span aria-hidden="true" className="block shrink-0 rounded-full" style={{ width: generatingBadgeSize, height: generatingBadgeSize, background: readinessColor }} />
                    {width * scale >= 96 ? <span style={{ fontSize: generatingBadgeFontSize, lineHeight: 1 }}>{readiness === "ready" ? "就绪" : "待编译"}</span> : null}
                </div>
            ) : null}
        </div>
    );
});

/** 本卡计时 chip：只在有匹配 nodeId 的活跃任务时渲染，随其 createdAt 每整秒跳动，终态由父级 generating 移除。 */
function NodeElapsedChip({ projectId, nodeId, theme, pad, fontSize }: { projectId: string; nodeId: string; theme: CanvasTheme; pad: number; fontSize: number }) {
    const { t } = useTranslation();
    const { active } = useCanvasTaskTiming(projectId);
    const anchor = useMemo(() => nodeActiveCreatedAt(active, nodeId), [active, nodeId]);
    const seconds = useElapsedSeconds(anchor, Boolean(anchor));
    if (!anchor) return null;
    return (
        <span
            data-canvas-card-timer={nodeId}
            className="pointer-events-none absolute left-1 top-1 z-20 flex items-center rounded-full font-medium"
            style={{ background: theme.toolbar.panel, color: theme.node.text, padding: `${pad}px ${pad * 1.7}px`, fontSize, lineHeight: 1 }}
            title={t("canvas.task.cardElapsed")}
        >
            {t("canvas.task.cardElapsed")} {seconds}s
        </span>
    );
}

export const CanvasNodeViewportItem = React.memo(function CanvasNodeViewportItem(props: CanvasNodeProps) {
    const { dragPreviewPosition, resizePreviewBounds } = useCanvasNodePreview(props.projectId, props.data.id);
    const autoFitImageRef = useRef("");
    let resolvedProps = props;
    if (dragPreviewPosition && props.previewPosition !== dragPreviewPosition) resolvedProps = { ...resolvedProps, previewPosition: dragPreviewPosition };
    if (resizePreviewBounds && resolvedProps.previewBounds !== resizePreviewBounds) resolvedProps = { ...resolvedProps, previewBounds: resizePreviewBounds };
    const isSmartImageNode = props.data.type === CanvasNodeType.Config && props.data.metadata?.smart === true && (props.data.metadata?.generationMode || "image") === "image";
    const isAspectLockedImage = isAspectLockedImageNode(props.data);
    const defaultNodeSize = isSmartImageNode ? NODE_DEFAULT_SIZE[CanvasNodeType.Config] : NODE_DEFAULT_SIZE[CanvasNodeType.Image];
    const adaptiveImageSize = isAspectLockedImage ? imageNaturalSize(props.data) : null;
    const adaptiveImageWidth = adaptiveImageSize?.width;
    const adaptiveImageHeight = adaptiveImageSize?.height;
    const productionLayoutManaged = typeof props.data.metadata?.productionLayoutUnitId === "string";
    useEffect(() => {
        if (productionLayoutManaged) return;
        if (!adaptiveImageWidth || !adaptiveImageHeight) {
            autoFitImageRef.current = "";
            return;
        }
        const key = `${props.data.id}:${adaptiveImageWidth}:${adaptiveImageHeight}`;
        if (autoFitImageRef.current === key) return;
        autoFitImageRef.current = key;

        const size = fitImageNodeSize({
            width: props.data.width,
            height: props.data.height,
            mediaWidth: adaptiveImageWidth,
            mediaHeight: adaptiveImageHeight,
            defaultWidth: defaultNodeSize.width,
            defaultHeight: defaultNodeSize.height,
            userSized: props.data.metadata?.userSized === true,
        });
        if (!size) return;
        const { width, height } = size;
        if (Math.abs(width - props.data.width) < 0.5 && Math.abs(height - props.data.height) < 0.5) return;
        props.onResizeEnd(props.data.id, {
            width,
            height,
            position: {
                x: props.data.position.x + (props.data.width - width) / 2,
                y: props.data.position.y + (props.data.height - height) / 2,
            },
        });
    }, [adaptiveImageHeight, adaptiveImageWidth, defaultNodeSize.height, defaultNodeSize.width, productionLayoutManaged, props.data.height, props.data.id, props.data.metadata?.userSized, props.data.position.x, props.data.position.y, props.data.width, props.onResizeEnd]);
    const screenShortSide = Math.min(resolvedProps.data.width, resolvedProps.data.height) * resolvedProps.scale;
    const detailModeRef = useRef(screenShortSide > NODE_OVERVIEW_MODE_ENTER_SCREEN_SIZE);
    if (screenShortSide >= NODE_DETAIL_MODE_ENTER_SCREEN_SIZE) detailModeRef.current = true;
    else if (screenShortSide <= NODE_OVERVIEW_MODE_ENTER_SCREEN_SIZE) detailModeRef.current = false;
    const isH3Node = isH3NodeType(resolvedProps.data.type);
    const overview =
        (isH3Node ? resolvedProps.scale < 0.1 : resolvedProps.overviewMode || !detailModeRef.current) &&
        !resolvedProps.isSelected &&
        !resolvedProps.isConnectionSource &&
        !resolvedProps.isGroupDropTarget &&
        !resolvedProps.showPanel &&
        !resolvedProps.referenceSelectionState &&
        !resolvedProps.batchExpanded &&
        !resolvedProps.previewPosition &&
        !resolvedProps.previewBounds;
    if (overview) return <CanvasNodeOverview {...resolvedProps} />;
    // overviewMode 只决定是否切换到概览壳。远处节点悬停时仍保持缩略预览，
    // 只有明确选中/编辑才切回完整内容；避免低倍率下闪回一堆难读的小字。
    // 完整节点内部使用自己的 hover 状态，不要把父层每次 hover 变化继续传给图片、视频或插件内容。
    return <CanvasNode {...resolvedProps} isHovered={undefined} overviewMode={undefined} />;
});

type NodeContentRendererProps = {
    projectId: string;
    node: CanvasNodeData;
    theme: (typeof canvasThemes)[keyof typeof canvasThemes];
    scale: number;
    onEditEntity?: (node: CanvasNodeData) => void;
    isEditingContent: boolean;
    textareaRef: React.RefObject<HTMLDivElement | null>;
    isBatchRoot: boolean;
    batchCount: number;
    batchExpanded: boolean;
    renderNodeContent?: (node: CanvasNodeData) => ReactNode;
    pluginContext?: CanvasNodeContext | null;
    onStopEditing: () => void;
    mentionReferences: CanvasResourceReference[];
    onRetry?: (node: CanvasNodeData) => void;
    onToggleBatch?: () => void;
    onSetBatchPrimary?: (itemId: string) => void;
    onSetCharacterGenerationTarget?: (index: number) => void;
    onAddCharacterOutfitSlot?: (outfitName: string) => void;
    onSwitchCharacterVersion?: (outfitIndex: number, versionIndex: number) => void;
    onDuplicateBatchImage?: (imageId: string) => void;
    onDownloadBatchImage?: (imageId: string) => void;
    onRetryBatchImage?: (imageId: string) => void;
    onDeleteBatchImage?: (imageId: string) => void;
    onViewBatchImage?: (imageId: string) => void;
    groupChildCount: number;
    compact: boolean;
};

function imageNaturalSize(node: CanvasNodeData) {
    const images = node.metadata?.images || [];
    const image = images.find((item) => item.id === node.metadata?.primaryImageId) || images[0];
    const width = image?.naturalWidth || node.metadata?.naturalWidth || 0;
    const height = image?.naturalHeight || node.metadata?.naturalHeight || 0;
    return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
}

function imageAspectRatio(node: CanvasNodeData) {
    const size = imageNaturalSize(node);
    return size ? size.width / size.height : node.width / Math.max(1, node.height);
}

export const CanvasNode = React.memo(function CanvasNode({
    projectId,
    data,
    theme,
    previewPosition,
    previewBounds,
    scale,
    isSelected,
    isRelated,
    isFocusRelated,
    isConnectionTarget,
    isConnecting,
    referenceSelectionState,
    selectionPurpose = "reference",
    showPanel,
    showImageInfo,
    hideResizeHandles = false,
    hideConnectionHandles = false,
    titleEditable = true,
    mentionReferences = [],
    pluginHost,
    renderPanel,
    panelContainer,
    onClosePanel,
    renderNodeContent,
    groupChildCount = 0,
    isGroupDropTarget = false,
    batchExpanded = false,
    onMouseDown,
    onSelectCapture,
    onHoverStart,
    onHoverEnd,
    onConnectStart,
    onResizeStart,
    onResize,
    onResizeEnd,
    onTitleChange,
    onToggleBatch,
    onSetBatchPrimary,
    onSetCharacterGenerationTarget,
    onAddCharacterOutfitSlot,
    onSwitchCharacterVersion,
    onDuplicateBatchImage,
    onDownloadBatchImage,
    onRetryBatchImage,
    onDeleteBatchImage,
    onRetry,
    onViewImage,
    onSelectReference,
    onContextMenu,
    onEditEntity,
    onEntityDrop,
}: CanvasNodeProps) {
    const { t } = useTranslation();
    const [hovered, setHovered] = useState(false);
    const pickedReferenceOnMouseDown = useRef(false);
    const definition = getNodeDefinition(data.type);
    const pluginContext = useMemo<CanvasNodeContext | null>(() => (pluginHost ? buildNodeContext(pluginHost, data, theme, scale, isSelected) : null), [pluginHost, data, theme, scale, isSelected]);
    const [isEditingContent, setIsEditingContent] = useState(false);
    const [isEditingTitle, setIsEditingTitle] = useState(false);
    const [titleDraft, setTitleDraft] = useState(data.title || "");
    const isSmartGenerationNode = data.type === CanvasNodeType.Config && data.metadata?.smart === true;
    const smartMode = isSmartGenerationNode ? data.metadata?.generationMode || "image" : undefined;
    const isSmartImageNode = isSmartGenerationNode && smartMode === "image";
    const isAspectLockedImage = isAspectLockedImageNode(data);
    const hasTextContent = (data.type === CanvasNodeType.Text || (isSmartGenerationNode && smartMode === "text")) && Boolean(data.metadata?.content?.trim());
    const hasImageContent = (data.type === CanvasNodeType.Image || (isSmartGenerationNode && smartMode === "image")) && Boolean(data.metadata?.content || data.metadata?.images?.length);
    const hasVideoContent = (data.type === CanvasNodeType.Video || (isSmartGenerationNode && smartMode === "video")) && Boolean(data.metadata?.content);
    const selectionLabel = referenceSelectionState
        ? selectionPurpose === "video-compare"
            ? t(referenceSelectionState === "target" ? "canvas.videoCompare.selectingSource" : "canvas.videoCompare.chooseNode")
            : t(referenceSelectionState === "target" ? "canvas.references.selecting" : "canvas.references.choose")
        : "";
    const hasAudioContent = (data.type === CanvasNodeType.Audio || (isSmartGenerationNode && smartMode === "audio")) && Boolean(data.metadata?.content);
    const isCharacter = data.type === CanvasNodeType.Character;
    const hasCharacterContent = isCharacter && (data.metadata?.characterImages?.length || 0) > 0;
    const isScene = data.type === CanvasNodeType.Scene;
    const hasSceneContent = isScene && Boolean(data.metadata?.sceneImage?.url || data.metadata?.sceneImage?.storageKey);
    const isProp = data.type === CanvasNodeType.Prop;
    const hasPropContent = isProp && Boolean(data.metadata?.propImage?.url || data.metadata?.propImage?.storageKey);
    const isGroup = data.type === CanvasNodeType.Group;
    const generating = isNodeGenerating(data);
    // H3 节点走插件自己的 /comfy/tasks/:id 预览通道，别让这里多起一个轮询。
    const livePreview = useCanvasNodeLivePreview(String(data.metadata?.runtimeTaskId || ""), generating && !isH3NodeType(data.type));
    const batchCount =
        data.type === CanvasNodeType.Image || (isSmartGenerationNode && smartMode === "image")
            ? data.metadata?.images?.length || 0
            : data.type === CanvasNodeType.Text || (isSmartGenerationNode && smartMode === "text")
              ? data.metadata?.texts?.length || 0
              : 0;
    const isBatchRoot = batchCount > 1;
    // Nodes with the interaction/move toggle ignore content pointer events in move mode and allow interaction in interactive mode.
    // forceInteractive states such as editing stay interactive, as do empty nodes so their upload and generation actions remain usable.
    const supportsInteractionToggle = Boolean(definition?.interactionToggle);
    const forceInteractive = useSyncExternalStore(
        pluginContext?.view.subscribe || subscribeNoPluginView,
        () => (supportsInteractionToggle ? Boolean(definition?.forceInteractive?.(data, pluginContext?.view.getSnapshot() || emptyPluginView)) : false),
        () => false,
    );
    const contentInteractive = !supportsInteractionToggle || forceInteractive || !data.metadata?.content ? true : Boolean(data.metadata?.interactive);
    // Transparent nodes such as SVGs blend into the canvas while retaining outlines for selected or related states.
    const transparentBg = Boolean(definition?.transparentBackground);
    const isActive = isConnectionTarget || isSelected || isFocusRelated;
    // 概览和完整媒体节点共用同一条默认边框，缩放跨过详情阈值时不再像换了一套卡片皮肤。
    const imageBorderColor = isActive ? selectionStroke(theme) : isRelated ? theme.node.muted : theme.node.stroke;
    const smartBorderColor = isActive ? selectionStroke(theme) : isRelated ? theme.node.muted : theme.node.stroke;
    const characterBorderColor = isActive ? selectionStroke(theme) : isRelated ? theme.node.muted : theme.node.typeStroke.character;
    const sceneBorderColor = isActive ? selectionStroke(theme) : isRelated ? theme.node.muted : theme.node.typeStroke.scene;
    const propBorderColor = isActive ? selectionStroke(theme) : isRelated ? theme.node.muted : theme.node.typeStroke.prop;
    const groupBorderColor = isGroupDropTarget || isActive ? selectionStroke(theme) : theme.node.typeStroke.group;
    const nodeBorderColor = isGroup
        ? groupBorderColor
        : // 正在跑任务的节点统一用活动色描边，和选中蓝、关联灰拉开区分；选中态仍以蓝为优先。
          generating && !isActive
          ? theme.node.generating
          : isCharacter
            ? characterBorderColor
            : isScene
              ? sceneBorderColor
              : isProp
                ? propBorderColor
                : isSmartGenerationNode
                ? smartBorderColor
                : hasImageContent || hasCharacterContent || hasSceneContent || hasPropContent
                  ? imageBorderColor
                  : isActive
                    ? selectionStroke(theme)
                    : isRelated
                      ? theme.node.muted
                      : transparentBg
                        ? "transparent"
                        : theme.node.stroke;
    const textareaRef = useRef<HTMLDivElement>(null);
    const titleInputRef = useRef<HTMLInputElement>(null);
    const active = useCanvasHost()?.active ?? true;
    const cancelResize = useRef<(() => void) | null>(null);
    useEffect(() => () => cancelResize.current?.(), [active, data.id, projectId]);
    useEffect(() => {
        setTitleDraft(data.title || "");
    }, [data.title]);

    useEffect(() => {
        if (!isEditingTitle) return;
        titleInputRef.current?.focus();
        titleInputRef.current?.select();
    }, [isEditingTitle]);

    const finishTitleEditing = useCallback(() => {
        const title = titleDraft.trim() || data.title || t("canvas.node.untitled");
        setTitleDraft(title);
        setIsEditingTitle(false);
        if (title !== data.title) onTitleChange(data.id, title);
    }, [data.id, data.title, onTitleChange, t, titleDraft]);

    useEffect(() => {
        if (!isEditingTitle) return;
        const handleOutsidePointerDown = (event: PointerEvent) => {
            const target = event.target;
            if (target instanceof Node && titleInputRef.current?.contains(target)) return;
            finishTitleEditing();
        };
        window.addEventListener("pointerdown", handleOutsidePointerDown, true);
        return () => window.removeEventListener("pointerdown", handleOutsidePointerDown, true);
    }, [finishTitleEditing, isEditingTitle]);

    useEffect(() => {
        const textarea = textareaRef.current;
        if (!textarea) return;

        const handleWheel = (event: WheelEvent) => event.stopPropagation();
        textarea.addEventListener("wheel", handleWheel, { passive: false });
        return () => textarea.removeEventListener("wheel", handleWheel);
    }, [data.type, isEditingContent]);

    useEffect(() => {
        if (!isEditingContent) return;

        const handleOutsidePointerDown = (event: PointerEvent) => {
            const target = event.target;
            if (!(target instanceof Node)) return;
            if (isEditingContent && textareaRef.current?.contains(target)) return;

            setIsEditingContent(false);
        };

        window.addEventListener("pointerdown", handleOutsidePointerDown, true);
        return () => window.removeEventListener("pointerdown", handleOutsidePointerDown, true);
    }, [isEditingContent]);

    const handleResizePointerDown = (event: React.PointerEvent<HTMLDivElement>, corner: ResizeCorner) => {
        if (!active || !event.isPrimary || event.button !== 0) return;
        const { currentTarget: handle, pointerId, pointerType, clientX, clientY } = event;
        // Keep mouse selection on mousedown, but suppress a second compatibility
        // mousedown after a finger has already adjusted the node.
        if (pointerType === "touch") event.preventDefault();
        handle.setPointerCapture(pointerId);
        const controller = new AbortController();
        const { signal } = controller;
        const ordered = isGroup && data.metadata?.orderedGroup === true;
        const keepRatio = isAspectLockedImage || data.type === CanvasNodeType.Video || ordered || Boolean(definition?.keepAspectRatio?.(data));
        const ratio = ordered ? data.width / Math.max(data.height, 1) : imageAspectRatio(data);
        const isImage = data.type === CanvasNodeType.Image || isSmartImageNode;
        const minWidth = isImage ? IMAGE_NODE_MIN_SIDE : 220;
        const minHeight = isImage ? IMAGE_NODE_MIN_SIDE : 160;
        const fromLeft = corner.includes("left");
        const fromTop = corner.includes("top");
        let moving = false;

        // Use the pointerdown geometry throughout, including when the content
        // or its live resize preview rerenders under the captured pointer.
        const preview = (next: PointerEvent) => {
            if (next.pointerId !== pointerId) return;
            if (!moving) {
                const distance = Math.hypot(next.clientX - clientX, next.clientY - clientY);
                if (distance <= (pointerType === "touch" ? TOUCH_DRAG_THRESHOLD : 0)) return;
                moving = true;
                onResizeStart(data.id);
            }
            const dx = (next.clientX - clientX) / scale;
            const dy = (next.clientY - clientY) / scale;
            let width = Math.max(minWidth, data.width + (fromLeft ? -dx : dx));
            let height = Math.max(minHeight, data.height + (fromTop ? -dy : dy));
            if (keepRatio) {
                if (Math.abs(dx) >= Math.abs(dy)) {
                    height = width / ratio;
                } else {
                    width = height * ratio;
                }
                if (height < minHeight) {
                    height = minHeight;
                    width = height * ratio;
                }
                if (width < minWidth) {
                    width = minWidth;
                    height = width / ratio;
                }
            }
            onResize(data.id, width, height, {
                x: fromLeft ? data.position.x + data.width - width : data.position.x,
                y: fromTop ? data.position.y + data.height - height : data.position.y,
            });
        };
        const finish = (commit: boolean) => {
            controller.abort();
            cancelResize.current = null;
            if (moving) onResizeEnd(data.id, commit ? undefined : null);
        };
        const cancel = () => finish(false);
        cancelResize.current = cancel;
        handle.addEventListener("pointermove", preview, { signal });
        handle.addEventListener("pointerup", (next: PointerEvent) => {
            if (next.pointerId !== pointerId) return;
            if (moving) preview(next);
            finish(true);
        }, { signal });
        handle.addEventListener("pointercancel", cancel, { signal });
        handle.addEventListener("lostpointercapture", cancel, { signal });
        // Cancel before the canvas takes over for pinch, including a second
        // contact outside the node, or before the browser interrupts editing.
        window.addEventListener("pointerdown", cancel, { capture: true, signal });
        window.addEventListener("blur", cancel, { signal });
    };

    const panelContent = showPanel && !isGroup && !data.metadata?.sharedAssetHistoricalAlias && renderPanel ? renderPanel(data) : null;
    // Anchored editors have their own keyboard shortcuts but still own a Back step.
    useMobileBack(Boolean(active && panelContent && !panelContainer), () => onClosePanel?.(), "panel");
    useCanvasTransientEscape(Boolean(panelContent && panelContainer), () => onClosePanel?.(), true);
    const compact = scale < (isH3NodeType(data.type) ? 0.1 : 0.24) && !isSelected && !hovered && !showPanel && !referenceSelectionState;
    // Drag/resize previews update the shell every frame. Reuse unchanged content so
    // Markdown and plugin editors do not rerender just because the shell moved.
    const nodeContent = useMemo(() => (
        <NodeContent
            projectId={projectId}
            node={data}
            theme={theme}
            scale={scale}
            onEditEntity={isEntityAssetNode(data) && !data.metadata?.sharedAssetHistoricalAlias ? onEditEntity : undefined}
            isEditingContent={isEditingContent}
            textareaRef={textareaRef}
            isBatchRoot={isBatchRoot}
            batchCount={batchCount}
            batchExpanded={batchExpanded}
            renderNodeContent={renderNodeContent}
            pluginContext={pluginContext}
            mentionReferences={mentionReferences}
            onStopEditing={() => setIsEditingContent(false)}
            onRetry={onRetry}
            onToggleBatch={() => onToggleBatch?.(data.id)}
            onSetBatchPrimary={(itemId) => onSetBatchPrimary?.(data.id, itemId)}
            onSetCharacterGenerationTarget={(index) => onSetCharacterGenerationTarget?.(data.id, index)}
            onAddCharacterOutfitSlot={(outfitName) => onAddCharacterOutfitSlot?.(data.id, outfitName)}
            onSwitchCharacterVersion={(outfitIndex, versionIndex) => onSwitchCharacterVersion?.(data.id, outfitIndex, versionIndex)}
            onDuplicateBatchImage={(imageId) => onDuplicateBatchImage?.(data, imageId)}
            onDownloadBatchImage={(imageId) => onDownloadBatchImage?.(data, imageId)}
            onRetryBatchImage={(imageId) => onRetryBatchImage?.(data, imageId)}
            onDeleteBatchImage={(imageId) => onDeleteBatchImage?.(data.id, imageId)}
            onViewBatchImage={(imageId) => onViewImage?.(data, imageId)}
            groupChildCount={groupChildCount}
            compact={compact}
        />
    ), [projectId, data, theme, scale, onEditEntity, isEditingContent, isBatchRoot, batchCount, batchExpanded, renderNodeContent, pluginContext, mentionReferences, onRetry, onToggleBatch, onSetBatchPrimary, onSetCharacterGenerationTarget, onAddCharacterOutfitSlot, onSwitchCharacterVersion, onDuplicateBatchImage, onDownloadBatchImage, onRetryBatchImage, onDeleteBatchImage, onViewImage, groupChildCount, compact]);

    return (
        <div
            data-touch-resize={isSelected && !isConnecting && Math.min(data.width, data.height) * scale >= 88 ? "true" : undefined}
            data-node-id={data.id}
            className={`node-element group/node absolute flex select-none flex-col transition-shadow duration-200 ${isGroup ? "z-[5]" : isSelected ? "z-50" : "z-10"} ${referenceSelectionState === "available" ? "cursor-pointer" : referenceSelectionState ? "cursor-not-allowed" : "cursor-grab active:cursor-grabbing"}`}
            style={{
                transform: `translate(${(previewBounds?.position || previewPosition || data.position).x}px, ${(previewBounds?.position || previewPosition || data.position).y}px)`,
                width: previewBounds?.width || data.width,
                height: previewBounds?.height || data.height,
                transition: "box-shadow 200ms ease",
                contain: "layout style",
                ...(generating ? ({ "--canvas-generating": theme.node.generating, "--canvas-generating-ring": `${Math.max(3, 6 / Math.max(scale, 0.01))}px` } as React.CSSProperties) : null),
            }}
            onMouseEnter={() => {
                setHovered(true);
                onHoverStart(data.id);
            }}
            onMouseLeave={() => {
                setHovered(false);
                onHoverEnd(data.id);
            }}
            onDoubleClick={(event) => event.stopPropagation()}
            onMouseDownCapture={(event) => {
                if (referenceSelectionState) {
                    event.stopPropagation();
                    if (referenceSelectionState === "available" && event.button === 0) {
                        event.preventDefault();
                        pickedReferenceOnMouseDown.current = true;
                        onSelectReference?.(data.id);
                    }
                    return;
                }
                const target = event.target as HTMLElement;
                const isH3 = data.type === "minimax-h3:video";
                // Alt-drag selects and moves the node directly underneath this one. This recovers
                // nodes accidentally created inside an H3 node's footprint without making its
                // timeline, inputs, or other interactive controls draggable.
                const overInteractiveControl = target.closest("button, input, textarea, select, video, [contenteditable='true'], [data-canvas-node-panel], [data-resize-handle], [data-connection-handle], [data-canvas-shortcuts-ignore]");
                if (event.button === 0 && event.altKey && !overInteractiveControl) {
                    const underlying = document.elementsFromPoint(event.clientX, event.clientY)
                        .map((element) => element.closest<HTMLElement>(".node-element[data-node-id]"))
                        .find((element) => element && element !== event.currentTarget);
                    const underlyingNodeId = underlying?.dataset.nodeId;
                    if (underlyingNodeId) {
                        event.stopPropagation();
                        onSelectCapture?.(event, underlyingNodeId);
                        if (event.defaultPrevented) return;
                        event.preventDefault();
                        onMouseDown(event, underlyingNodeId);
                        return;
                    }
                }
                onSelectCapture?.(event, data.id);
                if (event.defaultPrevented) return;
                // H3 根节点会在冒泡阶段 stopPropagation，拖动只能从这里启动。
                // 只允许显式拖动区，拖动区中的按钮/输入仍由控件处理；外标题单独标记为可交互拖动句柄。
                // contenteditable（CodeMirror 文本编辑器）与 data-canvas-shortcuts-ignore（编辑器容器）
                // 必须排除：capture 先于编辑器自身的 stopPropagation 执行，命中拖拽会掐断 mousedown，
                // 导致文本节点双击进入编辑后光标放不进去、拖动变成移动节点。
                // 四角缩放手柄自行处理指针，兼容鼠标事件不能再启动节点拖拽。
                // 连线手柄（ConnectionHandleDot）与缩放手柄同理：纯 div 会命中拖拽分支，
                // capture 阶段触发 handleNodeMouseDown 的 stopPropagation 会掐断其自身
                // onMouseDown（onConnectStart，冒泡阶段），导致无法连线、反而变成拖拽。需显式排除。
                // 节点下方的面板（提示词/参考内容等）是纯交互区：面板已在冒泡阶段 stopPropagation，
                // 但 capture 先于冒泡执行，会先在这里触发拖拽。命中面板时跳过拖拽，把交互留给面板自身。
                if (shouldStartCanvasNodeDrag(target, isH3, event)) onMouseDown(event, data.id);
            }}
            onClickCapture={(event) => {
                if (!referenceSelectionState && !pickedReferenceOnMouseDown.current) return;
                event.stopPropagation();
                if (pickedReferenceOnMouseDown.current) {
                    pickedReferenceOnMouseDown.current = false;
                    return;
                }
                if (referenceSelectionState === "available") onSelectReference?.(data.id);
            }}
            onContextMenu={(event) => {
                if (referenceSelectionState) event.preventDefault();
                else onContextMenu(event, data.id);
            }}
        >
            {livePreview ? <NodeLivePreviewLayer frame={livePreview} theme={theme} scale={scale} /> : null}
            {!referenceSelectionState && (isSelected || hovered || isEditingTitle) && (
                <div
                    data-canvas-node-drag-handle={!isEditingTitle ? "true" : undefined}
                    data-canvas-node-drag-interactive-handle={!isEditingTitle ? "true" : undefined}
                    className="absolute left-3 right-3 top-[-28px] z-[65] flex h-7 items-center"
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                >
                    {isEditingTitle ? (
                        <input
                            ref={titleInputRef}
                            value={titleDraft}
                            maxLength={64}
                            className="h-6 max-w-full border-0 border-b border-dashed bg-transparent px-0 text-left text-xs font-medium outline-none"
                            style={{ borderColor: theme.node.muted, color: theme.node.text }}
                            onChange={(event) => setTitleDraft(event.target.value)}
                            onBlur={finishTitleEditing}
                            onKeyDown={(event) => {
                                if (event.key === "Enter") finishTitleEditing();
                                if (event.key === "Escape") {
                                    setTitleDraft(data.title || "");
                                    setIsEditingTitle(false);
                                }
                            }}
                        />
                    ) : (
                        <button
                            type="button"
                            className="block max-w-full truncate cursor-grab border-b border-dashed border-transparent px-0 py-0.5 text-left text-xs font-medium opacity-75 transition hover:border-current hover:opacity-100 active:cursor-grabbing"
                            style={{ color: theme.node.text }}
                            title={t("canvas.node.renameHint")}
                            onDoubleClick={(event) => {
                                event.stopPropagation();
                                if (!titleEditable) return;
                                if (data.metadata?.sharedAssetHistoricalAlias) return;
                                if (isEntityAssetNode(data) && onEditEntity) {
                                    onEditEntity(data);
                                } else {
                                    setIsEditingTitle(true);
                                }
                            }}
                        >
                            {data.title || t("canvas.node.untitled")}
                        </button>
                    )}
                </div>
            )}

            <div
                data-character-drop={data.type === CanvasNodeType.Character ? "true" : undefined}
                data-prop-drop={data.type === CanvasNodeType.Prop ? "true" : undefined}
                className={`relative h-full w-full overflow-visible rounded-[var(--ui-radius-overlay)] ${data.type === "minimax-h3:video" ? "border" : "border-2"} ${generating && !isActive ? "canvas-node-generating" : ""}`}
                style={{
                    background: isGroup || data.type === "minimax-h3:video" ? "transparent" : hasImageContent || hasVideoContent || hasCharacterContent || hasSceneContent || hasPropContent || transparentBg ? "transparent" : theme.node.fill,
                    borderColor: nodeBorderColor,
                    borderStyle: isGroup ? "dashed" : "solid",
                    borderWidth: isGroup ? 3 : undefined,
                    // 拖放落点仍用临时高亮环；常驻选中态只靠单道边框表达。
                    boxShadow: isGroupDropTarget ? `0 0 0 2px ${selectionStroke(theme)}66, inset 0 0 0 999px ${selectionStroke(theme)}10` : isRelated ? "var(--canvas-node-shadow)" : undefined,
                }}
                onMouseDown={(event) => {
                    const target = event.target as HTMLElement;
                    const isH3 = data.type === "minimax-h3:video";
                    if (!referenceSelectionState && shouldStartCanvasNodeDrag(target, isH3, event)) onMouseDown(event, data.id);
                }}
                onDoubleClick={(event) => {
                    if (referenceSelectionState) {
                        event.stopPropagation();
                        return;
                    }
                    // 节点内的按钮/输入控件双击只由控件处理；外层节点边界会在它到达画布前拦住事件。
                    if (event.target instanceof Element && event.target.closest("button, [role='button'], input, textarea, select")) return;
                    if (data.type === CanvasNodeType.Text || (isSmartGenerationNode && smartMode === "text")) {
                        event.stopPropagation();
                        setIsEditingContent(true);
                        return;
                    }
                    if (definition?.onDoubleClick && pluginContext) {
                        if (definition.onDoubleClick(pluginContext)) event.stopPropagation();
                        return;
                    }
                    if ((data.type === CanvasNodeType.Image || isSmartGenerationNode) && hasImageContent) {
                        event.stopPropagation();
                        const activeImageId = isSmartGenerationNode && data.metadata?.activeImageHistoryExplicit === true
                            ? data.metadata.activeImageHistoryId
                            : data.metadata?.primaryImageId || data.metadata?.images?.[0]?.id;
                        onViewImage?.(data, activeImageId || undefined);
                        return;
                    }
                    if (isEntityAssetNode(data)) {
                        event.stopPropagation();
                        if (!data.metadata?.sharedAssetHistoricalAlias) onEditEntity?.(data);
                    }
                }}
                onDragOver={(event) => {
                    if (!isEntityAssetNode(data) || data.metadata?.sharedAssetHistoricalAlias) return;
                    const types = Array.from(event.dataTransfer?.types || []);
                    if (types.includes("application/x-infinite-canvas-ref")) {
                        event.preventDefault();
                        event.dataTransfer.dropEffect = "copy";
                    }
                }}
                onDrop={(event) => {
                    if (!isEntityAssetNode(data) || data.metadata?.sharedAssetHistoricalAlias) return;
                    const raw = event.dataTransfer.getData("application/x-infinite-canvas-ref") || event.dataTransfer.getData("application/json") || event.dataTransfer.getData("text/plain");
                    if (!raw) return;
                    try {
                        const ref = JSON.parse(raw) as { url?: string; type?: string; kind?: string; storageKey?: string; name?: string; mimeType?: string };
                        const kind = ref.kind || ref.type;
                        if (ref.url && (kind === "image" || (kind === "audio" && data.type === CanvasNodeType.Character))) {
                            event.preventDefault();
                            event.stopPropagation();
                            onEntityDrop?.(data, { url: ref.url, type: kind, name: ref.name, storageKey: ref.storageKey, mimeType: ref.mimeType });
                        }
                    } catch {
                        // ignore
                    }
                }}
            >
                <div
                    className={`relative flex h-full w-full items-center justify-center rounded-[inherit] ${isBatchRoot ? "overflow-visible" : "overflow-hidden"}`}
                    style={
                        {
                            background: isGroup ? "transparent" : hasImageContent || hasVideoContent || hasCharacterContent || hasSceneContent || hasPropContent || transparentBg ? "transparent" : theme.node.fill,
                            pointerEvents: contentInteractive ? undefined : "none",
                        } as React.CSSProperties
                    }
                >
                    {data.metadata?.sharedAssetReference && <SharedReferenceSource origin={data.metadata.sharedAssetReference} theme={theme} localChanges={Boolean(Object.keys(data.metadata.sharedAssetReference.edits || {}).length)} />}
                    {data.metadata?.sharedAssetOrigin && <SharedReferenceSource origin={data.metadata.sharedAssetOrigin as { sourceProjectId: string; sourceNodeId: string }} theme={theme} />}
                    {data.metadata?.sharedAssetHistoricalAlias && (typeof data.metadata.sharedAssetHistoricalAlias === "object"
                        ? <SharedReferenceSource origin={data.metadata.sharedAssetHistoricalAlias} theme={theme} historical />
                        : <span className="absolute left-1 top-1 z-20 px-1 text-[10px]" style={{color:theme.node.text,background:theme.node.panel}}>{t("productionCanvas.historicalSharedReference")}</span>)}
                    {nodeContent}
                </div>

                {showImageInfo && hasImageContent ? <ImageInfoBar node={data} /> : null}

                {!isGroup && data.type !== "minimax-h3:video" && !hasImageContent && !hasVideoContent && !hasAudioContent ? (
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12" style={{ background: `linear-gradient(to top, ${theme.canvas.background}66, transparent)` }} />
                ) : null}

                {referenceSelectionState && (referenceSelectionState !== "available" || hovered) ? (
                    <div
                        className="pointer-events-none absolute inset-0 z-[60] grid place-items-center rounded-[inherit]"
                        style={{
                            background: `color-mix(in srgb, ${theme.canvas.background} ${referenceSelectionState === "target" ? 78 : referenceSelectionState === "disabled" ? 60 : 34}%, transparent)`,
                            boxShadow: referenceSelectionState === "available" ? `inset 0 0 0 2px ${selectionStroke(theme)}` : undefined,
                        }}
                    >
                        {referenceSelectionState !== "disabled" ? (
                            <span className="rounded-lg px-3 py-2 text-sm font-medium shadow-sm" style={{ background: theme.toolbar.panel, color: theme.node.text }}>
                                {selectionLabel}
                            </span>
                        ) : null}
                    </div>
                ) : null}

                {!referenceSelectionState && !hideResizeHandles ? <ResizeHandle corner="top-left" onPointerDown={handleResizePointerDown} /> : null}
                {!referenceSelectionState && !hideResizeHandles ? <ResizeHandle corner="top-right" onPointerDown={handleResizePointerDown} /> : null}
                {!referenceSelectionState && !hideResizeHandles ? <ResizeHandle corner="bottom-left" onPointerDown={handleResizePointerDown} /> : null}
                {!referenceSelectionState && !hideResizeHandles ? <ResizeHandle corner="bottom-right" onPointerDown={handleResizePointerDown} /> : null}
            </div>

            {!referenceSelectionState && !hideConnectionHandles && !isGroup ? <ConnectionHandleDot side="left" visible={hovered || isSelected || isConnecting} onMouseDown={(event) => onConnectStart(event, data.id, "target")} /> : null}
            {!referenceSelectionState && !hideConnectionHandles && (definition?.hasSourceHandle ?? true) && (data.type !== CanvasNodeType.Config || isSmartGenerationNode) ? (
                <ConnectionHandleDot side="right" visible={hovered || isSelected || isConnecting} onMouseDown={(event) => onConnectStart(event, data.id, "source")} />
            ) : null}

            {panelContent ? panelContainer ? createPortal(<section data-canvas-node-panel data-canvas-screen-panel data-canvas-transient-tool data-canvas-no-zoom data-canvas-shortcuts-ignore className="canvas-screen-panel canvas-blocking-overlay" onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()} onWheel={event => event.stopPropagation()}>
                <header className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-popover px-3 py-2"><span className="truncate text-sm font-medium" title={data.title}>{data.title}</span><button type="button" className="grid size-9 shrink-0 place-items-center rounded hover:bg-muted" aria-label={t("canvasChrome.closeEditor")} onClick={onClosePanel}><X className="size-4" /></button></header>
                <div className="min-h-0 overflow-y-auto overscroll-contain">{panelContent}</div>
            </section>, panelContainer) : (
                <CanvasNodePanelFrame isSmartGenerationNode={isSmartGenerationNode} screenSized={!definition?.Panel}>
                    {panelContent}
                </CanvasNodePanelFrame>
            ) : null}
        </div>
    );
});

function NodeContent(props: NodeContentRendererProps) {
    if (props.compact) return <CompactNodeContent node={props.node} theme={props.theme} scale={props.scale} />;
    if (props.node.type === CanvasNodeType.Config && props.node.metadata?.smart && props.renderNodeContent) {
        const mode = props.node.metadata.generationMode || "image";
        const result =
            props.node.metadata.status === "loading" ? (
                <LoadingContent theme={props.theme} />
            ) : props.node.metadata.status === "error" && !props.node.metadata.content ? (
                <ErrorContent node={props.node} theme={props.theme} onRetry={props.onRetry} />
            ) : mode === "video" ? (
                <VideoNodeContent {...props} />
            ) : mode === "audio" ? (
                <AudioNodeContent {...props} />
            ) : mode === "text" ? (
                <TextContent {...props} />
            ) : (
                <ImageNodeContent {...props} />
            );
        return (
            <div className="flex h-full w-full flex-col overflow-visible rounded-[inherit]">
                <div className="min-h-0 flex-1 overflow-visible">{result}</div>
            </div>
        );
    }
    if ((props.node.type === CanvasNodeType.Config || props.node.type === CanvasNodeType.Loop) && props.renderNodeContent) return props.renderNodeContent(props.node);
    if (props.isBatchRoot && props.node.type === CanvasNodeType.Image) return <ImageNodeContent {...props} />;
    if (props.node.type === CanvasNodeType.Text && props.node.metadata?.texts?.length && (props.node.metadata.status !== "error" || props.node.metadata.texts.some((text) => text.content))) return <TextContent {...props} />;
    // The H3 workbench owns its loading/error presentation. Keep the complete
    // editor visible so a failed generation does not replace it with the
    // generic canvas error card (the legacy node behaved this way).
    if (props.node.type === "minimax-h3:video") {
        const h3Definition = getNodeDefinition(props.node.type);
        if (h3Definition?.Content && props.pluginContext) {
            const H3Content = h3Definition.Content;
            return <H3Content ctx={props.pluginContext} />;
        }
    }
    if (props.node.metadata?.status === "loading") return <LoadingContent theme={props.theme} />;
    if (props.node.metadata?.status === "error") return <ErrorContent node={props.node} theme={props.theme} onRetry={props.onRetry} />;

    const Renderer = nodeContentRenderers[props.node.type as CanvasNodeType];
    if (Renderer) return <Renderer {...props} />;

    // Render plugin nodes with their registered renderer, or show the missing-plugin placeholder.
    const definition = getNodeDefinition(props.node.type);
    if (definition?.Content && props.pluginContext) {
        const PluginContent = definition.Content;
        return <PluginContent ctx={props.pluginContext} />;
    }
    return <MissingPluginContent theme={props.theme} type={props.node.type} />;
}

function CompactNodeContent({ node, theme, scale }: Pick<NodeContentRendererProps, "node" | "theme" | "scale">) {
    const Icon = nodeTypeIcon(node);
    const isGroup = node.type === CanvasNodeType.Group;
    const isCharacter = node.type === CanvasNodeType.Character;
    // 紧凑壳是 scale 低于 0.24 时的内容降级，同样要能让远处看出「这个节点在跑任务」。
    const generating = isNodeGenerating(node);
    const iconSize = Math.min((isCharacter ? 50 : 44) / Math.max(scale, 0.01), Math.min(node.width, node.height) * (isCharacter ? 0.48 : 0.42));
    return (
        <div
            className="relative flex h-full w-full items-center justify-center overflow-hidden"
            style={{ color: theme.node.text, background: generating && !isGroup ? `color-mix(in srgb, ${theme.node.generating} 16%, ${theme.node.fill})` : undefined }}
            aria-label={node.title || node.type}
        >
            {/* 缩略壳存在的意义就是省开销：生成中只靠活动色铺底 + 活动色图标区分，不做旋转动画。 */}
            {!isGroup ? (
                <Icon aria-hidden="true" style={{ width: iconSize, height: iconSize, color: generating ? theme.node.generating : nodeAccentColor(node, theme), transform: isCharacter ? `translateY(${-6 / Math.max(scale, 0.01)}px)` : undefined }} />
            ) : null}
            <span
                className={`absolute inset-x-1 truncate text-center opacity-75 ${isGroup ? "inset-y-0 flex items-center justify-center" : "bottom-1"}`}
                style={isGroup ? { fontSize: Math.min(12 / Math.max(scale, 0.01), Math.min(node.width, node.height) * 0.35) }
                    : isCharacter ? { fontSize: Math.min(14 / Math.max(scale, 0.01), node.width * 0.22, node.height * 0.38), fontWeight: 600, bottom: Math.min(5 / Math.max(scale, 0.01), node.height * 0.04) }
                    : undefined}
            >
                {isCharacter ? node.metadata?.characterName || node.title || node.type : node.title || node.type}
            </span>
        </div>
    );
}

const nodeContentRenderers = {
    [CanvasNodeType.Text]: TextContent,
    [CanvasNodeType.Image]: ImageNodeContent,
    [CanvasNodeType.Config]: EmptyImageContent,
    [CanvasNodeType.Video]: VideoNodeContent,
    [CanvasNodeType.Audio]: AudioNodeContent,
    [CanvasNodeType.Loop]: EmptyLoopContent,
    [CanvasNodeType.Group]: GroupNodeContent,
    [CanvasNodeType.Character]: CharacterNodeContent,
    [CanvasNodeType.Scene]: SceneNodeContent,
    [CanvasNodeType.Prop]: PropNodeContent,
} satisfies Record<CanvasNodeType, (props: NodeContentRendererProps) => ReactNode>;

function EmptyLoopContent({ node, theme }: NodeContentRendererProps) {
    return (
        <div className="flex h-full w-full items-center gap-3 px-4" style={{ color: theme.node.text }}>
            <ListRestart className="size-5 shrink-0 opacity-70" />
            <div className="min-w-0">
                <div className="truncate text-sm font-semibold">{node.title}</div>
            </div>
        </div>
    );
}

function GroupNodeContent({ node, theme, groupChildCount }: NodeContentRendererProps) {
    const { t } = useTranslation();
    const ordered = node.metadata?.orderedGroup === true;
    const occupiedSlots = ordered ? (node.metadata?.groupSlots || []).filter((slot): slot is string => typeof slot === "string") : [];
    const slots = ordered ? orderedGroupDisplaySlots(occupiedSlots, orderedGroupColumnCount(node)) : [];
    const cells = orderedGroupLayout(node, slots.length);
    // 抽首帧时组先落地成壳，边抽边显示进度，避免长任务期间画布毫无反馈。
    // 复用既有的 runProgress 契约，角标逻辑不用另起一套。
    const extracting = node.metadata?.status === "loading";
    const progress = nodeRunProgress(node);
    if (extracting) {
        return (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2">
                <GenRing theme={theme} size={32} progress={progress} label={t("canvas.videoFrames.extracting")} />
            </div>
        );
    }
    return (
        <div className="relative h-full w-full p-3">
            {ordered
                ? cells.map((cell) => (
                      <div
                          key={cell.index}
                          className="pointer-events-auto absolute rounded-xl border border-dashed opacity-70"
                          style={{ left: cell.x, top: cell.y, width: cell.width, height: cell.height, borderColor: theme.node.typeStroke.group, background: slots[cell.index] ? `${theme.node.typeStroke.group}08` : `${theme.node.typeStroke.group}14` }}
                      >
                          {!slots[cell.index] ? (
                              <span className="pointer-events-none grid h-full place-items-center text-[11px]" style={{ color: theme.node.muted }}>
                                  空格
                              </span>
                          ) : null}
                      </div>
                  ))
                : null}
            <div className="flex h-7 max-w-full items-center gap-2 px-1 text-xs font-medium" style={{ color: theme.node.text }}>
                <span className="truncate">{node.title || t("canvas.node.group")}</span>
                <span className="shrink-0 text-[11px] font-normal" style={{ color: theme.node.muted }}>
                    {ordered ? `有序 · ${Math.ceil(slots.length / orderedGroupColumnCount(node))}×${orderedGroupColumnCount(node)} · ${slots.filter(Boolean).length}/${slots.length}` : t("canvas.node.nodeCount", { count: groupChildCount })}
                </span>
            </div>
        </div>
    );
}

function LoadingContent({ theme }: Pick<NodeContentRendererProps, "theme">) {
    const { t } = useTranslation();
    return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3">
            <GenRing theme={theme} size={40} label={t("canvas.node.generating")} />
        </div>
    );
}

function ErrorContent({ node, theme, onRetry }: Pick<NodeContentRendererProps, "node" | "theme" | "onRetry">) {
    const { t } = useTranslation();
    return (
        <div className="flex max-w-[260px] flex-col items-center gap-3 px-5 text-center">
            <div className="text-xs leading-5 text-red-300">{node.metadata?.errorDetails || t("canvas.node.failed")}</div>
            <button
                type="button"
                className="inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition hover:scale-[1.02]"
                style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                onClick={(event) => {
                    event.stopPropagation();
                    onRetry?.(node);
                }}
                onMouseDown={(event) => event.stopPropagation()}
            >
                <RefreshCw className="size-3.5" />
                {t("canvas.node.retry")}
            </button>
        </div>
    );
}

function MissingPluginContent({ theme, type }: Pick<NodeContentRendererProps, "theme"> & { type: string }) {
    const { t } = useTranslation();
    return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center" style={{ color: theme.node.placeholder }}>
            <Puzzle className="size-7 opacity-40" />
            <span className="text-sm">{t("canvas.node.missingPlugin")}</span>
            <span className="text-[11px] opacity-70">{t("canvas.node.missingPluginDescription", { type })}</span>
        </div>
    );
}

function TextContent({ projectId, node, theme, isEditingContent, textareaRef, mentionReferences, batchExpanded, onStopEditing, onToggleBatch, onSetBatchPrimary }: NodeContentRendererProps) {
    const { t } = useTranslation();
    const fontSize = node.metadata?.fontSize || 14;
    const textStyle = { fontSize: `${fontSize}px`, lineHeight: `${Math.round(fontSize * 1.65)}px`, color: theme.node.text, boxSizing: "border-box" } as React.CSSProperties;
    const texts = node.metadata?.texts || [];
    const batchCount = texts.length;
    const isBatchRoot = batchCount > 1;
    const primaryTextId = node.metadata?.primaryTextId || texts[0]?.id;
    const primaryText = texts.find((text) => text.id === primaryTextId);
    const content = primaryText?.content || node.metadata?.content || "";
    const paddingClass = isBatchRoot ? "px-4 pb-4 pt-14" : "p-4";
    const preview = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const element = preview.current;
        if (!element || !window.matchMedia("(pointer: coarse)").matches) return;
        // An overflow:auto child can steal touch input even if there is nothing
        // to scroll. Long notes keep native scrolling; the title still drags.
        const sync = () => { element.style.touchAction = element.scrollHeight > element.clientHeight ? "pan-y" : "none"; };
        sync();
        const observer = new ResizeObserver(sync);
        observer.observe(element);
        return () => observer.disconnect();
    }, [content, fontSize, isEditingContent, paddingClass]);

    return (
        <BatchFrame batchCount={batchCount} batchExpanded={batchExpanded}>
            {batchExpanded ? texts.filter((text) => text.id !== primaryTextId).map((text, index) => <ExpandedTextCard key={text.id} node={node} text={text} index={index} onSetPrimary={() => onSetBatchPrimary?.(text.id)} />) : null}
            <div className="flex h-full w-full flex-col overflow-hidden rounded-[var(--ui-radius-overlay)]">
                {isEditingContent ? (
                    <div ref={textareaRef} className="h-full w-full" data-canvas-no-zoom>
                        <CanvasCollaborativeText
                            projectId={projectId}
                            target={{ nodeId: node.id, field: "content", ...(primaryText ? { textItemId: primaryText.id } : {}) }}
                            className={`thin-scrollbar h-full w-full overflow-y-auto font-mono select-text ${paddingClass}`}
                            style={textStyle}
                            references={mentionReferences}
                            autoFocus
                            onBlur={onStopEditing}
                            onEscape={onStopEditing}
                        />
                    </div>
                ) : content ? (
                    <div ref={preview} data-canvas-text-preview className={`thin-scrollbar block h-full w-full overflow-y-auto whitespace-pre-wrap break-words bg-transparent font-mono ${paddingClass}`} data-canvas-no-zoom style={textStyle} onWheel={(event) => event.stopPropagation()}>
                        {content}
                    </div>
                ) : primaryText ? (
                    <TextSlotStatus text={primaryText} />
                ) : (
                    <div className="p-4 font-mono" style={{ color: theme.node.placeholder }}>
                        {t("canvas.node.editText")}
                    </div>
                )}
            </div>
            {isBatchRoot ? (
                <button
                    type="button"
                    className="absolute right-2.5 top-2.5 z-30 flex h-8 items-center justify-center gap-1.5 rounded-full border px-3 text-xs font-semibold shadow-[0_6px_18px_rgba(28,25,23,.12)] backdrop-blur-md transition hover:scale-[1.02]"
                    style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }}
                    aria-label={batchExpanded ? t("canvas.node.textBatchExpanded") : t("canvas.node.textBatchCollapsed")}
                    onClick={(event) => {
                        event.stopPropagation();
                        onToggleBatch?.();
                    }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                >
                    <span className="leading-none">{t("canvas.controls.texts", { count: batchCount })}</span>
                    <ChevronRight className={`size-3.5 opacity-80 transition-transform ${batchExpanded ? "rotate-90" : ""}`} />
                </button>
            ) : null}
        </BatchFrame>
    );
}

function ExpandedTextCard({ node, text, index, onSetPrimary }: { node: CanvasNodeData; text: CanvasNodeText; index: number; onSetPrimary: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    const count = node.metadata?.texts?.length || 0;
    const columns = Math.min(count, 4);
    const rows = Math.ceil(count / columns);
    const rootSlot = (rows - 1) * columns;
    const slot = index >= rootSlot ? index + 1 : index;
    const x = (slot % columns) * (node.width + 18);
    const y = (Math.floor(slot / columns) - rows + 1) * (node.height + 18);

    return (
        <div
            className="absolute z-20 overflow-hidden rounded-[var(--ui-radius-overlay)] border shadow-[var(--canvas-node-shadow)]"
            style={
                {
                    left: x,
                    top: y,
                    width: node.width,
                    height: node.height,
                    background: theme.node.panel,
                    borderColor: theme.node.stroke,
                    "--batch-from-x": `${-x}px`,
                    "--batch-from-y": `${-y}px`,
                    "--batch-from-rotate": `${4 + index * 2}deg`,
                    animation: `canvas-batch-child-in 320ms ${index * 35}ms cubic-bezier(.2,.85,.18,1) both`,
                } as React.CSSProperties
            }
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            {text.content ? (
                <>
                    <div className="thin-scrollbar h-full overflow-y-auto whitespace-pre-wrap break-words px-4 pb-4 pt-14 font-mono text-sm leading-6" data-canvas-no-zoom style={{ color: theme.node.text }} onWheel={(event) => event.stopPropagation()}>
                        {text.content}
                    </div>
                    <button
                        type="button"
                        className="pointer-events-none absolute right-2.5 top-2.5 flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium opacity-0 transition duration-150 hover:bg-black/5 group-hover/node:pointer-events-auto group-hover/node:opacity-100 dark:hover:bg-white/10"
                        style={{ color: theme.node.text }}
                        onClick={(event) => (event.stopPropagation(), onSetPrimary())}
                    >
                        <Star className="size-3.5" style={{ color: selectionStroke(theme) }} />
                        {t("canvas.node.setPrimaryText")}
                    </button>
                </>
            ) : (
                <TextSlotStatus text={text} />
            )}
        </div>
    );
}

function TextSlotStatus({ text }: { text: CanvasNodeText }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    const failed = text.status === "error";
    const loading = text.status === "loading";
    return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center" style={{ background: theme.node.fill, color: failed ? theme.node.text : theme.node.activeStroke }}>
            {failed ? (
                <span className="text-xs leading-5">{text.errorDetails || t("canvas.node.failed")}</span>
            ) : loading ? (
                <GenRing theme={theme} size={40} />
            ) : (
                <span className="text-xs">{t("apiErrors.noContent")}</span>
            )}
            {loading ? <span className="text-[10px] tracking-[0.2em]">{t("canvas.node.generating")}</span> : null}
        </div>
    );
}

function ImageNodeContent(props: NodeContentRendererProps) {
    if (!hasRenderableCanvasImage(props.node) && !props.isBatchRoot) {
        if (props.node.metadata?.status === "loading" || props.node.metadata?.images?.[0]?.status === "loading") return <LoadingContent theme={props.theme} />;
        if (props.node.metadata?.status === "error") return <ErrorContent node={props.node} theme={props.theme} onRetry={props.onRetry} />;
        return <EmptyImageContent {...props} />;
    }

    return (
        <ImageContent
            node={props.node}
            pluginContext={props.pluginContext}
            scale={props.scale}
            batchExpanded={props.batchExpanded}
            onToggleBatch={props.onToggleBatch}
            onSetBatchPrimary={props.onSetBatchPrimary}
            onDuplicateBatchImage={props.onDuplicateBatchImage}
            onDownloadBatchImage={props.onDownloadBatchImage}
            onRetryBatchImage={props.onRetryBatchImage}
            onDeleteBatchImage={props.onDeleteBatchImage}
            onViewBatchImage={props.onViewBatchImage}
        />
    );
}

function EmptyImageContent({ theme }: NodeContentRendererProps) {
    const { t } = useTranslation();
    return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3" style={{ color: theme.node.placeholder }}>
            <div className="flex size-14 items-center justify-center rounded-2xl" style={{ background: theme.toolbar.activeBg }}>
                <ImageIcon className="size-6 opacity-30" />
            </div>
            <span className="text-[10px] tracking-[0.18em] opacity-50">{t("canvas.node.emptyImage")}</span>
        </div>
    );
}

function ProductionEntityPlaceholder({ icon, name, description, theme, node, onEditEntity }: { icon: ReactNode; name: string; description: string; theme: CanvasTheme; node: CanvasNodeData; onEditEntity?: (node: CanvasNodeData) => void }) {
    const { t } = useTranslation();
    return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2.5 p-6 text-center" style={{ color: theme.node.text }}>
            <div className="flex size-14 shrink-0 items-center justify-center rounded-2xl" style={{ background: theme.toolbar.activeBg, color: theme.node.placeholder }}>
                {icon}
            </div>
            <span className="max-w-full truncate text-sm font-medium">{name}</span>
            {description ? <p className="line-clamp-6 max-w-[min(100%,32rem)] text-xs leading-5" style={{ color: theme.node.muted }}>{description}</p> : null}
            {onEditEntity ? <button type="button" className="rounded-lg border px-3 py-1.5 text-xs font-medium transition hover:bg-black/5 dark:hover:bg-white/10" style={{ borderColor: theme.node.stroke, background: theme.toolbar.panel, color: theme.node.text }} onClick={(event) => { event.stopPropagation(); onEditEntity(node); }} onPointerDown={(event) => event.stopPropagation()} onMouseDown={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>{t("canvas.entity.addReferenceImage")}</button> : null}
        </div>
    );
}

function entityDescriptionText(value: unknown) {
    if (typeof value === "string") return value.trim();
    if (!value || typeof value !== "object" || Array.isArray(value)) return "";
    const record = value as Record<string, unknown>;
    return String(record.description || record.text || "").trim();
}

function SceneNodeContent({ node, theme, scale, onEditEntity }: NodeContentRendererProps) {
    const { t } = useTranslation();
    const image = node.metadata?.sceneImage;
    const colorCard = node.metadata?.sceneColorCard;
    const [imageUrl, setImageUrl] = useState("");
    const [colorCardUrl, setColorCardUrl] = useState("");
    const backendConnected = useBackendStore((state) => state.connected);
    const backendToken = useBackendStore((state) => state.token);
    useImagePreviewRevision(image?.storageKey);
    useImagePreviewRevision(colorCard?.storageKey);

    useEffect(() => {
        let cancelled = false;
        if (!image?.url && !image?.storageKey) {
            setImageUrl("");
            return;
        }
        void ensureImagePreview(image.storageKey);
        resolveImageUrl(image.storageKey, image.url)
            .then((url) => {
                if (!cancelled) setImageUrl(url);
            })
            .catch(() => {
                if (!cancelled) setImageUrl("");
            });
        return () => {
            cancelled = true;
        };
    }, [backendConnected, backendToken, image?.storageKey, image?.url]);

    useEffect(() => {
        let cancelled = false;
        if (!colorCard?.url && !colorCard?.storageKey) {
            setColorCardUrl("");
            return;
        }
        void ensureImagePreview(colorCard.storageKey);
        resolveImageUrl(colorCard.storageKey, colorCard.url)
            .then((url) => {
                if (!cancelled) setColorCardUrl(url);
            })
            .catch(() => {
                if (!cancelled) setColorCardUrl("");
            });
        return () => {
            cancelled = true;
        };
    }, [backendConnected, backendToken, colorCard?.storageKey, colorCard?.url]);

    if (!image?.url && !image?.storageKey && node.metadata?.productionEntity)
        return <ProductionEntityPlaceholder icon={<MapPinned className="size-6 opacity-50" />} node={node} name={String(node.metadata.sceneName || node.title || "")} description={entityDescriptionText(node.metadata.sceneDescription)} theme={theme} onEditEntity={onEditEntity} />;
    if (!image)
        return (
            <div className="flex h-full w-full flex-col items-center justify-center gap-3" style={{ color: theme.node.placeholder }}>
                <MapPinned className="size-9 opacity-30" />
                <span className="text-[10px] tracking-[0.18em] opacity-50">{t("canvas.scene.empty")}</span>
            </div>
        );
    const source = imageUrl ? pickImageSource({ previewUrl: previewUrlFor(image.storageKey), originalUrl: imageUrl, naturalWidth: image.width, naturalHeight: image.height, renderedWidth: node.width, renderedHeight: node.height, scale }) : "";
    return (
        <div className="flex h-full w-full flex-col overflow-hidden rounded-[inherit]">
            <div className="relative min-h-0 flex-1 overflow-hidden" style={{ background: theme.node.panel }}>
                {source ? (
                    <img src={source} alt={node.title} className="size-full object-cover" draggable={false} />
                ) : (
                    <div className="flex size-full items-center justify-center">
                        <MapPinned className="size-9 opacity-30" />
                    </div>
                )}
                {node.metadata?.sceneDescription ? <div className="absolute inset-x-2 bottom-2 line-clamp-2 rounded-md bg-black/55 px-2 py-1 text-[10px] leading-4 text-white">{node.metadata.sceneDescription}</div> : null}
            </div>
            {colorCardUrl || node.metadata?.sceneColorCardPrompt ? (
                <div className="flex shrink-0 items-center gap-2 border-t px-2 py-1.5" style={{ borderColor: theme.node.stroke, background: theme.node.fill }}>
                    {colorCardUrl ? <img src={previewUrlFor(colorCard?.storageKey) || colorCardUrl} alt={t("canvas.scene.colorCard")} className="size-8 shrink-0 rounded object-cover" draggable={false} /> : null}
                    <span className="min-w-0 truncate text-[10px]" style={{ color: theme.node.muted }} title={node.metadata?.sceneColorCardPrompt}>
                        {node.metadata?.sceneColorCardPrompt || t("canvas.scene.colorCard")}
                    </span>
                </div>
            ) : null}
        </div>
    );
}

function PropNodeContent({ node, theme, scale, onEditEntity }: NodeContentRendererProps) {
    const { t } = useTranslation();
    const image = node.metadata?.propImage;
    const [imageUrl, setImageUrl] = useState("");
    const backendConnected = useBackendStore((state) => state.connected);
    const backendToken = useBackendStore((state) => state.token);
    useImagePreviewRevision(image?.storageKey);

    useEffect(() => {
        let cancelled = false;
        if (!image?.url && !image?.storageKey) { setImageUrl(""); return; }
        void ensureImagePreview(image.storageKey);
        resolveImageUrl(image.storageKey, image.url).then(url => { if (!cancelled) setImageUrl(url); }).catch(() => { if (!cancelled) setImageUrl(""); });
        return () => { cancelled = true; };
    }, [backendConnected, backendToken, image?.storageKey, image?.url]);

    if (!image?.url && !image?.storageKey && node.metadata?.productionEntity) return <ProductionEntityPlaceholder icon={<Package className="size-6 opacity-50" />} node={node} name={String(node.metadata.propName || node.title || "")} description={entityDescriptionText(node.metadata.propDescription)} theme={theme} onEditEntity={onEditEntity} />;
    if (!image?.url && !image?.storageKey) return <div className="flex h-full w-full flex-col items-center justify-center gap-3" style={{ color: theme.node.placeholder }}><Package className="size-9 opacity-30" /><span className="text-[10px] tracking-[0.18em] opacity-50">{t("canvas.prop.noImage")}</span></div>;
    const source = imageUrl ? pickImageSource({ previewUrl: previewUrlFor(image.storageKey), originalUrl: imageUrl, naturalWidth: image.width, naturalHeight: image.height, renderedWidth: node.width, renderedHeight: node.height, scale }) : "";
    return <div className="relative h-full w-full overflow-hidden rounded-[inherit]" style={{ background: theme.node.panel }}>
        {source ? <img src={source} alt={node.metadata?.propName || node.title} className="size-full object-contain" draggable={false} /> : <div className="flex size-full items-center justify-center"><Package className="size-9 opacity-30" /></div>}
        {node.metadata?.propDescription ? <div className="absolute inset-x-2 bottom-2 line-clamp-2 rounded-md bg-black/55 px-2 py-1 text-[10px] leading-4 text-white">{node.metadata.propDescription}</div> : null}
    </div>;
}

/** 角色节点：主图（大）+ 底部 outfit 缩略图条；多图时像多图片输出节点一样可横向展开，点缩略图或“设为主图”切换主图。
 *  角色封面始终由 metadata.characterPrimaryIndex 决定；引用它的生成节点选了哪张参考图，只在生成节点自己的参考卡上体现。 */
function CharacterNodeContent(props: NodeContentRendererProps) {
    const { node, theme, scale, batchExpanded, onToggleBatch, onSetBatchPrimary, onSetCharacterGenerationTarget, onAddCharacterOutfitSlot, onSwitchCharacterVersion, onDeleteBatchImage, onViewBatchImage } = props;
    const { t } = useTranslation();
    const images = useMemo(() => node.metadata?.characterImages || [], [node.metadata?.characterImages]);
    const primaryIndex = Math.min(Math.max(node.metadata?.characterPrimaryIndex || 0, 0), Math.max(images.length - 1, 0));
    const [versionOpen, setVersionOpen] = useState(false);
    const historyVersions = ((images[primaryIndex] as any)?.history as any[]) || [];
    const primary = images[primaryIndex];
    // 「生成替换目标」造型：在下方缩略条点选，持久化到 metadata.characterGenerationTargetIndex；
    // 未选过时回退主图，避免旧数据出现「无目标」。
    const generationTargetIndex = Math.min(
        Math.max(Number(node.metadata?.characterGenerationTargetIndex ?? primaryIndex) || 0, 0),
        Math.max(images.length - 1, 0),
    );
    const voiceUrl = node.metadata?.characterVoiceUrl || "";
    const voiceName = node.metadata?.characterVoiceName || "";
    const voiceDescription = node.metadata?.characterVoiceDescription || "";
    const [primaryUrl, setPrimaryUrl] = useState<string | null>(null);
    const [thumbUrls, setThumbUrls] = useState<Record<number, string>>({});
    const urlCache = useRef<Record<string, string>>({});
    const backendConnected = useBackendStore((state) => state.connected);
    const backendToken = useBackendStore((state) => state.token);
    useImagePreviewRevision(primary?.storageKey);

    // 解析主图 URL（storageKey → blob URL / dataUrl）
    useEffect(() => {
        let cancelled = false;
        if (!primary) {
            setPrimaryUrl(null);
            return;
        }
        void ensureImagePreview(primary.storageKey);
        const key = primary.storageKey || primary.url;
        if (!key) {
            setPrimaryUrl(null);
            return;
        }
        if (urlCache.current[key]) {
            setPrimaryUrl(urlCache.current[key]);
            return;
        }
        resolveImageUrl(key, primary.url)
            .then((url) => {
                if (cancelled) return;
                if (url) urlCache.current[key] = url;
                setPrimaryUrl(url);
            })
            .catch(() => {
                if (!cancelled) setPrimaryUrl(null);
            });
        return () => {
            cancelled = true;
        };
    }, [backendConnected, backendToken, primary?.url, primary?.storageKey]);

    // 折叠时只有底部缩略条会显示前几张图；展开态由各卡片自己按需生成预览。
    // 这里不再给整套 outfit 预生成，避免多图角色节点把原图全部下载解码进内存。
    useEffect(() => {
        let cancelled = false;
        const next: Record<number, string> = {};
        Promise.all(
            images.map(async (image, idx) => {
                if (batchExpanded || idx < CHARACTER_VISIBLE_THUMB_COUNT) void ensureImagePreview(image.storageKey);
                const key = image.storageKey || image.url;
                if (!key) return null;
                if (urlCache.current[key]) {
                    next[idx] = urlCache.current[key];
                    return;
                }
                const url = await resolveImageUrl(key, image.url).catch(() => null);
                if (url) {
                    urlCache.current[key] = url;
                    next[idx] = url;
                }
                return null;
            }),
        ).then(() => {
            if (!cancelled) setThumbUrls(next);
        });
        return () => {
            cancelled = true;
        };
    }, [backendConnected, backendToken, images, batchExpanded]);

    useEffect(
        () => () => {
            Object.values(urlCache.current).forEach((url) => URL.revokeObjectURL(url));
        },
        [],
    );

    if (!images.length) {
        if (node.metadata?.productionEntity) return <ProductionEntityPlaceholder icon={<User className="size-6 opacity-50" />} node={node} name={String(node.metadata.characterName || node.title || "")} description={entityDescriptionText(node.metadata.characterDescription)} theme={theme} onEditEntity={props.onEditEntity} />;
        return (
            <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-4" style={{ color: theme.node.placeholder }}>
                <div className="flex size-14 items-center justify-center rounded-2xl" style={{ background: theme.toolbar.activeBg }}>
                    <User className="size-6 opacity-30" />
                </div>
                <span className="text-[10px] tracking-[0.18em] opacity-50">{t("canvas.character.empty")}</span>
            </div>
        );
    }

    const visibleThumbs = images.slice(0, CHARACTER_VISIBLE_THUMB_COUNT);
    const overflow = images.length - visibleThumbs.length;
    const isBatchRoot = images.length > 1;

    return (
        <BatchFrame batchCount={images.length} batchExpanded={batchExpanded}>
            {batchExpanded
                ? images.map((image, index) => (
                      <ExpandedCharacterImageCard
                          key={index}
                          node={node}
                          image={image}
                          index={index}
                          scale={scale}
                          primary={index === primaryIndex}
                          onSetPrimary={() => onSetBatchPrimary?.(String(index))}
                          onDelete={() => onDeleteBatchImage?.(String(index))}
                          onView={() => onViewBatchImage?.(String(index))}
                      />
                  ))
                : null}
            <div className="flex h-full w-full flex-col">
                <div className="relative flex-1 min-h-0 overflow-hidden bg-stone-100 dark:bg-stone-900" data-canvas-no-zoom>
                    {primaryUrl ? (
                        <img
                            src={pickImageSource({ previewUrl: previewUrlFor(primary.storageKey), originalUrl: primaryUrl, naturalWidth: primary.width, naturalHeight: primary.height, renderedWidth: node.width, renderedHeight: node.height, scale })}
                            alt={primary.outfit || primary.name || node.title}
                            className="size-full object-cover"
                            draggable={false}
                        />
                    ) : (
                        <div className="flex size-full items-center justify-center" style={{ color: theme.node.placeholder }}>
                            <User className="size-10 opacity-30" />
                        </div>
                    )}
                    {primary?.outfit ? <div className="absolute left-2 top-2 max-w-[calc(100%-16px)] truncate rounded-md bg-black/55 px-2 py-0.5 text-[11px] font-medium text-white">{primary.outfit}</div> : null}
                    {historyVersions.length > 0 ? (
                        <div className="absolute right-2 top-2 z-20">
                            <button
                                type="button"
                                className="rounded-md bg-black/55 px-2 py-0.5 text-[11px] font-medium text-white backdrop-blur hover:bg-black/70"
                                onClick={(e) => { e.stopPropagation(); setVersionOpen((v) => !v); }}
                            >
                                历史 {historyVersions.length}
                            </button>
                            {versionOpen ? (
                                <div className="mt-1 flex flex-wrap gap-1 rounded-md bg-black/70 p-1.5 backdrop-blur">
                                    {historyVersions.map((v, vi) => (
                                        <button
                                            key={vi}
                                            type="button"
                                            className="size-10 overflow-hidden rounded border border-white/30"
                                            onClick={(e) => { e.stopPropagation(); onSwitchCharacterVersion?.(primaryIndex, vi); setVersionOpen(false); }}
                                        >
                                            <img src={previewUrlFor(v.storageKey) || v.url} alt="" className="size-full object-cover" />
                                        </button>
                                    ))}
                                </div>
                            ) : null}
                        </div>
                    ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1.5 border-t px-2 py-1.5" style={{ borderColor: theme.node.stroke, background: theme.node.fill }}>
                    {visibleThumbs.map((image, idx) => {
                        const url = previewUrlFor(image.storageKey) || thumbUrls[idx];
                        const isTarget = idx === generationTargetIndex;
                        const isPrimary = idx === primaryIndex;
                        return (
                            <button
                                key={idx}
                                type="button"
                                className="relative size-7 shrink-0 overflow-hidden rounded-md border p-0 transition hover:opacity-100"
                                style={{ borderColor: isTarget ? selectionStroke(theme) : isPrimary ? theme.toolbar.activeText : theme.node.stroke, opacity: isTarget || isPrimary ? 1 : 0.7,
                                    boxShadow: isTarget ? `0 0 0 2px ${selectionStroke(theme)}55` : undefined }}
                                title={`${image.outfit || image.name || ""}${isTarget ? "（点生成按钮将替换这张）" : " · 点击设为生成替换目标"}`}
                                aria-pressed={isTarget}
                                data-character-generation-target={isTarget ? "true" : "false"}
                                onClick={(event) => {
                                    event.stopPropagation();
                                    // 点缩略图 = 选定这次生成要替换的造型，并同步主图便于核对。
                                    onSetCharacterGenerationTarget?.(idx);
                                }}
                                onMouseDown={(event) => event.stopPropagation()}
                                onPointerDown={(event) => event.stopPropagation()}
                            >
                                {url ? <img src={url} alt="" className="size-full object-cover" draggable={false} /> : null}
                            </button>
                        );
                    })}
                    {overflow > 0 ? (
                        <div className="grid size-7 shrink-0 place-items-center rounded-md border text-[10px] font-semibold" style={{ borderColor: theme.node.stroke, color: theme.node.muted }}>
                            +{overflow}
                        </div>
                    ) : null}
                    {/* 新增造型：追加一个空槽并把生成目标指向它，接着在下方输入框写新提示词生成，
                        结果回来后端按空槽追加，不会覆盖已有造型（见 image-result-slots 的 entityNodeImageUpdates）。 */}
                    {onAddCharacterOutfitSlot ? (
                        <button
                            type="button"
                            className="grid size-7 shrink-0 place-items-center rounded-md border border-dashed transition hover:opacity-100"
                            style={{ borderColor: theme.node.stroke, color: theme.node.muted, background: theme.toolbar.panel }}
                            title="新增一套造型：点这里后，用下方提示词生成即为新造型，不覆盖已有造型"
                            aria-label="新增造型槽位"
                            data-character-add-outfit-slot="true"
                            onClick={(event) => {
                                event.stopPropagation();
                                onAddCharacterOutfitSlot("");
                            }}
                            onMouseDown={(event) => event.stopPropagation()}
                            onPointerDown={(event) => event.stopPropagation()}
                        >
                            <Plus className="size-3.5" />
                        </button>
                    ) : null}
                    {voiceUrl ? (
                        <span className="flex items-center gap-1 text-[10px] tabular-nums" style={{ color: theme.node.muted }} title={[voiceName || t("canvas.character.voice"), voiceDescription].filter(Boolean).join("\n")}>
                            <Music2 className="size-3" />
                            <span className="max-w-[60px] truncate">{voiceName || t("canvas.character.voice")}</span>
                        </span>
                    ) : null}
                    <span className="ml-auto text-[10px] tabular-nums" style={{ color: theme.node.muted }}>
                        {t("canvas.character.imageCount", { count: images.length })}
                    </span>
                </div>
            </div>
            {isBatchRoot ? (
                <button
                    type="button"
                    className="absolute right-2.5 top-2.5 z-30 flex h-8 items-center justify-center gap-1.5 rounded-full border px-3 text-xs font-semibold shadow-[0_6px_18px_rgba(28,25,23,.16)] backdrop-blur-md transition hover:scale-[1.02]"
                    style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }}
                    aria-label={batchExpanded ? t("canvas.character.collapsed") : t("canvas.character.expanded")}
                    onClick={(event) => {
                        event.stopPropagation();
                        onToggleBatch?.();
                    }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                >
                    <span className="leading-none">{t("canvas.character.imageCount", { count: images.length })}</span>
                    <ChevronRight className={`size-3.5 opacity-80 transition-transform ${batchExpanded ? "rotate-90" : ""}`} />
                </button>
            ) : null}
        </BatchFrame>
    );
}

/** 角色节点横向展开时的单张参考图卡片（排在节点右侧）。点“设为主图”切换主图，可删除。 */
function ExpandedCharacterImageCard({
    node,
    image,
    index,
    scale,
    primary,
    onSetPrimary,
    onDelete,
    onView,
}: {
    node: CanvasNodeData;
    image: NonNullable<NonNullable<CanvasNodeData["metadata"]>["characterImages"]>[number];
    index: number;
    scale: number;
    primary: boolean;
    onSetPrimary: () => void;
    onDelete: () => void;
    onView: () => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    const [imageUrl, setImageUrl] = useState("");
    const backendConnected = useBackendStore((state) => state.connected);
    const backendToken = useBackendStore((state) => state.token);
    useImagePreviewRevision(image.storageKey);
    const x = (index + 1) * (node.width + 18);
    const y = 0;

    useEffect(() => {
        let cancelled = false;
        if (!image.url && !image.storageKey) {
            setImageUrl("");
            return;
        }
        void ensureImagePreview(image.storageKey);
        resolveImageUrl(image.storageKey, image.url).then((url) => {
            if (!cancelled) setImageUrl(url);
        });
        return () => {
            cancelled = true;
        };
    }, [backendConnected, backendToken, image.url, image.storageKey]);

    return (
        <div
            className="absolute z-20 overflow-hidden rounded-[var(--ui-radius-overlay)] border shadow-[var(--canvas-node-shadow)]"
            style={{ left: x, top: y, width: node.width, height: node.height, background: "transparent", borderColor: primary ? selectionStroke(theme) : theme.node.stroke, animation: `canvas-batch-child-in 320ms ${index * 35}ms cubic-bezier(.2,.85,.18,1) both` }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => {
                if (!image.url || (event.target instanceof Element && event.target.closest("button"))) return;
                event.stopPropagation();
                onView();
            }}
        >
            {imageUrl ? (
                <img
                    src={pickImageSource({ previewUrl: previewUrlFor(image.storageKey), originalUrl: imageUrl, naturalWidth: image.width, naturalHeight: image.height, renderedWidth: node.width, renderedHeight: node.height, scale })}
                    alt={image.outfit || image.name}
                    draggable={false}
                    className="pointer-events-none h-full w-full select-none object-cover"
                />
            ) : (
                <ImageSlotStatus />
            )}
            {image.url ? (
                <div
                    className="pointer-events-none absolute inset-x-2 top-2 flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover/node:pointer-events-auto group-hover/node:opacity-100"
                    onDoubleClick={(event) => event.stopPropagation()}
                >
                    <button
                        type="button"
                        className="flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg border px-1.5 text-[10px] font-medium shadow-[0_6px_18px_rgba(15,23,42,.16)] backdrop-blur-md transition hover:scale-[1.02]"
                        style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }}
                        title={t("canvas.character.setMain")}
                        onClick={(event) => (event.stopPropagation(), onSetPrimary())}
                    >
                        <Star className="size-3 shrink-0" style={{ color: primary ? selectionStroke(theme) : theme.node.muted }} />
                        <span className="truncate">{t("canvas.character.setMain")}</span>
                    </button>
                    <button
                        type="button"
                        className="grid size-8 shrink-0 place-items-center rounded-lg border shadow-[0_6px_18px_rgba(15,23,42,.16)] backdrop-blur-md transition hover:scale-[1.02]"
                        style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                        onClick={(event) => (event.stopPropagation(), onDelete())}
                        aria-label={t("common.delete")}
                        title={t("common.delete")}
                    >
                        <Trash2 className="size-3.5" />
                    </button>
                </div>
            ) : null}
        </div>
    );
}

function VideoNodeContent({ node, theme, scale }: NodeContentRendererProps) {
    const { t } = useTranslation();
    const [historyIndex, setHistoryIndex] = useState(-1);
    const history = node.metadata?.loopOutputHistory || [];
    useEffect(() => setHistoryIndex(-1), [node.metadata?.generationTaskId]);
    if (!node.metadata?.content && !history.length)
        return (
            <div className="flex h-full w-full flex-col items-center justify-center gap-3" style={{ color: theme.node.placeholder }}>
                <Video className="size-7 opacity-35" />
                <span className="text-sm">{t("canvas.node.emptyVideo")}</span>
            </div>
        );
    if (scale < 0.2) {
        return (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 rounded-[18px] bg-black/10" style={{ color: theme.node.muted }}>
                <Video className="size-7 opacity-60" />
                <span className="max-w-[80%] truncate text-[10px]">{node.title || t("canvas.nodeTypes.video")}</span>
            </div>
        );
    }
    const selectedIndex = !node.metadata?.content && historyIndex < 0 ? history.length - 1 : historyIndex;
    const source = selectedIndex >= 0 ? history[selectedIndex]?.content || node.metadata?.content : node.metadata?.content;
    return (
        <div className="relative h-full w-full">
            <div
                data-canvas-node-drag-handle="true"
                data-canvas-node-drag-interactive-handle="true"
                role="button"
                aria-label={t("canvas.node.dragVideo")}
                title={t("canvas.node.dragVideo")}
                className="pointer-events-none absolute left-2 top-2 z-10 grid size-7 cursor-grab place-items-center rounded-md bg-[var(--canvas-media-scrim-soft)] text-white opacity-0 transition-opacity group-hover/node:pointer-events-auto group-hover/node:opacity-100 active:cursor-grabbing"
            >
                <Move className="size-4" />
            </div>
            <video src={source} controls className="h-full w-full rounded-[18px] bg-black object-contain" data-canvas-video={node.id} data-canvas-no-zoom />
            {history.length ? (
                <select
                    value={selectedIndex}
                    onChange={(event) => setHistoryIndex(Number(event.target.value))}
                    onPointerDown={(event) => event.stopPropagation()}
                    className="absolute right-2 top-2 max-w-[65%] rounded-md border px-1.5 py-1 text-xs"
                    style={{ background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.text }}
                    data-canvas-no-zoom
                    aria-label={t("canvas.loopNode.videoHistory")}
                >
                    <option value={-1} disabled={!node.metadata?.content}>{t("canvas.loopNode.currentResult")}</option>
                    {history.map((item, index) => <option key={`${item.storageKey || index}-${index}`} value={index}>{t("canvas.loopNode.historyResult", { count: index + 1 })}</option>)}
                </select>
            ) : null}
        </div>
    );
}

function AudioNodeContent({ node, theme }: NodeContentRendererProps) {
    const { t } = useTranslation();
    if (!node.metadata?.content)
        return (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2" style={{ color: theme.node.placeholder }}>
                <Music2 className="size-7 opacity-35" />
                <span className="text-sm">{t("canvas.node.emptyAudio")}</span>
            </div>
        );
    return (
        <div className="flex h-full w-full flex-col justify-center gap-3 px-4" style={{ background: theme.node.fill, color: theme.node.text }}>
            <div className="flex min-w-0 items-center gap-2 text-sm opacity-70">
                <Music2 className="size-4 shrink-0" />
                <span className="truncate">{t("canvas.node.audio")}</span>
            </div>
            <audio src={node.metadata.content} controls className="w-full" data-canvas-no-zoom />
        </div>
    );
}

function ImageContent({
    node,
    pluginContext,
    scale,
    batchExpanded,
    onToggleBatch,
    onSetBatchPrimary,
    onDuplicateBatchImage,
    onDownloadBatchImage,
    onRetryBatchImage,
    onDeleteBatchImage,
    onViewBatchImage,
}: {
    node: CanvasNodeData;
    pluginContext?: CanvasNodeContext | null;
    scale: number;
    batchExpanded: boolean;
    onToggleBatch?: () => void;
    onSetBatchPrimary?: (imageId: string) => void;
    onDuplicateBatchImage?: (imageId: string) => void;
    onDownloadBatchImage?: (imageId: string) => void;
    onRetryBatchImage?: (imageId: string) => void;
    onDeleteBatchImage?: (imageId: string) => void;
    onViewBatchImage?: (imageId: string) => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    const images = node.metadata?.images || [];
    const batchCount = images.length;
    const isBatchRoot = batchCount > 1;
    const primaryImageId = node.metadata?.primaryImageId || images[0]?.id;
    const primaryImage = images.find((image) => image.id === primaryImageId);
    useImagePreviewRevision(primaryImage?.storageKey || node.metadata?.storageKey);
    const primaryStorageKey = primaryImage?.storageKey || node.metadata?.storageKey;
    const primaryContent = primaryImage?.content || node.metadata?.content;
    const [primaryUrl, setPrimaryUrl] = useState("");
    const backendConnected = useBackendStore((state) => state.connected);
    const backendToken = useBackendStore((state) => state.token);

    useEffect(() => {
        let cancelled = false;
        if (!primaryContent && !primaryStorageKey) {
            setPrimaryUrl("");
            return;
        }
        void ensureImagePreview(primaryStorageKey);
        resolveImageUrl(primaryStorageKey, primaryContent).then((url) => {
            if (!cancelled) setPrimaryUrl(url);
        });
        return () => {
            cancelled = true;
        };
    }, [backendConnected, backendToken, primaryContent, primaryStorageKey]);
    const primarySource = primaryUrl
        ? pickImageSource({
              previewUrl: previewUrlFor(primaryStorageKey),
              originalUrl: primaryUrl,
              naturalWidth: primaryImage?.naturalWidth || node.metadata?.naturalWidth,
              naturalHeight: primaryImage?.naturalHeight || node.metadata?.naturalHeight,
              renderedWidth: node.width,
              renderedHeight: node.height,
              scale,
          })
        : "";

    return (
        <BatchFrame batchCount={batchCount} batchExpanded={batchExpanded}>
            {node.type === CanvasNodeType.Config && node.metadata?.smart && pluginContext && <div className="absolute bottom-2 left-2 z-30" onDoubleClick={event => event.stopPropagation()}><SmartImageHistoryActions ctx={pluginContext} image={primaryImage} /></div>}
            {batchExpanded
                ? images
                      .filter((image) => image.id !== primaryImageId)
                      .map((image, index) => (
                          <ExpandedImageCard
                              key={image.id}
                              node={node}
                              image={image}
                              index={index}
                              scale={scale}
                              onView={() => onViewBatchImage?.(image.id)}
                              onSetPrimary={() => onSetBatchPrimary?.(image.id)}
                              onDuplicate={() => onDuplicateBatchImage?.(image.id)}
                              onDownload={() => onDownloadBatchImage?.(image.id)}
                              onRetry={() => onRetryBatchImage?.(image.id)}
                              onDelete={() => onDeleteBatchImage?.(image.id)}
                          />
                      ))
                : null}
            <div className="h-full w-full overflow-hidden rounded-[var(--ui-radius-overlay)]" data-canvas-image-id={primaryImage?.id}>
                {primarySource ? (
                    <img
                        src={primarySource}
                        alt={node.title}
                        draggable={false}
                        onDragStart={(event) => event.preventDefault()}
                        className={`pointer-events-none block h-full w-full select-none ${node.metadata?.freeResize ? "object-fill" : "object-contain"}`}
                    />
                ) : (
                    <ImageSlotStatus image={primaryImage} />
                )}
            </div>
            {primaryImage?.status === "error" ? <BatchImageFailureActions placement="left" onRetry={() => onRetryBatchImage?.(primaryImage.id)} onDelete={() => onDeleteBatchImage?.(primaryImage.id)} /> : null}
            {primaryImage?.content ? (
                <div
                    className="pointer-events-none absolute left-2.5 top-2.5 z-30 flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover/node:pointer-events-auto group-hover/node:opacity-100"
                    onDoubleClick={(event) => event.stopPropagation()}
                >
                    <button
                        type="button"
                        className="flex h-8 min-w-0 items-center justify-center gap-1 rounded-lg border px-1.5 text-[10px] font-medium shadow-[0_6px_18px_rgba(15,23,42,.16)] backdrop-blur-md transition hover:scale-[1.02]"
                        style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }}
                        title={t("common.download")}
                        onClick={(event) => (event.stopPropagation(), onDownloadBatchImage?.(primaryImage.id))}
                    >
                        <Download className="size-3 shrink-0" />
                        {node.width >= 200 ? <span className="truncate">{t("common.download")}</span> : null}
                    </button>
                    <button
                        type="button"
                        className="flex h-8 min-w-0 items-center justify-center gap-1 rounded-lg border px-1.5 text-[10px] font-medium shadow-[0_6px_18px_rgba(15,23,42,.16)] backdrop-blur-md transition hover:scale-[1.02]"
                        style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }}
                        title={t("canvas.node.createCopy")}
                        onClick={(event) => (event.stopPropagation(), onDuplicateBatchImage?.(primaryImage.id))}
                    >
                        <Copy className="size-3 shrink-0" />
                        {node.width >= 200 ? <span className="truncate">{t("canvas.node.createCopy")}</span> : null}
                    </button>
                </div>
            ) : null}
            {isBatchRoot ? (
                <button
                    type="button"
                    className={`absolute right-2.5 top-2.5 z-30 flex h-8 items-center justify-center rounded-full border text-xs font-semibold shadow-[0_6px_18px_rgba(28,25,23,.16)] backdrop-blur-md transition hover:scale-[1.02] ${node.width >= 200 ? "gap-1.5 px-3" : "w-8 tabular-nums"}`}
                    style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }}
                    title={batchExpanded ? t("canvas.node.batchExpanded") : t("canvas.node.batchCollapsed")}
                    aria-label={batchExpanded ? t("canvas.node.batchExpanded") : t("canvas.node.batchCollapsed")}
                    onClick={(event) => {
                        event.stopPropagation();
                        onToggleBatch?.();
                    }}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                >
                    {node.width >= 200 ? (
                        <>
                            <span className="leading-none">{t("canvas.controls.images", { count: batchCount })}</span>
                            <ChevronRight className={`size-3.5 opacity-80 transition-transform ${batchExpanded ? "rotate-90" : ""}`} />
                        </>
                    ) : (
                        <span className="leading-none">{batchCount}</span>
                    )}
                </button>
            ) : null}
        </BatchFrame>
    );
}

function ExpandedImageCard({
    node,
    image,
    index,
    scale,
    onView,
    onSetPrimary,
    onDuplicate,
    onDownload,
    onRetry,
    onDelete,
}: {
    node: CanvasNodeData;
    image: CanvasNodeImage;
    index: number;
    scale: number;
    onView: () => void;
    onSetPrimary: () => void;
    onDuplicate: () => void;
    onDownload: () => void;
    onRetry: () => void;
    onDelete: () => void;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    useImagePreviewRevision(image.storageKey);
    const [imageUrl, setImageUrl] = useState("");
    const backendConnected = useBackendStore((state) => state.connected);
    const backendToken = useBackendStore((state) => state.token);
    const count = node.metadata?.images?.length || 0;
    const columns = Math.min(count, 4);
    const rows = Math.ceil(count / columns);
    const rootSlot = (rows - 1) * columns;
    const slot = index >= rootSlot ? index + 1 : index;
    const column = slot % columns;
    const row = Math.floor(slot / columns);
    const x = column * (node.width + 18);
    const y = (row - rows + 1) * (node.height + 18);

    useEffect(() => {
        let cancelled = false;
        if (!image.content) {
            setImageUrl("");
            return;
        }
        void ensureImagePreview(image.storageKey);
        resolveImageUrl(image.storageKey, image.content).then((url) => {
            if (!cancelled) setImageUrl(url);
        });
        return () => {
            cancelled = true;
        };
    }, [backendConnected, backendToken, image.content, image.storageKey]);
    const source = imageUrl
        ? pickImageSource({ previewUrl: previewUrlFor(image.storageKey), originalUrl: imageUrl, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight, renderedWidth: node.width, renderedHeight: node.height, scale })
        : "";

    return (
        <div
            data-canvas-image-id={image.id}
            className={`absolute z-20 overflow-hidden rounded-[var(--ui-radius-overlay)] ${image.content ? "" : "border shadow-[var(--canvas-node-shadow)]"}`}
            style={
                {
                    left: x,
                    top: y,
                    width: node.width,
                    height: node.height,
                    background: "transparent",
                    borderColor: theme.node.stroke,
                    "--batch-from-x": `${-x}px`,
                    "--batch-from-y": `${-y}px`,
                    "--batch-from-rotate": `${4 + index * 2}deg`,
                    animation: `canvas-batch-child-in 320ms ${index * 35}ms cubic-bezier(.2,.85,.18,1) both`,
                } as React.CSSProperties
            }
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onDoubleClick={(event) => {
                if (!image.content || (event.target instanceof Element && event.target.closest("button"))) return;
                event.stopPropagation();
                onView();
            }}
        >
            {source ? <img src={source} alt={node.title} draggable={false} className="pointer-events-none h-full w-full select-none object-contain" /> : <ImageSlotStatus image={image} />}
            {image.content ? (
                <div
                    className="pointer-events-none absolute inset-x-2 top-2 flex items-center gap-1 opacity-0 transition-opacity duration-150 group-hover/node:pointer-events-auto group-hover/node:opacity-100"
                    onDoubleClick={(event) => event.stopPropagation()}
                >
                    <button
                        type="button"
                        className="flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg border px-1.5 text-[10px] font-medium shadow-[0_6px_18px_rgba(15,23,42,.16)] backdrop-blur-md transition hover:scale-[1.02]"
                        style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }}
                        title={t("common.download")}
                        onClick={(event) => (event.stopPropagation(), onDownload())}
                    >
                        <Download className="size-3 shrink-0" />
                        {node.width >= 200 ? <span className="truncate">{t("common.download")}</span> : null}
                    </button>
                    <button
                        type="button"
                        className="flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg border px-1.5 text-[10px] font-medium shadow-[0_6px_18px_rgba(15,23,42,.16)] backdrop-blur-md transition hover:scale-[1.02]"
                        style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }}
                        title={t("canvas.node.createCopy")}
                        onClick={(event) => (event.stopPropagation(), onDuplicate())}
                    >
                        <Copy className="size-3 shrink-0" />
                        {node.width >= 200 ? <span className="truncate">{t("canvas.node.createCopy")}</span> : null}
                    </button>
                    <button
                        type="button"
                        className="flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg border px-1.5 text-[10px] font-medium shadow-[0_6px_18px_rgba(15,23,42,.16)] backdrop-blur-md transition hover:scale-[1.02]"
                        style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.activeText }}
                        title={t("canvas.node.setPrimary")}
                        onClick={(event) => (event.stopPropagation(), onSetPrimary())}
                    >
                        <Star className="size-3 shrink-0" style={{ color: selectionStroke(theme) }} />
                        {node.width >= 200 ? <span className="truncate">{t("canvas.node.setPrimary")}</span> : null}
                    </button>
                </div>
            ) : null}
            {image.status === "error" ? <BatchImageFailureActions placement="right" onRetry={onRetry} onDelete={onDelete} /> : null}
        </div>
    );
}

function BatchImageFailureActions({ placement, onRetry, onDelete }: { placement: "left" | "right"; onRetry: () => void; onDelete: () => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    return (
        <div className={`absolute top-3 z-30 flex items-center gap-1.5 ${placement === "left" ? "left-3" : "right-3"}`}>
            <button
                type="button"
                className="flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium shadow-sm transition hover:scale-[1.02]"
                style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                onClick={(event) => (event.stopPropagation(), onRetry())}
            >
                <RefreshCw className="size-3.5" />
                {t("canvas.node.retry")}
            </button>
            <button
                type="button"
                className="grid size-8 place-items-center rounded-lg border shadow-sm transition hover:scale-[1.02]"
                style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
                onClick={(event) => (event.stopPropagation(), onDelete())}
                aria-label={t("common.delete")}
                title={t("common.delete")}
            >
                <Trash2 className="size-3.5" />
            </button>
        </div>
    );
}

function ImageSlotStatus({ image }: { image?: CanvasNodeImage }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    const failed = image?.status === "error";
    return (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-6 text-center" style={{ background: theme.node.fill, color: failed ? theme.node.text : theme.node.activeStroke }}>
            {failed ? (
                <span className="text-xs leading-5">{image.errorDetails || t("canvas.node.failed")}</span>
            ) : (
                <GenRing theme={theme} size={40} />
            )}
            {!failed ? <span className="text-[10px] tracking-[0.2em]">{t("canvas.node.generating")}</span> : null}
        </div>
    );
}

function ImageInfoBar({ node }: { node: CanvasNodeData }) {
    const width = Math.round(node.metadata?.naturalWidth || node.width);
    const height = Math.round(node.metadata?.naturalHeight || node.height);
    const size = formatBytes(node.metadata?.bytes || 0);
    return (
        <div className="pointer-events-none absolute bottom-3 right-3 z-40 max-w-[calc(100%-24px)]">
            <span className="max-w-full truncate rounded-md bg-black/55 px-2 py-1 text-[11px] font-medium leading-none text-white backdrop-blur-sm">
                {width} x {height}
                {size ? ` · ${size}` : ""}
            </span>
        </div>
    );
}

function BatchFrame({ batchCount, batchExpanded, children }: { batchCount: number; batchExpanded: boolean; children: ReactNode }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const isBatchRoot = batchCount > 1;
    return (
        <div className="group/batch relative h-full w-full overflow-visible">
            {isBatchRoot ? (
                <div className="pointer-events-none absolute inset-0 overflow-visible">
                    {Array.from({ length: Math.min(batchCount - 1, 3) }).map((_, index) => (
                        <div
                            key={index}
                            className="absolute rounded-[inherit] border shadow-[0_10px_24px_rgba(68,64,60,.12)] transition-all duration-300 group-hover/batch:translate-x-1"
                            style={{
                                inset: 0,
                                background: `linear-gradient(135deg, ${theme.node.panel}, ${theme.node.fill})`,
                                borderColor: theme.node.stroke,
                                opacity: batchExpanded ? 0 : 1,
                                transform: `translate(${10 + index * 6}px, ${4 + index * 3}px) rotate(${1.5 + index}deg)`,
                                zIndex: -index - 1,
                            }}
                        />
                    ))}
                </div>
            ) : null}
            {children}
        </div>
    );
}
function ResizeHandle({ corner, onPointerDown }: { corner: ResizeCorner; onPointerDown: (event: React.PointerEvent<HTMLDivElement>, corner: ResizeCorner) => void }) {
    const positionClass = {
        "top-left": "-left-[14px] -top-[14px] cursor-nwse-resize",
        "top-right": "-right-[14px] -top-[14px] cursor-nesw-resize",
        "bottom-left": "-bottom-[14px] -left-[14px] cursor-nesw-resize",
        "bottom-right": "-bottom-[14px] -right-[14px] cursor-nwse-resize",
    }[corner];

    return <div data-resize-handle={corner} className={`absolute z-50 size-7 touch-none ${positionClass}`} onPointerDown={event => onPointerDown(event, corner)} onDoubleClick={event => event.stopPropagation()} />;
}

function ConnectionHandleDot({ side, visible, onMouseDown }: { side: "left" | "right"; visible: boolean; onMouseDown: (event: React.MouseEvent) => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    return (
        <div
            data-connection-handle={side}
            className={`absolute top-1/2 z-30 flex size-12 -translate-y-1/2 cursor-crosshair items-center justify-center transition-opacity duration-150 ${
                side === "left" ? "-left-6" : "-right-6"
            } ${visible ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0"}`}
            onMouseDown={onMouseDown}
        >
            <div className="size-3 rounded-full border-2 transition-all hover:scale-125" style={{ background: theme.node.panel, borderColor: theme.node.muted }} />
        </div>
    );
}

function SharedReferenceSource({ origin, theme, localChanges = false, historical = false }: { origin: { sourceProjectId: string; sourceNodeId: string }; theme: CanvasTheme; localChanges?: boolean; historical?: boolean }) {
    const navigate = useNavigate();
    const { t } = useTranslation();
    return <button type="button" className="absolute left-1 top-1 z-20 px-1 text-[10px]" style={{ color: theme.node.text, background: theme.node.panel, pointerEvents: "auto" }}
        title={t(historical ? "productionCanvas.historicalSharedReference" : "productionCanvas.sharedReference")} onMouseDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); navigate(`/canvas/${encodeURIComponent(origin.sourceProjectId)}?nodeId=${encodeURIComponent(origin.sourceNodeId)}`); }}>
        {t(historical ? "productionCanvas.historicalSharedReference" : localChanges ? "canvas.sharedLibrary.localChanges" : "productionCanvas.sharedReference")} · {t("productionCanvas.source")}
    </button>;
}

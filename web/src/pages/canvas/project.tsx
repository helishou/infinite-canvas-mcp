import "@/components/canvas/canvas-workspace-chrome.css";
import { libraryAssetNode } from "@/lib/canvas/library-asset-node";
import { propNodeAssetImage } from "@/lib/canvas/prop-node-asset";
import type { SharedAssetSource, SharedAssetReference } from "@basketikun/canvas-agent/shared-asset-reference";
import { CanvasBatchRename } from "@/components/canvas/canvas-batch-rename";
import { useCanvasProductionContext } from "@/components/production/canvas-production-workspace";
import { productionObjectForNode, productionObjectPath, productionObjectState, type ProductionObject } from "@/lib/production-object";
import { useProductionFollowStore } from "@/stores/use-production-follow-store";
import { useMediaPreviewStore } from "@/stores/use-media-preview-store";
import { useProductionWorkspaceStore } from "@/stores/use-production-workspace-store";
import { productionSegments } from "@/lib/production-source";
import { viewportForCanvasNodes } from "@/lib/canvas/canvas-navigation";
import { abortCanvasGenerationRequestsByRunningId, finishCanvasGenerationRequest as finishCanvasGenerationRequestInRegistry, startCanvasGenerationRequest as startCanvasGenerationRequestInRegistry, type ActiveCanvasGenerationRequest } from "@/lib/canvas/canvas-generation-lifecycle";
import { CANVAS_CLIPBOARD_FORMAT, findClipboardMediaType, isLegacyCanvasClipboardText, parseCanvasClipboard, serializeCanvasClipboard, type CanvasClipboard } from "@/lib/canvas/canvas-clipboard";
import { createCanvasGraphIndexSelector } from "@/lib/canvas/canvas-graph-index";
import { Suspense, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ChangeEvent as ReactChangeEvent, DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { Navigate, useLocation, useParams } from "react-router-dom";
import { ExternalLink, Group, History, MessageSquare, Pencil, Video } from "lucide-react";
import { isProtectedSceneBoundH3Node } from "@/lib/canvas/scene-node-deletion";
import { productionImageInput } from "@basketikun/canvas-agent/reference-contract";
import copyToClipboard from "copy-to-clipboard";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";

import { defaultConfig, resolveModelChannel, resolveModelWorkflow, selectableModelsByCapability, useConfigStore, useEffectiveConfig, VIDEO_CONCAT_MODEL } from "@/stores/use-config-store";
import { fetchWorkflowDetail, isWorkflowImageField } from "@/services/api/workflows";
import { resolveBackendAgentEndpoint, resolveComfyImageSize, runVideoAudioExtractTask } from "@/services/api/comfyui";
import { uploadImage, resolveImageUrl, isImageFile, isSvgFile, type UploadedImage } from "@/services/image-storage";
import { canvasImageCopyTarget, copyCanvasImageContent } from "@/lib/canvas/canvas-image-copy";
import { getMediaBlob, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { BackendApiError, isBackendAvailabilityError, updateBackendAsset, backendMediaUrl, cancelBackendTask, createBackendGenerationLog, createBackendProject, createBackendTask, detectVideoSceneCuts, editEpisodeProduction, fetchBackendCanvasDrama, fetchBackendTask, fetchEpisodeProduction, fetchProductionCanvasContext, prepareCanvasLoop, request, resolveComfyMediaUrl, retryBackendTask, syncBackendCanvasCharacterAssets, updateBackendGenerationLog, updateBackendTask, type BackendMediaResult } from "@/services/backend-api";
import { bindEntityPictureToNode } from "@/lib/production/subject-picture-binding";
import { runCanvasImageTask } from "@/services/api/canvas-image";
import { runCanvasVideoTask } from "@/services/api/canvas-video";
import { runCanvasAudioTask } from "@/services/api/canvas-audio";
import { runCanvasTextTask } from "@/services/api/canvas-text-task";
import { getCanvasTextSession, replaceCanvasText } from "@/services/api/canvas-text";
import { translateText } from "@/services/api/translation";
import { kickCanvasBrowserTask } from "@/services/api/canvas-browser-task";
import { useBackendStore } from "@/stores/use-backend-store";
import { nanoid } from "nanoid";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { findCharacterVoiceAsset, resolveCharacterVoiceName } from "@/lib/character-voice";
import { canvasThemes } from "@/lib/canvas-theme";
import { useAssetStore, saveLibraryAsset, acceptLibraryAsset, libraryErrorText, type Asset, type AudioAsset } from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { cropDataUrl, splitDataUrl, resizeDataUrl } from "@/lib/canvas/canvas-image-data";
import { canvasNodeImage, canvasNodePrimaryImage, canvasEntityNodeImage } from "@/lib/canvas/canvas-image-renderability";
import { canvasNodeDownloadPlan } from "@/lib/canvas/canvas-media-download";
import { convertImageNodeToProp as convertImageToPropNode } from "@/lib/canvas/prop-node-conversion";
import { arrangeGroupMembers, computeFlowLayout } from "@/lib/canvas/canvas-agent-ops";
import { fitImageNodeSize, fitNodeSize, isAspectLockedImageNode } from "@/lib/canvas/canvas-node-size";
import { retainCharacterPrimaryIndex } from "@/lib/canvas/character-primary";
import { findCanvasCompareReference } from "@/lib/canvas/image-compare-reference";
import { needsViewportCull, normalizeViewportTransform, viewportRenderPadding } from "@/lib/canvas/canvas-viewport";
import { queryCanvasSpatialIndex, type CanvasSpatialBounds } from "@/lib/canvas/canvas-spatial-index";
import { captureVideoFrame, type VideoFramePosition } from "@/lib/canvas/canvas-video-frame";
import { extractShotKeyframes } from "@/lib/canvas/video-shot-keyframes";
import { Alert, App, Button, Modal } from "antd";
import { NODE_DEFAULT_SIZE, getNodeSpec } from "@/constant/canvas";
import { ActiveConnectionPath, clearActiveConnectionPointer, ConnectionBundleOverviewPath, ConnectionOverviewPath, ConnectionPath, writeActiveConnectionPointer } from "@/components/canvas/canvas-connections";
import { CanvasH3RefLinks } from "@/components/canvas/canvas-h3-ref-links";
import { CanvasConfigComposer } from "@/components/canvas/canvas-config-composer";
import { CanvasConfigNodePanel } from "@/components/canvas/canvas-config-node-panel";
import { CanvasNodeContextMenu } from "@/components/canvas/canvas-context-menu";
import type { CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import type { CanvasImageStyleTransferParams } from "@/components/canvas/canvas-node-style-transfer-dialog";
import type { CanvasViggleEditPayload } from "@/components/canvas/canvas-viggle-edit-dialog";
import type { CanvasImageCropRect } from "@/components/canvas/canvas-node-crop-dialog";
import type { CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import type { CanvasImageSplitParams } from "@/components/canvas/canvas-node-split-dialog";
import type { CanvasImageResizeParams } from "@/components/canvas/canvas-node-resize-dialog";
import { buildLoopRunInputPlan, buildLoopSourceInputs, buildNodeGenerationContext, buildNodeGenerationInputs, hydrateNodeGenerationContext, recordLoopGenerationOutput, splitLoopPromptItems, type CanvasLoopRuntimeContext, type NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import { CanvasLoopNode } from "@/components/canvas/canvas-loop-node";
import { loopForGenerationCommand, resolveLoopInputPlan, runLoopGenerationRounds, singleLoopOutputBinding, upstreamLoopForGeneration } from "@/lib/canvas/canvas-loop-execution";
import { CanvasNodeHoverToolbar, CanvasNodeInfoModal } from "@/components/canvas/canvas-node-hover-toolbar";
import type { CanvasVideoComparison, CanvasVideoCompareItem } from "@/components/canvas/canvas-video-compare-modal";
import type { CanvasMediaPreview } from "@/types/canvas-plugin";
import { InfiniteCanvas, type ViewportChangeOptions } from "@/components/canvas/infinite-canvas";
import { Minimap } from "@/components/canvas/canvas-mini-map";
import { CanvasNodeViewportItem } from "@/components/canvas/canvas-node";
import type { CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import { CanvasToolbar } from "@/components/canvas/canvas-toolbar";
import type { InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { CanvasSidePanel } from "@/components/canvas/canvas-side-panel";
import { CanvasZoomControls } from "@/components/canvas/canvas-zoom-controls";
import { useAgentStore } from "@/stores/use-agent-store";
import { smartImagePrimaryPatch } from "@/components/canvas/smart-image-history";
import { applyBackendCanvasEvent, ensureCanvasProjectLoaded, flushCanvasProjectBeforeGeneration, hydrateCanvasProjects, useCanvasStore, type CanvasCollaborator } from "@/stores/canvas/use-canvas-store";
import { getPluginNodeView } from "@/stores/canvas/plugin-node-view";
import { emitCanvasEvent } from "@/lib/canvas/canvas-event-bus";
import { setBackendCanvasPresence } from "@/stores/use-backend-store";
import { useCanvasDocument } from "@/pages/canvas/hooks/use-canvas-document";
import { useCanvasSidePanelStore } from "@/stores/use-canvas-side-panel-store";
import { useAgentBridge } from "@/pages/canvas/hooks/use-agent-bridge";
import { usePluginHost } from "@/pages/canvas/hooks/use-plugin-host";
import { useCanvasMarqueeSelection } from "@/pages/canvas/hooks/use-canvas-marquee-selection";
import { useCanvasDragFrame } from "@/pages/canvas/hooks/use-canvas-drag-frame";
import { createMentionReferenceSelector, getFixedReferenceNodes, getGroupResourceNodes, isCanvasReferenceNode, nodeResourceItems, reorderCanvasReferenceConnections, type CanvasGraphIndex, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { useCopyText } from "@/hooks/use-copy-text";
import { useExportCanvas } from "@/hooks/use-export-canvas";
import { exportCanvasNodes } from "@/lib/canvas/canvas-export";
import { applyNodeConfigPatch, audioMetadata, buildImageGenerationMetadata, createCanvasNode, imageMetadata, referenceUrl, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { findFreeNodePosition, placementObstacles, NODE_PLACEMENT_GAP } from "@/lib/canvas/canvas-node-placement";
import { findGroupDropTarget, getConnectionTargetAnchor, normalizeConnection } from "@/lib/canvas/canvas-node-geometry";
import { arrangeOrderedGroupMembers, inheritOrderedGroupOutputs, orderedGroupColumnCount, orderedGroupDisplaySlots, orderedGroupDraggedCenter, orderedGroupDropTarget, orderedGroupLayout, orderedGroupResizeLayout, orderedGroupSlots, transferOrderedGroupH3References } from "@/lib/canvas/ordered-group";
import { buildOrderedGroupDragCommit } from "@/lib/canvas/canvas-ordered-group-drag";
import { buildCanvasNodeDragCommit } from "@/lib/canvas/canvas-node-drag-commit";
import { buildCanvasNodeDragSelection, buildCanvasReferenceDragPayload, canvasNodeDragOffset, canvasNodeDragPreviewPositions, hasCanvasNodeDragMoved, type AnyReferenceDrag, type CanvasReferenceDrag, type CharacterReferenceDrag } from "@/lib/canvas/canvas-node-drag";
import { canvasSelectionOverlayBounds } from "@/lib/canvas/canvas-selection";
import { clearCanvasDragPreview, clearCanvasResizePreview, writeCanvasDragPreview, writeCanvasResizePreview, type CanvasResizePreviewBounds } from "@/lib/canvas/canvas-drag-preview";
import { isH3NodeType } from "@basketikun/canvas-agent/plugins/minimax-h3/node-factory";
import {
    audioExtension,
    buildAngleLabel,
    buildAnglePrompt,
    buildGenerationConfig,
    findRetrySourceNode,
    getGenerationCount,
    getInputSummary,
    imageExtension,
    isAudioFile,
    isGenerationCanceled,
    nodeCopyableText,
    resolveImageGenerationReferences,
    resolveMetadataReferences,
    sourceNodeReferenceImages,
} from "@/lib/canvas/canvas-generation-helpers";
import { getNodeDefinition, isBuiltinNodeType as isBuiltinType, useNodeRegistryVersion } from "@/lib/canvas/node-registry";
import { registerBuiltinNodes } from "@/components/canvas/nodes/builtin-nodes";
import { CanvasRefreshShell } from "@/components/canvas/canvas-refresh-shell";
import { CanvasTopBar } from "@/components/canvas/canvas-top-bar";
import { useCanvasHost, useCanvasRoute } from "@/lib/canvas/canvas-host";

import { FreeCardWorkflowPanel } from "@/components/canvas/free-card-workflow-panel";
import {
    AssetPickerModal,
    CanvasDialogHost,
    CanvasGenerationLogDialog,
    CanvasNodeAngleDialog,
    CanvasNodeCropDialog,
    CanvasNodeMaskEditDialog,
    CanvasNodePromptPanel,
    CanvasNodeSplitDialog,
    CanvasNodeStyleTransferDialog,
    CanvasViggleEditDialog,
    CanvasNodeResizeDialog,
    CanvasPluginManagerModal,
    CanvasVideoCompareModal,
    CharacterNodeEditModal,
    PropNodeEditModal,
    SceneNodeEditModal,
} from "@/components/canvas/canvas-dialog-host";
import { CanvasRealtimePresenceLayer, useCanvasRealtimePresence, writeCanvasPresenceViewport } from "@/components/canvas/canvas-realtime-presence";
import { ConnectionCreateMenu, NodeCreateMenu, type PendingConnectionCreate } from "@/components/canvas/canvas-create-menus";
import { shouldShowCanvasNodePanel } from "@/components/canvas/canvas-node-panel-frame";
import {
    CanvasNodeType,
    type CanvasAssistantImage,
    type CanvasConnection,
    type CanvasNodeData,
    type CanvasNodeMetadata,
    type CanvasNodeTypeId,
    type ConnectionHandle,
    type ContextMenuState,
    type Position,
    type SelectionBox,
    type ViewportTransform,
} from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio } from "@/types/media";

// Register built-in nodes in the shared registry once when the module loads.
registerBuiltinNodes();

type CanvasClipboardContent = {
    kind: "image" | "video" | "audio" | "text";
    value: string;
};

function composeStitchCanvas(source: ImageBitmap, target: ImageBitmap, direction: "horizontal" | "vertical"): HTMLCanvasElement | null {
    const horizontal = direction === "horizontal";
    // Align the touching edges: horizontal stitching shares vertical edges (height),
    // while vertical stitching shares horizontal edges (width).
    const stitchEdgeSize = horizontal ? Math.max(source.height, target.height) : Math.max(source.width, target.width);
    const sourceScale = stitchEdgeSize / (horizontal ? source.height : source.width);
    const targetScale = stitchEdgeSize / (horizontal ? target.height : target.width);
    const sourceSize = { width: Math.round(source.width * sourceScale), height: Math.round(source.height * sourceScale) };
    const targetSize = { width: Math.round(target.width * targetScale), height: Math.round(target.height * targetScale) };
    const width = horizontal ? sourceSize.width + targetSize.width : Math.max(sourceSize.width, targetSize.width);
    const height = horizontal ? Math.max(sourceSize.height, targetSize.height) : sourceSize.height + targetSize.height;
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    if (horizontal) {
        context.drawImage(source, 0, 0, sourceSize.width, sourceSize.height);
        context.drawImage(target, sourceSize.width, 0, targetSize.width, targetSize.height);
    } else {
        context.drawImage(source, 0, 0, sourceSize.width, sourceSize.height);
        context.drawImage(target, 0, sourceSize.height, targetSize.width, targetSize.height);
    }
    return canvas;
}

const CANVAS_TOOL_PREFERENCE_KEY = "canvas.toolPreference";

function readCanvasToolPreference(): "select" | "pan" {
    try {
        return localStorage.getItem(CANVAS_TOOL_PREFERENCE_KEY) === "pan" ? "pan" : "select";
    } catch {
        return "select";
    }
}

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

async function localCanvasImageUrl(node: CanvasNodeData, image = canvasNodePrimaryImage(node)) {
    if (!image) return null;
    if (!image.storageKey) return { url: image.content, revoke: () => undefined };
    const blob = await getMediaBlob(image.storageKey);
    if (!blob) throw new Error("Image media is unavailable");
    const url = URL.createObjectURL(blob);
    return { url, revoke: () => URL.revokeObjectURL(url) };
}

/** 视频编辑：把视频节点解析成浏览器可解码的 URL，优先使用 Backend 归档媒体。 */
async function localCanvasVideoUrl(node: CanvasNodeData) {
    const latest = node.metadata?.loopOutputHistory?.at(-1);
    const storageKey = node.metadata?.storageKey || latest?.storageKey;
    if (storageKey) {
        const blob = await getMediaBlob(storageKey);
        if (blob) {
            const url = URL.createObjectURL(blob);
            return { url, revoke: () => URL.revokeObjectURL(url) };
        }
    }
    const content = node.metadata?.content || node.metadata?.url || latest?.content || latest?.url || "";
    if (!content) return null;
    return { url: resolveComfyMediaUrl(content), revoke: () => undefined };
}

/** 抽帧结果 Blob → data URL，供蒙版涂抹弹窗的 <img> 直接使用。 */
function videoFrameToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("Failed to read captured video frame"));
        reader.readAsDataURL(blob);
    });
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

type ConnectionDropTarget = {
    nodeId: string | null;
    isNearNode: boolean;
};

const EMPTY_CANVAS_COLLABORATORS: CanvasCollaborator[] = [];
const DENSE_OVERVIEW_MIN_SCALE = 0.4;
const DENSE_OVERVIEW_MIN_VISIBLE_NODES = 180;

function linkLoopAbort(signal: AbortSignal | undefined, controller: AbortController) {
    if (!signal) return () => undefined;
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) controller.abort();
    return () => signal.removeEventListener("abort", abort);
}

function generationModeForLoopTarget(node: CanvasNodeData): CanvasNodeGenerationMode {
    if (node.type === CanvasNodeType.Config && node.metadata?.smart) return node.metadata.generationMode || "image";
    // 循环节点自己就是智能生成节点，生成模式直接读自己的 metadata。
    if (node.type === CanvasNodeType.Loop) return node.metadata?.generationMode || "image";
    if (node.type === CanvasNodeType.Text) return "text";
    if (node.type === CanvasNodeType.Video) return "video";
    if (node.type === CanvasNodeType.Audio) return "audio";
    return getNodeDefinition(node.type)?.useBuiltinPanel?.mode || "image";
}

/** 角色/场景/道具是实体资产节点：生成结果回写自身权威图字段，而不是新建图片节点。 */
function isEntityAssetNode(node: CanvasNodeData | undefined | null): boolean {
    return Boolean(node && (node.type === CanvasNodeType.Character || node.type === CanvasNodeType.Scene || node.type === CanvasNodeType.Prop));
}

function isImageConversionSource(node: CanvasNodeData) {
    return node.type === CanvasNodeType.Image || (node.type === CanvasNodeType.Config && node.metadata?.smart === true && (node.metadata.generationMode || "image") === "image");
}

function convertedAssetNodePosition(source: CanvasNodeData, nodes: CanvasNodeData[], width: number, height: number): Position {
    const gap = 48;
    const y = source.position.y;
    let x = source.position.x + source.width + gap;
    for (let attempt = 0; attempt <= nodes.length; attempt++) {
        const collisions = nodes.filter(node =>
            x < node.position.x + node.width
            && x + width > node.position.x
            && y < node.position.y + node.height
            && y + height > node.position.y,
        );
        if (!collisions.length) return { x, y };
        x = Math.max(...collisions.map(node => node.position.x + node.width)) + gap;
    }
    return { x, y };
}

function convertedAssetNodeMetadata(metadata: CanvasNodeData["metadata"]): CanvasNodeData["metadata"] {
    const converted = { ...(metadata || {}) };
    for (const key of [
        "smart", "generationMode", "runtimeTaskId", "generationTaskId", "runProgress", "errorDetails",
        "canvasReferenceNodeIds", "productionImageInput", "productionEntity", "productionLayoutUnitId",
        "productionSceneId", "productionScriptId", "productionScriptSceneId", "sharedAssetReference",
        "sharedLibraryAssetId", "sharedAssetOrigin", "referenceIds", "images", "primaryImageId",
        "smartImageReferenceSelection", "activeImageHistoryId", "activeImageHistoryExplicit", "generationResultsByMode",
    ] as const) delete converted[key];
    return converted;
}

function loopImageInputCount(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], graph: CanvasGraphIndex) {
    const target = graph.nodeById.get(nodeId);
    const loop = target?.type === CanvasNodeType.Loop ? target : graph.incomingByNodeId.get(nodeId)?.find((source) => source.type === CanvasNodeType.Loop);
    if (!loop) return 0;
    const inputs = buildLoopSourceInputs(loop.id, nodes, connections, graph);
    const countSlots = (type: NodeGenerationInput["type"]) => new Set(inputs.filter((input) => input.type === type).map((input) => input.nodeId)).size;
    const plan = resolveLoopInputPlan(loop.metadata || {}, countSlots("image"), countSlots("video"), countSlots("audio"), countSlots("text"));
    return plan.mediaKind === "image" ? Math.min(plan.batchSize, Math.max(0, plan.sourceCount - plan.start + 1)) : 0;
}

const VIDEO_NODE_MAX_WIDTH = 420;
const VIDEO_NODE_MAX_HEIGHT = 420;
// Stable empty reference array prevents `... || []` from invalidating CanvasNode's React.memo on every render.
const EMPTY_REFERENCES: CanvasResourceReference[] = [];
const EMPTY_DRAG_PREVIEW = new Map<string, Position>();
const EMPTY_RESIZE_PREVIEW = new Map<string, CanvasResizePreviewBounds>();
const canvasSelectionStorageKey = (projectId: string) => `infinite-canvas-selection:${projectId}`;

function readCanvasSelection(projectId: string, nodeIds: ReadonlySet<string>) {
    try {
        const value: unknown = JSON.parse(localStorage.getItem(canvasSelectionStorageKey(projectId)) || "null");
        if (!Array.isArray(value)) return new Set<string>();
        return new Set(value.filter((id): id is string => typeof id === "string" && nodeIds.has(id)));
    } catch {
        return new Set<string>();
    }
}
const CONNECTION_HANDLE_HIT_RADIUS = 40;
const CONNECTION_NODE_HIT_PADDING = 32;

const NODE_STATUS_IDLE = "idle" as const;
const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;
/** 画布 Viggle 视频编辑模型：参考图 = 编辑后的预览帧，视频输入 = 源视频。 */
const VIDEO_EDIT_MODEL = "engine-local::Viggle 视频编辑";
function h3DropTargetAt(clientX: number, clientY: number) {
    const directTarget = document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>("[data-canvas-ref-drop-target]");
    if (directTarget) return directTarget;
    return (
        document
            .elementsFromPoint(clientX, clientY)
            .map((element) => element.closest<HTMLElement>("[data-canvas-ref-drop-target]"))
            .find(Boolean) || null
    );
}

function dispatchCanvasReferenceDrag(
    name: "canvas-reference-drag-start" | "canvas-reference-drag-over" | "canvas-reference-drop" | "canvas-reference-drag-end",
    detail: (CanvasReferenceDrag | CharacterReferenceDrag) & { targetNodeId: string; clientX?: number; clientY?: number },
) {
    window.dispatchEvent(new CustomEvent(name, { detail }));
}

function canvasFocusWidth(rect: Pick<DOMRect, "width" | "left">) {
    const dialog = document.getElementById("canvas-director-dialog");
    if (!dialog || dialog.getAttribute("aria-hidden") !== "false") return rect.width;
    const width = dialog.getBoundingClientRect().left - rect.left - 16;
    // Narrow floating conversations temporarily guard automatic focus instead.
    return width >= 320 ? Math.min(rect.width, width) : rect.width;
}

export default function CanvasPage() {
    const { id } = useParams();
    const location = useLocation();
    const { t } = useTranslation();
    const [retry, setRetry] = useState(0);
    const [entry, setEntry] = useState<{ key: string; destination?: { pathname: string; search: string; hash: string }; error?: string; unreachable?: boolean } | null>(null);

    useEffect(() => {
        if (!id) { setEntry({ key: "" }); return; }
        // 后端未连接时不探测归属、不跳转制作台：原地保留画布页，断联原因由顶部横幅说明；
        // 用 getState 而非订阅，重连后也不自动补跳，用户停留原页面，手动刷新才走正常入口。
        if (!useBackendStore.getState().connected) { setEntry({ key: JSON.stringify([id, location.search, location.hash, retry]) }); return; }
        let active = true;
        const key = JSON.stringify([id, location.search, location.hash, retry]);
        setEntry(null);
        void fetchProductionCanvasContext(id).then(({ context }) => {
            if (!active) return;
            if (!["episode", "shared-assets", "scene"].includes(context.role)) {
                setEntry({ key });
                return;
            }
            if (!context.dramaId) throw new Error(`剧目画布 ${id} 缺少剧目归属信息`);
            if (context.role === "episode" && !context.episodeId) throw new Error(`分集画布 ${id} 缺少分集归属信息`);

            // Direct URLs, task links, and old bookmarks must use the same fixed
            // production canvas host as links opened from the production workbench.
            const query = new URLSearchParams(location.search);
            query.set("dramaId", context.dramaId);
            query.set("openCanvasId", id);
            if (context.episodeId) query.set("episodeId", context.episodeId);
            else query.delete("episodeId");
            if (context.role === "shared-assets") query.set("workspace", "assets");
            if (context.role === "scene") {
                query.set("workspace", "shots");
                if (context.sceneId) query.set("sceneId", context.sceneId);
            }
            setEntry({ key, destination: { pathname: "/drama-studio", search: `?${query.toString()}`, hash: location.hash } });
        }).catch(error => {
            // status 0 是「后端不可达」（网络/跨域失败），与 404/401 这类确定性错误分开记录。
            if (active) setEntry({ key, error: error instanceof Error ? error.message : String(error), unreachable: isBackendAvailabilityError(error) });
        });
        return () => { active = false; };
    }, [id, location.hash, location.search, retry]);

    useEffect(() => {
        const retryEntry = () => setRetry(value => value + 1);
        window.addEventListener("backend-retry", retryEntry);
        window.addEventListener("backend-connected", retryEntry);
        return () => {
            window.removeEventListener("backend-retry", retryEntry);
            window.removeEventListener("backend-connected", retryEntry);
        };
    }, []);

    const entryKey = JSON.stringify([id, location.search, location.hash, retry]);
    if (!entry || entry.key !== entryKey) return <CanvasRefreshShell />;
    // 后端不可达时不跳转、也不把画布换成错误页：原地保留画布页（读不到就由 CanvasSurface 自己的失败态兜底），
    // 断联原因由顶部横幅说明。只有确定性错误（404/401、缺少剧目归属等）才提示读取失败。
    if (entry.error && !entry.unreachable) return <main className="mx-auto max-w-[720px] space-y-4 p-6"><Alert type="error" showIcon message={t("director.loadFailed")} description={entry.error} /><Button onClick={() => setRetry(value => value + 1)}>{t("director.refresh")}</Button></main>;
    if (entry.destination) return <Navigate to={entry.destination} replace />;

    return <CanvasSurface key={id} projectId={id || ""} />;
}

type OrderedGroupDropPreview = { groupId: string; draggedId: string; drop: NonNullable<ReturnType<typeof orderedGroupDropTarget>> };

function findOrderedGroupDrop(nodes: CanvasNodeData[], point: Position) {
    const group = [...nodes].reverse().find((item) => item.type === CanvasNodeType.Group && item.metadata?.orderedGroup && point.x >= item.position.x && point.x <= item.position.x + item.width && point.y >= item.position.y && point.y <= item.position.y + item.height);
    if (!group) return null;
    const displaySlots = orderedGroupDisplaySlots(orderedGroupSlots(group, nodes), orderedGroupColumnCount(group));
    const slotAreas = orderedGroupLayout(group, displaySlots.length).flatMap((cell, index) => {
        const memberId = displaySlots[index];
        if (!memberId) return [{ ...cell, x: group.position.x + cell.x, y: group.position.y + cell.y }];
        const member = nodes.find((item) => item.id === memberId);
        return member ? [{ index, x: member.position.x, y: member.position.y, width: member.width, height: member.height }] : [];
    });
    const drop = orderedGroupDropTarget(group, displaySlots.length, point, slotAreas);
    return drop ? { group, drop } : null;
}

export function CanvasSurface({ projectId }: { projectId: string }) {
    const { message, modal } = App.useApp();
    const { t } = useTranslation();
    const copyText = useCopyText();
    const { exportCanvasProjects: runCanvasExport, exporting, busy: canvasTransferBusy } = useExportCanvas();
    // Subscribe to the registry version so plugin registration changes rerender the canvas.
    const nodeRegistryVersion = useNodeRegistryVersion((state) => state.version);
    const canvasHost = useCanvasHost();
    const { navigate, search: searchParams, navigationKey, active } = useCanvasRoute();
    const activeRef = useRef(active); activeRef.current = active;
    useEffect(() => {
        if (active) return;
        containerRef.current?.querySelectorAll<HTMLMediaElement>("video, audio").forEach(media => media.pause());
        if (focusAnimRef.current) { cancelAnimationFrame(focusAnimRef.current); focusAnimRef.current = null; }
    }, [active]);
    useCanvasProductionContext(projectId);
    const productionContext = useProductionWorkspaceStore(state => state.context);
    const productionRecord = useProductionWorkspaceStore(state => state.production);
    const productionCommandBusy = useProductionWorkspaceStore(state => state.commandBusy);
    const containerRef = useRef<HTMLDivElement>(null);
    const canvasRectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const uploadTargetRef = useRef<{ nodeId?: string; position?: Position } | null>(null);
    const clipboardRef = useRef<CanvasClipboard | null>(null);
    const localMultiClipboardFallbackRef = useRef(false);
    const suppressNextViewportPersistRef = useRef(false);
    const restoreGenerationRef = useRef(0);
    const viewportSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const didInitialCenterRef = useRef(false);
    // 视口只有在项目加载并恢复完成后才允许写回；崩溃/热更新造成的早卸载不能把初始 (0,0,1) 落库。
    const viewportRestoredRef = useRef(false);
    const nodeDraggingRef = useRef(false);
    const pendingNodeClickRef = useRef<{ nodeId: string; clientX: number; clientY: number } | null>(null);
    const dragRef = useRef<{
        isDraggingNode: boolean;
        hasMoved: boolean;
        startX: number;
        startY: number;
        initialSelectedNodes: Map<string, Position>;
        movedIds: Set<string>;
        hasMovedGroup: boolean;
        movingNodes: CanvasNodeData[];
        groupDropCandidates: CanvasNodeData[];
        referenceDrag?: AnyReferenceDrag;
        referenceTargetNodeId?: string;
    }>({
        isDraggingNode: false,
        hasMoved: false,
        startX: 0,
        startY: 0,
        initialSelectedNodes: new Map(),
        movedIds: new Set(),
        hasMovedGroup: false,
        movingNodes: [],
        groupDropCandidates: [],
    });

    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const addAsset = useAssetStore((state) => state.addAsset);
    const cleanupAssetImages = useAssetStore((state) => state.cleanupImages);
    const hydrated = useCanvasStore((state) => state.hydrated);
    const createProject = useCanvasStore((state) => state.createProject);
    const openProject = useCanvasStore((state) => state.openProject);
    const updateProject = useCanvasStore((state) => state.updateProject);
    const renameProject = useCanvasStore((state) => state.renameProject);
    const deleteProjects = useCanvasStore((state) => state.deleteProjects);
    const getCurrentCanvasDramaId = useCallback(async () => {
        const context = useProductionWorkspaceStore.getState().context;
        if (context?.canvasId === projectId && context.dramaId) return context.dramaId;
        const result = await fetchBackendCanvasDrama(projectId);
        return result.episode?.dramaId || result.drama?.id || null;
    }, [projectId]);
    const collaborators = useCanvasStore((state) => state.collaborators[projectId] || EMPTY_CANVAS_COLLABORATORS);
    const canvasConflict = useCanvasStore((state) => state.canvasConflicts[projectId]);
    const clearCanvasConflict = useCanvasStore((state) => state.clearCanvasConflict);
    const keepPendingOpsOnCanvasConflict = useCanvasStore((state) => state.keepPendingOpsOnCanvasConflict);
    const adoptRemoteOnCanvasConflict = useCanvasStore((state) => state.adoptRemoteOnCanvasConflict);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const {
        nodes,
        setNodes,
        connections,
        setConnections,
        chatSessions,
        setChatSessions,
        activeChatId,
        setActiveChatId,
        backgroundMode,
        setBackgroundMode,
        showImageInfo,
        setShowImageInfo,
        project: currentProject,
        historyState,
        history: historyRef,
        undo: undoDocument,
        redo: redoDocument,
    } = useCanvasDocument(projectId);
    const [renameTargetIds, setRenameTargetIds] = useState<string[] | null>(null);
    useEffect(() => { setRenameTargetIds(null); }, [projectId]);
    const browserTaskIds = useMemo(() => Array.from(new Set(nodes.map((node) => String(node.metadata?.runtimeTaskId || "")).filter(Boolean))), [nodes]);
    useEffect(() => {
        browserTaskIds.forEach(kickCanvasBrowserTask);
    }, [browserTaskIds]);
    const [viewport, setViewport] = useState<ViewportTransform>({ x: 0, y: 0, k: 1 });
    const [canvasTool, setCanvasTool] = useState<"select" | "pan">(readCanvasToolPreference);
    const changeCanvasTool = useCallback((tool: "select" | "pan") => {
        setCanvasTool(tool);
        try {
            localStorage.setItem(CANVAS_TOOL_PREFERENCE_KEY, tool);
        } catch {
            // Tool preference remains usable for this page even when storage is unavailable.
        }
    }, []);
    const [size, setSize] = useState({ width: 1200, height: 720 });
    const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(new Set());
    const [batchDownloading, setBatchDownloading] = useState(false);
    const { publishCursor: publishRealtimeCursor, publishDrag: publishRealtimeDrag } = useCanvasRealtimePresence(projectId, selectedNodeIds);
    const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
    const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
    const [connectingParams, setConnectingParams] = useState<ConnectionHandle | null>(null);
    const [connectionTargetNodeId, setConnectionTargetNodeId] = useState<string | null>(null);
    const [pendingConnectionCreate, setPendingConnectionCreate] = useState<PendingConnectionCreate | null>(null);
    const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
    // 视频批量抽首帧：同一时间只允许一个节点在跑，避免并发解码把浏览器卡死。
    const [extractingKeyframeNodeId, setExtractingKeyframeNodeId] = useState<string | null>(null);
    const [keyframeProgress, setKeyframeProgress] = useState(0);
    const [nodeCreatePosition, setNodeCreatePosition] = useState<Position | null>(null);
    const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
    const [runningLoopId, setRunningLoopId] = useState<string | null>(null);
    const [loopProgress, setLoopProgress] = useState<{ current: number; total: number } | undefined>();
    const [isMiniMapOpen, setIsMiniMapOpen] = useState(false);
    const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [assetPickerAllowedKinds, setAssetPickerAllowedKinds] = useState<string[] | undefined>();
    const assetPickerResolverRef = useRef<((image: { kind: "image"; dataUrl: string; title: string; storageKey?: string } | null) => void) | null>(null);
    const [projectLoaded, setProjectLoaded] = useState(false);
    const loadedProjectIdRef = useRef<string | null>(null);
    const [projectLoadError, setProjectLoadError] = useState("");
    const [projectLoadAttempt, setProjectLoadAttempt] = useState(0);
    const [toolbarNodeId, setToolbarNodeId] = useState<string | null>(null);
    const [extractingAudioNodeIds, setExtractingAudioNodeIds] = useState<Set<string>>(() => new Set());
    const extractingAudioNodeIdsRef = useRef(new Set<string>());
    const [nodeImageSettingsOpen, setNodeImageSettingsOpen] = useState(false);
    const [dialogNodeId, setDialogNodeId] = useState<string | null>(null);
    const [objectHistory, setObjectHistory] = useState<ProductionObject | null>(null);
    useEffect(() => {
        const selected = (event: Event) => { if ((event as CustomEvent<{ canvasId: string }>).detail?.canvasId === projectId) setObjectHistory(null); };
        window.addEventListener("production-history-selected", selected);
        return () => window.removeEventListener("production-history-selected", selected);
    }, [projectId]);
    const [infoNodeId, setInfoNodeId] = useState<string | null>(null);
    const [pluginManagerOpen, setPluginManagerOpen] = useState(false);
    const [cropNodeId, setCropNodeId] = useState<string | null>(null);
    const [maskEditNodeId, setMaskEditNodeId] = useState<string | null>(null);
    // 视频编辑两阶段：先抽帧 + 蒙版涂抹生成预览图，确认后用预览帧 + 源视频重生成整条视频。
    const [videoEditNodeId, setVideoEditNodeId] = useState<string | null>(null);
    const [videoEditFrameUrl, setVideoEditFrameUrl] = useState<string | null>(null);
    const [videoEditMaskOpen, setVideoEditMaskOpen] = useState(false);
    const [videoEditPrompt, setVideoEditPrompt] = useState("");
    const [videoEditPreviewNodeId, setVideoEditPreviewNodeId] = useState<string | null>(null);
    const [videoEditCapturing, setVideoEditCapturing] = useState(false);
    const videoEditRevokeRef = useRef<(() => void) | null>(null);
    // 视频编辑（Viggle Remake）：源视频 + 1–4 张参考图 + 提示词，保留动作/镜头/音轨。
    const [viggleEditNodeId, setViggleEditNodeId] = useState<string | null>(null);
    // 自由卡片：智能生成节点的工作流参数面板（工具栏入口）。
    const [workflowParamsNodeId, setWorkflowParamsNodeId] = useState<string | null>(null);
    const [splitNodeId, setSplitNodeId] = useState<string | null>(null);
    const [stitchSourceNodeId, setStitchSourceNodeId] = useState<string | null>(null);
    const [styleTransferSourceNodeId, setStyleTransferSourceNodeId] = useState<string | null>(null);
    const [styleTransferPair, setStyleTransferPair] = useState<{ target: CanvasNodeData; style: CanvasNodeData; targetUrl: string; styleUrl: string } | null>(null);
    const [stitchPreview, setStitchPreview] = useState<{ source: CanvasNodeData; target: CanvasNodeData; sourceUrl: string; targetUrl: string; direction: "horizontal" | "vertical"; reversed: boolean } | null>(null);
    const [stitchPreviewDataUrl, setStitchPreviewDataUrl] = useState("");
    const [stitchingImages, setStitchingImages] = useState(false);
    const [resizeNodeId, setResizeNodeId] = useState<string | null>(null);
    const [superResolveNodeId, setSuperResolveNodeId] = useState<string | null>(null);
    const [angleNodeId, setAngleNodeId] = useState<string | null>(null);
    const [previewNodeId, setPreviewNodeId] = useState<string | null>(null);
    const [videoComparison, setVideoComparison] = useState<CanvasVideoComparison | null>(null);
    const [pendingVideoComparison, setPendingVideoComparison] = useState<CanvasVideoComparison | null>(null);
    const [previewImageId, setPreviewImageId] = useState<string | null>(null);
    const [titleEditing, setTitleEditing] = useState(false);
    const [titleDraft, setTitleDraft] = useState("");
    const [expandedBatchNodeIds, setExpandedBatchNodeIds] = useState<Set<string>>(new Set());
    const [characterEditNodeId, setCharacterEditNodeId] = useState<string | null>(null);
    const [sceneEditNodeId, setSceneEditNodeId] = useState<string | null>(null);
    const [propEditNodeId, setPropEditNodeId] = useState<string | null>(null);
    const [isNodeDragging, setIsNodeDragging] = useState(false);
    const [isNodeResizing, setIsNodeResizing] = useState(false);
    const [dropTargetGroupId, setDropTargetGroupId] = useState<string | null>(null);
    const [orderedGroupDropPreview, setOrderedGroupDropPreview] = useState<OrderedGroupDropPreview | null>(null);
    const [referencePickerNodeId, setReferencePickerNodeId] = useState<string | null>(null);
    // 插件节点（如 H3 导演台）点击空 ref 槽时复用同一套「从画布选节点」交互：
    // 插件发出 canvas-reference-pick-request，画布进入选择态，选中节点通过 canvas-reference-pick 回抛给插件自己写进槽位。
    const [pluginReferencePickNodeId, setPluginReferencePickNodeId] = useState<string | null>(null);
    const [characterImagePickerActive, setCharacterImagePickerActive] = useState(false);
    const [characterCanvasImagePick, setCharacterCanvasImagePick] = useState<{ id: string; image: NonNullable<CanvasNodeMetadata["characterImages"]>[number] } | null>(null);
    const [sceneImagePickerActive, setSceneImagePickerActive] = useState<"image" | "colorCard" | null>(null);
    const [sceneCanvasImagePick, setSceneCanvasImagePick] = useState<{ id: string; slot: "image" | "colorCard"; image: NonNullable<CanvasNodeMetadata["sceneImage"]> } | null>(null);
    const [propImagePickerActive, setPropImagePickerActive] = useState(false);
    const [propCanvasImagePick, setPropCanvasImagePick] = useState<{ id: string; image: NonNullable<CanvasNodeMetadata["propImage"]> } | null>(null);

    const beginImageStitch = useCallback((node: CanvasNodeData) => {
        if (!canvasNodeImage(node)) return;
        setStitchPreview(null);
        setStitchSourceNodeId(node.id);
        setDialogNodeId(null);
        setSelectedNodeIds(new Set([node.id]));
    }, [setSelectedNodeIds]);

    const exitImageStitchSelection = useCallback(() => {
        const sourceId = stitchSourceNodeId;
        setStitchSourceNodeId(null);
        if (sourceId) setSelectedNodeIds(new Set([sourceId]));
    }, [setSelectedNodeIds, stitchSourceNodeId]);

    const beginStyleTransfer = useCallback((node: CanvasNodeData) => {
        if (!canvasNodeImage(node)) return;
        setStyleTransferPair(null);
        setStyleTransferSourceNodeId(node.id);
        setDialogNodeId(null);
        setSelectedNodeIds(new Set([node.id]));
    }, [setSelectedNodeIds]);

    const exitStyleTransferSelection = useCallback(() => {
        const sourceId = styleTransferSourceNodeId;
        setStyleTransferSourceNodeId(null);
        if (sourceId) setSelectedNodeIds(new Set([sourceId]));
    }, [setSelectedNodeIds, styleTransferSourceNodeId]);

    const nodesRef = useRef(nodes);
    const orderedGroupCollageBusyRef = useRef(new Set<string>());
    const previousNodeMetadataRef = useRef(new Map(nodes.map((node) => [node.id, node.metadata])));
    const connectionsRef = useRef(connections);
    const selectedNodeIdsRef = useRef(selectedNodeIds);
    const viewportRef = useRef(viewport);
    // 「选节点作参考」模式的两个来源：画布内置「+」按钮（连线语义）与插件节点请求（回抛语义）。
    // 两者共用同一套节点高亮 / 提示条 / Esc 退出体验，只有选中后的落点不同。
    const refPickTargetNodeId = pluginReferencePickNodeId || referencePickerNodeId || pendingVideoComparison?.source.id;
    const refPickActive = Boolean(pluginReferencePickNodeId || referencePickerNodeId || pendingVideoComparison);
    const compareCandidateIds = useMemo(() => new Set(pendingVideoComparison?.candidates.map((item) => item.id) || []), [pendingVideoComparison]);
    // 拖动/滚轮时视口每帧都在变。走 setState 会让整棵画布树重渲染（几百个节点时直接掉到 30fps），
    // 所以高频阶段只把变换命令式写进 DOM，React state 只在拖动结束时同步一次。
    const liveViewportRef = useRef<ViewportTransform>(viewport);
    /** 已实际挂载节点的视口。请求中的裁剪不能提前写入这里，否则会把空白误判为已覆盖。 */
    const renderedViewportRef = useRef<ViewportTransform>(viewport);
    const requestedViewportRef = useRef<ViewportTransform | null>(null);
    const viewportWriterRef = useRef<((next: ViewportTransform) => void) | null>(null);
    const registerViewportWriter = useCallback((writer: ((next: ViewportTransform) => void) | null) => {
        viewportWriterRef.current = writer;
    }, []);
    /**
     * 高频视口变更：写 DOM + 更新实时 ref，不触发 React 渲染。
     * 但拖动一旦移出当前已渲染范围就会露出空白，所以按「距上次重算点的屏幕位移」补一次 state——
     * 阈值与裁剪 padding 都按屏幕像素定义（见 canvas-viewport.ts），保证补渲染总发生在空白露出来之前。
     */
    const applyViewportLive = useCallback(
        (next: ViewportTransform) => {
            next = normalizeViewportTransform(next);
            liveViewportRef.current = next;
            viewportRef.current = next;
            viewportWriterRef.current?.(next);
            writeCanvasPresenceViewport(projectId, next);
            if (!needsViewportCull(renderedViewportRef.current, next, size)) return;
            requestedViewportRef.current = next;
            // 低优先级：这次重渲染（几百个节点的裁剪重算）可以被打断，不会卡住拖动/缩放的那一帧。
            startTransition(() => setViewport(next));
        },
        [projectId, size],
    );
    /** 显式视口变更（聚焦、缩放按钮、小地图、初始化）：同步 state 并重算裁剪。 */
    const commitViewport = useCallback(
        (next: ViewportTransform) => {
            next = normalizeViewportTransform(next);
            liveViewportRef.current = next;
            viewportRef.current = next;
            requestedViewportRef.current = next;
            viewportWriterRef.current?.(next);
            writeCanvasPresenceViewport(projectId, next);
            setViewport(next);
        },
        [projectId],
    );
    // 热更时也主动修复已在内存中的旧 zoom / NaN 视口，用户无需手动清缓存。
    useEffect(() => {
        const current = liveViewportRef.current;
        const normalized = normalizeViewportTransform(current);
        if (current.x !== normalized.x || current.y !== normalized.y || current.k !== normalized.k) commitViewport(normalized);
    }, [commitViewport]);
    /** 画布容器回传的视口变更：拖动/滚轮走 live（零 React 渲染），其余走 commit。 */
    const handleViewportChange = useCallback(
        (next: ViewportTransform, options?: ViewportChangeOptions) => {
            setContextMenu(null);
            const current = liveViewportRef.current;
            if (next.x !== current.x || next.y !== current.y || next.k !== current.k) {
                focusEpochRef.current++;
                useProductionFollowStore.getState().pause(t("productionCanvas.manualPause"));
                if (focusAnimRef.current) { cancelAnimationFrame(focusAnimRef.current); focusAnimRef.current = null; }
            }
            if (options?.live) applyViewportLive(next);
            else commitViewport(next);
        },
        [applyViewportLive, commitViewport, t],
    );
    const focusAnimRef = useRef<number | null>(null);
    const focusEpochRef = useRef(0);
    const h3FocusTicketRef = useRef<{ nodeId: string; requestId: number; epoch: number } | null>(null);
    const generateNodeRef = useRef<((nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, loopContext?: CanvasLoopRuntimeContext) => Promise<void>) | null>(null);
    const connectingParamsRef = useRef(connectingParams);
    const connectionTargetNodeIdRef = useRef(connectionTargetNodeId);
    const dropTargetGroupIdRef = useRef(dropTargetGroupId);
    const selectionBoxRef = useRef(selectionBox);
    const ctrlGroupMarqueeRef = useRef<{
        nodeId: string;
        groupId: string;
        clientX: number;
        clientY: number;
        ctrlKey: boolean;
        metaKey: boolean;
        shiftKey: boolean;
        started: boolean;
    } | null>(null);
    const connectionPreviewRafRef = useRef<number | null>(null);
    const connectionPreviewPointerRef = useRef<{ clientX: number; clientY: number } | null>(null);
    const pendingConnectionCreateRef = useRef(pendingConnectionCreate);
    const generationRequestsRef = useRef(new Map<string, ActiveCanvasGenerationRequest>());
    const loopAbortRef = useRef<AbortController | null>(null);
    const loopPreparingRef = useRef(false);
    const dragPreviewPositionsRef = useRef<Map<string, Position>>(EMPTY_DRAG_PREVIEW);
    const orderedGroupDropPreviewRef = useRef<OrderedGroupDropPreview | null>(null);
    const resizePreviewBoundsRef = useRef<Map<string, CanvasResizePreviewBounds>>(EMPTY_RESIZE_PREVIEW);
    const updateDropTargetGroupId = useCallback((next: string | null) => {
        if (dropTargetGroupIdRef.current === next) return;
        dropTargetGroupIdRef.current = next;
        setDropTargetGroupId(next);
    }, []);
    const updateOrderedGroupDropPreview = useCallback((next: OrderedGroupDropPreview | null) => {
        const previous = orderedGroupDropPreviewRef.current;
        if (previous?.groupId === next?.groupId && previous?.draggedId === next?.draggedId && previous?.drop.kind === next?.drop.kind && previous?.drop.index === next?.drop.index) return;
        orderedGroupDropPreviewRef.current = next;
        setOrderedGroupDropPreview(next);
    }, []);
    useEffect(
        () => () => {
            clearCanvasDragPreview(projectId);
            clearCanvasResizePreview(projectId);
        },
        [projectId],
    );

    const cleanupCanvasFiles = useCallback(
        (extra?: unknown) => {
            cleanupAssetImages({ extra, history: historyRef.current });
        },
        [cleanupAssetImages],
    );

    const startGenerationRequest = useCallback((targetNodeId: string, originNodeId: string, runningId = originNodeId, controller = new AbortController()) => {
        return startCanvasGenerationRequestInRegistry(generationRequestsRef.current, targetNodeId, originNodeId, runningId, controller);
    }, []);

    const finishGenerationRequest = useCallback((targetNodeId: string, controller: AbortController) => {
        finishCanvasGenerationRequestInRegistry(generationRequestsRef.current, targetNodeId, controller);
    }, []);

    const stopGenerationByRunningId = useCallback(
        async (runningId: string) => {
            const affectedNodeIds = abortCanvasGenerationRequestsByRunningId(generationRequestsRef.current, runningId);
            if (!affectedNodeIds.size) {
                setRunningNodeId((current) => (current === runningId ? null : current));
                const node = nodesRef.current.find((item) => item.id === runningId);
                const taskId = String(node?.metadata?.runtimeTaskId || "");
                if (taskId && (node?.metadata?.status === NODE_STATUS_LOADING || node?.metadata?.status === "queued")) {
                    try {
                        await cancelBackendTask(taskId);
                    } catch (error) {
                        // 终态任务不可取消（409 TASK_TERMINAL）：重新拉取画布对账并查询任务终态，
                        // succeeded 时结果由后端 ops 落图并退出生成中；不得只弹 toast 后原地卡住。
                        if (error instanceof BackendApiError && error.details.code === "TASK_TERMINAL") {
                            try { await hydrateCanvasProjects(); } catch { /* 对账失败不掩盖终态提示 */ }
                            try {
                                const { task } = await fetchBackendTask(taskId);
                                const terminalStatus = String(task?.status || "");
                                // 存量形态目标节点可能已不在画布，后端不会再发收敛 ops；
                                // 此处按终态本地收敛：清 runtimeTaskId 并退出 loading，
                                // succeeded 时把 task.result 首图补进该节点图片槽，避免永久生成中。
                                if (["succeeded", "failed", "cancelled"].includes(terminalStatus)) {
                                    const resultMedia = (task?.result as { media?: Array<{ url?: string; storageKey?: string; mimeType?: string; bytes?: number; width?: number; height?: number }> } | null | undefined)?.media?.[0];
                                    setNodes((prev) => {
                                        const next = prev.map((item) => {
                                            if (item.id !== runningId || String(item.metadata?.runtimeTaskId || "") !== taskId) return item;
                                            const status = terminalStatus === "succeeded" ? "success" : terminalStatus === "cancelled" ? NODE_STATUS_IDLE : NODE_STATUS_ERROR;
                                            const metadata: typeof item.metadata = {
                                                ...item.metadata,
                                                status: status as never,
                                                runProgress: terminalStatus === "succeeded" ? 1 : item.metadata?.runProgress,
                                                errorDetails: terminalStatus === "failed" ? (task?.error || t("canvas.projectPage.generationFailed")) : undefined,
                                                images: (terminalStatus === "succeeded" && resultMedia?.url
                                                    ? (item.metadata?.images?.length
                                                        ? item.metadata.images.map((image) => image.status === NODE_STATUS_LOADING || image.status === "queued"
                                                            ? { ...image, status: "success" as never, content: resultMedia.url, storageKey: resultMedia.storageKey || image.storageKey, mimeType: resultMedia.mimeType || image.mimeType, bytes: resultMedia.bytes ?? image.bytes, naturalWidth: resultMedia.width ?? image.naturalWidth, naturalHeight: resultMedia.height ?? image.naturalHeight, errorDetails: undefined }
                                                            : image)
                                                        : [{ id: `${runningId}-result`, status: "success" as never, content: resultMedia.url, storageKey: resultMedia.storageKey || "", mimeType: resultMedia.mimeType || "image/png", bytes: resultMedia.bytes || 0, naturalWidth: resultMedia.width || 0, naturalHeight: resultMedia.height || 0 }])
                                                    : item.metadata?.images) as never,
                                            };
                                            delete (metadata as Record<string, unknown>).runtimeTaskId;
                                            if (terminalStatus !== "failed") delete (metadata as Record<string, unknown>).errorDetails;
                                            return { ...item, metadata };
                                        });
                                        nodesRef.current = next;
                                        return next;
                                    });
                                }
                                if (task?.status === "failed") message.error(task.error || t("canvas.projectPage.generationFailed"));
                                else if (task?.status === "cancelled") message.warning(t("common.requestCanceled"));
                            } catch { /* 任务查询失败不重复弹错 */ }
                        } else {
                            message.error(error instanceof Error ? error.message : String(error));
                        }
                    }
                }
                return;
            }
            setNodes((prev) =>
                prev.map((node) =>
                    affectedNodeIds.has(node.id) &&
                    node.metadata?.status === NODE_STATUS_LOADING &&
                    // Backend 绑定的任意任务都等待权威取消 delta；只清理没有任务身份的旧本地状态。
                    !node.metadata.runtimeTaskId
                        ? {
                              ...node,
                              metadata: {
                                  ...node.metadata,
                                  status: NODE_STATUS_IDLE,
                                  errorDetails: undefined,
                                  images: node.metadata.images?.map((image) => (image.status === NODE_STATUS_LOADING ? { ...image, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } : image)),
                                  texts: node.metadata.texts?.map((text) => (text.status === NODE_STATUS_LOADING ? { ...text, status: NODE_STATUS_ERROR, errorDetails: t("common.requestCanceled") } : text)),
                              },
                          }
                        : node,
                ),
            );
        },
        [message, t],
    );

    const confirmStopGeneration = useCallback(
        (nodeId: string) => {
            modal.confirm({
                title: t("canvas.projectPage.stopTitle"),
                content: t("canvas.projectPage.stopDescription"),
                okText: t("canvas.projectPage.stop"),
                cancelText: t("canvas.projectPage.continue"),
                okButtonProps: { danger: true },
                onOk: () => stopGenerationByRunningId(nodeId),
            });
        },
        [modal, stopGenerationByRunningId, t],
    );

    useEffect(() => {
        if (!projectId) return;
        setBackendCanvasPresence(projectId);
        return () => setBackendCanvasPresence("");
    }, [projectId]);

    useEffect(() => {
        if (!hydrated) return;
        viewportRestoredRef.current = false;
        loadedProjectIdRef.current = null;
        setProjectLoaded(false);
        setProjectLoadError("");
        const generation = ++restoreGenerationRef.current;
        const loaded = openProject(projectId);
        const ready = loaded && !loaded.summary ? Promise.resolve(loaded) : ensureCanvasProjectLoaded(projectId);
        void ready
            .then(async (project) => {
                if (generation !== restoreGenerationRef.current) return;
                try {
                    const synced = await syncBackendCanvasCharacterAssets(projectId);
                    if (generation !== restoreGenerationRef.current) return;
                    if (synced.operations.length) applyBackendCanvasEvent({ type: "canvas.updated", entityId: projectId, revision: synced.revision, payload: { operations: synced.operations, updatedAt: synced.updatedAt } });
                } catch (error) {
                    if (generation !== restoreGenerationRef.current) return;
                    void message.warning(`角色资产同步失败：${error instanceof Error ? error.message : String(error)}`);
                }
                suppressNextViewportPersistRef.current = true;
                commitViewport(project.viewport);
                viewportRestoredRef.current = true;
                didInitialCenterRef.current = true;
                setSelectedNodeIds(readCanvasSelection(projectId, new Set(project.nodes.map((node) => node.id))));
                setSelectedConnectionId(null);
                loadedProjectIdRef.current = projectId;
                setProjectLoaded(true);
            })
            .catch((error) => {
                if (generation !== restoreGenerationRef.current) return;
                const detail = error instanceof Error ? error.message : "画布加载失败";
                setProjectLoadError(detail);
                void message.error(detail);
            });
        return () => {
            restoreGenerationRef.current += 1;
        };
    }, [hydrated, message, openProject, projectId, projectLoadAttempt, commitViewport]);

    useEffect(() => {
        if (!dialogNodeId) setNodeImageSettingsOpen(false);
    }, [dialogNodeId]);

    useEffect(() => {
        if (!projectLoaded || loadedProjectIdRef.current !== projectId || !viewportRestoredRef.current) return;
        if (suppressNextViewportPersistRef.current) {
            suppressNextViewportPersistRef.current = false;
            return;
        }
        if (viewportSaveTimerRef.current) clearTimeout(viewportSaveTimerRef.current);
        viewportSaveTimerRef.current = setTimeout(() => {
            updateProject(projectId, { viewport: viewportRef.current });
            viewportSaveTimerRef.current = null;
        }, 500);
        return () => {
            if (viewportSaveTimerRef.current) clearTimeout(viewportSaveTimerRef.current);
        };
    }, [projectId, projectLoaded, updateProject, viewport]);

    // The debounced viewport writer is canceled when this surface unmounts. Flush its latest
    // value on exit so a fast route change cannot lose the position the user just left.
    // 未恢复过视口时不要注册这个 cleanup：否则白屏/热更新的早卸载会把默认 (0,0,1) 写回项目。
    useEffect(() => {
        if (!projectLoaded || loadedProjectIdRef.current !== projectId || !viewportRestoredRef.current) return;
        return () => {
            if (viewportSaveTimerRef.current) {
                clearTimeout(viewportSaveTimerRef.current);
                viewportSaveTimerRef.current = null;
            }
            updateProject(projectId, { viewport: viewportRef.current });
        };
    }, [projectId, projectLoaded, updateProject]);

    useEffect(() => {
        if (!projectLoaded || loadedProjectIdRef.current !== projectId) return;
        try {
            localStorage.setItem(canvasSelectionStorageKey(projectId), JSON.stringify(Array.from(selectedNodeIds)));
        } catch {
            // Selection remains usable for this session when local storage is unavailable.
        }
    }, [projectId, projectLoaded, selectedNodeIds]);

    useLayoutEffect(() => {
        nodesRef.current = nodes;
        connectionsRef.current = connections;
        selectedNodeIdsRef.current = selectedNodeIds;
        connectingParamsRef.current = connectingParams;
        connectionTargetNodeIdRef.current = connectionTargetNodeId;
        pendingConnectionCreateRef.current = pendingConnectionCreate;
    }, [nodes, connections, selectedNodeIds, viewport, connectingParams, connectionTargetNodeId, pendingConnectionCreate]);

    useEffect(() => {
        const previous = previousNodeMetadataRef.current;
        const changedNodeIds = nodes.filter((node) => previous.get(node.id) !== node.metadata).map((node) => node.id);
        previousNodeMetadataRef.current = new Map(nodes.map((node) => [node.id, node.metadata]));
        if (changedNodeIds.length) emitCanvasEvent("canvas:node-metadata-updated", { projectId, nodeIds: changedNodeIds });
    }, [nodes, projectId]);

    // 只有 React 实际提交了该 viewport 对应的节点树，才能把它视作可覆盖的裁剪范围。
    useLayoutEffect(() => {
        renderedViewportRef.current = viewport;
        if (requestedViewportRef.current === viewport) requestedViewportRef.current = null;
    }, [viewport]);

    useLayoutEffect(() => {
        selectionBoxRef.current = selectionBox;
    }, [selectionBox]);

    useEffect(() => {
        if (!projectLoaded || loadedProjectIdRef.current !== projectId) return;
        const el = containerRef.current;
        if (!el) return;

        const updateSize = () => {
            const rect = el.getBoundingClientRect();
            if (!activeRef.current || rect.width <= 0 || rect.height <= 0) return;
            canvasRectRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
            setSize({ width: rect.width, height: rect.height });
            if (!didInitialCenterRef.current) {
                didInitialCenterRef.current = true;
                commitViewport({ x: rect.width / 2, y: rect.height / 2, k: 1 });
            }
        };

        updateSize();
        const resizeObserver = new ResizeObserver(updateSize);
        resizeObserver.observe(el);
        return () => resizeObserver.disconnect();
    }, [projectLoaded, projectId, commitViewport]);

    const screenToCanvas = useCallback((clientX: number, clientY: number) => {
        const rect = canvasRectRef.current;
        const currentViewport = viewportRef.current;
        const localX = clientX - (rect?.left || 0);
        const localY = clientY - (rect?.top || 0);

        return {
            x: (localX - currentViewport.x) / currentViewport.k,
            y: (localY - currentViewport.y) / currentViewport.k,
        };
    }, []);

    const getCanvasCenter = useCallback(() => {
        const rect = canvasRectRef.current;
        return screenToCanvas((rect?.left || 0) + (rect?.width || size.width) / 2, (rect?.top || 0) + (rect?.height || size.height) / 2);
    }, [screenToCanvas, size.height, size.width]);

    // 当前可见区域的世界坐标矩形：新建节点优先落在这里，保证用户马上能看到它。
    const getViewportBounds = useCallback(() => {
        const rect = canvasRectRef.current;
        const currentViewport = viewportRef.current;
        const width = rect?.width || size.width;
        const height = rect?.height || size.height;
        const k = currentViewport.k || 1;
        return { x: -currentViewport.x / k, y: -currentViewport.y / k, width: width / k, height: height / k };
    }, [size.height, size.width]);

    // 新节点自动寻位：期望中心点 → 就近空位（优先可见视口）。
    // 所有「在画布中心新建」的入口共用，避免连续新建全部叠在同一个点上。
    const placeNewNodeAt = useCallback(
        (
            desiredCenter: Position | undefined,
            nodeSize: { width: number; height: number },
            options?: { obstacles?: CanvasNodeData[]; excludeIds?: Iterable<string> },
        ) => {
            const center = desiredCenter || getCanvasCenter();
            return findFreeNodePosition({
                desired: { x: center.x - nodeSize.width / 2, y: center.y - nodeSize.height / 2 },
                size: nodeSize,
                obstacles: placementObstacles(options?.obstacles ?? nodesRef.current),
                bounds: getViewportBounds(),
                gap: NODE_PLACEMENT_GAP,
                excludeIds: options?.excludeIds,
            });
        },
        [getCanvasCenter, getViewportBounds],
    );

    const setConnecting = useCallback(
        (next: ConnectionHandle | null) => {
            connectingParamsRef.current = next;
            setConnectingParams(next);
            if (!next) {
                if (connectionPreviewRafRef.current !== null) {
                    cancelAnimationFrame(connectionPreviewRafRef.current);
                    connectionPreviewRafRef.current = null;
                }
                connectionPreviewPointerRef.current = null;
                clearActiveConnectionPointer(projectId);
                connectionTargetNodeIdRef.current = null;
                setConnectionTargetNodeId(null);
            }
        },
        [projectId],
    );

    const keepNodeToolbar = useCallback(
        (nodeId: string) => {
            if (nodeDraggingRef.current || nodeImageSettingsOpen || !selectedNodeIdsRef.current.has(nodeId)) return;
            setToolbarNodeId(nodeId);
        },
        [nodeImageSettingsOpen],
    );

    const hideNodeToolbar = useCallback(() => {}, []);

    const clearActiveImageHistory = useCallback((nodeId: string) => {
        setNodes((prev) => prev.map((node) => node.id === nodeId && (node.metadata?.activeImageHistoryId || node.metadata?.activeImageHistoryExplicit)
            ? { ...node, metadata: { ...node.metadata, activeImageHistoryId: null, activeImageHistoryExplicit: false } }
            : node));
    }, []);

    const connectNodes = useCallback(
        (current: ConnectionHandle, targetNodeId: string) => {
            if (current.nodeId === targetNodeId) return;

            const connection = normalizeConnection(current.nodeId, targetNodeId, nodesRef.current, current.handleType);
            if (!connection) {
                message.warning(t("canvas.projectPage.configConnection"));
                return;
            }
            const { fromNodeId, toNodeId } = connection;
            const exists = connectionsRef.current.some((conn) => conn.fromNodeId === fromNodeId && conn.toNodeId === toNodeId);
            if (!exists) {
                clearActiveImageHistory(toNodeId);
                setConnections((prev) => [...prev, { id: `conn-${Date.now()}`, fromNodeId, toNodeId }]);
            }
            setContextMenu(null);
        },
        [clearActiveImageHistory, message, t],
    );

    const createConnectedNode = useCallback(
        (type: CanvasNodeType.Image | CanvasNodeType.Text | CanvasNodeType.Config | CanvasNodeType.Video | CanvasNodeType.Audio | CanvasNodeType.Loop | CanvasNodeType.Scene | CanvasNodeType.Prop, pending: PendingConnectionCreate) => {
            const metadata = type === CanvasNodeType.Config ? { model: effectiveConfig.imageModel || effectiveConfig.model, size: effectiveConfig.size, count: getGenerationCount(effectiveConfig.count || effectiveConfig.canvasImageCount) } : undefined;
            const sourceNode = pending.connection ? nodesRef.current.find((node) => node.id === pending.connection?.nodeId) : undefined;
            const spec = getNodeSpec(type);
            // 连线创建时沿用源节点尺寸（视觉上与源节点同规格），再按实际尺寸就近寻位。
            const size = sourceNode ? { width: sourceNode.width, height: sourceNode.height } : { width: spec.width, height: spec.height };
            const placement = placeNewNodeAt(pending.position, size);
            const newNode = createCanvasNode(type, { x: placement.x + size.width / 2, y: placement.y + size.height / 2 }, metadata);
            newNode.width = size.width;
            newNode.height = size.height;
            newNode.position = { x: placement.x, y: placement.y };
            if (pending.connection) {
                const connection = normalizeConnection(pending.connection.nodeId, newNode.id, [...nodesRef.current, newNode], pending.connection.handleType);
                if (!connection) {
                    message.warning(t("canvas.projectPage.configConnection"));
                    return;
                }
                nodesRef.current = [...nodesRef.current, newNode];
                setNodes((prev) => [...prev, newNode]);
                setConnections((prev) => [...prev, { id: nanoid(), ...connection }]);
            } else {
                nodesRef.current = [...nodesRef.current, newNode];
                setNodes((prev) => [...prev, newNode]);
            }
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionId(null);
            if (type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio && type !== CanvasNodeType.Loop && type !== CanvasNodeType.Scene) setDialogNodeId(newNode.id);
            setPendingConnectionCreate(null);
            setConnecting(null);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, message, placeNewNodeAt, setConnecting, t],
    );

    const cancelPendingConnectionCreate = useCallback(() => {
        setPendingConnectionCreate(null);
        setConnecting(null);
    }, [setConnecting]);

    const selectGraphIndex = useMemo(() => createCanvasGraphIndexSelector(), []);
    const graphIndex = useMemo(() => selectGraphIndex(nodes, connections), [selectGraphIndex, connections, nodes]);
    const nodeById = graphIndex.nodeById;
    const {
        selectionOverlayRef,
        updateSelectionPreview,
        finishSelectionBox,
        scheduleSelectionPreview,
        cancelSelectionFrame,
    } = useCanvasMarqueeSelection({
        canvasRectRef,
        selectionBoxRef,
        selectedNodeIdsRef,
        nodeSpatialIndex: graphIndex.nodeSpatialIndex,
        screenToCanvas,
        setSelectionBox,
        setSelectedNodeIds,
    });
    const dragFrame = useCanvasDragFrame();

    const getConnectionDropTarget = useCallback(
        (clientX: number, clientY: number, current: ConnectionHandle): ConnectionDropTarget => {
            const world = screenToCanvas(clientX, clientY);
            const scale = Math.max(viewportRef.current.k, 0.05);
            const padding = CONNECTION_NODE_HIT_PADDING / scale;
            const handleRadius = CONNECTION_HANDLE_HIT_RADIUS / scale;
            const queryPadding = Math.max(padding, handleRadius);
            let isNearNode = false;
            let bestNodeId: string | null = null;
            let bestPriority = Number.POSITIVE_INFINITY;

            const candidates = queryCanvasSpatialIndex(graphIndex.nodeSpatialIndex, {
                left: world.x - queryPadding,
                top: world.y - queryPadding,
                right: world.x + queryPadding,
                bottom: world.y + queryPadding,
            });
            for (let index = candidates.length - 1; index >= 0; index -= 1) {
                const node = candidates[index];
                const anchor = getConnectionTargetAnchor(node, current);
                const dx = world.x - anchor.x;
                const dy = world.y - anchor.y;
                const hitsHandle = dx * dx + dy * dy <= handleRadius * handleRadius;
                const hitsInside = world.x >= node.position.x && world.x <= node.position.x + node.width && world.y >= node.position.y && world.y <= node.position.y + node.height;
                const hitsExpanded = world.x >= node.position.x - padding && world.x <= node.position.x + node.width + padding && world.y >= node.position.y - padding && world.y <= node.position.y + node.height + padding;

                if (!hitsHandle && !hitsInside && !hitsExpanded) continue;
                isNearNode = true;
                if (node.id === current.nodeId || !normalizeConnection(current.nodeId, node.id, nodesRef.current, current.handleType, nodeById)) continue;

                const priority = hitsInside ? 0 : hitsHandle ? 1 : 2;
                if (priority < bestPriority) {
                    bestNodeId = node.id;
                    bestPriority = priority;
                    if (priority === 0) break;
                }
            }

            return { nodeId: bestNodeId, isNearNode };
        },
        [graphIndex.nodeSpatialIndex, nodeById, screenToCanvas],
    );

    const updateConnectionPreview = useCallback(
        (clientX: number, clientY: number) => {
            const current = connectingParamsRef.current;
            if (!current || pendingConnectionCreateRef.current) return;
            const rect = containerRef.current?.getBoundingClientRect();
            if (rect) canvasRectRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
            const dropTarget = getConnectionDropTarget(clientX, clientY, current);
            if (connectionTargetNodeIdRef.current !== dropTarget.nodeId) {
                connectionTargetNodeIdRef.current = dropTarget.nodeId;
                setConnectionTargetNodeId(dropTarget.nodeId);
            }
            writeActiveConnectionPointer(projectId, screenToCanvas(clientX, clientY));
        },
        [getConnectionDropTarget, projectId, screenToCanvas],
    );

    const scheduleConnectionPreview = useCallback(
        (clientX: number, clientY: number) => {
            connectionPreviewPointerRef.current = { clientX, clientY };
            if (connectionPreviewRafRef.current !== null) return;
            connectionPreviewRafRef.current = requestAnimationFrame(() => {
                connectionPreviewRafRef.current = null;
                const pointer = connectionPreviewPointerRef.current;
                if (pointer) updateConnectionPreview(pointer.clientX, pointer.clientY);
            });
        },
        [updateConnectionPreview],
    );

    const flushConnectionPreview = useCallback(
        (clientX: number, clientY: number) => {
            if (connectionPreviewRafRef.current !== null) {
                cancelAnimationFrame(connectionPreviewRafRef.current);
                connectionPreviewRafRef.current = null;
            }
            connectionPreviewPointerRef.current = null;
            updateConnectionPreview(clientX, clientY);
        },
        [updateConnectionPreview],
    );

    const visibleWorldBounds = useMemo<CanvasSpatialBounds>(() => {
        const padding = viewportRenderPadding(viewport.k);
        const viewLeft = -viewport.x / viewport.k - padding;
        const viewTop = -viewport.y / viewport.k - padding;
        return {
            left: viewLeft,
            top: viewTop,
            right: viewLeft + size.width / viewport.k + padding * 2,
            bottom: viewTop + size.height / viewport.k + padding * 2,
        };
    }, [size.height, size.width, viewport.k, viewport.x, viewport.y]);

    const visibleNodes = useMemo(() => {
        const visible = queryCanvasSpatialIndex(graphIndex.nodeSpatialIndex, visibleWorldBounds);
        // The screen editor has one owner; keep that node mounted while panning outside the cull bounds.
        const editing = dialogNodeId ? nodeById.get(dialogNodeId) : undefined;
        // 「选节点作参考」期间目标节点（如 H3 工作台）可能在视口外：视口被带到候选参考处后，
        // 目标被裁剪卸载会让 canvas-reference-pick 回抛事件失去接收方，点击候选就静默失败。
        const pickTarget = refPickActive && refPickTargetNodeId ? nodeById.get(refPickTargetNodeId) : undefined;
        const keep = editing || pickTarget;
        return keep && !getNodeDefinition(keep.type)?.Panel && !visible.some(node => node.id === keep.id) ? [...visible, keep] : visible;
    }, [graphIndex.nodeSpatialIndex, visibleWorldBounds, dialogNodeId, nodeById, refPickActive, refPickTargetNodeId]);
    // 节点过密时只降级详情控件；概览仍保留真实缩略图或信息卡，不能退化成透明空壳。
    const denseOverviewMode = visibleNodes.length >= DENSE_OVERVIEW_MIN_VISIBLE_NODES && viewport.k < DENSE_OVERVIEW_MIN_SCALE;

    const visibleConnections = useMemo(() => {
        return queryCanvasSpatialIndex(graphIndex.connectionSpatialIndex, visibleWorldBounds);
    }, [graphIndex.connectionSpatialIndex, visibleWorldBounds]);
    const groupIdByNodeId = useMemo(() => {
        const map = new Map<string, string>();
        graphIndex.groupChildrenById.forEach((children, groupId) => children.forEach((child) => map.set(child.id, groupId)));
        return map;
    }, [graphIndex.groupChildrenById]);
    const hasGroupedConnections = useMemo(
        () => connections.some((connection) => groupIdByNodeId.has(connection.fromNodeId) || groupIdByNodeId.has(connection.toNodeId)),
        [connections, groupIdByNodeId],
    );
    // 组连接在所有倍率下都汇总到组端点；平移和缩放都不会改变分组关系。
    const groupConnectionOverview = hasGroupedConnections;
    const compactConnectionOverview = denseOverviewMode && !isNodeDragging && !isNodeResizing;

    // The toolbar follows a single selected node selected by click, creation, marquee, or keyboard.
    // It stays hidden for multi-selection and while isNodeDragging is true.
    const singleSelectedNodeId = selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null;
    const selectedToolbarNode = singleSelectedNodeId ? nodeById.get(singleSelectedNodeId) || null : null;
    const selectedProductionObject = selectedToolbarNode && productionContext && productionRecord ? productionObjectForNode(productionContext, productionRecord, selectedToolbarNode, String(getPluginNodeView(projectId, selectedToolbarNode.id).getSnapshot().selectedSegmentId || "")) : null;
    const toolbarNode = selectedProductionObject ? selectedToolbarNode : (toolbarNodeId ? nodeById.get(toolbarNodeId) || null : null) || selectedToolbarNode;
    const toolbarNodeView = getPluginNodeView(projectId, toolbarNode?.id || "__toolbar-empty__");
    const toolbarEditing = useSyncExternalStore(
        toolbarNodeView.subscribe,
        () => Boolean(toolbarNodeView.getSnapshot().editing),
        () => false,
    );
    const infoNode = infoNodeId ? nodeById.get(infoNodeId) || null : null;
    const cropNode = cropNodeId ? nodeById.get(cropNodeId) || null : null;
    const maskEditNode = maskEditNodeId ? nodeById.get(maskEditNodeId) || null : null;
    const videoEditNode = videoEditNodeId ? nodeById.get(videoEditNodeId) || null : null;
    const videoEditPreviewNode = videoEditPreviewNodeId ? nodeById.get(videoEditPreviewNodeId) || null : null;
    const videoEditPreviewImage = videoEditPreviewNode ? canvasNodePrimaryImage(videoEditPreviewNode) : null;
    const videoEditPreviewUrl = videoEditPreviewImage ? (videoEditPreviewImage.storageKey ? backendMediaUrl(videoEditPreviewImage.storageKey) : videoEditPreviewImage.content) : "";
    const viggleEditNode = viggleEditNodeId ? nodeById.get(viggleEditNodeId) || null : null;
    const viggleImageNodes = useMemo(
        () => nodes.filter((item) => item.type === CanvasNodeType.Image || (item.type === CanvasNodeType.Config && item.metadata?.generationMode === "image")),
        [nodes],
    );
    const viggleEditModels = useMemo(() => selectableModelsByCapability(effectiveConfig, "video").filter((name) => name !== VIDEO_CONCAT_MODEL), [effectiveConfig]);
    const splitNode = splitNodeId ? nodeById.get(splitNodeId) || null : null;
    const resizeNode = resizeNodeId ? nodeById.get(resizeNodeId) || null : null;
    const superResolveNode = superResolveNodeId ? nodeById.get(superResolveNodeId) || null : null;
    const angleNode = angleNodeId ? nodeById.get(angleNodeId) || null : null;
    const activeImageToolNode = cropNode || maskEditNode || splitNode || resizeNode || angleNode;
    const activeImageToolSource = activeImageToolNode ? canvasNodePrimaryImage(activeImageToolNode) : null;
    const [imageToolUrl, setImageToolUrl] = useState<{ nodeId: string; url: string } | null>(null);
    useEffect(() => {
        let cancelled = false;
        let revoke: () => void = () => undefined;
        setImageToolUrl(null);
        if (activeImageToolNode && activeImageToolSource) {
            void localCanvasImageUrl(activeImageToolNode, activeImageToolSource).then((source) => {
                if (!source) return;
                if (cancelled) source.revoke();
                else {
                    revoke = source.revoke;
                    setImageToolUrl({ nodeId: activeImageToolNode.id, url: source.url });
                }
            }).catch(() => {
                if (!cancelled) message.error(t("canvas.projectPage.referenceMissing"));
            });
        }
        return () => { cancelled = true; revoke(); };
    }, [activeImageToolNode?.id, activeImageToolSource?.content, activeImageToolSource?.storageKey, message, t]);
    const contextMenuNode = contextMenu?.type === "node" ? nodeById.get(contextMenu.nodeId) || null : null;
    // Image content means the visible primary result, never its prompt or URL text.
    const contextMenuImage = contextMenuNode ? canvasImageCopyTarget(contextMenuNode, contextMenu?.type === 'node' ? contextMenu.imageId : undefined) : null;
    const contextMenuIsImage = contextMenuNode?.type === CanvasNodeType.Image || contextMenuNode?.type === CanvasNodeType.Config && contextMenuNode.metadata?.smart === true && (contextMenuNode.metadata.generationMode || 'image') === 'image';
    const contextMenuText = contextMenuNode && !contextMenuIsImage ? nodeCopyableText(contextMenuNode) : "";
    // 右键菜单「生成组」的可用性：选中的普通节点（组不计）至少 2 个。
    const groupableSelectedCount = useMemo(
        () => nodes.reduce((count, node) => (selectedNodeIds.has(node.id) && node.type !== CanvasNodeType.Group ? count + 1 : count), 0),
        [nodes, selectedNodeIds],
    );
    const hasDeletableSelectedNode = nodes.some(node => selectedNodeIds.has(node.id) && !isProtectedSceneBoundH3Node(node, connections));
    const previewNode = previewNodeId ? nodeById.get(previewNodeId) || null : null;
    const previewImage = previewImageId ? previewNode?.metadata?.images?.find((image) => image.id === previewImageId) : undefined;
    const previewStorageKey = previewImage?.storageKey || previewNode?.metadata?.storageKey;
    const previewRawContent = previewImage?.content || previewNode?.metadata?.content || "";
    const previewBeforeReference = useMemo(
        () => previewNode ? findCanvasCompareReference(previewNode, nodes, connections, previewImage?.generationSnapshot?.references) : null,
        [connections, nodes, previewNode, previewImage?.generationSnapshot?.references, previewRawContent],
    );
    const [previewContent, setPreviewContent] = useState("");
    const [previewBeforeContent, setPreviewBeforeContent] = useState<string | null>(null);
    // 预览统一交给应用级 MediaPreviewHost（全站单一弹窗）：节点双击与插件 ctx.openMediaPreview 都写同一个 store。
    const openGlobalMediaPreview = useMediaPreviewStore(state => state.open);
    const globalMediaPreviewRequest = useMediaPreviewStore(state => state.request);
    const nodePreviewRef = useRef(false);
    // 记录上一次真正交给全局预览的载荷。媒体 URL 与「对比原图」都是异步解析的：
    // 只按「节点:结果图」去重会把晚到的 beforeUrl 更新吞掉，Before/After 对比就丢了。
    const nodePreviewPayloadRef = useRef<{ key: string; url: string; beforeUrl?: string } | null>(null);
    const closeNodePreview = useCallback(() => {
        if (!nodePreviewRef.current) return;
        nodePreviewRef.current = false;
        nodePreviewPayloadRef.current = null;
        setPreviewNodeId(null);
        setPreviewImageId(null);
    }, []);
    // 全局预览关闭后回收节点预览状态，避免双击标记留在节点上。
    useEffect(() => {
        if (globalMediaPreviewRequest) return;
        closeNodePreview();
    }, [globalMediaPreviewRequest, closeNodePreview]);

    useEffect(() => {
        let cancelled = false;
        if (!previewRawContent && !previewStorageKey) {
            setPreviewContent("");
            setPreviewBeforeContent(null);
            return;
        }
        const resolvePreview = (storageKey?: string, fallback = "") => resolveImageUrl(storageKey, fallback).catch(() => fallback);
        Promise.all([
            resolvePreview(previewStorageKey, previewRawContent),
            previewBeforeReference ? resolvePreview(previewBeforeReference.storageKey, previewBeforeReference.content) : Promise.resolve("") ,
        ]).then(([after, before]) => {
            if (cancelled) return;
            setPreviewContent(after);
            setPreviewBeforeContent(before || null);
        });
        return () => {
            cancelled = true;
        };
    }, [previewBeforeReference, previewRawContent, previewStorageKey]);
    // 节点双击（或切换结果图）后把解析好的媒体交给全局预览。
    // 载荷（含对比原图）变化时会更新同一次打开，保证 Before/After 出现；完全重复才跳过。
    useEffect(() => {
        if (!previewNodeId || !previewContent) return;
        const key = `${previewNodeId}:${previewImageId || ""}`;
        const beforeUrl = previewBeforeContent || undefined;
        const last = nodePreviewPayloadRef.current;
        if (last && last.key === key && last.url === previewContent && last.beforeUrl === beforeUrl) return;
        // 同一张图但用户已经切到别的预览（插件素材等）时不要把焦点抢回来。
        const currentRequest = useMediaPreviewStore.getState().request;
        if (last && last.key === key && currentRequest && currentRequest.item.url !== last.url) return;
        nodePreviewPayloadRef.current = { key, url: previewContent, beforeUrl };
        nodePreviewRef.current = true;
        openGlobalMediaPreview(
            { url: previewContent, beforeUrl, name: previewNode?.title || t("assets.kinds.image"), type: "image" },
            { projectId },
        );
    }, [previewNodeId, previewImageId, previewContent, previewBeforeContent, previewNode?.title, projectId, openGlobalMediaPreview, t]);
    const hasMultipleSelectedNodes = selectedNodeIds.size > 1;
    const activeNodeId = hasMultipleSelectedNodes ? null : hoveredNodeId || (selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null);
    const focusedConnectionIds = useMemo(() => {
        if (!groupConnectionOverview || !singleSelectedNodeId || !groupIdByNodeId.has(singleSelectedNodeId)) return new Set<string>();
        return new Set((graphIndex.connectionsByNodeId.get(singleSelectedNodeId) || []).map((connection) => connection.id));
    }, [graphIndex.connectionsByNodeId, groupConnectionOverview, groupIdByNodeId, singleSelectedNodeId]);
    const groupChildCountById = useMemo(() => {
        const map = new Map<string, number>();
        graphIndex.groupChildrenById.forEach((children, groupId) => map.set(groupId, children.length));
        return map;
    }, [graphIndex.groupChildrenById]);
    const relatedHighlight = useMemo(() => {
        const nodeIds = new Set<string>();
        const connectionIds = new Set<string>();

        if (!activeNodeId) return { nodeIds, connectionIds };

        const addNode = (nodeId: string) => {
            nodeIds.add(nodeId);
            if (nodeById.get(nodeId)?.type === CanvasNodeType.Group) graphIndex.groupChildrenById.get(nodeId)?.forEach((node) => nodeIds.add(node.id));
        };
        addNode(activeNodeId);
        graphIndex.connectionsByNodeId.get(activeNodeId)?.forEach((connection) => {
            connectionIds.add(connection.id);
            addNode(connection.fromNodeId);
            addNode(connection.toNodeId);
        });

        return { nodeIds, connectionIds };
    }, [activeNodeId, graphIndex, nodeById]);

    // 组相关连线始终改由组输入/输出汇总线表示；选中的单个节点恢复其真实连线。
    const renderedConnections = useMemo(() => {
        if (!groupConnectionOverview) return visibleConnections;
        return visibleConnections.filter((connection) =>
            connection.role === "loop-input-reference" || connection.id === selectedConnectionId || focusedConnectionIds.has(connection.id) || (!groupIdByNodeId.has(connection.fromNodeId) && !groupIdByNodeId.has(connection.toNodeId)),
        );
    }, [focusedConnectionIds, groupConnectionOverview, groupIdByNodeId, selectedConnectionId, visibleConnections]);
    const connectionOverviewBundles = useMemo(() => {
        if (!groupConnectionOverview) return [];
        const bundles = new Map<string, { fromX: number; fromY: number; toX: number; toY: number; count: number }>();
        for (const connection of connections) {
            if (connection.role === "loop-input-reference") continue;
            if (focusedConnectionIds.has(connection.id)) continue;
            const sourceGroupId = groupIdByNodeId.get(connection.fromNodeId);
            const targetGroupId = groupIdByNodeId.get(connection.toNodeId);
            if (!sourceGroupId && !targetGroupId) continue;
            const sourceEntityId = sourceGroupId || connection.fromNodeId;
            const targetEntityId = targetGroupId || connection.toNodeId;
            if (sourceEntityId === targetEntityId || connection.id === selectedConnectionId) continue;
            const sourceEntity = nodeById.get(sourceEntityId);
            const targetEntity = nodeById.get(targetEntityId);
            if (!sourceEntity || !targetEntity) continue;
            const start = { x: sourceEntity.position.x + sourceEntity.width, y: sourceEntity.position.y + sourceEntity.height / 2 };
            const end = { x: targetEntity.position.x, y: targetEntity.position.y + targetEntity.height / 2 };
            const key = `${sourceEntityId}>${targetEntityId}`;
            const bundle = bundles.get(key) || { fromX: 0, fromY: 0, toX: 0, toY: 0, count: 0 };
            bundle.fromX += start.x;
            bundle.fromY += start.y;
            bundle.toX += end.x;
            bundle.toY += end.y;
            bundle.count += 1;
            bundles.set(key, bundle);
        }
        return Array.from(bundles, ([id, bundle]) => ({
            id,
            from: { x: bundle.fromX / bundle.count, y: bundle.fromY / bundle.count },
            to: { x: bundle.toX / bundle.count, y: bundle.toY / bundle.count },
            count: bundle.count,
        }));
    }, [connections, focusedConnectionIds, groupConnectionOverview, groupIdByNodeId, nodeById, selectedConnectionId]);
    const visibleConnectionOverviewBundles = useMemo(
        () => connectionOverviewBundles.filter((bundle) => {
            const curvature = Math.max(Math.abs(bundle.to.x - bundle.from.x) * 0.5, 50);
            const left = Math.min(bundle.from.x, bundle.from.x + curvature, bundle.to.x - curvature, bundle.to.x);
            const right = Math.max(bundle.from.x, bundle.from.x + curvature, bundle.to.x - curvature, bundle.to.x);
            const top = Math.min(bundle.from.y, bundle.to.y);
            const bottom = Math.max(bundle.from.y, bundle.to.y);
            return right > visibleWorldBounds.left && left < visibleWorldBounds.right && bottom > visibleWorldBounds.top && top < visibleWorldBounds.bottom;
        }),
        [connectionOverviewBundles, visibleWorldBounds],
    );

    const detailVisibleNodes = useMemo(() => {
        // 轻量概览节点不会消费配置输入或 @ 参考资源；密集画布中只为即将挂载完整内容的节点计算它们。
        if (viewport.k >= 0.24 && !denseOverviewMode) return visibleNodes;
        // 拖动/缩放期间预览坐标来自瞬态订阅源，保守保留完整输入计算，避免状态切换时丢面板内容。
        if (isNodeDragging || isNodeResizing || refPickActive || characterImagePickerActive || stitchSourceNodeId || styleTransferSourceNodeId) return visibleNodes;

        const detailIds = new Set<string>();
        if (singleSelectedNodeId) detailIds.add(singleSelectedNodeId);
        if (hoveredNodeId) detailIds.add(hoveredNodeId);
        if (activeNodeId) detailIds.add(activeNodeId);
        if (connectingParams?.nodeId) detailIds.add(connectingParams.nodeId);
        if (dropTargetGroupId) detailIds.add(dropTargetGroupId);
        if (dialogNodeId) detailIds.add(dialogNodeId);
        expandedBatchNodeIds.forEach((nodeId) => detailIds.add(nodeId));
        return visibleNodes.filter((node) => detailIds.has(node.id));
    }, [
        activeNodeId,
        characterImagePickerActive,
        stitchSourceNodeId,
        styleTransferSourceNodeId,
        connectingParams?.nodeId,
        denseOverviewMode,
        dialogNodeId,
        dropTargetGroupId,
        expandedBatchNodeIds,
        hoveredNodeId,
        isNodeDragging,
        isNodeResizing,
        refPickActive,
        singleSelectedNodeId,
        viewport.k,
        visibleNodes,
    ]);

    const configInputsById = useMemo(() => {
        const map = new Map<string, NodeGenerationInput[]>();
        detailVisibleNodes.forEach((node) => {
            if (node.type !== CanvasNodeType.Config) return;
            map.set(node.id, buildNodeGenerationInputs(node.id, nodes, connections, graphIndex));
        });
        return map;
    }, [connections, detailVisibleNodes, graphIndex, nodes]);
    const selectMentionReferences = useMemo(() => createMentionReferenceSelector(), []);
    const mentionReferencesByNodeId = useMemo(() => selectMentionReferences(detailVisibleNodes, nodes, connections, graphIndex), [selectMentionReferences, connections, detailVisibleNodes, graphIndex, nodes, nodeRegistryVersion, t]);
    // @ 候选专用：配置节点参考 + 直连参考取并集，修「接了配置节点后直连图片从候选消失」。
    const selectCandidateReferences = useMemo(() => createMentionReferenceSelector("candidate"), []);
    const candidateReferencesByNodeId = useMemo(() => selectCandidateReferences(detailVisibleNodes, nodes, connections, graphIndex), [selectCandidateReferences, connections, detailVisibleNodes, graphIndex, nodes, nodeRegistryVersion, t]);
    // 图索引已经按目标节点维护上游节点，避免再次遍历全部连线构造同一份 Map。
    const connectedNodesByNodeId = graphIndex.incomingByNodeId;
    const referenceConnectedNodeIds = useMemo(
        () =>
            new Set(
                [
                    referencePickerNodeId,
                    ...(referencePickerNodeId
                        ? connectedNodesByNodeId.get(referencePickerNodeId)?.flatMap((node) => (node.type === CanvasNodeType.Group ? [node.id, ...getGroupResourceNodes(node.id, nodes, graphIndex).map((child) => child.id)] : [node.id])) || []
                        : []),
                ].filter((id): id is string => Boolean(id)),
            ),
        [connectedNodesByNodeId, graphIndex, nodes, referencePickerNodeId],
    );
    const { applyAgentOps } = useAgentBridge({
        projectId,
        title: currentProject?.title,
        nodes,
        connections,
        selectedNodeIds,
        nodesRef,
        connectionsRef,
        selectedNodeIdsRef,
        generateNodeRef,
        setNodes,
        setConnections,
        setSelectedNodeIds,
        setSelectedConnectionId,
        setContextMenu,
    });

    const openAssetPicker = useCallback(
        (options?: { kind?: "image" }) =>
            new Promise<{ kind: "image"; dataUrl: string; title: string; storageKey?: string } | null>((resolve) => {
                assetPickerResolverRef.current = resolve;
                setAssetPickerAllowedKinds(options?.kind ? [options.kind] : undefined);
                setAssetPickerOpen(true);
            }),
        [],
    );
    // 插件预览同样交给全局 MediaPreviewHost：插件不再自带灯箱，全站只有一套预览弹窗。
    const openMediaPreview = useCallback((item: CanvasMediaPreview) => {
        nodePreviewRef.current = false;
        openGlobalMediaPreview(item, { projectId });
    }, [openGlobalMediaPreview, projectId]);
    const { pluginHost, renderPluginPanel, buildNodeToolbarItems } = usePluginHost({
        selectGraphIndex,
        projectId,
        effectiveConfig,
        isAiConfigReady,
        openConfigDialog,
        theme,
        nodes,
        nodesRef,
        connectionsRef,
        viewportRef,
        setNodes,
        setDialogNodeId,
        openAssetPicker,
        openMediaPreview,
        applyAgentOps,
    });
    const pluginToolbarItems = useMemo(() => (toolbarNode ? buildNodeToolbarItems(toolbarNode) : undefined), [buildNodeToolbarItems, toolbarEditing, toolbarNode]);
    const toolbarObject = toolbarNode && productionContext && productionRecord ? productionObjectForNode(productionContext, productionRecord, toolbarNode, String(getPluginNodeView(projectId, toolbarNode.id).getSnapshot().selectedSegmentId || "")) : null;
    const toolbarAssetId = toolbarObject?.targetKind === "shot" ? productionRecord?.draft.director?.shotInputs[toolbarObject.targetId || ""]?.keyframeAssetId : toolbarObject?.targetId;
    const toolbarSharedSource = toolbarAssetId ? (Array.isArray(productionRecord?.draft.director?.source.asset_plan) ? productionRecord.draft.director.source.asset_plan : []).find(item => String(item.id || item.asset_id || "") === toolbarAssetId)?.sharedSource : undefined;
    const toolbarState = toolbarObject && productionRecord && toolbarNode ? productionObjectState(productionRecord, toolbarObject, toolbarNode) : undefined;
    const productionActionBusy = productionCommandBusy || Boolean(toolbarState?.working);
    const productionToolbarItems = toolbarObject ? [
        { id: "production-edit", title: t("productionCanvas.editObject"), label: t("productionCanvas.editObject"), icon: <Pencil className="size-4" />, onClick: () => {
            useProductionWorkspaceStore.getState().setSelectedObject(toolbarObject);
            useProductionWorkspaceStore.getState().setPanelTab("object");
            navigate(productionObjectPath(toolbarObject));
            useAgentStore.getState().openPanel();
        } },
        { id: "production-chat", title: t("productionCanvas.discussObject"), label: t("productionCanvas.discussObject"), icon: <MessageSquare className="size-4" />, onClick: () => {
            useProductionWorkspaceStore.getState().setSelectedObject(toolbarObject);
            useProductionWorkspaceStore.getState().setPanelTab("director");
            useAgentStore.getState().openPanel();
        } },
    ] : [];
    // 统一的 node-action 派发：只有制作页在监听这个事件，画布独立打开时改为提示 + 跳转，避免按钮空转。
    const dispatchProductionNodeAction = (detail: Record<string, unknown>) => {
        if (!useProductionWorkspaceStore.getState().commandRunner) {
            void message.info({ content: t("productionCanvas.actionNeedsProduction", { defaultValue: "这个操作在制作页执行，已切换到该对象" }), duration: 2.5 });
            return false;
        }
        window.dispatchEvent(new CustomEvent("production-node-action", { detail }));
        return true;
    };
    const nodeAction = (action: "source" | "generate" | "video") => {
        if (!toolbarObject) return;
        useProductionWorkspaceStore.getState().setSelectedObject(toolbarObject);
        // production-node-action 只有制作页在听；画布独立打开时没有任何监听器，
        // 点了会完全没反应。这里改成把人送到制作页对应对象，别让按钮空转。
        if (!dispatchProductionNodeAction({ owner: toolbarObject.owner, object: toolbarObject, action })) {
            navigate(productionObjectPath(toolbarObject));
        }
    };
    const productionPrimaryActions = toolbarObject ? [
        { ...productionToolbarItems[0], title: t(toolbarSharedSource ? "productionCanvas.source" : "productionCanvas.editObject"), label: t(toolbarSharedSource ? "productionCanvas.source" : "productionCanvas.editObject"), onClick: toolbarSharedSource ? () => { navigate(`/canvas/${encodeURIComponent(toolbarSharedSource.sourceProjectId)}?workspace=assets&edit=1&nodeId=${encodeURIComponent(toolbarSharedSource.sourceNodeId)}&target=asset%3A${encodeURIComponent(toolbarSharedSource.assetId)}`); useProductionWorkspaceStore.getState().setPanelTab("object"); useAgentStore.getState().openPanel(); } : productionToolbarItems[0].onClick },
        ...(toolbarObject.targetKind === "asset" || toolbarObject.targetKind === "shot" ? [
            ...(!toolbarSharedSource ? [{ id: "production-redo", title: t(toolbarNode?.metadata?.storageKey ? "productionCanvas.redo" : "productionCanvas.generateImage"), label: t(toolbarNode?.metadata?.storageKey ? "productionCanvas.redo" : "productionCanvas.generateImage"), disabled: productionActionBusy, icon: <Pencil className="size-4" />, onClick: () => nodeAction("generate") }] : []),
        ] : []),
        ...(toolbarObject.targetKind === "shot" ? [{ id: "production-video", title: t("productionCanvas.generateVideo"), label: t("productionCanvas.generateVideo"), disabled: productionActionBusy, icon: <Video className="size-4" />, onClick: () => nodeAction("video") }] : []),
        ...(toolbarObject.targetKind === "segment" ? [{ id: "production-redo-video", title: t(toolbarState?.storageKey ? "productionCanvas.redo" : "productionCanvas.generateVideo"), label: t(toolbarState?.storageKey ? "productionCanvas.redo" : "productionCanvas.generateVideo"), disabled: productionActionBusy, icon: <Video className="size-4" />, onClick: () => nodeAction("generate") }] : []),
    ] : undefined;
    const productionMoreActions = toolbarObject ? [
        ...productionToolbarItems.slice(1),
        { id: "production-history", title: t("productionCanvas.objectHistory"), label: t("productionCanvas.objectHistory"), icon: <History className="size-4" />, onClick: () => setObjectHistory(toolbarObject) },
        { id: "production-source", title: t("productionCanvas.objectSource"), label: t("productionCanvas.objectSource"), icon: <ExternalLink className="size-4" />, onClick: toolbarSharedSource ? productionPrimaryActions![0].onClick : () => nodeAction("source") },
    ] : [];
    useEffect(() => {
        const node = selectedNodeIds.size === 1 ? nodesRef.current.find(node => selectedNodeIds.has(node.id)) : undefined;
        const view = node && isH3NodeType(node.type) ? getPluginNodeView(projectId, node.id) : null;
        let previousSegment: unknown = Symbol("initial");
        const sync = () => {
            const segment = view?.getSnapshot().selectedSegmentId;
            if (segment === previousSegment) return;
            previousSegment = segment;
            const object = node && productionContext && productionRecord ? productionObjectForNode(productionContext, productionRecord, node, typeof segment === "string" ? segment : undefined) : null;
            useProductionWorkspaceStore.getState().setSelectedObject(object);
        };
        sync();
        return view?.subscribe(sync);
    }, [selectedNodeIds, productionContext, productionRecord, projectId]);
    const createNode = useCallback(
        (type: CanvasNodeTypeId, position?: Position) => {
            const spec = getNodeSpec(type);
            const placement = placeNewNodeAt(position, spec);
            const targetPosition = { x: placement.x + spec.width / 2, y: placement.y + spec.height / 2 };
            const configMetadata =
                type === CanvasNodeType.Config
                    ? {
                          model: effectiveConfig.imageModel || effectiveConfig.model,
                          size: effectiveConfig.size,
                          count: getGenerationCount(effectiveConfig.count || effectiveConfig.canvasImageCount),
                      }
                    : undefined;
            const newNode = createCanvasNode(type, targetPosition, configMetadata);

            // 同步写 ref：同一 tick 里连点新建时，下一次寻位才能看到刚加的节点（否则会算到同一个空位）。
            nodesRef.current = [...nodesRef.current, newNode];
            setNodes((prev) => [...prev, newNode]);
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionId(null);
            const definition = getNodeDefinition(type);
            // Display-only plugin nodes with hidePanel do not open a panel; custom Panels require autoOpenPanel on creation.
            // Plugin nodes declaring useBuiltinPanel open the built-in generation panel on creation, like image nodes.
            // Built-in image, video, and config nodes retain their existing open-on-create behavior.
            const wantsPanel = definition?.hidePanel
                ? false
                : definition?.Panel
                  ? Boolean(definition.autoOpenPanel)
                  : definition?.useBuiltinPanel
                    ? true
                    : isBuiltinType(type) && type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio && type !== CanvasNodeType.Group && type !== CanvasNodeType.Character && type !== CanvasNodeType.Scene && type !== CanvasNodeType.Prop && type !== CanvasNodeType.Loop;
            if (wantsPanel) setDialogNodeId(newNode.id);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, placeNewNodeAt],
    );

    const deleteNodes = useCallback(
        (ids: Set<string>) => {
            if (!ids.size) return;
            const protectedIds = new Set(nodesRef.current.filter((node) => ids.has(node.id) && isProtectedSceneBoundH3Node(node, connectionsRef.current)).map((node) => node.id));
            const allIds = new Set([...ids].filter((id) => !protectedIds.has(id)));
            if (!allIds.size) return;
            setNodes((prev) => {
                const next = prev.filter((node) => !allIds.has(node.id));
                return next.map((node) => {
                    const groupId = node.metadata?.groupId;
                    if (groupId && allIds.has(groupId)) return { ...node, metadata: { ...node.metadata, groupId: undefined } };
                    return node;
                });
            });
            setConnections((prev) => prev.filter((conn) => !allIds.has(conn.fromNodeId) && !allIds.has(conn.toNodeId)));
            setSelectedNodeIds(protectedIds);
            setSelectedConnectionId(null);
            setHoveredNodeId((current) => (current && allIds.has(current) ? null : current));
            setToolbarNodeId((current) => (current && allIds.has(current) ? null : current));
            setDialogNodeId((current) => (current && allIds.has(current) ? null : current));
            setInfoNodeId((current) => (current && allIds.has(current) ? null : current));
            setCropNodeId((current) => (current && allIds.has(current) ? null : current));
            setMaskEditNodeId((current) => (current && allIds.has(current) ? null : current));
            setAngleNodeId((current) => (current && allIds.has(current) ? null : current));
            setPreviewNodeId((current) => (current && allIds.has(current) ? null : current));
            setRunningNodeId((current) => (current && allIds.has(current) ? null : current));
            setReferencePickerNodeId((current) => (current && allIds.has(current) ? null : current));
            setExpandedBatchNodeIds((current) => new Set([...current].filter((nodeId) => !allIds.has(nodeId))));
            setContextMenu((current) => (current?.type === "node" && allIds.has(current.nodeId) ? null : current));
            cleanupCanvasFiles({ projectId, nodes: nodesRef.current.filter((node) => !allIds.has(node.id)), chatSessions });
        },
        [chatSessions, cleanupCanvasFiles, projectId],
    );

    // 把选中的多个节点按连接关系做拓扑分层排布：源点（输入）在左、汇点（输出）在右，
    // 同一层纵向堆叠。MCP 批量生成常叠在同一点，一键按数据流展开。
    const arrangeSelectedNodes = useCallback(() => {
        const selectedIds = selectedNodeIdsRef.current;
        if (selectedIds.size < 2) return;
        const selected = nodesRef.current.filter((node) => selectedIds.has(node.id));
        if (selected.length < 2) return;
        const minX = Math.min(...selected.map((node) => node.position.x));
        const minY = Math.min(...selected.map((node) => node.position.y));
        // H3 导演台节点很大，整理时排除出分层逻辑，并统一停到最右列，避免把其它节点间距撑开。
        const h3Ids = selected.filter((node) => node.type === "minimax-h3:video").map((node) => node.id);
        // 只取两端都在选择集内的边，按子图做分层（输入在左、输出在右，无连接时退回网格）。
        // normalizeSizes：把画面节点尺寸收进同一档（最大高度 ≤ 最小高度 × 2），并让输出与上游对齐同一水平线。
        const positions = computeFlowLayout({
            nodes: nodesRef.current,
            connections: connectionsRef.current,
            ids: selected.map((node) => node.id),
            scopeEdges: true,
            anchorX: minX,
            anchorY: minY,
            // 组（Group）是容器：选中组会带上它的全部成员、选中成员会带上它所属的组，整理完组框按成员包围盒重新生成。
            centerInPlace: true,
            parkAtRight: h3Ids,
            normalizeSizes: true,
        });
        const ops = [...positions.entries()].map(([id, pos]) => {
            const patch: { position: { x: number; y: number }; width?: number; height?: number } = { position: { x: pos.x, y: pos.y } };
            if (pos.width && pos.height) {
                patch.width = pos.width;
                patch.height = pos.height;
            }
            return { type: "update_node" as const, id, patch };
        });
        applyAgentOps(ops);
    }, [applyAgentOps]);

    // 右键「生成组」：把选中的多个节点装进一个新组。组不套组 —— 选中的组节点不参与，
    // 所以只有 ≥2 个普通节点被选中时菜单才显示这一项。
    const groupSelectedNodes = useCallback(() => {
        const members = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id) && node.type !== CanvasNodeType.Group);
        if (members.length < 2) return;
        applyAgentOps([{ type: "create_group", memberIds: members.map((node) => node.id) }]);
    }, [applyAgentOps]);

    // 工具栏「组」按钮：选中 ≥2 个普通节点时直接把它们装进新组（复用右键「生成组」同一套逻辑），
    // 否则维持原行为 —— 在画布中央新建一个空组。
    const addGroupNode = useCallback(() => {
        if (groupableSelectedCount >= 2) groupSelectedNodes();
        else createNode(CanvasNodeType.Group);
    }, [createNode, groupSelectedNodes, groupableSelectedCount]);

    const createGroupFromConnection = useCallback((pending: PendingConnectionCreate) => {
        if (!pending.connection) {
            const group = createCanvasNode(CanvasNodeType.Group, pending.position);
            setNodes((prev) => [...prev, group]);
            setSelectedNodeIds(new Set([group.id]));
        } else {
            const sourceNodeId = pending.connection.nodeId;
            const references = connectionsRef.current.filter((connection) => connection.toNodeId === sourceNodeId).map((connection) => connection.fromNodeId);
            const memberIds = references.length ? references : [sourceNodeId];
            applyAgentOps([{ type: "create_group", memberIds }]);
        }
        setSelectedConnectionId(null);
        setPendingConnectionCreate(null);
        setConnecting(null);
    }, [applyAgentOps, setConnecting, setNodes, setPendingConnectionCreate, setSelectedConnectionId, setSelectedNodeIds]);

    const toggleOrderedGroup = useCallback((groupId: string) => {
        setNodes((prev) => {
            const group = prev.find((item) => item.id === groupId && item.type === CanvasNodeType.Group);
            if (!group) return prev;
            if (group.metadata?.orderedGroup) {
                return prev.map((item) => {
                    if (item.id !== groupId) return item;
                    const { orderedGroup: _orderedGroup, groupSlots: _groupSlots, orderedGroupColumns: _orderedGroupColumns, ...metadata } = item.metadata || {};
                    return { ...item, metadata };
                });
            }
            const slots = orderedGroupSlots(group, prev).filter((id): id is string => typeof id === "string");
            const orderedGroup = { ...group, metadata: { ...group.metadata, orderedGroup: true, groupSlots: slots } };
            const layout = arrangeOrderedGroupMembers(orderedGroup, prev.map((item) => item.id === groupId ? orderedGroup : item));
            return prev.map((item) => {
                if (item.id === groupId) return { ...orderedGroup, position: layout.position, width: layout.width, height: layout.height, metadata: { ...orderedGroup.metadata, orderedGroupColumns: layout.columns } };
                const position = layout.members.get(item.id);
                return position ? { ...item, position } : item;
            });
        });
    }, []);

    // 组节点工具栏「整理」：把组内成员的尺寸收成相近档位（图片/视频等比缩放，宽高比不变），
    // 按视觉顺序铺进组框范围内。组框本身不动 —— 用户要的是「排列到组的范围里」。
    const arrangeGroupNodes = useCallback((node: CanvasNodeData) => {
        const group = nodesRef.current.find((item) => item.id === node.id);
        if (!group) return;
        if (group.metadata?.orderedGroup) {
            const layout = arrangeOrderedGroupMembers(group, nodesRef.current);
            setNodes((prev) => prev.map((item) => {
                if (item.id === group.id) return { ...item, position: layout.position, width: layout.width, height: layout.height, metadata: { ...item.metadata, orderedGroupColumns: layout.columns } };
                const position = layout.members.get(item.id);
                return position ? { ...item, position } : item;
            }));
            return;
        }
        const layout = arrangeGroupMembers(group, nodesRef.current);
        if (!layout.size) return;
        setNodes((prev) =>
            prev.map((item) => {
                const next = layout.get(item.id);
                return next ? { ...item, position: { x: next.x, y: next.y }, width: next.width, height: next.height } : item;
            }),
        );
    }, []);

    const createOrderedGroupCollage = useCallback(async (node: CanvasNodeData) => {
        const group = nodesRef.current.find((item) => item.id === node.id && item.type === CanvasNodeType.Group && item.metadata?.orderedGroup);
        if (!group) return;
        if (orderedGroupCollageBusyRef.current.has(group.id)) {
            message.info(t("canvas.orderedGroup.collageRunning"));
            return;
        }
        orderedGroupCollageBusyRef.current.add(group.id);
        let bitmaps: ImageBitmap[] = [];
        let collageNodeId: string | null = null;
        try {
            const members = orderedGroupSlots(group, nodesRef.current)
                .filter((id): id is string => typeof id === "string")
                .map((id) => nodesRef.current.find((item) => item.id === id))
                .filter((item): item is CanvasNodeData => Boolean(item && item.type === CanvasNodeType.Image))
                .map((item) => ({ node: item, image: canvasNodeImage(item) }))
                .filter((item): item is { node: CanvasNodeData; image: NonNullable<ReturnType<typeof canvasNodeImage>> } => Boolean(item.image));
            if (members.length < 2) throw new Error(t("canvas.orderedGroup.collageNeedTwo"));
            if (members.length > 9) throw new Error(t("canvas.orderedGroup.collageTooMany"));

            const safeTitle = (group.title || t("canvas.node.group")).replace(/[\\/:*?"<>|]/gu, "_");
            const placeholderSize = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
            const collageTitle = `${safeTitle}-${t("canvas.orderedGroup.collageSuffix")}.png`;
            const id = `image-collage-${nanoid()}`;
            collageNodeId = id;
            const placeholder: CanvasNodeData = {
                id,
                type: CanvasNodeType.Image,
                title: collageTitle,
                position: { x: group.position.x + group.width + 120, y: group.position.y + (group.height - placeholderSize.height) / 2 },
                width: placeholderSize.width,
                height: placeholderSize.height,
                metadata: { status: NODE_STATUS_LOADING, runProgress: 0, mimeType: "image/png" },
            };
            setNodes((prev) => [...prev, placeholder]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: group.id, toNodeId: id }]);
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionId(null);

            const decodedImages = await Promise.allSettled(members.map(async ({ image }) => {
                const url = await resolveImageUrl(image.storageKey, image.content || "");
                if (!url) throw new Error(t("common.imageReadFailed"));
                const response = await fetch(url);
                if (!response.ok) throw new Error(t("common.imageReadFailed"));
                return createImageBitmap(await response.blob());
            }));
            bitmaps = decodedImages.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
            const decodeFailure = decodedImages.find((result) => result.status === "rejected");
            if (decodeFailure?.status === "rejected") throw decodeFailure.reason;
            setNodes((prev) => prev.map((item) => item.id === id ? { ...item, metadata: { ...item.metadata, runProgress: 0.45 } } : item));

            const layouts: Record<number, { rows: number; columns: number }> = {
                2: { rows: 1, columns: 2 }, 3: { rows: 1, columns: 3 }, 4: { rows: 2, columns: 2 },
                5: { rows: 1, columns: 5 }, 6: { rows: 2, columns: 3 }, 7: { rows: 2, columns: 4 },
                8: { rows: 2, columns: 4 }, 9: { rows: 3, columns: 3 },
            };
            const landscapeCount = bitmaps.filter((bitmap) => bitmap.width > bitmap.height).length;
            const portraitCount = bitmaps.filter((bitmap) => bitmap.height > bitmap.width).length;
            const defaultLayout = layouts[bitmaps.length];
            const layout = landscapeCount > portraitCount
                ? { rows: defaultLayout.columns, columns: defaultLayout.rows }
                : defaultLayout;
            const { rows, columns } = layout;
            const targetShortEdge = Math.min(...bitmaps.map((bitmap) => Math.min(bitmap.width, bitmap.height)));
            const sized = bitmaps.map((bitmap) => {
                const scale = Math.min(1, targetShortEdge / Math.min(bitmap.width, bitmap.height));
                return { bitmap, width: Math.max(1, Math.round(bitmap.width * scale)), height: Math.max(1, Math.round(bitmap.height * scale)) };
            });
            const cellWidth = Math.max(...sized.map((item) => item.width));
            const cellHeight = Math.max(...sized.map((item) => item.height));
            const canvas = document.createElement("canvas");
            canvas.width = columns * cellWidth;
            canvas.height = rows * cellHeight;
            const context = canvas.getContext("2d");
            if (!context) throw new Error(t("common.imageReadFailed"));
            context.fillStyle = "#fff";
            context.fillRect(0, 0, canvas.width, canvas.height);
            sized.forEach(({ bitmap, width, height }, index) => {
                const row = Math.floor(index / columns);
                const column = index % columns;
                context.drawImage(bitmap, column * cellWidth + Math.floor((cellWidth - width) / 2), row * cellHeight + Math.floor((cellHeight - height) / 2), width, height);
            });
            setNodes((prev) => prev.map((item) => item.id === id ? { ...item, metadata: { ...item.metadata, runProgress: 0.75 } } : item));
            const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error(t("common.imageReadFailed"))), "image/png"));
            const uploaded = await uploadImage(blob);
            const size = fitNodeSize(uploaded.width, uploaded.height);
            setNodes((prev) => prev.map((item) => item.id === id ? {
                ...item,
                width: size.width,
                height: size.height,
                position: { x: placeholder.position.x, y: placeholder.position.y + (placeholder.height - size.height) / 2 },
                metadata: { ...item.metadata, ...imageMetadata(uploaded), runProgress: undefined, errorDetails: undefined },
            } : item));
            message.success(t("canvas.orderedGroup.collageCreated", { count: members.length }));
        } catch (error) {
            const errorDetails = error instanceof Error ? error.message : t("canvas.orderedGroup.collageFailed");
            if (collageNodeId) setNodes((prev) => prev.map((item) => item.id === collageNodeId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, runProgress: undefined, errorDetails } } : item));
            message.error(errorDetails);
        } finally {
            bitmaps.forEach((bitmap) => bitmap.close());
            orderedGroupCollageBusyRef.current.delete(group.id);
        }
    }, [message, setConnections, setNodes, setSelectedConnectionId, setSelectedNodeIds, t]);

    const deleteConnection = useCallback((connectionId: string) => {
        const connection = connectionsRef.current.find((item) => item.id === connectionId);
        if (connection) clearActiveImageHistory(connection.toNodeId);
        setConnections((prev) => prev.filter((conn) => conn.id !== connectionId));
        setSelectedConnectionId((current) => (current === connectionId ? null : current));
        setContextMenu((current) => (current?.type === "connection" && current.connectionId === connectionId ? null : current));
    }, [clearActiveImageHistory]);

    const handleConnectionSelect = useCallback((connectionId: string) => {
        setSelectedConnectionId(connectionId);
        setSelectedNodeIds(new Set());
        setContextMenu(null);
    }, []);
    const handleConnectionContextMenu = useCallback((event: ReactMouseEvent<SVGPathElement>, connectionId: string) => {
        setSelectedConnectionId(connectionId);
        setSelectedNodeIds(new Set());
        setContextMenu({ type: "connection", x: event.clientX, y: event.clientY, connectionId });
    }, []);

    const disconnectNodeReference = useCallback((fromNodeId: string, toNodeId: string) => {
        clearActiveImageHistory(toNodeId);
        setConnections((prev) => prev.filter((connection) => connection.fromNodeId !== fromNodeId || connection.toNodeId !== toNodeId));
    }, [clearActiveImageHistory]);

    const reorderNodeReferences = useCallback((toNodeId: string, fromNodeId: string, overNodeId: string) => {
        const formalSourceId = productionImageInput(nodesRef.current.find(node => node.id === toNodeId))?.sourceNodeId || toNodeId;
        setConnections((prev) => reorderCanvasReferenceConnections(prev, formalSourceId, fromNodeId, overNodeId));
    }, []);
    const directReferenceSourceIds = useCallback((toNodeId: string) => {
        const sourceId = productionImageInput(nodesRef.current.find(node => node.id === toNodeId))?.sourceNodeId || toNodeId;
        return new Set(connections.filter(connection => connection.toNodeId === sourceId).map(connection => connection.fromNodeId));
    }, [connections]);

    const startNodeReferenceSelection = useCallback((nodeId: string) => {
        setReferencePickerNodeId(nodeId);
        setSelectedNodeIds(new Set([nodeId]));
        setSelectedConnectionId(null);
        setDialogNodeId(null);
    }, []);

    const exitNodeReferenceSelection = useCallback(() => {
        if (!referencePickerNodeId) return;
        setSelectedNodeIds(new Set([referencePickerNodeId]));
        setDialogNodeId(referencePickerNodeId);
        setReferencePickerNodeId(null);
    }, [referencePickerNodeId]);

    // 退出（Esc / 点提示条）统一走这里：插件请求的选择态要把退出事件回抛给插件，让它清掉待填的槽位。
    const exitReferencePick = useCallback(() => {
        if (pendingVideoComparison) {
            setSelectedNodeIds(new Set([pendingVideoComparison.source.id]));
            setPendingVideoComparison(null);
            return;
        }
        if (pluginReferencePickNodeId) {
            window.dispatchEvent(new CustomEvent("canvas-reference-pick-end", { detail: { projectId, targetNodeId: pluginReferencePickNodeId } }));
            setSelectedNodeIds(new Set([pluginReferencePickNodeId]));
            setDialogNodeId(pluginReferencePickNodeId);
            setPluginReferencePickNodeId(null);
            return;
        }
        exitNodeReferenceSelection();
    }, [exitNodeReferenceSelection, pendingVideoComparison, pluginReferencePickNodeId]);

    // 插件节点点空 ref 槽 → 复用画布既有的「从画布选节点作参考」交互，而不是各插件自建一套选节点面板。
    // focusNode 声明在本 effect 之后，经 ref 转发，保持监听器只注册一次。
    const focusNodeRef = useRef<(nodeId: string, options?: { automatic: boolean }) => void>(() => {});
    useEffect(() => {
        const onRequest = (event: Event) => {
            const detail = (event as CustomEvent<{ projectId?: string; nodeId?: string }>).detail || {};
            if (detail.projectId !== projectId) return;
            const nodeId = String(detail.nodeId || "");
            const rect = containerRef.current?.getBoundingClientRect();
            if (!nodeId || !rect) return;
            const currentNodes = nodesRef.current;
            const index = selectGraphIndex(currentNodes, connectionsRef.current);
            if (!index.nodeById.has(nodeId)) return;
            // 可点候选必须让用户看得见：H3 工作台动辄占满视口，参考节点常在屏幕外，
            // 只靠顶部提示条时用户会以为点击没生效。视口内没有候选就把最近的一个带到视口内；
            // 整张画布都没有候选时明确告知，不再静默停在选节点模式。
            const candidates = currentNodes.filter((node) => node.id !== nodeId && isCanvasReferenceNode(node, currentNodes, index));
            if (!candidates.length) {
                message.warning("画布上没有可用作参考的节点（图片 / 视频 / 音频 / 角色）");
                window.dispatchEvent(new CustomEvent("canvas-reference-pick-end", { detail: { projectId, targetNodeId: nodeId } }));
                return;
            }
            const view = liveViewportRef.current;
            const centerX = (rect.width / 2 - view.x) / view.k;
            const centerY = (rect.height / 2 - view.y) / view.k;
            let nearest: { node: (typeof nodesRef.current)[number]; distance: number } | null = null;
            for (const node of candidates) {
                const distance = Math.hypot(node.position.x + node.width / 2 - centerX, node.position.y + node.height / 2 - centerY);
                if (!nearest || distance < nearest.distance) nearest = { node, distance };
            }
            setPluginReferencePickNodeId(nodeId);
            setReferencePickerNodeId(null);
            setSelectedNodeIds(new Set([nodeId]));
            setSelectedConnectionId(null);
            setDialogNodeId(null);
            setContextMenu(null);
            if (nearest) focusNodeRef.current(nearest.node.id, { automatic: true });
        };
        window.addEventListener("canvas-reference-pick-request", onRequest);
        return () => window.removeEventListener("canvas-reference-pick-request", onRequest);
    }, [projectId, selectGraphIndex]);

    const selectNodeReference = useCallback(
        (fromNodeId: string) => {
            if (!referencePickerNodeId || referenceConnectedNodeIds.has(fromNodeId)) return;
            const source = nodesRef.current.find((node) => node.id === fromNodeId);
            if (!source || !isCanvasReferenceNode(source, nodesRef.current, graphIndex)) return;
            clearActiveImageHistory(referencePickerNodeId);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId, toNodeId: referencePickerNodeId }]);
        },
        [clearActiveImageHistory, graphIndex, referenceConnectedNodeIds, referencePickerNodeId],
    );

    useEffect(() => {
        if (!refPickActive) return;
        const exit = (event: KeyboardEvent) => {
            if (!activeRef.current) return;
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            exitReferencePick();
        };
        window.addEventListener("keydown", exit, true);
        return () => window.removeEventListener("keydown", exit, true);
    }, [exitReferencePick, refPickActive]);

    const deselectCanvas = useCallback(() => {
        cancelPendingConnectionCreate();
        setSelectedNodeIds(new Set());
        setSelectedConnectionId(null);
        setContextMenu(null);
        setSelectionBox(null);
        setHoveredNodeId(null);
        setToolbarNodeId(null);
        setDialogNodeId(null);
    }, [cancelPendingConnectionCreate]);

    const clearCanvas = useCallback(() => {
        setNodes([]);
        setConnections([]);
        setInfoNodeId(null);
        setCropNodeId(null);
        setMaskEditNodeId(null);
        setAngleNodeId(null);
        setPreviewNodeId(null);
        setRunningNodeId(null);
        deselectCanvas();
        setClearConfirmOpen(false);
        cleanupCanvasFiles({ projectId, nodes: [], chatSessions: [] });
    }, [cleanupCanvasFiles, deselectCanvas, projectId]);

    const duplicateNode = useCallback((nodeId: string) => {
        const currentNodes = nodesRef.current;
        const source = currentNodes.find((node) => node.id === nodeId);
        if (!source) return;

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
    }, []);

    const copySelectedNodes = useCallback(async () => {
        const selectedIds = selectedNodeIdsRef.current;
        if (!selectedIds.size) return;

        const copiedNodes = nodesRef.current
            .filter((node) => selectedIds.has(node.id))
            .map((node) => ({
                ...node,
                position: { ...node.position },
                metadata: node.metadata ? structuredClone(node.metadata) : undefined,
            }));

        if (!copiedNodes.length) return;

        const currentNodes = nodesRef.current;
        const clipboard = {
            nodes: copiedNodes,
            connections: connectionsRef.current.filter((connection) => {
                const fromSelected = selectedIds.has(connection.fromNodeId);
                const toSelected = selectedIds.has(connection.toNodeId);
                if (fromSelected && toSelected) return true;
                if (toSelected) {
                    const input = currentNodes.find((node) => node.id === connection.fromNodeId);
                    return Boolean(input && isCanvasReferenceNode(input, currentNodes, graphIndex));
                }
                return false;
            }).map((connection) => ({ ...connection })),
        };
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
    }, [graphIndex, message, t]);

    const pasteCopiedNodes = useCallback(() => {
        const clipboard = clipboardRef.current;
        if (!clipboard?.nodes.length) return false;

        const center = getCanvasCenter();
        const bounds = clipboard.nodes.reduce(
            (acc, node) => ({
                left: Math.min(acc.left, node.position.x),
                top: Math.min(acc.top, node.position.y),
                right: Math.max(acc.right, node.position.x + node.width),
                bottom: Math.max(acc.bottom, node.position.y + node.height),
            }),
            { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
        );
        // 以剪贴板内容的整体包围盒寻位：期望在视口中心，被占用时就近挪开。
        const clipboardSize = { width: bounds.right - bounds.left, height: bounds.bottom - bounds.top };
        const placement = findFreeNodePosition({
            desired: { x: center.x - clipboardSize.width / 2, y: center.y - clipboardSize.height / 2 },
            size: clipboardSize,
            obstacles: placementObstacles(nodesRef.current),
            bounds: getViewportBounds(),
            gap: NODE_PLACEMENT_GAP,
        });
        const dx = placement.x - bounds.left;
        const dy = placement.y - bounds.top;
        const idMap = new Map<string, string>();
        const nextNodes = clipboard.nodes.map((node, index) => {
            const id = `${node.type}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`;
            idMap.set(node.id, id);
            return {
                ...node,
                id,
                title: node.title.endsWith(" Copy") ? node.title : `${node.title} Copy`,
                position: {
                    x: node.position.x + dx,
                    y: node.position.y + dy,
                },
                metadata: node.metadata ? structuredClone(node.metadata) : undefined,
            };
        });

        const pastedNodes = nextNodes.map((node) => {
            const groupId = node.metadata?.groupId;
            if (!groupId) return node;
            return { ...node, metadata: { ...node.metadata, groupId: idMap.get(groupId) } };
        });

        const currentNodes = nodesRef.current;
        const nextConnections = clipboard.connections.flatMap((connection, index) => {
            const fromIsCopied = idMap.has(connection.fromNodeId);
            const toIsCopied = idMap.has(connection.toNodeId);
            if (!fromIsCopied && !toIsCopied) return [];
            const input = fromIsCopied ? null : currentNodes.find((node) => node.id === connection.fromNodeId);
            if (!fromIsCopied && (!input || !isCanvasReferenceNode(input, currentNodes))) return [];
            // A copied node must not reconnect to an unselected downstream node,
            // including a Config node from an older clipboard payload.
            if (!toIsCopied) return [];
            const fromNodeId = idMap.get(connection.fromNodeId) || connection.fromNodeId;
            const toNodeId = idMap.get(connection.toNodeId) || connection.toNodeId;
            return [
                {
                    ...connection,
                    id: `conn-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
                    fromNodeId,
                    toNodeId,
                },
            ];
        });

        setNodes((prev) => [...prev, ...pastedNodes]);
        nodesRef.current = [...nodesRef.current, ...pastedNodes];
        setConnections((prev) => [...prev, ...nextConnections]);
        setSelectedNodeIds(new Set(pastedNodes.map((node) => node.id)));
        setSelectedConnectionId(null);
        setContextMenu(null);
        setDialogNodeId(pastedNodes[0]?.type === CanvasNodeType.Group ? null : pastedNodes[0]?.id || null);
        return true;
    }, [getCanvasCenter, getViewportBounds]);

    const resetViewport = useCallback(() => {
        commitViewport({ x: size.width / 2, y: size.height / 2, k: 1 });
        setContextMenu(null);
    }, [commitViewport, size.height, size.width]);

    const deepLinkFocusRef = useRef("");
    const animateFocus = useCallback((target: ViewportTransform) => {
        if (focusAnimRef.current) cancelAnimationFrame(focusAnimRef.current);
        const start = normalizeViewportTransform(viewportRef.current);
        const duration = 450;
        const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
        let startTime: number | null = null;
        // 先把 state 推到目标视口，让目标区域的节点进入渲染范围；
        // 动画过程本身只写 DOM，不再每帧重渲染整棵画布树。
        setViewport(target);
        const step = (now: number) => {
            if (startTime === null) startTime = now;
            const progress = Math.min((now - startTime) / duration, 1);
            const t = easeOutCubic(progress);
            const next = { x: start.x + (target.x - start.x) * t, y: start.y + (target.y - start.y) * t, k: start.k + (target.k - start.k) * t };
            if (progress < 1) applyViewportLive(next);
            else commitViewport(next);
            focusAnimRef.current = progress < 1 ? requestAnimationFrame(step) : null;
        };
        focusAnimRef.current = requestAnimationFrame(step);
    }, [applyViewportLive, commitViewport]);
    const selectCanvasNodes = useCallback((ids: Set<string>) => {
        setSelectedNodeIds(new Set(nodesRef.current.filter((node) => ids.has(node.id)).map((node) => node.id)));
        setSelectedConnectionId(null);
        setContextMenu(null);
    }, []);
    const focusNode = useCallback((nodeId: string, options?: { automatic: boolean }) => {
        if (!activeRef.current) return;
        const node = nodesRef.current.find((item) => item.id === nodeId);
        if (!node) return;
        if (!options?.automatic) {
            focusEpochRef.current++;
            const follow = useProductionFollowStore.getState();
            if (follow.presentation?.nodeId !== nodeId) follow.pause(t("productionCanvas.manualPause"));
        }
        const current = liveViewportRef.current;
        const rect = containerRef.current?.getBoundingClientRect();
        const available = rect ? { width: canvasFocusWidth(rect), height: rect.height } : size;
        const topInset = 16;
        const screen = { left: node.position.x * current.k + current.x, top: node.position.y * current.k + current.y, right: (node.position.x + node.width) * current.k + current.x, bottom: (node.position.y + node.height) * current.k + current.y };
        const target = viewportForCanvasNodes([node], { width: available.width, height: Math.max(1, available.height - topInset) });
        if (!target) return;
        selectCanvasNodes(new Set([nodeId]));
        if (screen.left >= 24 && screen.top >= topInset && screen.right <= available.width - 24 && screen.bottom <= available.height - 24) return;
        target.y += topInset;
        animateFocus(target);
    }, [animateFocus, selectCanvasNodes, size.height, size.width, projectId, t]);
    focusNodeRef.current = focusNode;
    const focusSelection = useCallback(() => {
        const target = viewportForCanvasNodes(nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id)), size);
        if (target) animateFocus(target);
    }, [animateFocus, size.height, size.width]);
    const unifySelectedNodeSizes = useCallback(() => {
        const selected = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id));
        if (selected.length < 2) return;
        const reference = selected[0];
        const selectedIds = new Set(selected.map((node) => node.id));
        const resizedGroupMembers = new Map<string, { position: Position; width: number; height: number }>();
        for (const node of selected) {
            if (node.type !== CanvasNodeType.Group || !node.metadata?.orderedGroup) continue;
            orderedGroupResizeLayout(node, { position: node.position, width: reference.width, height: reference.height }, nodesRef.current)
                .forEach((bounds, nodeId) => resizedGroupMembers.set(nodeId, bounds));
        }
        setNodes((previous) => {
            let changed = false;
            const next = previous.map((node) => {
                if (selectedIds.has(node.id)) {
                    if (node.width === reference.width && node.height === reference.height) return node;
                    changed = true;
                    return { ...node, width: reference.width, height: reference.height };
                }
                const bounds = resizedGroupMembers.get(node.id);
                if (!bounds || (node.width === bounds.width && node.height === bounds.height && node.position.x === bounds.position.x && node.position.y === bounds.position.y)) return node;
                changed = true;
                return { ...node, ...bounds };
            });
            return changed ? next : previous;
        });
    }, [setNodes]);
    const fitAllNodes = useCallback(() => {
        const target = viewportForCanvasNodes(nodesRef.current, size);
        if (target) animateFocus(target);
    }, [animateFocus, size.height, size.width]);
    // 后端默认视口 (0,0,1) 会把远处节点全部裁掉，看起来就是「节点和改动全没了」。
    // 首次加载若当前视口一个节点都看不到，自动总览一次；正常视口不介入，也不改制作跟随的语义。
    const recoveredBlankViewportRef = useRef(false);
    useEffect(() => {
        if (!projectLoaded || loadedProjectIdRef.current !== projectId || recoveredBlankViewportRef.current) return;
        const currentNodes = nodesRef.current;
        if (!currentNodes.length) return;
        const view = normalizeViewportTransform(viewportRef.current);
        const visible = currentNodes.some(node => {
            const left = Number(node.position?.x || 0) * view.k + view.x;
            const top = Number(node.position?.y || 0) * view.k + view.y;
            return left + Number(node.width || 0) * view.k > 0 && left < size.width
                && top + Number(node.height || 0) * view.k > 0 && top < size.height;
        });
        if (visible) { recoveredBlankViewportRef.current = true; return; }
        const target = viewportForCanvasNodes(currentNodes, size);
        if (!target) return;
        recoveredBlankViewportRef.current = true;
        commitViewport(target);
    }, [projectLoaded, projectId, size.width, size.height, commitViewport]);
    const openBatchRename = useCallback(() => {
        setRenameTargetIds(nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id)).map((node) => node.id));
    }, []);
    const applyBatchRename = useCallback((renames: Array<{ id: string; title: string }>) => {
        const titles = new Map(renames.map((item) => [item.id, item.title]));
        setNodes((previous) => previous.map((node) => titles.has(node.id) && titles.get(node.id) !== node.title ? { ...node, title: titles.get(node.id)! } : node));
    }, [setNodes]);

    useEffect(() => {
        const nodeId = searchParams.get("nodeId") || "";
        const requestedSegmentId = searchParams.get("segmentId") || "";
        const segmentNodeId = requestedSegmentId ? nodes.find(node => {
            const metadata = node.metadata as Record<string, unknown> | undefined;
            const segments = Array.isArray(metadata?.segments) ? metadata.segments as Array<Record<string, unknown>> : [];
            return node.type.includes("minimax-h3") && segments.some(item => String(item.id || "") === requestedSegmentId);
        })?.id || "" : "";
        const targetNodeId = nodeId || segmentNodeId;
        // A new navigation can explicitly select the same target after the user has deselected it.
        const key = `${navigationKey}:${projectId}:${targetNodeId}:${requestedSegmentId}`;
        if (!active || !projectLoaded || !targetNodeId || deepLinkFocusRef.current === key || !nodes.some((node) => node.id === targetNodeId)) return;
        deepLinkFocusRef.current = key;
        focusNode(targetNodeId, { automatic: true });
        if (requestedSegmentId) {
            const view = getPluginNodeView(projectId, targetNodeId);
            view.update({ selectedSegmentId: requestedSegmentId, h3FocusRequest: Number(view.getSnapshot().h3FocusRequest || 0) + 1 });
            h3FocusTicketRef.current = { nodeId: targetNodeId, requestId: Number(view.getSnapshot().h3FocusRequest), epoch: focusEpochRef.current };
        }
    }, [active, focusNode, navigationKey, nodes, projectId, projectLoaded, searchParams]);

    useEffect(() => () => void (focusAnimRef.current && cancelAnimationFrame(focusAnimRef.current)), []);

    useEffect(() => {
        const onFocus = (event: Event) => {
            const detail = (event as CustomEvent<{ canvasId?: string; nodeId?: string; segmentId?: string; workId?: string }>).detail;
            const follow = useProductionFollowStore.getState();
            if (!projectLoaded || detail?.canvasId !== projectId || !detail.nodeId || !follow.following || follow.target?.workId !== detail.workId) return;
            focusNode(detail.nodeId, { automatic: true });
            if (detail.segmentId) {
                const view = getPluginNodeView(projectId, detail.nodeId);
                view.update({ selectedSegmentId: detail.segmentId, h3FocusRequest: Number(view.getSnapshot().h3FocusRequest || 0) + 1 });
                h3FocusTicketRef.current = { nodeId: detail.nodeId, requestId: Number(view.getSnapshot().h3FocusRequest), epoch: focusEpochRef.current };
            }
        };
        const onPreview = (event: Event) => {
            const detail = (event as CustomEvent<{ projectId: string; nodeId: string; requestId: number }>).detail;
            const ticket = h3FocusTicketRef.current;
            if (detail?.projectId !== projectId || !ticket || detail.nodeId !== ticket.nodeId || detail.requestId !== ticket.requestId || ticket.epoch !== focusEpochRef.current) return;
            const el = Array.from(containerRef.current?.querySelectorAll<HTMLElement>("[data-node-id]") || []).find(el => el.dataset.nodeId === detail.nodeId);
            const node = nodesRef.current.find(node => node.id === detail.nodeId);
            const viewportRect = containerRef.current?.getBoundingClientRect();
            if (!el || !node || !viewportRect) return;
            const nodeRect = el.getBoundingClientRect(), k = liveViewportRef.current.k;
            if (nodeRect.width <= 0 || nodeRect.height <= 0 || k <= 0) return;
            h3FocusTicketRef.current = null;
            const topInset = 16;
            const availableWidth = canvasFocusWidth(viewportRect);
            if (nodeRect.left >= viewportRect.left + 24 && nodeRect.top >= viewportRect.top + topInset && nodeRect.right <= viewportRect.left + availableWidth - 24 && nodeRect.bottom <= viewportRect.bottom - 24) return;
            // Clip readiness may change the mounted layout; fit that whole node, not only the player.
            const target = viewportForCanvasNodes([{ ...node, width: nodeRect.width / k, height: nodeRect.height / k }], { width: availableWidth, height: Math.max(1, viewportRect.height - topInset) });
            if (target) { target.y += topInset; animateFocus(target); }
        };
        const onSelectClip = (event: Event) => {
            const detail = (event as CustomEvent<{ projectId: string; nodeId: string; segmentId: string }>).detail;
            const follow = useProductionFollowStore.getState();
            if (detail?.projectId !== projectId || !follow.following || follow.presentation?.nodeId !== detail.nodeId || !follow.presentation.segmentId || follow.presentation.segmentId === detail.segmentId) return;
            focusEpochRef.current++; follow.pause(t("productionCanvas.manualPause"));
            if (focusAnimRef.current) { cancelAnimationFrame(focusAnimRef.current); focusAnimRef.current = null; }
        };
        const onProductionSelectClip = (event: Event) => {
            const detail = (event as CustomEvent<{ projectId?: string; nodeId?: string; segmentId?: string }>).detail;
            if (detail?.projectId !== projectId || !detail.nodeId || !detail.segmentId) return;
            const node = nodesRef.current.find(item => item.id === detail.nodeId && item.type.includes("minimax-h3"));
            const segments = Array.isArray(node?.metadata?.segments) ? node.metadata.segments as Array<{ id?: string }> : [];
            if (!segments.some(segment => String(segment.id || "") === detail.segmentId)) return;
            const view = getPluginNodeView(projectId, detail.nodeId);
            const snapshot = view.getSnapshot();
            view.update({ selectedSegmentId: detail.segmentId, h3TimelineFocusRequest: Number(snapshot.h3TimelineFocusRequest || 0) + 1 });
        };
        window.addEventListener("production-focus", onFocus);
        window.addEventListener("minimax-h3-focus-preview", onPreview);
        window.addEventListener("minimax-h3-select-clip", onSelectClip);
        window.addEventListener("production-select-clip", onProductionSelectClip);
        return () => { window.removeEventListener("production-focus", onFocus); window.removeEventListener("minimax-h3-focus-preview", onPreview); window.removeEventListener("minimax-h3-select-clip", onSelectClip); window.removeEventListener("production-select-clip", onProductionSelectClip); };
    }, [projectId, projectLoaded, focusNode, animateFocus, t]);

    const setZoomScale = useCallback(
        (scale: number) => {
            focusEpochRef.current++;
            useProductionFollowStore.getState().pause(t("productionCanvas.manualPause"));
            if (focusAnimRef.current) { cancelAnimationFrame(focusAnimRef.current); focusAnimRef.current = null; }
            const nextScale = Math.min(Math.max(scale, 0.05), 5);
            const prev = normalizeViewportTransform(liveViewportRef.current);
            commitViewport({
                x: size.width / 2 - ((size.width / 2 - prev.x) / prev.k) * nextScale,
                y: size.height / 2 - ((size.height / 2 - prev.y) / prev.k) * nextScale,
                k: nextScale,
            });
            setContextMenu(null);
        },
        [commitViewport, size.height, size.width],
    );

    const undoCanvas = useCallback(() => {
        const error = undoDocument();
        if (error) void message.warning(error);
    }, [undoDocument, message]);

    const redoCanvas = useCallback(() => {
        const error = redoDocument();
        if (error) void message.warning(error);
    }, [redoDocument, message]);

    const createAndOpenProject = useCallback(async () => {
        const id = createProject(t("canvas.defaultTitle", { count: useCanvasStore.getState().projects.length + 1 }));
        const project = useCanvasStore.getState().projects.find((item) => item.id === id);
        if (!project) return message.error(t("canvas.projectPage.notFound"));
        try {
            await createBackendProject(project as unknown as Record<string, unknown>);
        } catch (error) {
            message.error(error instanceof Error ? error.message : String(error));
            return;
        }
        navigate(`/canvas/${id}`);
    }, [createProject, message, navigate, t]);

    const deleteCurrentProject = useCallback(() => {
        deleteProjects([projectId]);
        cleanupAssetImages();
        navigate("/canvas");
    }, [cleanupAssetImages, deleteProjects, navigate, projectId]);

    const exportCurrentProject = useCallback(async () => {
        if (canvasTransferBusy) return;
        const project = useCanvasStore.getState().projects.find((item) => item.id === projectId);
        if (!project) return message.error(t("canvas.projectPage.notFound"));
        const hide = message.loading(t("canvas.projectPage.exporting"), 0);
        try {
            if (await runCanvasExport([project], project.title || t("canvas.title"))) message.success(t("canvas.projectPage.exported"));
        } finally {
            hide();
        }
    }, [canvasTransferBusy, message, projectId, runCanvasExport, t]);

    const startSelectionBoxAt = useCallback(
        (clientX: number, clientY: number, additive: boolean, initialSelectedNodeIds: string[], excludeNodeIds?: string[]) => {
            const rect = containerRef.current?.getBoundingClientRect();
            if (!rect) return false;
            canvasRectRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
            const localX = clientX - rect.left;
            const localY = clientY - rect.top;
            const world = screenToCanvas(clientX, clientY);
            const nextSelectionBox: SelectionBox = {
                startWorldX: world.x,
                startWorldY: world.y,
                currentWorldX: world.x,
                currentWorldY: world.y,
                startLocalX: localX,
                startLocalY: localY,
                currentLocalX: localX,
                currentLocalY: localY,
                additive,
                initialSelectedNodeIds,
                excludeNodeIds,
            };
            selectionBoxRef.current = nextSelectionBox;
            setSelectionBox(nextSelectionBox);
            if (!additive) setSelectedNodeIds(new Set());
            setSelectedConnectionId(null);
            return true;
        },
        [screenToCanvas],
    );

    const handleCanvasMouseDown = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            setContextMenu(null);
            setNodeCreatePosition(null);
            setHoveredNodeId(null);
            setToolbarNodeId(null);
            setDialogNodeId(null);
            if (pendingConnectionCreateRef.current) cancelPendingConnectionCreate();
            if (event.button !== 0) return;
            startSelectionBoxAt(event.clientX, event.clientY, event.shiftKey, event.shiftKey ? Array.from(selectedNodeIdsRef.current) : []);
        },
        [cancelPendingConnectionCreate, startSelectionBoxAt],
    );

    // Selection-only logic shared by the bubbling drag entry point and outer capture handler.
    // Returns the single target ID after the click, or null for multi-selection or deselection, to sync the toolbar.
    const selectNodeByEvent = useCallback((event: Pick<ReactMouseEvent, "shiftKey" | "metaKey" | "ctrlKey">, nodeId: string) => {
        if (!selectedNodeIdsRef.current.has(nodeId)) window.dispatchEvent(new CustomEvent("production-manual-selection", { detail: { projectId, nodeId } }));
        const follow = useProductionFollowStore.getState();
        if (follow.presentation?.nodeId && follow.presentation.nodeId !== nodeId) {
            focusEpochRef.current++;
            follow.pause(t("productionCanvas.manualPause"));
            if (focusAnimRef.current) { cancelAnimationFrame(focusAnimRef.current); focusAnimRef.current = null; }
        }
        const production = useProductionWorkspaceStore.getState().production;
        const director = production?.draft.director;
        const asset = director && Object.entries(director.assets).find(([, value]) => value.nodeId === nodeId);
        const shotId = asset && Object.entries(director!.shotInputs).find(([, value]) => value.keyframeAssetId === asset[0])?.[0];
        const segmentId = getPluginNodeView(projectId, nodeId).getSnapshot().selectedSegmentId;
        const canvasNode = useCanvasStore.getState().projects.find(item => item.id === projectId)?.nodes.find(item => item.id === nodeId);
        const canvasSegments = Array.isArray(canvasNode?.metadata?.segments) ? canvasNode!.metadata!.segments as Array<Record<string, any>> : [];
        const clipMetadata = canvasSegments.find(item => !segmentId || item.id === segmentId);
        const clipTargetId = String(clipMetadata?.productionClipProjection?.targetId || "");
        const clip = production ? productionSegments(production).find(item => String(item.id) === clipTargetId) : undefined;
        const target = shotId ? `shot:${shotId}` : asset ? `asset:${asset[0]}` : clip ? `segment:${clip.id}` : "";
        if (!canvasHost && target && searchParams.get("target") !== target) {
            const query = new URLSearchParams(searchParams);
            query.set("target", target);
            query.delete("nodeId"); query.delete("segmentId");
            navigate({ search: query.toString() }, { replace: true });
        }
        const nextSelected = new Set(selectedNodeIdsRef.current);
        if (event.shiftKey || event.metaKey || event.ctrlKey) {
            if (nextSelected.has(nodeId)) nextSelected.delete(nodeId);
            else nextSelected.add(nodeId);
        } else if (!nextSelected.has(nodeId)) {
            nextSelected.clear();
            nextSelected.add(nodeId);
        }
        setSelectedNodeIds(nextSelected);
        const soloId = nextSelected.size === 1 && nextSelected.has(nodeId) ? nodeId : null;
        setToolbarNodeId(soloId);
        return { nextSelected, soloId };
    }, [navigate, projectId, searchParams, t]);

    // Capture-phase selection lets any inner element, including textarea or iframe, select the node and show its toolbar.
    // It only selects; body onMouseDown still starts dragging, so text selection inside editors does not drag the node.
    // Cache the capture result for the following bubbling drag handler to avoid applying shift-selection twice.
    const pendingSelectionRef = useRef<Set<string> | null>(null);
    const handleNodeSelectCapture = useCallback(
        (event: ReactMouseEvent, nodeId: string) => {
            if (event.button !== 0) return;
            const target = event.target as HTMLElement;
            if (target.closest(".cm-tooltip-autocomplete")) {
                pendingSelectionRef.current = null;
                pendingNodeClickRef.current = null;
                return;
            }
            const clickedNode = nodesRef.current.find((node) => node.id === nodeId);
            const groupId = clickedNode?.type === CanvasNodeType.Group ? clickedNode.id : clickedNode?.metadata?.groupId;
            const belongsToGroup = Boolean(groupId && nodesRef.current.some((node) => node.id === groupId && node.type === CanvasNodeType.Group));
            if ((event.ctrlKey || event.metaKey) && belongsToGroup && !target.closest("button, input, textarea, select, video, [contenteditable='true'], [data-canvas-node-panel], [data-resize-handle], [data-connection-handle]")) {
                setContextMenu(null);
                setHoveredNodeId(null);
                setSelectedConnectionId(null);
                pendingSelectionRef.current = null;
                pendingNodeClickRef.current = null;
                ctrlGroupMarqueeRef.current = {
                    nodeId,
                    groupId: groupId!,
                    clientX: event.clientX,
                    clientY: event.clientY,
                    ctrlKey: event.ctrlKey,
                    metaKey: event.metaKey,
                    shiftKey: event.shiftKey,
                    started: false,
                };
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            setContextMenu(null);
            setHoveredNodeId(null);
            setSelectedConnectionId(null);
            const { nextSelected } = selectNodeByEvent(event, nodeId);
            pendingSelectionRef.current = nextSelected;
            if (event.shiftKey || event.metaKey || event.ctrlKey || target.closest("button, input, textarea, select, [contenteditable='true'], [data-canvas-node-panel]")) {
                pendingNodeClickRef.current = null;
            } else {
                pendingNodeClickRef.current = { nodeId, clientX: event.clientX, clientY: event.clientY };
            }
        },
        [selectNodeByEvent],
    );

    const handleNodeMouseDown = useCallback(
        (event: ReactMouseEvent, nodeId: string) => {
            event.stopPropagation();
            // Capture already selected the node; this only starts dragging, with a fallback selection if capture did not run.
            const currentNodes = nodesRef.current;
            const nextSelected = pendingSelectionRef.current ?? selectNodeByEvent(event, nodeId).nextSelected;
            pendingSelectionRef.current = null;
            const dragSelection = buildCanvasNodeDragSelection(currentNodes, nextSelected);
            dragRef.current = {
                isDraggingNode: true,
                hasMoved: false,
                startX: event.clientX,
                startY: event.clientY,
                initialSelectedNodes: dragSelection.initialSelectedNodes,
                movedIds: dragSelection.movedIds,
                hasMovedGroup: dragSelection.hasMovedGroup,
                movingNodes: dragSelection.movingNodes,
                groupDropCandidates: dragSelection.groupDropCandidates,
                referenceDrag: nextSelected.size === 1 ? buildCanvasReferenceDragPayload(currentNodes.find((item) => nextSelected.has(item.id))) : undefined,
            };
            dragPreviewPositionsRef.current = EMPTY_DRAG_PREVIEW;
            writeCanvasDragPreview(projectId, EMPTY_DRAG_PREVIEW);
            nodeDraggingRef.current = true;
            setIsNodeDragging(true);
        },
        [projectId],
    );

    const applyOrderedGroupDrop = useCallback((draggedId: string, point: Position) => {
        const current = nodesRef.current;
        const dragged = current.find((item) => item.id === draggedId);
        if (!dragged || dragged.type === CanvasNodeType.Group) return false;
        const target = findOrderedGroupDrop(current, point);
        if (!target) return false;
        const { group: targetGroup, drop } = target;
        let inheritedOutputSourceId: string | undefined;
        setNodes((prev) => {
            const result = buildOrderedGroupDragCommit(prev, dragged, targetGroup.id, drop);
            inheritedOutputSourceId = result.inheritedOutputSourceId;
            return result.nodes;
        });
        if (inheritedOutputSourceId) {
            const resources = nodeResourceItems(dragged).map((resource) => ({ ...resource, mimeType: dragged.metadata?.mimeType }));
            setNodes((prev) => prev.map((node) => transferOrderedGroupH3References(node, inheritedOutputSourceId!, dragged, resources)));
            setConnections((prev) => inheritOrderedGroupOutputs(prev, inheritedOutputSourceId!, draggedId));
        }
        return true;
    }, []);

    const finishNodeDrag = useCallback(
        (clientX?: number, clientY?: number) => {
            const pendingClick = pendingNodeClickRef.current;
            pendingNodeClickRef.current = null;
            if (pendingClick && clientX != null && clientY != null && Math.abs(clientX - pendingClick.clientX) <= 3 && Math.abs(clientY - pendingClick.clientY) <= 3) {
                const clickedNode = nodesRef.current.find((node) => node.id === pendingClick.nodeId);
                const clickedDefinition = clickedNode ? getNodeDefinition(clickedNode.type) : undefined;
                if (clickedNode && clickedNode.type !== CanvasNodeType.Group && !clickedDefinition?.hidePanel) setDialogNodeId(clickedNode.id);
            }
            publishRealtimeDrag(EMPTY_DRAG_PREVIEW);
            dragFrame.cancel();
            if (!dragRef.current.isDraggingNode) return;

            const wasClick = !dragRef.current.hasMoved && dragRef.current.initialSelectedNodes.size === 1;
            const clickedNodeId = dragRef.current.initialSelectedNodes.keys().next().value as string | undefined;
            const currentViewport = viewportRef.current;
            const dragStart = { x: dragRef.current.startX, y: dragRef.current.startY };
            const dragPointer = { x: clientX ?? dragStart.x, y: clientY ?? dragStart.y };
            const { x: dx, y: dy } = canvasNodeDragOffset(dragStart, dragPointer, currentViewport.k);
            const initialPositions = dragRef.current.initialSelectedNodes;
            const previewPositions = dragPreviewPositionsRef.current;

            nodeDraggingRef.current = false;
            setIsNodeDragging(false);
            updateDropTargetGroupId(null);
            updateOrderedGroupDropPreview(null);
            const referenceDrag = dragRef.current.referenceDrag;
            const referenceTargetNodeId = dragRef.current.referenceTargetNodeId;
            if (referenceDrag && referenceTargetNodeId && clientX != null && clientY != null) {
                // 角色节点：以单条 character payload 派发，H3 端按 readCharacterGroupFromDrop + upsertCharacterGroup 建/复用组
                if ("characterImages" in referenceDrag) {
                    dispatchCanvasReferenceDrag("canvas-reference-drop", { ...referenceDrag, targetNodeId: referenceTargetNodeId, clientX, clientY });
                    dispatchCanvasReferenceDrag("canvas-reference-drag-end", { ...referenceDrag, targetNodeId: referenceTargetNodeId, clientX, clientY });
                } else {
                    dispatchCanvasReferenceDrag("canvas-reference-drop", { ...referenceDrag, targetNodeId: referenceTargetNodeId, clientX, clientY });
                    dispatchCanvasReferenceDrag("canvas-reference-drag-end", { ...referenceDrag, targetNodeId: referenceTargetNodeId, clientX, clientY });
                }
                dragPreviewPositionsRef.current = EMPTY_DRAG_PREVIEW;
                writeCanvasDragPreview(projectId, EMPTY_DRAG_PREVIEW);
            } else if (dragRef.current.hasMoved && clientX != null && clientY != null) {
                const movedIds = dragRef.current.movedIds;
                const draggedId = movedIds.size === 1 ? [...movedIds][0] : undefined;
                const draggedNode = draggedId ? nodesRef.current.find((node) => node.id === draggedId) : undefined;
                const draggedInitialPosition = draggedId ? initialPositions.get(draggedId) || draggedNode?.position : undefined;
                const pointerPoint = screenToCanvas(clientX, clientY);
                const orderedDropPoint = draggedNode && draggedInitialPosition ? orderedGroupDraggedCenter(draggedInitialPosition, { x: dx, y: dy }, draggedNode) : pointerPoint;
                const orderedHandled = draggedId ? applyOrderedGroupDrop(draggedId, orderedDropPoint) : false;
                if (!orderedHandled) setNodes((prev) => buildCanvasNodeDragCommit(prev, movedIds, initialPositions, previewPositions, { x: dx, y: dy }));
                dragPreviewPositionsRef.current = EMPTY_DRAG_PREVIEW;
                writeCanvasDragPreview(projectId, EMPTY_DRAG_PREVIEW);
            } else {
                dragPreviewPositionsRef.current = EMPTY_DRAG_PREVIEW;
                writeCanvasDragPreview(projectId, EMPTY_DRAG_PREVIEW);
            }

            dragRef.current.isDraggingNode = false;
            dragRef.current.hasMoved = false;
            dragRef.current.initialSelectedNodes = new Map();
            dragRef.current.movedIds = new Set();
            dragRef.current.hasMovedGroup = false;
            dragRef.current.movingNodes = [];
            dragRef.current.groupDropCandidates = [];
            dragRef.current.referenceDrag = undefined;
            dragRef.current.referenceTargetNodeId = undefined;
            if (wasClick && clickedNodeId) {
                const clickedNode = nodesRef.current.find((node) => node.id === clickedNodeId);
                const clickedDefinition = clickedNode ? getNodeDefinition(clickedNode.type) : undefined;
                if (clickedDefinition?.hidePanel) {
                    // Clicking a display-only plugin node selects it without opening a lower panel.
                    setDialogNodeId((current) => (current === clickedNodeId ? current : null));
                } else if (clickedNode?.type !== CanvasNodeType.Group) {
                    setDialogNodeId(clickedNodeId);
                }
            }
        },
        [applyOrderedGroupDrop, dragFrame, projectId, publishRealtimeDrag, screenToCanvas, updateDropTargetGroupId, updateOrderedGroupDropPreview],
    );

    const handleGlobalMouseMove = useCallback(
        (event: MouseEvent) => {
            const currentViewport = viewportRef.current;
            const bounds = canvasRectRef.current;
            publishRealtimeCursor(
                bounds && event.clientX >= bounds.left && event.clientX <= bounds.left + bounds.width && event.clientY >= bounds.top && event.clientY <= bounds.top + bounds.height ? screenToCanvas(event.clientX, event.clientY) : undefined,
            );

            if (dragRef.current.isDraggingNode) {
                const dragStart = { x: dragRef.current.startX, y: dragRef.current.startY };
                const dragPointer = { x: event.clientX, y: event.clientY };
                const { x: dx, y: dy } = canvasNodeDragOffset(dragStart, dragPointer, currentViewport.k);
                const pendingClick = pendingNodeClickRef.current;
                if (pendingClick && hasCanvasNodeDragMoved({ x: pendingClick.clientX, y: pendingClick.clientY }, dragPointer)) pendingNodeClickRef.current = null;
                const initialPositions = dragRef.current.initialSelectedNodes;
                if (hasCanvasNodeDragMoved(dragStart, dragPointer)) {
                    dragRef.current.hasMoved = true;
                    const follow = useProductionFollowStore.getState();
                    if (follow.presentation?.nodeId && !dragRef.current.movedIds.has(follow.presentation.nodeId)) follow.pause(t("productionCanvas.manualPause"));
                }

                const movedIds = dragRef.current.movedIds;
                const referenceDrag = dragRef.current.referenceDrag;
                const h3Target = referenceDrag ? h3DropTargetAt(event.clientX, event.clientY) : null;
                if (referenceDrag && h3Target) {
                    if (dragRef.current.referenceTargetNodeId !== h3Target.dataset.canvasRefDropTarget) {
                        if (dragRef.current.referenceTargetNodeId) dispatchCanvasReferenceDrag("canvas-reference-drag-end", { ...referenceDrag, targetNodeId: dragRef.current.referenceTargetNodeId });
                        dragRef.current.referenceTargetNodeId = h3Target.dataset.canvasRefDropTarget;
                        dispatchCanvasReferenceDrag("canvas-reference-drag-start", { ...referenceDrag, targetNodeId: h3Target.dataset.canvasRefDropTarget || "" });
                    }
                    dispatchCanvasReferenceDrag("canvas-reference-drag-over", { ...referenceDrag, targetNodeId: h3Target.dataset.canvasRefDropTarget || "", clientX: event.clientX, clientY: event.clientY });
                    dragFrame.cancel();
                    dragPreviewPositionsRef.current = EMPTY_DRAG_PREVIEW;
                    writeCanvasDragPreview(projectId, EMPTY_DRAG_PREVIEW);
                    updateDropTargetGroupId(null);
                    updateOrderedGroupDropPreview(null);
                    return;
                }
                if (referenceDrag && dragRef.current.referenceTargetNodeId) {
                    dispatchCanvasReferenceDrag("canvas-reference-drag-end", { ...referenceDrag, targetNodeId: dragRef.current.referenceTargetNodeId, clientX: event.clientX, clientY: event.clientY });
                    dragRef.current.referenceTargetNodeId = undefined;
                }
                const groupDropCandidates = {
                    hasMovedGroup: dragRef.current.hasMovedGroup,
                    movingNodes: dragRef.current.movingNodes,
                    groups: dragRef.current.groupDropCandidates,
                };
                dragFrame.schedule(() => {
                    const previewPositions = canvasNodeDragPreviewPositions(initialPositions, { x: dx, y: dy });
                    dragPreviewPositionsRef.current = previewPositions;
                    publishRealtimeDrag(previewPositions);
                    writeCanvasDragPreview(projectId, previewPositions);
                    updateDropTargetGroupId(findGroupDropTarget(movedIds, nodesRef.current, previewPositions, groupDropCandidates)?.id || null);
                    const draggedId = dragRef.current.hasMoved && movedIds.size === 1 && !groupDropCandidates.hasMovedGroup ? [...movedIds][0] : undefined;
                    const draggedNode = draggedId ? nodesRef.current.find((node) => node.id === draggedId) : undefined;
                    const initial = draggedId ? initialPositions.get(draggedId) : undefined;
                    const point = draggedNode && initial ? orderedGroupDraggedCenter(initial, { x: dx, y: dy }, draggedNode) : null;
                    const orderedTarget = point ? findOrderedGroupDrop(nodesRef.current, point) : null;
                    updateOrderedGroupDropPreview(orderedTarget && draggedId ? { groupId: orderedTarget.group.id, draggedId, drop: orderedTarget.drop } : null);
                });
                return;
            }

            if (connectingParamsRef.current && !pendingConnectionCreateRef.current) {
                scheduleConnectionPreview(event.clientX, event.clientY);
            }
        },
        [dragFrame, finishNodeDrag, projectId, publishRealtimeCursor, publishRealtimeDrag, scheduleConnectionPreview, screenToCanvas, updateOrderedGroupDropPreview],
    );

    const finishCtrlGroupMarquee = useCallback((clientX?: number, clientY?: number, cancelled = false) => {
        const gesture = ctrlGroupMarqueeRef.current;
        if (!gesture) return false;
        ctrlGroupMarqueeRef.current = null;
        if (gesture.started) {
            finishSelectionBox(clientX, clientY);
        } else if (!cancelled) {
            const { soloId } = selectNodeByEvent(gesture, gesture.nodeId);
            const clickedNode = nodesRef.current.find((node) => node.id === gesture.nodeId);
            if (soloId === gesture.nodeId && clickedNode?.type !== CanvasNodeType.Group) {
                const definition = getNodeDefinition(clickedNode?.type || "");
                if (definition?.hidePanel) setDialogNodeId(null);
                else setDialogNodeId(gesture.nodeId);
            }
        }
        return true;
    }, [finishSelectionBox, selectNodeByEvent]);

    const handleGlobalPointerMove = useCallback(
        (event: PointerEvent) => {
            const gesture = ctrlGroupMarqueeRef.current;
            if (gesture && !gesture.started && event.buttons !== 0 && (Math.abs(event.clientX - gesture.clientX) > 3 || Math.abs(event.clientY - gesture.clientY) > 3)) {
                if (startSelectionBoxAt(gesture.clientX, gesture.clientY, true, Array.from(selectedNodeIdsRef.current), [gesture.groupId])) {
                    gesture.started = true;
                    setToolbarNodeId(null);
                    setDialogNodeId(null);
                    updateSelectionPreview(event.clientX, event.clientY);
                }
            }
            scheduleSelectionPreview(event.clientX, event.clientY, event.buttons);
        },
        [scheduleSelectionPreview, startSelectionBoxAt, updateSelectionPreview],
    );

    const handleGlobalMouseUp = useCallback(
        (event: MouseEvent) => {
            finishNodeDrag(event.clientX, event.clientY);
            if (!finishCtrlGroupMarquee(event.clientX, event.clientY)) finishSelectionBox(event.clientX, event.clientY);

            if (pendingConnectionCreateRef.current) return;

            const currentConnection = connectingParamsRef.current;
            if (currentConnection) {
                flushConnectionPreview(event.clientX, event.clientY);
                const dropTarget = getConnectionDropTarget(event.clientX, event.clientY, currentConnection);
                if (dropTarget.nodeId) {
                    connectNodes(currentConnection, dropTarget.nodeId);
                    setConnecting(null);
                } else if (dropTarget.isNearNode) {
                    setConnecting(null);
                } else {
                    writeActiveConnectionPointer(projectId, screenToCanvas(event.clientX, event.clientY));
                    setPendingConnectionCreate({ connection: currentConnection, position: screenToCanvas(event.clientX, event.clientY) });
                }
            }
        },
        [connectNodes, finishCtrlGroupMarquee, finishNodeDrag, finishSelectionBox, flushConnectionPreview, getConnectionDropTarget, projectId, screenToCanvas, setConnecting],
    );

    useEffect(() => {
        const handlePointerUp = (event: PointerEvent) => {
            finishNodeDrag(event.clientX, event.clientY);
            if (!finishCtrlGroupMarquee(event.clientX, event.clientY)) finishSelectionBox(event.clientX, event.clientY);
        };
        const cancelNodeDrag = () => {
            finishNodeDrag();
            if (!finishCtrlGroupMarquee(undefined, undefined, true)) finishSelectionBox();
        };
        if (!active) { cancelNodeDrag(); setConnecting(null); return; }
        window.addEventListener("mousemove", handleGlobalMouseMove);
        window.addEventListener("mouseup", handleGlobalMouseUp);
        window.addEventListener("pointerup", handlePointerUp);
        window.addEventListener("pointercancel", cancelNodeDrag);
        window.addEventListener("blur", cancelNodeDrag);
        window.addEventListener("pointermove", handleGlobalPointerMove);
        return () => {
            window.removeEventListener("mousemove", handleGlobalMouseMove);
            window.removeEventListener("mouseup", handleGlobalMouseUp);
            window.removeEventListener("pointerup", handlePointerUp);
            window.removeEventListener("pointercancel", cancelNodeDrag);
            window.removeEventListener("blur", cancelNodeDrag);
            window.removeEventListener("pointermove", handleGlobalPointerMove);
            cancelSelectionFrame();
            if (connectionPreviewRafRef.current !== null) cancelAnimationFrame(connectionPreviewRafRef.current);
            connectionPreviewRafRef.current = null;
            connectionPreviewPointerRef.current = null;
        };
    }, [active, cancelSelectionFrame, finishCtrlGroupMarquee, finishNodeDrag, finishSelectionBox, handleGlobalMouseMove, handleGlobalPointerMove, handleGlobalMouseUp, setConnecting]);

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
                nodesRef.current = [...nodesRef.current, node];
                setNodes((prev) => [...prev, node]);
                setSelectedNodeIds(new Set([node.id]));
                setSelectedConnectionId(null);
                setDialogNodeId(null);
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

        nodesRef.current = [...nodesRef.current, newNode];
        setNodes((prev) => [...prev, newNode]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        setDialogNodeId(id);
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
    }, [getViewportBounds, message, placeNewNodeAt, t]);

    const createVideoFileNode = useCallback(async (file: File, position: Position) => {
        const video = await uploadMediaFile(file, "video");
        const size = fitNodeSize(video.width || 1280, video.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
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
        nodesRef.current = [...nodesRef.current, node];
        setNodes((prev) => [...prev, node]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
        setDialogNodeId(id);
    }, [placeNewNodeAt]);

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
        nodesRef.current = [...nodesRef.current, node];
        setNodes((prev) => [...prev, node]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionId(null);
    }, [placeNewNodeAt]);

    // 内部引用拖拽（H3 输出视频 / 侧边栏素材）落库生成节点：复用 storageKey，不重新上传。
    const createNodeFromCanvasRef = useCallback(
        (
            ref: {
                url?: string;
                dataUrl?: string;
                storageKey?: string;
                name?: string;
                type?: string;
                kind?: string;
                width?: number;
                height?: number;
                durationMs?: number;
                bytes?: number;
                mimeType?: string;
                characterAssetId?: string;
                characterName?: string;
                characterDescription?: string;
                characterImages?: Array<{ url: string; storageKey?: string; name: string; outfit: string; outfitDescription: string; width: number; height: number; bytes: number; mimeType: string }>;
                characterPrimaryIndex?: number;
                characterVoiceUrl?: string;
                characterVoiceName?: string;
                characterVoiceDescription?: string;
                characterVoiceStorageKey?: string;
                characterVoiceAssetId?: string;
                sceneAssetId?: string;
                sceneName?: string;
                sceneDescription?: string;
                sceneImage?: { url: string; storageKey?: string; name: string; width: number; height: number; bytes: number; mimeType: string };
                sceneColorCard?: { url: string; storageKey?: string; name: string; width: number; height: number; bytes: number; mimeType: string };
                sceneColorPalette?: string[];
                sceneColorCardPrompt?: string;
                voice?: string;
                voiceName?: string;
                voiceDescription?: string;
                voiceStorageKey?: string;
                voiceAssetId?: string;
            },
            position: Position,
        ) => {
            const type = ref.type || ref.kind || "image";
            // 角色资产拖入：生成 Character 节点（不展开为多张 Image）
            if (type === "character") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Character];
                const characterImages = ref.characterImages || [];
                const title = ref.characterName || ref.name || "角色";
                const id = `character-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const placement = placeNewNodeAt(position, spec);
                const voiceUrl = ref.characterVoiceUrl || ref.voice || "";
                const voiceStorageKey = ref.characterVoiceStorageKey || ref.voiceStorageKey || "";
                const voiceAssetId = ref.characterVoiceAssetId || ref.voiceAssetId || "";
                const voiceAsset = findCharacterVoiceAsset(
                    useAssetStore.getState().assets.filter((asset): asset is AudioAsset => asset.kind === "audio"),
                    { assetId: voiceAssetId, storageKey: voiceStorageKey, url: voiceUrl },
                );
                const node: CanvasNodeData = {
                    id,
                    type: CanvasNodeType.Character,
                    title,
                    position: { x: placement.x, y: placement.y },
                    width: spec.width,
                    height: spec.height,
                    metadata: {
                        status: "success",
                        characterAssetId: ref.characterAssetId,
                        characterName: ref.characterName,
                        characterDescription: ref.characterDescription,
                        characterImages,
                        characterPrimaryIndex: Math.min(Math.max(ref.characterPrimaryIndex || 0, 0), Math.max(characterImages.length - 1, 0)),
                        characterVoiceUrl: voiceUrl || voiceAsset?.data.url || undefined,
                        characterVoiceName: resolveCharacterVoiceName(ref.characterVoiceName || ref.voiceName, voiceAsset) || undefined,
                        characterVoiceDescription: ref.characterVoiceDescription || ref.voiceDescription || undefined,
                        characterVoiceStorageKey: voiceStorageKey || voiceAsset?.data.storageKey || undefined,
                        characterVoiceAssetId: voiceAssetId || voiceAsset?.id || undefined,
                    },
                };
                nodesRef.current = [...nodesRef.current, node];
                setNodes((prev) => [...prev, node]);
                setSelectedNodeIds(new Set([id]));
                setSelectedConnectionId(null);
                return;
            }
            if (type === "scene") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Scene];
                const sceneImage = ref.sceneImage;
                if (!sceneImage?.url) return;
                const id = `scene-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const placement = placeNewNodeAt(position, spec);
                const node: CanvasNodeData = {
                    id,
                    type: CanvasNodeType.Scene,
                    title: ref.sceneName || ref.name || "场景",
                    position: { x: placement.x, y: placement.y },
                    width: spec.width,
                    height: spec.height,
                    metadata: { status: "success", sceneAssetId: ref.sceneAssetId, sceneName: ref.sceneName, sceneDescription: ref.sceneDescription, sceneImage, sceneColorCard: ref.sceneColorCard, sceneColorPalette: ref.sceneColorPalette, sceneColorCardPrompt: ref.sceneColorCardPrompt },
                };
                nodesRef.current = [...nodesRef.current, node];
                setNodes((prev) => [...prev, node]);
                setSelectedNodeIds(new Set([id]));
                setSelectedConnectionId(null);
                return;
            }
            const resolvedUrl = ref.storageKey ? backendMediaUrl(ref.storageKey) : ref.url || ref.dataUrl || "";
            if (!resolvedUrl) return;
            const id = `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            if (type === "video") {
                const size = fitNodeSize(ref.width || 1280, ref.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                const placement = placeNewNodeAt(position, size);
                const node: CanvasNodeData = {
                    id,
                    type: CanvasNodeType.Video,
                    title: ref.name || "视频",
                    position: { x: placement.x, y: placement.y },
                    width: size.width,
                    height: size.height,
                    metadata: { content: resolvedUrl, storageKey: ref.storageKey, status: "success", naturalWidth: ref.width, naturalHeight: ref.height, bytes: ref.bytes, mimeType: ref.mimeType || "video/mp4", durationMs: ref.durationMs },
                };
                nodesRef.current = [...nodesRef.current, node];
                setNodes((prev) => [...prev, node]);
            } else if (type === "audio") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                const placement = placeNewNodeAt(position, spec);
                const node: CanvasNodeData = {
                    id,
                    type: CanvasNodeType.Audio,
                    title: ref.name || "音频",
                    position: { x: placement.x, y: placement.y },
                    width: spec.width,
                    height: spec.height,
                    metadata: { content: resolvedUrl, storageKey: ref.storageKey, status: "success", bytes: ref.bytes, mimeType: ref.mimeType || "audio/mpeg", durationMs: ref.durationMs },
                };
                nodesRef.current = [...nodesRef.current, node];
                setNodes((prev) => [...prev, node]);
            } else {
                const size = fitNodeSize(ref.width || 512, ref.height || 512);
                const placement = placeNewNodeAt(position, size);
                const node: CanvasNodeData = {
                    id,
                    type: CanvasNodeType.Image,
                    title: ref.name || "图片",
                    position: { x: placement.x, y: placement.y },
                    width: size.width,
                    height: size.height,
                    metadata: { content: resolvedUrl, storageKey: ref.storageKey, status: "success", naturalWidth: ref.width, naturalHeight: ref.height, bytes: ref.bytes, mimeType: ref.mimeType || "image/png" },
                };
                nodesRef.current = [...nodesRef.current, node];
                setNodes((prev) => [...prev, node]);
            }
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionId(null);
            setDialogNodeId(id);
        },
        [placeNewNodeAt],
    );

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
        [placeNewNodeAt, t],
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
        const handleKeyDown = (event: KeyboardEvent) => {
            if (!activeRef.current) return;
            const target = event.target instanceof Element ? event.target : null;
            // Portal tools own their keyboard input, including buttons in drawer headers.
            // Do not let undo/delete/copy mutate the canvas behind the open tool.
            if (target?.closest(".canvas-blocking-overlay")) return;
            if (event.defaultPrevented || target?.closest(".ant-dropdown,.ant-popover,.ant-modal,.ant-drawer")) return;
            const key = event.key.toLowerCase();
            const isModifierShortcut = event.metaKey || event.ctrlKey;
            // 焦点在富文本编辑器（contenteditable / 标记 shortcuts-ignore 的容器，如 H3 主提示词）
            // 但未选中任何文本时，Ctrl/Cmd+C 放行为「复制节点」：否则点完节点（焦点落进编辑器）
            // 再按 Ctrl+C 会毫无反应。有选中文本时仍走浏览器默认复制文本；输入框内永不回落。
            const editorCopyFallback = isModifierShortcut && !event.altKey && key === "c" && !window.getSelection()?.toString() && Boolean(target?.closest("[contenteditable='true'],[data-canvas-shortcuts-ignore]"));
            const navigationAllowed = !event.defaultPrevented && !event.isComposing && event.keyCode !== 229
                && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement)
                && !target?.closest("[contenteditable='true'],[data-canvas-shortcuts-ignore],.ant-modal,[role='combobox'],video,audio");
            if (navigationAllowed && isModifierShortcut && !event.altKey && !event.shiftKey && key === "k") {
                event.preventDefault();
                if (!event.repeat) useCanvasSidePanelStore.getState().focusNodeSearch();
                return;
            }
            if (navigationAllowed && !isModifierShortcut && !event.altKey && key === "f") {
                event.preventDefault();
                if (!event.repeat) { if (event.shiftKey) fitAllNodes(); else focusSelection(); }
                return;
            }

            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || (target?.closest("[contenteditable='true'],[data-canvas-no-zoom],[data-canvas-shortcuts-ignore]") && !editorCopyFallback))
                return;

            if (isModifierShortcut && key === "c" && window.getSelection()?.toString()) return;


            if (isModifierShortcut && !event.altKey && key === "z") {
                event.preventDefault();
                if (event.shiftKey) redoCanvas();
                else undoCanvas();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "y") {
                event.preventDefault();
                redoCanvas();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "a") {
                event.preventDefault();
                setSelectedNodeIds(new Set(nodesRef.current.map((node) => node.id)));
                setSelectedConnectionId(null);
                setContextMenu(null);
                setSelectionBox(null);
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "c") {
                event.preventDefault();
                copySelectedNodes();
                return;
            }

            if (event.key === "Delete" || event.key === "Backspace") {
                if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || isModifierShortcut || event.altKey) return;
                if (selectedConnectionId) {
                    event.preventDefault();
                    deleteConnection(selectedConnectionId);
                } else if (event.key === "Delete" && selectedNodeIdsRef.current.size) {
                    event.preventDefault();
                    const selected = selectedNodeIdsRef.current;
                    const deletableIds = new Set(nodesRef.current.filter((node) => selected.has(node.id) && !isProtectedSceneBoundH3Node(node, connectionsRef.current)).map((node) => node.id));
                    if (deletableIds.size) {
                        deleteNodes(deletableIds);
                        setSelectedNodeIds(new Set([...selected].filter((id) => !deletableIds.has(id))));
                    }
                }
                return;
            }

            if (event.key === "Escape") {
                if (connectingParamsRef.current || pendingConnectionCreateRef.current) event.preventDefault();
                setSelectedNodeIds(new Set());
                setSelectedConnectionId(null);
                setContextMenu(null);
                setNodeCreatePosition(null);
                setSelectionBox(null);
                setConnecting(null);
                setHoveredNodeId(null);
                setToolbarNodeId(null);
                setDialogNodeId(null);
                setInfoNodeId(null);
                setCropNodeId(null);
                setMaskEditNodeId(null);
                setPendingConnectionCreate(null);
            }
        };

        const handleWindowBlur = () => {
            localMultiClipboardFallbackRef.current = false;
        };
        window.addEventListener("paste", handlePaste);
        window.addEventListener("keydown", handleKeyDown);
        window.addEventListener("blur", handleWindowBlur);
        return () => {
            window.removeEventListener("paste", handlePaste);
            window.removeEventListener("keydown", handleKeyDown);
            window.removeEventListener("blur", handleWindowBlur);
        };
    }, [copySelectedNodes, deleteConnection, deleteNodes, message, pasteCopiedNodes, pasteEventClipboard, pasteSystemClipboard, redoCanvas, selectedConnectionId, setConnecting, undoCanvas, fitAllNodes, focusSelection, t]);

    const handleConnectStart = useCallback(
        (event: ReactMouseEvent, nodeId: string, handleType: "source" | "target") => {
            event.stopPropagation();
            const rect = containerRef.current?.getBoundingClientRect();
            if (rect) canvasRectRef.current = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
            writeActiveConnectionPointer(projectId, screenToCanvas(event.clientX, event.clientY));
            setConnecting({ nodeId, handleType });
            connectionTargetNodeIdRef.current = null;
            setConnectionTargetNodeId(null);
            setSelectedConnectionId(null);
        },
        [projectId, screenToCanvas, setConnecting],
    );

    const handleNodeResize = useCallback(
        (nodeId: string, width: number, height: number, position?: Position) => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            if (!node) return;
            const bounds = { width, height, position: position || node.position };
            const next = new Map(resizePreviewBoundsRef.current);
            next.set(nodeId, bounds);
            if (node.type === CanvasNodeType.Group && node.metadata?.orderedGroup) {
                orderedGroupResizeLayout(node, bounds, nodesRef.current).forEach((memberBounds, memberId) => next.set(memberId, memberBounds));
            }
            resizePreviewBoundsRef.current = next;
            writeCanvasResizePreview(projectId, next);
        },
        [projectId],
    );

    const handleNodeResizeStart = useCallback(
        (nodeId: string) => {
            resizePreviewBoundsRef.current = EMPTY_RESIZE_PREVIEW;
            writeCanvasResizePreview(projectId, EMPTY_RESIZE_PREVIEW);
            setIsNodeResizing(true);
        },
        [projectId],
    );
    const handleNodeResizeEnd = useCallback(
        (nodeId: string, boundsOverride?: CanvasResizePreviewBounds) => {
            const previewBounds = boundsOverride || resizePreviewBoundsRef.current.get(nodeId);
            // 只有用户拖拽（没有自动适配传入的 bounds）才把尺寸记为用户选择；
            // 换图自动适配也会调用这里，不能反过来覆盖这个标记。
            const manualResize = !boundsOverride;
            if (previewBounds) {
                setNodes((prev) => {
                    const resizedNode = prev.find((node) => node.id === nodeId);
                    if (!resizedNode) return prev;
                    const markUserSized = manualResize && !resizedNode.metadata?.userSized && isAspectLockedImageNode(resizedNode);
                    const withPreviewBounds = (node: CanvasNodeData) => ({
                        ...node,
                        ...previewBounds,
                        ...(markUserSized ? { metadata: { ...node.metadata, userSized: true } } : {}),
                    });
                    if (!resizedNode.metadata?.orderedGroup || resizedNode.type !== CanvasNodeType.Group) return prev.map((node) => (node.id === nodeId ? withPreviewBounds(node) : node));
                    const memberBounds = orderedGroupResizeLayout(resizedNode, previewBounds, prev);
                    return prev.map((node) => {
                        if (node.id === nodeId) return withPreviewBounds(node);
                        const bounds = memberBounds.get(node.id);
                        return bounds ? { ...node, ...bounds } : node;
                    });
                });
            }
            resizePreviewBoundsRef.current = EMPTY_RESIZE_PREVIEW;
            writeCanvasResizePreview(projectId, EMPTY_RESIZE_PREVIEW);
            setIsNodeResizing(false);
        },
        [projectId],
    );

    const toggleNodeFreeResize = useCallback((nodeId: string) => {
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                const freeResize = !node.metadata?.freeResize;
                if (freeResize || node.type !== CanvasNodeType.Image) return { ...node, metadata: { ...node.metadata, freeResize } };
                const ratio = (node.metadata?.naturalWidth || node.width) / (node.metadata?.naturalHeight || node.height || 1);
                const height = node.width / ratio;
                return { ...node, height, position: { x: node.position.x, y: node.position.y + node.height / 2 - height / 2 }, metadata: { ...node.metadata, freeResize } };
            }),
        );
    }, []);

    const handleNodeTitleChange = useCallback((nodeId: string, title: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, title } : node)));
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
                    ...(target ? { content: target.url, storageKey: target.storageKey,
                        naturalWidth: target.width, naturalHeight: target.height,
                        bytes: target.bytes, mimeType: target.mimeType } : {}),
                },
            };
        }));
    }, []);

    /**
     * 角色节点：新增一套造型。追加一个只有占位 id 的空槽并把「生成替换目标」指向它。
     * 之后用户用提示词生成，结果回来时后端 entityNodeImageUpdates 发现该槽没有媒体，
     * 就地填充而不是覆盖已有造型，从而得到新造型。
     */
    const switchCharacterOutfitVersion = useCallback((nodeId: string, outfitIndex: number, versionIndex: number) => {
        setNodes((prev) => prev.map((node) => {
            if (node.id !== nodeId || node.type !== CanvasNodeType.Character) return node;
            const images = Array.isArray(node.metadata?.characterImages) ? [...node.metadata.characterImages] : [];
            const cur = images[outfitIndex];
            if (!cur) return node;
            const hist = Array.isArray((cur as any).history) ? [...(cur as any).history] : [];
            if (versionIndex < 0 || versionIndex >= hist.length) return node;
            const chosen = hist[versionIndex];
            const newHistory = [...hist.slice(0, versionIndex), ...hist.slice(versionIndex + 1)];
            if (cur.storageKey || cur.url) newHistory.push({ storageKey: cur.storageKey, url: cur.url, mimeType: cur.mimeType, width: cur.width, height: cur.height, bytes: cur.bytes, outfit: cur.outfit, name: cur.name, replacedAt: new Date().toISOString() });
            images[outfitIndex] = { ...cur, ...chosen, history: newHistory };
            return { ...node, metadata: { ...node.metadata, characterImages: images, characterPrimaryIndex: outfitIndex, characterGenerationTargetIndex: outfitIndex } };
        }));
    }, []);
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
    }, []);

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
                            content: primary?.url,
                            storageKey: primary?.storageKey,
                            naturalWidth: primary?.width,
                            naturalHeight: primary?.height,
                            bytes: primary?.bytes,
                            mimeType: primary?.mimeType,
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
    }, [message, projectId]);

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
    }, []);

    const handleConfigNodeChange = useCallback((nodeId: string, patch: Partial<CanvasNodeData["metadata"]>) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? applyNodeConfigPatch(node, patch) : node)));
    }, []);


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
    }, [message, t]);

    const captureVideoNodeFrame = useCallback(
        async (nodeId: string, position: VideoFramePosition) => {
            setContextMenu(null);
            const node = nodesRef.current.find((item) => item.id === nodeId);
            const video = Array.from(containerRef.current!.querySelectorAll<HTMLVideoElement>("video[data-canvas-video]")).find((item) => item.dataset.canvasVideo === nodeId);
            if (node?.type !== CanvasNodeType.Video || !node.metadata?.content || !video) return message.error(t("canvas.videoFrames.failed"));
            try {
                const image = await uploadImage(await captureVideoFrame(node.metadata.content, position, video.currentTime));
                const size = fitNodeSize(image.width, image.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                const id = nanoid();
                const x = node.position.x + node.width + 96;
                let y = node.position.y + node.height / 2 - size.height / 2;
                while (nodesRef.current.some((item) => item.id !== node.id && item.position.x < x + size.width && item.position.x + item.width > x && item.position.y < y + size.height && item.position.y + item.height > y)) y += size.height + 24;
                const child: CanvasNodeData = {
                    id,
                    type: CanvasNodeType.Image,
                    title: t(`canvas.videoFrames.${position}Title`, { name: node.title || t("assets.kinds.video") }),
                    position: { x, y },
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
        [message, t],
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
                        setKeyframeProgress(ratio);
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
                // 用 fitNodeSize 而不是 NODE_DEFAULT_SIZE：后者是按节点类型分支的联合类型，拿不到数值。
                const cell = fitNodeSize(result.width, result.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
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
                setKeyframeProgress(0);
            }
        },
        [extractingKeyframeNodeId, message, projectId, t],
    );

    const assetSaveRequests = useRef(new Map<string, Promise<string>>());
    const [savingAssetNodes, setSavingAssetNodes] = useState<Set<string>>(() => new Set());
    const saveCanvasAsset = useCallback(async (node: CanvasNodeData, input: Parameters<typeof addAsset>[0]) => {
        const key = `${projectId}:${node.id}`;
        const pending = assetSaveRequests.current.get(key);
        if (pending) return pending;
        setSavingAssetNodes(current => new Set(current).add(key));
        const hideLoading = message.loading(t("canvas.sharedLibrary.saving"), 0);
        const job = (async () => {
            if (!input.dramaId) { if (input.id) { await useAssetStore.getState().updateAsset(input.id, input); return input.id; } return addAsset(input); }
            await flushCanvasProjectBeforeGeneration(projectId!);
            const ref = node.metadata?.sharedAssetReference as SharedAssetReference | undefined;
            const previous = useAssetStore.getState().assets.find(asset => asset.id === ref?.assetId || asset.id === node.metadata?.sharedLibraryAssetId || (asset.id === input.id && asset.dramaId === input.dramaId) || (asset.dramaId === input.dramaId && asset.metadata?.projectId === projectId && asset.metadata?.nodeId === node.id && (node.type !== CanvasNodeType.Config || (asset.data as Record<string, unknown>).storageKey === (input.data as Record<string, unknown>).storageKey)));
            const now = new Date().toISOString();
            const asset = { ...previous, ...input, tags: previous?.tags || input.tags, folderId: previous?.folderId ?? input.folderId, note: previous?.note ?? input.note,
                title: node.type === CanvasNodeType.Config ? input.title : node.title || input.title, id: previous?.id || nanoid(), createdAt: previous?.createdAt || now, updatedAt: now,
                metadata: { ...previous?.metadata, ...input.metadata, projectId, nodeId: node.id } } as Asset;
            const command = { operationId: nanoid(), canvasSource: { projectId: projectId!, nodeId: node.id } };
            try { return (await saveLibraryAsset(asset, command)).id; }
            catch (error) {
                if (!(error instanceof BackendApiError) || error.details.code !== "FIELD_CONFLICT") throw error;
                return await new Promise<string>((resolve, reject) => {
                    modal.confirm({ title: t("canvas.sharedLibrary.conflictTitle"), content: t("canvas.sharedLibrary.conflictDescription"), okText: t("canvas.sharedLibrary.useLocal"), cancelText: t("canvas.sharedLibrary.keepDraft"),
                        onOk: async () => { try { resolve((await saveLibraryAsset(asset, { ...command, operationId: nanoid(), resolveConflicts: "local" })).id); } catch (failure) { reject(failure); } },
                        onCancel: () => reject(error) });
                });
            }
        })().finally(() => {
            assetSaveRequests.current.delete(key);
            setSavingAssetNodes(current => { const next = new Set(current); next.delete(key); return next; });
            hideLoading();
        });
        assetSaveRequests.current.set(key, job);
        return job;
    }, [addAsset, message, modal, projectId, t]);

    const discardSharedAssetEdits = useCallback(async (node: CanvasNodeData) => {
        const ref = node.metadata?.sharedAssetReference as SharedAssetReference | undefined;
        if (!ref) return;
        try {
            await flushCanvasProjectBeforeGeneration(projectId!);
            const result = await updateBackendAsset(ref.assetId, {}, { operationId: nanoid(), canvasSource: { projectId: projectId!, nodeId: node.id }, discardLocal: true });
            acceptLibraryAsset(result.asset as unknown as Asset);
            message.success(t("canvas.sharedLibrary.discarded"));
        } catch (error) { message.error(libraryErrorText(error)); }
    }, [projectId, message, t]);

    const saveNodeAsset = useCallback(
        async (node: CanvasNodeData) => {
            const isSmartGenerationNode = node.type === CanvasNodeType.Config && node.metadata?.smart === true;
            const outputType = isSmartGenerationNode ? node.metadata?.generationMode || "image" : node.type;
            if (outputType === CanvasNodeType.Text) {
                const content = node.metadata?.content?.trim();
                if (!content) return message.error(t("canvas.projectPage.noTextToSave"));
                const dramaId = await getCurrentCanvasDramaId();
                await saveCanvasAsset(node, { kind: "text", title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasText"), coverUrl: "", tags: [], dramaId, source: "Canvas", data: { content }, metadata: { source: "canvas", nodeId: node.id } });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (outputType === CanvasNodeType.Video) {
                if (!node.metadata?.content) return message.error(t("canvas.projectPage.noVideoToSave"));
                const dramaId = await getCurrentCanvasDramaId();
                await saveCanvasAsset(node, {
                    kind: "video",
                    title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasVideo"),
                    coverUrl: "",
                    tags: [],
                    dramaId,
                    source: "Canvas",
                    data: { url: node.metadata.content, storageKey: node.metadata.storageKey, width: node.width, height: node.height, bytes: node.metadata.bytes || 0, mimeType: node.metadata.mimeType || "video/mp4" },
                    metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
                });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (outputType === CanvasNodeType.Audio) {
                if (!node.metadata?.content) return message.error(t("canvas.projectPage.noImageToSave"));
                const dramaId = await getCurrentCanvasDramaId();
                await saveCanvasAsset(node, {
                    kind: "audio",
                    title: node.metadata?.prompt?.slice(0, 24) || "画布音频",
                    coverUrl: "",
                    tags: [],
                    dramaId,
                    source: "Canvas",
                    data: { url: node.metadata.content, storageKey: node.metadata.storageKey, bytes: node.metadata.bytes || 0, mimeType: node.metadata.mimeType || "audio/mpeg", durationMs: node.metadata.durationMs },
                    metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
                });
                message.success(t("common.addedToAssets"));
                return;
            }
            if (node.type === CanvasNodeType.Prop) {
                const image = propNodeAssetImage(node);
                if (!image) return message.error(t("canvas.projectPage.noImageToSave"));
                const dramaId = await getCurrentCanvasDramaId();
                const existing = useAssetStore.getState().assets.find(asset => asset.kind === "image"
                    && asset.metadata?.projectId === projectId && asset.metadata?.nodeId === node.id);
                const dataUrl = image.storageKey ? "" : image.url || "";
                await saveCanvasAsset(node, {
                    kind: "image", title: (node.metadata?.propName || node.title || t("canvas.projectPage.canvasImage")).trim(),
                    coverUrl: image.storageKey ? backendMediaUrl(image.storageKey) : image.url || "", tags: existing?.tags || [], dramaId, source: "Canvas",
                    data: { dataUrl, storageKey: image.storageKey, width: image.width || node.width, height: image.height || node.height, bytes: image.bytes || getDataUrlByteSize(dataUrl), mimeType: image.mimeType || "image/png" },
                    note: node.metadata?.propDescription || existing?.note || undefined,
                    metadata: { source: "canvas", projectId, nodeId: node.id, propDescription: node.metadata?.propDescription || "" }, ...(existing ? { id: existing.id } : {}),
                });
                message.success(t("common.addedToAssets"));
                return;
            }
            const sourceImage = canvasNodePrimaryImage(node);
            if (!sourceImage) return message.error(t("canvas.projectPage.noImageToSave"));
            const dramaId = await getCurrentCanvasDramaId();
            const dataUrl = sourceImage.storageKey ? "" : sourceImage.content;
            await saveCanvasAsset(node, {
                kind: "image",
                title: node.metadata?.prompt?.slice(0, 24) || t("canvas.projectPage.canvasImage"),
                coverUrl: sourceImage.storageKey ? backendMediaUrl(sourceImage.storageKey) : sourceImage.content,
                tags: [],
                dramaId,
                source: "Canvas",
                data: {
                    dataUrl,
                    storageKey: sourceImage.storageKey,
                    width: sourceImage.naturalWidth || node.width,
                    height: sourceImage.naturalHeight || node.height,
                    bytes: sourceImage.bytes || getDataUrlByteSize(dataUrl),
                    mimeType: sourceImage.mimeType || "image/png",
                },
                metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
            });
            message.success(t("common.addedToAssets"));
        },
        [saveCanvasAsset, getCurrentCanvasDramaId, message, t],
    );

    // 从图片节点创建角色节点，把原图作为 character.images 的第一张 outfit（主图），
    // 原 metadata 里的 prompt 作为 description；图片源节点继续保留。
    const convertImageNodeToCharacter = useCallback(
        (node: CanvasNodeData) => {
            if (!isImageConversionSource(node) || !canvasNodePrimaryImage(node)) {
                message.warning(t("canvas.character.convertNoImage"));
                return;
            }
            const convertedId = nanoid();
            const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Character];
            setNodes((prev) => {
                const item = prev.find(candidate => candidate.id === node.id);
                if (!item) return prev;
                const itemMetadata = item.metadata;
                const sourceImage = canvasNodePrimaryImage(item);
                if (!isImageConversionSource(item) || !itemMetadata || !sourceImage) return prev;
                const convertedMetadata = convertedAssetNodeMetadata(itemMetadata);
                const title = item.title || t("canvas.nodeTypes.character");
                return [...prev, {
                    ...item,
                    id: convertedId,
                    type: CanvasNodeType.Character,
                    title,
                    position: convertedAssetNodePosition(item, prev, spec.width, spec.height),
                    width: spec.width,
                    height: spec.height,
                    metadata: {
                        ...convertedMetadata,
                        status: NODE_STATUS_SUCCESS,
                        characterAssetId: undefined,
                        characterName: title,
                        characterDescription: typeof item.metadata?.prompt === "string" ? item.metadata.prompt : "",
                        characterImages: [
                            {
                                url: sourceImage.content || (sourceImage.storageKey ? backendMediaUrl(sourceImage.storageKey) : ""),
                                storageKey: sourceImage.storageKey,
                                name: title || "image",
                                outfit: "",
                                outfitDescription: "",
                                width: sourceImage.naturalWidth || item.width,
                                height: sourceImage.naturalHeight || item.height,
                                bytes: sourceImage.bytes || 0,
                                mimeType: sourceImage.mimeType || "image/png",
                            },
                        ],
                        characterPrimaryIndex: 0,
                    },
                }];
            });
            setSelectedNodeIds(new Set([convertedId]));
            message.success(t("canvas.character.converted"));
        },
        [message, setNodes, setSelectedNodeIds, t],
    );

    const convertImageNodeToScene = useCallback(
        (node: CanvasNodeData) => {
            if (!isImageConversionSource(node) || !canvasNodePrimaryImage(node)) {
                message.warning(t("canvas.scene.convertNoImage"));
                return;
            }
            const convertedId = nanoid();
            const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Scene];
            setNodes((prev) => {
                const item = prev.find(candidate => candidate.id === node.id);
                if (!item) return prev;
                const itemMetadata = item.metadata;
                const sourceImage = canvasNodePrimaryImage(item);
                if (!isImageConversionSource(item) || !itemMetadata || !sourceImage) return prev;
                const convertedMetadata = convertedAssetNodeMetadata(itemMetadata);
                const title = item.title || t("canvas.nodeTypes.scene");
                return [...prev, {
                    ...item,
                    id: convertedId,
                    type: CanvasNodeType.Scene,
                    title,
                    position: convertedAssetNodePosition(item, prev, spec.width, spec.height),
                    width: spec.width,
                    height: spec.height,
                    metadata: {
                        ...convertedMetadata,
                        status: NODE_STATUS_SUCCESS,
                        sceneAssetId: undefined,
                        sceneName: title,
                        sceneDescription: typeof item.metadata?.prompt === "string" ? item.metadata.prompt : "",
                        sceneImage: {
                            url: sourceImage.content || (sourceImage.storageKey ? backendMediaUrl(sourceImage.storageKey) : ""),
                            storageKey: sourceImage.storageKey,
                            name: title || "image",
                            width: sourceImage.naturalWidth || item.width,
                            height: sourceImage.naturalHeight || item.height,
                            bytes: sourceImage.bytes || 0,
                            mimeType: sourceImage.mimeType || "image/png",
                        },
                        sceneColorCard: undefined,
                        sceneColorPalette: undefined,
                        sceneColorCardPrompt: undefined,
                    },
                }];
            });
            setSelectedNodeIds(new Set([convertedId]));
            message.success(t("canvas.scene.converted"));
        },
        [message, setNodes, setSelectedNodeIds, t],
    );

    const convertImageNodeToProp = useCallback((node: CanvasNodeData) => {
        const converted = convertImageToPropNode(node);
        if (!converted) { message.warning(t("canvas.prop.convertNoImage")); return; }
        const convertedId = nanoid();
        setNodes(prev => {
            const source = prev.find(item => item.id === node.id);
            const currentConversion = source && convertImageToPropNode(source);
            if (!source || !currentConversion) return prev;
            return [...prev, {
                ...currentConversion,
                id: convertedId,
                position: convertedAssetNodePosition(source, prev, currentConversion.width, currentConversion.height),
                metadata: convertedAssetNodeMetadata(currentConversion.metadata),
            }];
        });
        setSelectedNodeIds(new Set([convertedId]));
        message.success(t("canvas.prop.converted"));
    }, [message, setNodes, setSelectedNodeIds, t]);

    // 把拖入的资源（图片/音频）落到角色节点上：图片 -> outfit，音频 -> 声线。
    const dropOnCharacterNode = useCallback((node: CanvasNodeData, ref: { url: string; type: "image" | "audio"; name?: string; storageKey?: string; mimeType?: string }) => {
        if (node.type !== CanvasNodeType.Character) return;
        setNodes((prev) =>
            prev.map((item) => {
                if (item.id !== node.id) return item;
                if (ref.type === "image") {
                    const images = item.metadata?.characterImages || [];
                    const nextImage: NonNullable<NonNullable<CanvasNodeData["metadata"]>["characterImages"]>[number] = {
                        url: ref.url,
                        storageKey: ref.storageKey,
                        name: ref.name || `outfit-${images.length + 1}`,
                        outfit: "",
                        outfitDescription: "",
                        width: 0,
                        height: 0,
                        bytes: 0,
                        mimeType: ref.mimeType || "image/*",
                    };
                    return {
                        ...item,
                        metadata: { ...item.metadata, characterImages: [...images, nextImage] },
                    };
                }
                return {
                    ...item,
                    metadata: {
                        ...item.metadata,
                        characterVoiceUrl: ref.url,
                        characterVoiceName: ref.name,
                        characterVoiceStorageKey: ref.storageKey,
                        characterVoiceAssetId: undefined,
                    },
                };
            }),
        );
    }, []);

    // 双击角色节点：记录要编辑的节点 id，触发 CharacterNodeEditModal。
    const openCharacterEditor = useCallback((node: CanvasNodeData) => {
        if (node.type !== CanvasNodeType.Character) return;
        setCharacterImagePickerActive(false);
        setCharacterCanvasImagePick(null);
        setCharacterEditNodeId(node.id);
    }, []);

    const closeCharacterEditor = useCallback(() => {
        setCharacterImagePickerActive(false);
        setCharacterEditNodeId(null);
    }, []);

    const startCharacterImageSelection = useCallback(() => {
        if (!characterEditNodeId) return;
        setCharacterImagePickerActive(true);
        setSelectedNodeIds(new Set([characterEditNodeId]));
        setSelectedConnectionId(null);
        setDialogNodeId(null);
    }, [characterEditNodeId]);

    const exitCharacterImageSelection = useCallback(() => {
        setCharacterImagePickerActive(false);
        if (characterEditNodeId) setSelectedNodeIds(new Set([characterEditNodeId]));
    }, [characterEditNodeId]);

    const selectCharacterCanvasImage = useCallback(
        (sourceNodeId: string) => {
            const source = nodesRef.current.find((node) => node.id === sourceNodeId);
            const resource = source ? nodeResourceItems(source).find((item) => item.kind === "image" && item.url) : undefined;
            if (!source || !resource?.url) return;
            setCharacterCanvasImagePick({
                id: nanoid(),
                image: {
                    url: resource.storageKey ? backendMediaUrl(resource.storageKey) : resource.url,
                    storageKey: resource.storageKey,
                    name: source.title || t("canvas.configNode.image"),
                    outfit: "",
                    outfitDescription: "",
                    width: source.metadata?.naturalWidth || source.width,
                    height: source.metadata?.naturalHeight || source.height,
                    bytes: source.metadata?.bytes || 0,
                    mimeType: source.metadata?.mimeType || "image/png",
                    ...(source.type === CanvasNodeType.Config && source.metadata?.smart === true && (source.metadata.generationMode || "image") === "image"
                        ? { sourceNodeId: source.id } : {}),
                },
            });
            setCharacterImagePickerActive(false);
        },
        [t],
    );

    const exitSceneImageSelection = useCallback(() => {
        setSceneImagePickerActive(null);
        if (sceneEditNodeId) setSelectedNodeIds(new Set([sceneEditNodeId]));
    }, [sceneEditNodeId]);

    const selectSceneCanvasImage = useCallback((sourceNodeId: string) => {
        if (!sceneImagePickerActive) return;
        const source = nodesRef.current.find((node) => node.id === sourceNodeId);
        const resource = source ? nodeResourceItems(source).find((item) => item.kind === "image" && item.url) : undefined;
        if (!source || !resource?.url) return;
        setSceneCanvasImagePick({
            id: nanoid(),
            slot: sceneImagePickerActive,
            image: {
                url: resource.storageKey ? backendMediaUrl(resource.storageKey) : resource.url,
                storageKey: resource.storageKey,
                name: source.title || t("canvas.scene.image"),
                width: source.metadata?.naturalWidth || source.width,
                height: source.metadata?.naturalHeight || source.height,
                bytes: source.metadata?.bytes || 0,
                mimeType: source.metadata?.mimeType || "image/png",
            },
        });
        setSceneImagePickerActive(null);
    }, [sceneImagePickerActive, t]);

    const startPropImageSelection = useCallback(() => {
        if (!propEditNodeId) return;
        setPropImagePickerActive(true);
        setSelectedNodeIds(new Set([propEditNodeId]));
        setSelectedConnectionId(null);
        setDialogNodeId(null);
    }, [propEditNodeId]);

    const exitPropImageSelection = useCallback(() => {
        setPropImagePickerActive(false);
        if (propEditNodeId) setSelectedNodeIds(new Set([propEditNodeId]));
    }, [propEditNodeId]);

    const selectPropCanvasImage = useCallback((sourceNodeId: string) => {
        if (!propImagePickerActive) return;
        const source = nodesRef.current.find((node) => node.id === sourceNodeId);
        const resource = source ? nodeResourceItems(source).find((item) => item.kind === "image" && item.url) : undefined;
        if (!source || !resource?.url) return;
        setPropCanvasImagePick({
            id: nanoid(),
            image: {
                url: resource.storageKey ? backendMediaUrl(resource.storageKey) : resource.url,
                storageKey: resource.storageKey,
                name: source.title || t("canvas.prop.image"),
                width: source.metadata?.naturalWidth || source.width,
                height: source.metadata?.naturalHeight || source.height,
                bytes: source.metadata?.bytes || 0,
                mimeType: source.metadata?.mimeType || "image/png",
            },
        });
        setPropImagePickerActive(false);
    }, [propImagePickerActive, t]);

    const handleSelectReference = useCallback(
        async (sourceNodeId: string) => {
            if (stitchSourceNodeId) {
                if (sourceNodeId === stitchSourceNodeId) return;
                const source = nodesRef.current.find((node) => node.id === stitchSourceNodeId);
                const target = nodesRef.current.find((node) => node.id === sourceNodeId);
                const sourceImage = source ? canvasNodeImage(source) : null;
                const targetImage = target ? canvasNodeImage(target) : null;
                if (!source || !target || !sourceImage || !targetImage) return;
                try {
                    const [sourceUrl, targetUrl] = await Promise.all([
                        resolveImageUrl(sourceImage.storageKey, sourceImage.content || ""),
                        resolveImageUrl(targetImage.storageKey, targetImage.content || ""),
                    ]);
                    if (!sourceUrl || !targetUrl) throw new Error(t("common.imageReadFailed"));
                    setStitchPreview({ source, target, sourceUrl, targetUrl, direction: "vertical", reversed: false });
                    setStitchSourceNodeId(null);
                } catch (error) {
                    message.error(error instanceof Error ? error.message : t("common.imageReadFailed"));
                }
                return;
            }
            if (styleTransferSourceNodeId) {
                if (sourceNodeId === styleTransferSourceNodeId) return;
                const target = nodesRef.current.find((node) => node.id === styleTransferSourceNodeId);
                const style = nodesRef.current.find((node) => node.id === sourceNodeId);
                // 风格参考除普通图片/智能图片节点外，也接受实体节点（角色/场景/道具）的主图；
                // 目标图仍只认普通图片节点，与右侧“可点选”态共用同一条 canvasNodeImage 判定。
                const targetImage = target ? canvasNodeImage(target) : null;
                const styleImage = style ? canvasNodeImage(style) || canvasEntityNodeImage(style) : null;
                if (!target || !style) return;
                if (!styleImage) {
                    message.warning(t("canvas.projectPage.styleTransferStyleImageMissing", { name: style.title || t("assets.kinds.image") }));
                    return;
                }
                if (!targetImage) return;
                try {
                    const [targetUrl, styleUrl] = await Promise.all([
                        resolveImageUrl(targetImage.storageKey, targetImage.content || ""),
                        resolveImageUrl(styleImage.storageKey, styleImage.content || ""),
                    ]);
                    if (!targetUrl || !styleUrl) throw new Error(t("common.imageReadFailed"));
                    setStyleTransferPair({ target, style, targetUrl, styleUrl });
                    setStyleTransferSourceNodeId(null);
                } catch (error) {
                    message.error(error instanceof Error ? error.message : t("common.imageReadFailed"));
                }
                return;
            }
            if (pendingVideoComparison) {
                if (!compareCandidateIds.has(sourceNodeId)) return;
                setVideoComparison({ ...pendingVideoComparison, initialSelectedIds: [sourceNodeId] });
                setSelectedNodeIds(new Set([pendingVideoComparison.source.id]));
                setPendingVideoComparison(null);
                return;
            }
            if (characterImagePickerActive) {
                selectCharacterCanvasImage(sourceNodeId);
                return;
            }
            if (sceneImagePickerActive) {
                selectSceneCanvasImage(sourceNodeId);
                return;
            }
            if (propImagePickerActive) {
                selectPropCanvasImage(sourceNodeId);
                return;
            }
            // 插件发起的选参考：不回写画布连线，只把选中节点回抛给插件，由插件写进被点的 ref 槽。
            if (pluginReferencePickNodeId) {
                const pickDetail = { projectId, targetNodeId: pluginReferencePickNodeId, sourceNodeId, handled: false };
                window.dispatchEvent(new CustomEvent("canvas-reference-pick", { detail: pickDetail }));
                if (!pickDetail.handled) message.error("图片已选中，但 H3 制作台没有接到回写事件；请重新打开该 H3 节点后再试。");
                window.dispatchEvent(new CustomEvent("canvas-reference-pick-end", { detail: { projectId, targetNodeId: pluginReferencePickNodeId } }));
                setSelectedNodeIds(new Set([pluginReferencePickNodeId]));
                setDialogNodeId(pluginReferencePickNodeId);
                setPluginReferencePickNodeId(null);
                return;
            }
            selectNodeReference(sourceNodeId);
        },
        [characterImagePickerActive, compareCandidateIds, message, pendingVideoComparison, pluginReferencePickNodeId, propImagePickerActive, sceneImagePickerActive, selectCharacterCanvasImage, selectNodeReference, selectPropCanvasImage, selectSceneCanvasImage, stitchSourceNodeId, styleTransferSourceNodeId, t],
    );

    useEffect(() => {
        if (!stitchSourceNodeId) return;
        const exit = (event: KeyboardEvent) => {
            if (!activeRef.current || event.key !== "Escape") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            exitImageStitchSelection();
        };
        window.addEventListener("keydown", exit, true);
        return () => window.removeEventListener("keydown", exit, true);
    }, [exitImageStitchSelection, stitchSourceNodeId]);

    useEffect(() => {
        if (!styleTransferSourceNodeId) return;
        const exit = (event: KeyboardEvent) => {
            if (!activeRef.current || event.key !== "Escape") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            exitStyleTransferSelection();
        };
        window.addEventListener("keydown", exit, true);
        return () => window.removeEventListener("keydown", exit, true);
    }, [exitStyleTransferSelection, styleTransferSourceNodeId]);

    useEffect(() => {
        if (!stitchPreview) {
            setStitchPreviewDataUrl("");
            return;
        }
        let cancelled = false;
        let bitmaps: ImageBitmap[] = [];
        setStitchPreviewDataUrl("");
        void (async () => {
            const [sourceResponse, targetResponse] = await Promise.all([fetch(stitchPreview.sourceUrl), fetch(stitchPreview.targetUrl)]);
            if (!sourceResponse.ok || !targetResponse.ok) throw new Error(t("common.imageReadFailed"));
            const [sourceBlob, targetBlob] = await Promise.all([sourceResponse.blob(), targetResponse.blob()]);
            const decoded = await Promise.all([createImageBitmap(sourceBlob), createImageBitmap(targetBlob)]);
            if (cancelled) {
                decoded.forEach((bitmap) => bitmap.close());
                return;
            }
            bitmaps = decoded;
            const canvas = stitchPreview.reversed
                ? composeStitchCanvas(decoded[1], decoded[0], stitchPreview.direction)
                : composeStitchCanvas(decoded[0], decoded[1], stitchPreview.direction);
            if (!canvas) throw new Error(t("common.imageReadFailed"));
            const dataUrl = canvas.toDataURL("image/png");
            if (!cancelled) setStitchPreviewDataUrl(dataUrl);
        })().catch((error) => {
            if (!cancelled) message.error(error instanceof Error ? error.message : t("common.imageReadFailed"));
        });
        return () => {
            cancelled = true;
            bitmaps.forEach((bitmap) => bitmap.close());
        };
    }, [message, stitchPreview, t]);

    useEffect(() => {
        if (!characterImagePickerActive) return;
        const exit = (event: KeyboardEvent) => {
            if (!activeRef.current) return;
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            exitCharacterImageSelection();
        };
        window.addEventListener("keydown", exit, true);
        return () => window.removeEventListener("keydown", exit, true);
    }, [characterImagePickerActive, exitCharacterImageSelection]);

    useEffect(() => {
        if (!sceneImagePickerActive) return;
        const exit = (event: KeyboardEvent) => {
            if (!activeRef.current) return;
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            exitSceneImageSelection();
        };
        window.addEventListener("keydown", exit, true);
        return () => window.removeEventListener("keydown", exit, true);
    }, [exitSceneImageSelection, sceneImagePickerActive]);

    useEffect(() => {
        if (!propImagePickerActive) return;
        const exit = (event: KeyboardEvent) => {
            if (!activeRef.current || event.key !== "Escape") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            exitPropImageSelection();
        };
        window.addEventListener("keydown", exit, true);
        return () => window.removeEventListener("keydown", exit, true);
    }, [exitPropImageSelection, propImagePickerActive]);

    const saveCharacterEdit = useCallback(
        (patch: {
            title: string;
            characterName: string;
            characterDescription: string;
            characterImages: CanvasNodeMetadata["characterImages"];
            characterPrimaryIndex: number;
            characterVoiceUrl: string;
            characterVoiceName: string;
            characterVoiceDescription: string;
            characterVoiceStorageKey: string;
            characterVoiceAssetId: string;
            characterAliases: string[];
            characterRole: string;
        }) => {
            if (!characterEditNodeId) return;
            setNodes((prev) =>
                prev.map((item) =>
                    item.id === characterEditNodeId
                        ? {
                              ...item,
                              title: patch.title,
                              metadata: {
                                  ...item.metadata,
                                  characterName: patch.characterName,
                                  characterDescription: patch.characterDescription,
                                  characterImages: patch.characterImages,
                                  characterPrimaryIndex: patch.characterPrimaryIndex,
                                  characterVoiceUrl: patch.characterVoiceUrl || undefined,
                                  characterVoiceName: patch.characterVoiceName || undefined,
                                  characterVoiceDescription: patch.characterVoiceDescription || undefined,
                                  characterVoiceStorageKey: patch.characterVoiceStorageKey || undefined,
                                  characterVoiceAssetId: patch.characterVoiceAssetId || undefined,
                                  characterAliases: patch.characterAliases,
                                  characterRole: patch.characterRole || undefined,
                              },
                          }
                        : item,
                ),
            );
        },
        [characterEditNodeId, setNodes],
    );

    // 单个角色节点保存为角色资产：按 name 去重（同名就替换，否则新建）。
    const saveCharacterNodeToAsset = useCallback(
        async (node: CanvasNodeData) => {
            if (node.type !== CanvasNodeType.Character) return;
            const images = node.metadata?.characterImages || [];
            const voiceUrl = node.metadata?.characterVoiceUrl || "";
            const voiceStorageKey = node.metadata?.characterVoiceStorageKey || "";
            if (!images.length && !voiceUrl && !voiceStorageKey) {
                message.warning(t("assets.characterRequireReference"));
                return;
            }
            const name = (node.title || "").trim();
            if (!name) {
                message.warning(t("canvas.character.saveNameRequired"));
                return;
            }
            const existing = useAssetStore.getState().assets.find((asset) => asset.kind === "character" && asset.id === node.metadata?.characterAssetId)
                || useAssetStore.getState().assets.find((asset) => asset.kind === "character" && asset.metadata?.projectId === projectId && asset.metadata?.nodeId === node.id);
            const voiceAssetId = node.metadata?.characterVoiceAssetId || "";
            const voiceAsset = findCharacterVoiceAsset(
                useAssetStore.getState().assets.filter((asset): asset is AudioAsset => asset.kind === "audio"),
                { assetId: voiceAssetId, storageKey: voiceStorageKey, url: voiceUrl },
            );
            const assetPrimaryIndex = images.length
                    ? existing?.kind === "character" && !node.metadata?.sharedAssetReference
                    ? retainCharacterPrimaryIndex(existing.data.images, existing.data.primaryIndex || 0, images)
                    : Math.min(Math.max(node.metadata?.characterPrimaryIndex || 0, 0), images.length - 1)
                : 0;
            const coverUrl = images[assetPrimaryIndex]?.url || "";
            const data = {
                name,
                englishName: node.metadata?.characterEnglishName || "",
                description: node.metadata?.characterDescription || "",
                voice: voiceUrl || voiceAsset?.data.url || "",
                voiceName: resolveCharacterVoiceName(node.metadata?.characterVoiceName, voiceAsset),
                voiceDescription: node.metadata?.characterVoiceDescription || "",
                voiceStorageKey: voiceStorageKey || voiceAsset?.data.storageKey,
                voiceAssetId: voiceAssetId || voiceAsset?.id || "",
                images,
                primaryIndex: assetPrimaryIndex,
            };
            try {
                const dramaId = await getCurrentCanvasDramaId();
                const assetId = await saveCanvasAsset(node, { kind: "character", title: name, coverUrl, tags: existing?.tags || [], dramaId, source: "Canvas", data,
                    metadata: { source: "canvas", projectId, nodeId: node.id }, ...(existing ? { id: existing.id } : {}) });
                if (!dramaId) setNodes(prev => prev.map(item => item.id === node.id ? { ...item, metadata: { ...item.metadata, characterAssetId: assetId } } : item));
                message.success(t("canvas.character.saveToAssetsSuccess"));
            } catch (error) {
                const message_ = error instanceof Error ? error.message : String(error);
                message.error(t("canvas.character.saveToAssetsFailed", { error: message_ }));
            }
        },
        [getCurrentCanvasDramaId, saveCanvasAsset, message, projectId, setNodes, t],
    );

    const openSceneEditor = useCallback((node: CanvasNodeData) => {
        if (node.type !== CanvasNodeType.Scene) return;
        setSceneImagePickerActive(null);
        setSceneCanvasImagePick(null);
        setSceneEditNodeId(node.id);
    }, []);

    const closeSceneEditor = useCallback(() => {
        setSceneImagePickerActive(null);
        setSceneCanvasImagePick(null);
        setSceneEditNodeId(null);
    }, []);

    const openPropEditor = useCallback((node: CanvasNodeData) => {
        if (node.type !== CanvasNodeType.Prop) return;
        setPropImagePickerActive(false);
        setPropCanvasImagePick(null);
        setPropEditNodeId(node.id);
    }, []);

    const closePropEditor = useCallback(() => {
        setPropImagePickerActive(false);
        setPropCanvasImagePick(null);
        setPropEditNodeId(null);
    }, []);

    const savePropEdit = useCallback(async (patch: { title: string; propName: string; propDescription: string; propImage?: NonNullable<CanvasNodeMetadata["propImage"]> }) => {
        if (!propEditNodeId) return;
        const currentNode = useCanvasStore.getState().projects.find(project => project.id === projectId)?.nodes.find(node => node.id === propEditNodeId);
        const entity = currentNode?.metadata?.productionEntity;
        const currentImage = currentNode?.metadata?.propImage;
        const mediaKey = (image: typeof currentImage) => String(image?.storageKey || image?.url || "");
        const formalEpisodeEntity = entity?.ownerKind === "episode" && Boolean(entity.ownerId) && entity.kind === "prop" && Boolean(entity.entityId);
        if (formalEpisodeEntity && mediaKey(currentImage) !== mediaKey(patch.propImage)) {
            if (!entity?.ownerId || !entity.entityId || !projectId) throw new Error("正式道具图片缺少制作归属，无法同步引用绑定");
            const current = (await fetchEpisodeProduction(entity.ownerId)).production;
            const operation = bindEntityPictureToNode(current.draft.director?.source as Record<string, unknown> | undefined,
                entity.ownerKind, entity.ownerId, "prop", entity.entityId, projectId, propEditNodeId);
            if (operation) await editEpisodeProduction(entity.ownerId, current.revision, [operation], nanoid());
        }
        setNodes(prev => prev.map(item => {
            if (item.id !== propEditNodeId || item.type !== CanvasNodeType.Prop) return item;
            const metadata = { ...item.metadata, propName: patch.propName, propDescription: patch.propDescription };
            if (patch.propImage) metadata.propImage = patch.propImage;
            else delete metadata.propImage;
            return { ...item, title: patch.title, metadata };
        }));
        if (formalEpisodeEntity && projectId) await flushCanvasProjectBeforeGeneration(projectId);
    }, [flushCanvasProjectBeforeGeneration, projectId, propEditNodeId, setNodes]);

    const startSceneImageSelection = useCallback((slot: "image" | "colorCard") => {
        if (!sceneEditNodeId) return;
        setSceneImagePickerActive(slot);
        setSelectedNodeIds(new Set([sceneEditNodeId]));
        setSelectedConnectionId(null);
        setDialogNodeId(null);
    }, [sceneEditNodeId]);

    const saveSceneEdit = useCallback(async (patch: { title: string; sceneName: string; sceneDescription: string; sceneImage?: NonNullable<CanvasNodeMetadata["sceneImage"]>; sceneColorCard?: NonNullable<CanvasNodeMetadata["sceneColorCard"]>; sceneColorPalette?: string[]; sceneColorCardPrompt: string }) => {
        if (!sceneEditNodeId) return;
        const currentNode = useCanvasStore.getState().projects.find(project => project.id === projectId)?.nodes.find(node => node.id === sceneEditNodeId);
        const entity = currentNode?.metadata?.productionEntity;
        const currentImage = currentNode?.metadata?.sceneImage;
        const mediaKey = (image: typeof currentImage) => String(image?.storageKey || image?.url || "");
        const formalEpisodeEntity = entity?.ownerKind === "episode" && Boolean(entity.ownerId) && entity.kind === "scene" && Boolean(entity.entityId);
        if (formalEpisodeEntity && mediaKey(currentImage) !== mediaKey(patch.sceneImage)) {
            if (!entity?.ownerId || !entity.entityId || !projectId) throw new Error("正式场景图片缺少制作归属，无法同步引用绑定");
            const current = (await fetchEpisodeProduction(entity.ownerId)).production;
            const operation = bindEntityPictureToNode(current.draft.director?.source as Record<string, unknown> | undefined,
                entity.ownerKind, entity.ownerId, "scene", entity.entityId, projectId, sceneEditNodeId);
            if (operation) await editEpisodeProduction(entity.ownerId, current.revision, [operation], nanoid());
        }
        setNodes((prev) => prev.map((item) => item.id === sceneEditNodeId ? {
            ...item,
            title: patch.title,
            metadata: { ...item.metadata, sceneName: patch.sceneName, sceneDescription: patch.sceneDescription, sceneImage: patch.sceneImage, sceneColorCard: patch.sceneColorCard, sceneColorPalette: patch.sceneColorPalette, sceneColorCardPrompt: patch.sceneColorCardPrompt },
        } : item));
        if (formalEpisodeEntity && projectId) await flushCanvasProjectBeforeGeneration(projectId);
    }, [flushCanvasProjectBeforeGeneration, projectId, sceneEditNodeId, setNodes]);

    const saveSceneNodeToAsset = useCallback(async (node: CanvasNodeData) => {
        if (node.type !== CanvasNodeType.Scene) return;
        const image = node.metadata?.sceneImage;
        if (!image?.url) {
            message.warning(t("assets.sceneRequireImage"));
            return;
        }
        const name = (node.title || "").trim();
        if (!name) {
            message.warning(t("canvas.scene.saveNameRequired"));
            return;
        }
        const existing = useAssetStore.getState().assets.find((asset) => asset.kind === "scene" && (asset.id === node.metadata?.sceneAssetId || asset.metadata?.projectId === projectId && asset.metadata?.nodeId === node.id));
        const data = { name, description: node.metadata?.sceneDescription || "", image, colorCard: node.metadata?.sceneColorCard, colorPalette: node.metadata?.sceneColorPalette, colorCardPrompt: node.metadata?.sceneColorCardPrompt || "" };
        try {
            const dramaId = await getCurrentCanvasDramaId();
            const assetId = await saveCanvasAsset(node, { kind: "scene", title: name, coverUrl: image.url, tags: [], dramaId, source: "Canvas", data, metadata: { source: "canvas", projectId, nodeId: node.id }, ...(existing ? { id: existing.id } : {}) });
            if (!dramaId) setNodes(prev => prev.map(item => item.id === node.id ? { ...item, metadata: { ...item.metadata, sceneAssetId: assetId } } : item));
            message.success(t("canvas.scene.saveToAssetsSuccess"));
        } catch (error) {
            message.error(t("canvas.scene.saveToAssetsFailed", { error: error instanceof Error ? error.message : String(error) }));
        }
    }, [getCurrentCanvasDramaId, saveCanvasAsset, message, projectId, setNodes, t]);

    // 单个道具节点保存为道具资产：与角色/场景资产库打通，按 propAssetId 或来源节点去重。
    const savePropNodeToAsset = useCallback(async (node: CanvasNodeData) => {
        if (node.type !== CanvasNodeType.Prop) return;
        const image = node.metadata?.propImage;
        if (!image?.url && !image?.storageKey) {
            message.warning(t("assets.propRequireImage", { defaultValue: "道具资产至少需要一张道具图" }));
            return;
        }
        const name = (node.title || "").trim();
        if (!name) {
            message.warning(t("canvas.prop.saveNameRequired"));
            return;
        }
        const existing = useAssetStore.getState().assets.find((asset) => asset.kind === "prop" && (asset.id === node.metadata?.propAssetId || asset.metadata?.projectId === projectId && asset.metadata?.nodeId === node.id));
        const data = { name, description: node.metadata?.propDescription || "", image };
        try {
            const dramaId = await getCurrentCanvasDramaId();
            const assetId = await saveCanvasAsset(node, { kind: "prop", title: name, coverUrl: image.url, tags: [], dramaId, source: "Canvas", data, metadata: { source: "canvas", projectId, nodeId: node.id }, ...(existing ? { id: existing.id } : {}) });
            if (!dramaId) setNodes(prev => prev.map(item => item.id === node.id ? { ...item, metadata: { ...item.metadata, propAssetId: assetId } } : item));
            message.success(t("canvas.prop.saveToAssetsSuccess"));
        } catch (error) {
            message.error(t("canvas.prop.saveToAssetsFailed", { error: error instanceof Error ? error.message : String(error) }));
        }
    }, [getCurrentCanvasDramaId, saveCanvasAsset, message, projectId, setNodes, t]);

    const dropOnSceneNode = useCallback((node: CanvasNodeData, ref: { url: string; name?: string; storageKey?: string; mimeType?: string }) => {
        if (node.type !== CanvasNodeType.Scene || !ref.url) return;
        setNodes((prev) => prev.map((item) => item.id === node.id ? {
            ...item,
            metadata: { ...item.metadata, sceneImage: item.metadata?.sceneImage || { url: ref.url, storageKey: ref.storageKey, name: ref.name || "scene", width: 0, height: 0, bytes: 0, mimeType: ref.mimeType || "image/*" } },
        } : item));
    }, []);

    const dropOnPropNode = useCallback((node: CanvasNodeData, ref: { url: string; name?: string; storageKey?: string; mimeType?: string }) => {
        if (node.type !== CanvasNodeType.Prop || (!ref.url && !ref.storageKey)) return;
        setNodes(prev => prev.map(item => item.id === node.id ? {
            ...item,
            metadata: { ...item.metadata, propImage: { url: ref.url || "", storageKey: ref.storageKey, name: ref.name || item.metadata?.propName || item.title || "道具", width: item.metadata?.propImage?.width || item.width, height: item.metadata?.propImage?.height || item.height, bytes: item.metadata?.propImage?.bytes || 0, mimeType: ref.mimeType || item.metadata?.propImage?.mimeType || "image/*" } },
        } : item));
    }, [setNodes]);

    const createImageReversePromptNodes = useCallback(
        (node: CanvasNodeData) => {
            if (!canvasNodeImage(node)) {
                message.warning(t("canvas.projectPage.emptyReverse"));
                return;
            }

            const gap = 96;
            const textSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
            const configSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Config];
            const centerY = node.position.y + node.height / 2;
            const textNode = {
                ...createCanvasNode(
                    CanvasNodeType.Text,
                    { x: node.position.x + node.width + gap + textSpec.width / 2, y: centerY },
                    { content: t("canvas.projectPage.reversePreset"), prompt: t("canvas.projectPage.reversePreset"), status: NODE_STATUS_SUCCESS, fontSize: 14 },
                ),
                title: t("canvas.projectPage.reverseTitle"),
            };
            const configNode = {
                ...createCanvasNode(
                    CanvasNodeType.Config,
                    { x: textNode.position.x + textNode.width + gap + configSpec.width / 2, y: centerY },
                    {
                        generationMode: "text",
                        model: effectiveConfig.textModel || effectiveConfig.model || defaultConfig.textModel,
                        count: 1,
                        composerContent: t("canvas.reverseComposer", { imageId: node.id, textId: textNode.id }),
                    },
                ),
                title: t("canvas.projectPage.reverseConfigTitle"),
            };

            setNodes((prev) => [...prev, textNode, configNode]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: configNode.id }, { id: nanoid(), fromNodeId: textNode.id, toNodeId: configNode.id }]);
            setSelectedNodeIds(new Set([configNode.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(configNode.id);
            setContextMenu(null);
        },
        [effectiveConfig.model, effectiveConfig.textModel, message, t],
    );

    const cropImageNode = useCallback(async (node: CanvasNodeData, crop: CanvasImageCropRect) => {
        if (imageToolUrl?.nodeId !== node.id) return;
        const cropped = await cropDataUrl(imageToolUrl.url, crop);
        const image = await uploadImage(cropped);
        const width = Math.min(node.width, Math.max(220, image.width));
        const childId = nanoid();
        const child: CanvasNodeData = {
            id: childId,
            type: CanvasNodeType.Image,
            title: t("canvas.projectPage.cropTitle", { name: node.title || t("assets.kinds.image") }),
            position: { x: node.position.x + node.width + 96, y: node.position.y },
            width,
            height: width * (image.height / image.width),
            metadata: {
                ...imageMetadata(image),
                prompt: node.metadata?.prompt,
            },
        };
        setNodes((prev) => [...prev, child]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);
        setCropNodeId(null);
    }, [imageToolUrl, t]);

    const splitImageNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageSplitParams) => {
            if (imageToolUrl?.nodeId !== node.id) return;
            const pieces = await splitDataUrl(imageToolUrl.url, params);
            setSplitNodeId(null);
            const gap = 16;
            const cellWidth = node.width / params.columns;
            const cellHeight = node.height / params.rows;
            const startX = node.position.x + node.width + 96;
            const startY = node.position.y;
            const childNodes = await Promise.all(
                pieces.map(async (piece) => {
                    const image = await uploadImage(piece.dataUrl);
                    const id = nanoid();
                    return {
                        id,
                        type: CanvasNodeType.Image,
                        title: t("canvas.projectPage.splitTitle", { name: node.title || t("assets.kinds.image"), row: piece.row + 1, column: piece.column + 1 }),
                        position: { x: startX + piece.column * (cellWidth + gap), y: startY + piece.row * (cellHeight + gap) },
                        width: cellWidth,
                        height: cellHeight,
                        metadata: {
                            ...imageMetadata(image),
                            prompt: node.metadata?.prompt,
                        },
                    } satisfies CanvasNodeData;
                }),
            );
            setNodes((prev) => [...prev, ...childNodes]);
            setConnections((prev) => [...prev, ...childNodes.map((child) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: child.id }))]);
            setSelectedNodeIds(new Set(childNodes.map((child) => child.id)));
            setSelectedConnectionId(null);
            setDialogNodeId(null);
            message.success(t("canvas.projectPage.splitSuccess", { count: childNodes.length }));
        },
        [imageToolUrl, message, t],
    );

    const stitchImageNodes = useCallback(async () => {
        if (!stitchPreview || stitchingImages) return;
        setStitchingImages(true);
        let sourceBitmap: ImageBitmap | null = null;
        let targetBitmap: ImageBitmap | null = null;
        try {
            const [sourceResponse, targetResponse] = await Promise.all([fetch(stitchPreview.sourceUrl), fetch(stitchPreview.targetUrl)]);
            if (!sourceResponse.ok || !targetResponse.ok) throw new Error(t("common.imageReadFailed"));
            const [sourceBlob, targetBlob] = await Promise.all([sourceResponse.blob(), targetResponse.blob()]);
            [sourceBitmap, targetBitmap] = await Promise.all([createImageBitmap(sourceBlob), createImageBitmap(targetBlob)]);
            const canvas = stitchPreview.reversed
                ? composeStitchCanvas(targetBitmap, sourceBitmap, stitchPreview.direction)
                : composeStitchCanvas(sourceBitmap, targetBitmap, stitchPreview.direction);
            if (!canvas) throw new Error(t("common.imageReadFailed"));
            const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error(t("common.imageReadFailed"))), "image/png"));
            const uploaded = await uploadImage(blob);
            const size = fitNodeSize(uploaded.width, uploaded.height);
            const nodeId = `image-stitch-${nanoid()}`;
            const position = {
                x: Math.max(stitchPreview.source.position.x + stitchPreview.source.width, stitchPreview.target.position.x + stitchPreview.target.width) + 96,
                y: Math.min(stitchPreview.source.position.y, stitchPreview.target.position.y),
            };
            const output: CanvasNodeData = {
                id: nodeId,
                type: CanvasNodeType.Image,
                title: t("canvas.projectPage.stitchTitle", {
                    first: (stitchPreview.reversed ? stitchPreview.target : stitchPreview.source).title || t("assets.kinds.image"),
                    second: (stitchPreview.reversed ? stitchPreview.source : stitchPreview.target).title || t("assets.kinds.image"),
                }),
                position,
                width: size.width,
                height: size.height,
                metadata: { ...imageMetadata(uploaded) },
            };
            setNodes((previous) => [...previous, output]);
            setConnections((previous) => [...previous, { id: nanoid(), fromNodeId: stitchPreview.source.id, toNodeId: nodeId }, { id: nanoid(), fromNodeId: stitchPreview.target.id, toNodeId: nodeId }]);
            setSelectedNodeIds(new Set([nodeId]));
            setSelectedConnectionId(null);
            setStitchPreview(null);
            message.success(t("canvas.projectPage.stitchSuccess"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("common.imageReadFailed"));
        } finally {
            sourceBitmap?.close();
            targetBitmap?.close();
            setStitchingImages(false);
        }
    }, [message, setConnections, setSelectedConnectionId, setSelectedNodeIds, setNodes, stitchPreview, stitchingImages, t]);

    const maskEditImageNode = useCallback(
        async (node: CanvasNodeData, payload: CanvasImageMaskEditPayload) => {
            const sourceImage = canvasNodePrimaryImage(node);
            if (!sourceImage) return;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "image"), count: "1", size: node.metadata?.size || "auto" };
            if (payload.generate && !isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const userPrompt = payload.prompt.trim();
            const prompt = t("canvas.projectPage.maskPrompt", { source: imageReferenceLabel(0), mask: imageReferenceLabel(1), prompt: userPrompt });
            setMaskEditNodeId(null);
            const maskImage = await uploadImage(payload.maskDataUrl);
            const maskNodeId = nanoid();
            const childId = nanoid();
            const imageId = nanoid();
            const configNodeSize = NODE_DEFAULT_SIZE[CanvasNodeType.Config];
            const source = { id: node.id, name: `${node.title || node.id}.png`, type: sourceImage.mimeType || "image/png", dataUrl: sourceImage.content, storageKey: sourceImage.storageKey };
            const maskSource = { id: maskNodeId, name: "mask.png", type: maskImage.mimeType || "image/png", dataUrl: maskImage.url, storageKey: maskImage.storageKey };
            const references = [source, maskSource];
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, references);
            const childMetadata: CanvasNodeMetadata = { smart: true, generationMode: "image", maskEdit: true, prompt, composerContent: prompt, status: NODE_STATUS_IDLE, ...(payload.generate ? { images: [{ id: imageId, status: NODE_STATUS_IDLE, content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }] } : {}), ...generationMetadata };
            const nextNodes: CanvasNodeData[] = [
                ...nodesRef.current,
                {
                    id: maskNodeId,
                    type: CanvasNodeType.Image,
                    title: t("canvas.projectPage.maskNodeTitle"),
                    position: { x: node.position.x, y: node.position.y + node.height + 96 },
                    width: node.width,
                    height: node.height,
                    metadata: { ...imageMetadata(maskImage), maskOverlay: true },
                },
                {
                    id: childId,
                    type: CanvasNodeType.Config,
                    title: userPrompt.slice(0, 32) || t("canvas.projectPage.maskResult"),
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: configNodeSize.width,
                    height: configNodeSize.height,
                    metadata: childMetadata,
                },
            ];
            const nextConnections = [...connectionsRef.current, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }, { id: nanoid(), fromNodeId: maskNodeId, toNodeId: childId }];
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            updateProject(projectId, { nodes: nextNodes, connections: nextConnections });
            setSelectedNodeIds(new Set([childId]));
            setSelectedConnectionId(null);
            setDialogNodeId(childId);
            if (!payload.generate) return;
            setRunningNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            try {
                await flushCanvasProjectBeforeGeneration(projectId);
                const size = resolveComfyImageSize(generationConfig.size);
                await runCanvasImageTask(
                    {
                        mode: "image",
                        maskEdit: true,
                        model: generationConfig.model,
                        prompt,
                        references,
                        ...size,
                        size: `${size.width}x${size.height}`,
                        quality: generationConfig.quality,
                        count: 1,
                        imageIds: [imageId],
                        params: node.metadata?.comfyParams,
                        clientTaskId: crypto.randomUUID(),
                        projectId,
                        nodeId: childId,
                        sourceNodeId: node.id,
                    },
                    controller.signal,
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.maskFailed");
                message.error(errorDetails);
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, flushCanvasProjectBeforeGeneration, isAiConfigReady, message, openConfigDialog, projectId, startGenerationRequest, t, updateProject],
    );

    /** 关闭视频编辑会话，释放抽帧时创建的临时 URL。 */
    const closeVideoEdit = useCallback(() => {
        videoEditRevokeRef.current?.();
        videoEditRevokeRef.current = null;
        setVideoEditNodeId(null);
        setVideoEditFrameUrl(null);
        setVideoEditMaskOpen(false);
        setVideoEditPreviewNodeId(null);
        setVideoEditPrompt("");
        setVideoEditCapturing(false);
    }, []);

    /** 视频编辑阶段一入口：从选中的视频节点抽一帧，交给现有蒙版涂抹弹窗。 */
    const openVideoEdit = useCallback(async (node: CanvasNodeData) => {
        setToolbarNodeId(null);
        setDialogNodeId(null);
        setContextMenu(null);
        closeVideoEdit();
        setVideoEditNodeId(node.id);
        setVideoEditCapturing(true);
        let source: { url: string; revoke: () => void } | null = null;
        try {
            source = await localCanvasVideoUrl(node);
            if (!source) throw new Error(t("canvas.videoAudioExtract.missingVideo"));
            videoEditRevokeRef.current = source.revoke;
            const displayed = Array.from(containerRef.current?.querySelectorAll<HTMLVideoElement>("video[data-canvas-video]") || [])
                .find((item) => item.dataset.canvasVideo === node.id);
            const timeMs = displayed && Number.isFinite(displayed.currentTime) ? displayed.currentTime * 1000 : 0;
            displayed?.pause();
            const frame = await captureVideoFrame(source.url, "current", timeMs);
            setVideoEditFrameUrl(await videoFrameToDataUrl(frame));
            setVideoEditMaskOpen(true);
        } catch (error) {
            closeVideoEdit();
            message.error(t("canvas.videoAudioExtract.failed", { error: error instanceof Error ? error.message : String(error) }));
        } finally {
            setVideoEditCapturing(false);
        }
    }, [closeVideoEdit, containerRef, message, t]);

    /** 阶段一确认：把涂抹后的帧作为参考图，走图片局部重绘生成「预览图」节点。 */
    const videoEditGeneratePreview = useCallback(async (node: CanvasNodeData, payload: CanvasImageMaskEditPayload) => {
        const frameUrl = videoEditFrameUrl;
        if (!frameUrl) return;
        const userPrompt = payload.prompt.trim();
        setVideoEditPrompt(userPrompt);
        const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "image"), count: "1", size: node.metadata?.size || "auto" };
        if (payload.generate && !isAiConfigReady(generationConfig, generationConfig.model)) {
            openConfigDialog(true);
            return;
        }
        let frameImage: UploadedImage;
        let maskImage: UploadedImage;
        try {
            [frameImage, maskImage] = await Promise.all([uploadImage(frameUrl), uploadImage(payload.maskDataUrl)]);
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("canvas.projectPage.maskFailed"));
            return;
        }
        const maskNodeId = nanoid();
        const childId = nanoid();
        const imageId = nanoid();
        const configNodeSize = NODE_DEFAULT_SIZE[CanvasNodeType.Config];
        const prompt = t("canvas.projectPage.maskPrompt", { source: imageReferenceLabel(0), mask: imageReferenceLabel(1), prompt: userPrompt });
        const frameSource = { id: `${node.id}:frame`, name: `${node.title || node.id}-frame.png`, type: frameImage.mimeType || "image/png", dataUrl: frameImage.url, storageKey: frameImage.storageKey };
        const maskSource = { id: maskNodeId, name: "mask.png", type: maskImage.mimeType || "image/png", dataUrl: maskImage.url, storageKey: maskImage.storageKey };
        const references = [frameSource, maskSource];
        const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, references);
        const previewImage = payload.generate
            ? { id: imageId, status: NODE_STATUS_IDLE, content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }
            : { id: imageId, status: NODE_STATUS_SUCCESS, content: maskImage.url, storageKey: maskImage.storageKey, naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "image/png" };
        const childMetadata: CanvasNodeMetadata = {
            smart: true, generationMode: "image", maskEdit: true,
            prompt, composerContent: prompt,
            status: payload.generate ? NODE_STATUS_IDLE : NODE_STATUS_SUCCESS,
            images: [previewImage],
            ...generationMetadata,
        };
        const nextNodes: CanvasNodeData[] = [
            ...nodesRef.current,
            {
                id: maskNodeId,
                type: CanvasNodeType.Image,
                title: t("canvas.projectPage.maskNodeTitle"),
                position: { x: node.position.x, y: node.position.y + node.height + 96 },
                width: node.width,
                height: node.height,
                metadata: { ...imageMetadata(maskImage), maskOverlay: true },
            },
            {
                id: childId,
                type: CanvasNodeType.Config,
                title: userPrompt.slice(0, 32) || t("canvas.projectPage.maskResult"),
                position: { x: node.position.x + node.width + 96, y: node.position.y },
                width: configNodeSize.width,
                height: configNodeSize.height,
                metadata: childMetadata,
            },
        ];
        const nextConnections = [...connectionsRef.current, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }, { id: nanoid(), fromNodeId: maskNodeId, toNodeId: childId }];
        nodesRef.current = nextNodes;
        connectionsRef.current = nextConnections;
        setNodes(nextNodes);
        setConnections(nextConnections);
        updateProject(projectId, { nodes: nextNodes, connections: nextConnections });
        setSelectedNodeIds(new Set([childId]));
        setSelectedConnectionId(null);
        setVideoEditMaskOpen(false);
        setVideoEditPreviewNodeId(childId);
        if (!payload.generate) return;
        setRunningNodeId(childId);
        const controller = startGenerationRequest(childId, node.id, childId);
        try {
            await flushCanvasProjectBeforeGeneration(projectId);
            const size = resolveComfyImageSize(generationConfig.size);
            await runCanvasImageTask(
                {
                    mode: "image",
                    maskEdit: true,
                    model: generationConfig.model,
                    prompt,
                    references,
                    ...size,
                    size: `${size.width}x${size.height}`,
                    quality: generationConfig.quality,
                    count: 1,
                    imageIds: [imageId],
                    params: node.metadata?.comfyParams,
                    clientTaskId: typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `video-edit-preview-${nanoid()}`,
                    projectId,
                    nodeId: childId,
                    sourceNodeId: node.id,
                },
                controller.signal,
            );
        } catch (error) {
            if (isGenerationCanceled(error)) return;
            message.error(error instanceof Error ? error.message : t("canvas.projectPage.maskFailed"));
        } finally {
            finishGenerationRequest(childId, controller);
            setRunningNodeId(null);
        }
    }, [effectiveConfig, finishGenerationRequest, flushCanvasProjectBeforeGeneration, isAiConfigReady, isGenerationCanceled, message, openConfigDialog, projectId, startGenerationRequest, t, updateProject, videoEditFrameUrl]);

    /** 阶段二：预览图确认后，用「编辑后的帧 + 源视频」经 Viggle 视频编辑模型重生成整条视频。 */
    const videoEditGenerateVideo = useCallback(async () => {
        if (!videoEditNode || !videoEditPreviewNode || !videoEditPreviewImage) return;
        const prompt = videoEditPrompt.trim() || String(videoEditPreviewNode.metadata?.prompt || "");
        const generationConfig = buildGenerationConfig(effectiveConfig, videoEditNode, "video");
        const resultId = nanoid();
        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Config];
        const resultNode: CanvasNodeData = {
            id: resultId,
            type: CanvasNodeType.Config,
            title: prompt.slice(0, 24) || "视频编辑结果",
            position: { x: videoEditNode.position.x + videoEditNode.width + 96, y: videoEditNode.position.y },
            width: spec.width,
            height: spec.height,
            metadata: {
                smart: true, generationMode: "video", prompt, composerContent: prompt,
                model: VIDEO_EDIT_MODEL, status: NODE_STATUS_IDLE,
                size: generationConfig.size,
                seconds: generationConfig.videoSeconds,
                vquality: generationConfig.vquality,
            },
        };
        const references = [{
            id: videoEditPreviewNode.id,
            name: `${videoEditPreviewNode.title || "video-edit-preview"}.png`,
            type: videoEditPreviewImage.mimeType || "image/png",
            dataUrl: videoEditPreviewImage.content,
            storageKey: videoEditPreviewImage.storageKey,
        }];
        const latest = videoEditNode.metadata?.loopOutputHistory?.at(-1);
        const sourceStorageKey = videoEditNode.metadata?.storageKey || latest?.storageKey;
        const sourceContent = videoEditNode.metadata?.content || videoEditNode.metadata?.url || latest?.content || latest?.url || "";
        const videoReferences = [{
            id: videoEditNode.id,
            name: videoEditNode.title || t("assets.kinds.video"),
            url: sourceStorageKey ? backendMediaUrl(sourceStorageKey) : resolveComfyMediaUrl(sourceContent),
            storageKey: sourceStorageKey,
            mimeType: videoEditNode.metadata?.mimeType || "video/mp4",
        }];
        const nextNodes = [...nodesRef.current, resultNode];
        nodesRef.current = nextNodes;
        setNodes(nextNodes);
        updateProject(projectId, { nodes: nextNodes, connections: connectionsRef.current });
        setSelectedNodeIds(new Set([resultId]));
        setSelectedConnectionId(null);
        closeVideoEdit();
        setRunningNodeId(resultId);
        const controller = startGenerationRequest(resultId, videoEditNode.id, resultId);
        try {
            await flushCanvasProjectBeforeGeneration(projectId);
            await runCanvasVideoTask(
                {
                    mode: "video",
                    model: VIDEO_EDIT_MODEL,
                    prompt,
                    references,
                    videoReferences,
                    size: generationConfig.size,
                    seconds: generationConfig.videoSeconds,
                    resolution: generationConfig.vquality,
                    // ViggleEdit 工作流字段：seed(node7)、短边分辨率 short_edge(node6)。
                    params: { seed: -1, short_edge: 480 },
                    clientTaskId: typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `video-edit-${nanoid()}`,
                    projectId,
                    nodeId: resultId,
                    sourceNodeId: videoEditNode.id,
                },
                controller.signal,
            );
        } catch (error) {
            if (!isGenerationCanceled(error)) message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
        } finally {
            finishGenerationRequest(resultId, controller);
            setRunningNodeId(null);
        }
    }, [backendMediaUrl, closeVideoEdit, effectiveConfig, finishGenerationRequest, flushCanvasProjectBeforeGeneration, isGenerationCanceled, message, projectId, resolveComfyMediaUrl, startGenerationRequest, t, updateProject, videoEditNode, videoEditPreviewImage, videoEditPreviewNode, videoEditPrompt]);

    /**
     * 视频编辑（Viggle Remake）：源视频保动作/镜头/音轨，参考图决定改成谁、什么场景。
     * 参考图按选择顺序连线，后端与引擎都按连线顺序取图。
     */
    const viggleEditGenerate = useCallback(async (payload: CanvasViggleEditPayload) => {
        const source = viggleEditNode;
        if (!source) return;
        const picked = payload.referenceNodeIds
            .map((nodeId) => nodeById.get(nodeId))
            .flatMap((item) => {
                if (!item) return [];
                const image = canvasNodePrimaryImage(item);
                return image && (image.storageKey || image.content) ? [{ node: item, image }] : [];
            });
        if (!picked.length) {
            message.error(t("canvas.viggleEdit.incomplete"));
            return;
        }
        const prompt = payload.prompt;
        const generationConfig = buildGenerationConfig(effectiveConfig, source, "video");
        const resultId = nanoid();
        const resultNode: CanvasNodeData = {
            id: resultId,
            type: CanvasNodeType.Config,
            title: prompt.slice(0, 24) || t("canvas.viggleEdit.resultTitle"),
            position: { x: source.position.x + source.width + 96, y: source.position.y },
            // 16:9 起始框；生成完成后按产物实际宽高 fit。
            width: 640,
            height: 356,
            metadata: {
                smart: true, generationMode: "video", prompt, composerContent: prompt,
                model: payload.model, status: NODE_STATUS_IDLE,
                size: generationConfig.size,
                seconds: generationConfig.videoSeconds,
                vquality: generationConfig.vquality,
            },
        };
        const latest = source.metadata?.loopOutputHistory?.at(-1);
        const sourceStorageKey = source.metadata?.storageKey || latest?.storageKey;
        const sourceContent = source.metadata?.content || source.metadata?.url || latest?.content || latest?.url || "";
        const videoReferences = [{
            id: source.id,
            name: source.title || t("assets.kinds.video"),
            url: sourceStorageKey ? backendMediaUrl(sourceStorageKey) : resolveComfyMediaUrl(sourceContent),
            storageKey: sourceStorageKey,
            mimeType: source.metadata?.mimeType || "video/mp4",
        }];
        const references = picked.map(({ node: item, image }) => ({
            id: item.id,
            name: `${item.title || item.id}.png`,
            type: image.mimeType || "image/png",
            dataUrl: image.content,
            storageKey: image.storageKey,
        }));
        const nextNodes = [...nodesRef.current, resultNode];
        const nextConnections = [
            ...connectionsRef.current,
            { id: nanoid(), fromNodeId: source.id, toNodeId: resultId, role: "reference", order: 0 },
            ...picked.map(({ node: item }, index) => ({ id: nanoid(), fromNodeId: item.id, toNodeId: resultId, role: "reference", order: index + 1 })),
        ];
        nodesRef.current = nextNodes;
        connectionsRef.current = nextConnections;
        setNodes(nextNodes);
        setConnections(nextConnections);
        updateProject(projectId, { nodes: nextNodes, connections: nextConnections });
        setSelectedNodeIds(new Set([resultId]));
        setSelectedConnectionId(null);
        setViggleEditNodeId(null);
        setRunningNodeId(resultId);
        const controller = startGenerationRequest(resultId, source.id, resultId);
        try {
            await flushCanvasProjectBeforeGeneration(projectId);
            await runCanvasVideoTask(
                {
                    mode: "video",
                    model: payload.model,
                    prompt,
                    references,
                    videoReferences,
                    size: generationConfig.size,
                    seconds: generationConfig.videoSeconds,
                    resolution: generationConfig.vquality,
                    params: { seed: -1, short_edge: payload.shortEdge },
                    clientTaskId: typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `viggle-edit-${nanoid()}`,
                    projectId,
                    nodeId: resultId,
                    sourceNodeId: source.id,
                },
                controller.signal,
            );
        } catch (error) {
            if (!isGenerationCanceled(error)) message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
        } finally {
            finishGenerationRequest(resultId, controller);
            setRunningNodeId(null);
        }
    }, [backendMediaUrl, effectiveConfig, finishGenerationRequest, flushCanvasProjectBeforeGeneration, isGenerationCanceled, message, nodeById, projectId, resolveComfyMediaUrl, setConnections, setNodes, startGenerationRequest, t, updateProject, viggleEditNode]);

    const resizeImageNode = useCallback(async (node: CanvasNodeData, params: CanvasImageResizeParams) => {
        if (imageToolUrl?.nodeId !== node.id) return;
        const resized = await resizeDataUrl(imageToolUrl.url, params);
        setResizeNodeId(null);
        const image = await uploadImage(resized);
        const size = fitNodeSize(image.width, image.height);
        const childId = nanoid();
        const child: CanvasNodeData = {
            id: childId,
            type: CanvasNodeType.Image,
            title: t("canvas.editors.resizeResultTitle"),
            position: { x: node.position.x + node.width + 96, y: node.position.y },
            width: size.width,
            height: size.height,
            metadata: {
                ...imageMetadata(image),
                prompt: node.metadata?.prompt,
            },
        };
        setNodes((prev) => [...prev, child]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);
    }, [imageToolUrl, t]);

    const autoLevelsImageNode = useCallback(async (node: CanvasNodeData) => {
        const sourceImage = canvasNodePrimaryImage(node);
        const content = sourceImage?.content || "";
        const storageKey = sourceImage?.storageKey || "";
        if (!content && !storageKey) return;
        const activeRequest = generationRequestsRef.current.get(node.id);
        if (activeRequest) return;
        const reference = {
            id: node.id,
            name: `${node.title || node.id}.png`,
            mimeType: sourceImage?.mimeType && !sourceImage.mimeType.endsWith("/*") ? sourceImage.mimeType : "image/png",
            ...(storageKey ? { storageKey } : {}),
            ...(content.startsWith("data:") ? { dataUrl: content } : /^(https?:\/\/|\/media\/)/.test(content) ? { url: content } : {}),
        };
        if (!storageKey && !("dataUrl" in reference) && !("url" in reference)) {
            message.error(t("canvas.projectPage.generationFailed"));
            return;
        }
        // 色阶结果必须落在一个独立结果节点上。把 nodeId/sourceNodeId 都指向源节点且不传
        // imageIds 时，Backend 的 prepareImage 会因为源节点是智能生成节点而走 useSmartNode
        // 分支，把结果追加回它自己的 images 槽并覆盖它的 prompt/model —— 既没有输出节点，
        // 也会让下一次色阶读到上一次的色阶产物而不是智能节点自己的图。
        const childId = nanoid();
        const imageId = nanoid();
        const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
        setRunningNodeId(childId);
        setNodes((prev) => [
            ...prev,
            {
                id: childId,
                type: CanvasNodeType.Image,
                title: t("canvas.imageTools.autoLevels"),
                position: { x: node.position.x + node.width + 96, y: node.position.y },
                width: imageConfig.width,
                height: imageConfig.height,
                metadata: {
                    prompt: t("canvas.imageTools.autoLevels"),
                    model: "moyou-自动色阶",
                    generationType: "edit",
                    status: NODE_STATUS_IDLE,
                    images: [{ id: imageId, status: NODE_STATUS_IDLE, content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }],
                },
            },
        ]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setSelectedConnectionId(null);
        const controller = startGenerationRequest(childId, node.id, childId);
        try {
            await flushCanvasProjectBeforeGeneration(projectId);
            await runCanvasImageTask(
                {
                    mode: "image",
                    model: "moyou-自动色阶",
                    prompt: t("canvas.imageTools.autoLevels"),
                    references: [reference],
                    count: 1,
                    imageIds: [imageId],
                    clientTaskId: crypto.randomUUID(),
                    projectId,
                    nodeId: childId,
                    sourceNodeId: node.id,
                },
                controller.signal,
            );
        } catch (error) {
            if (!isGenerationCanceled(error)) {
                message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
            }
        } finally {
            const isCurrentRequest = generationRequestsRef.current.get(childId)?.controller === controller;
            finishGenerationRequest(childId, controller);
            if (isCurrentRequest) setRunningNodeId(null);
        }
    }, [finishGenerationRequest, flushCanvasProjectBeforeGeneration, message, projectId, startGenerationRequest, t]);

    const generateAngleNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageAngleParams) => {
            const sourceImage = canvasNodePrimaryImage(node);
            if (!sourceImage) return;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "image"), count: "1" };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const childId = nanoid();
            const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
            const title = buildAngleLabel(params);
            const prompt = buildAnglePrompt(params);
            const imageId = nanoid();
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, [
                { id: node.id, name: `${node.title || node.id}.png`, type: sourceImage.mimeType || "image/png", dataUrl: sourceImage.content, storageKey: sourceImage.storageKey },
            ]);
            setAngleNodeId(null);
            setRunningNodeId(childId);
            const nextNodes: CanvasNodeData[] = [
                ...nodesRef.current,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title,
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: imageConfig.width,
                    height: imageConfig.height,
                    metadata: { prompt, status: NODE_STATUS_IDLE, images: [{ id: imageId, status: NODE_STATUS_IDLE, content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }], ...generationMetadata },
                },
            ];
            const nextConnections = [...connectionsRef.current, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }];
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            updateProject(projectId, { nodes: nextNodes, connections: nextConnections });
            setSelectedNodeIds(new Set([childId]));
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            try {
                const references = [{ id: node.id, name: `${node.title || node.id}.png`, type: sourceImage.mimeType || "image/png", dataUrl: sourceImage.content, storageKey: sourceImage.storageKey }];
                await flushCanvasProjectBeforeGeneration(projectId);
                const size = resolveComfyImageSize(generationConfig.size);
                await runCanvasImageTask(
                    {
                        mode: "image",
                        model: generationConfig.model,
                        prompt,
                        references,
                        ...size,
                        size: `${size.width}x${size.height}`,
                        quality: generationConfig.quality,
                        count: 1,
                        imageIds: [imageId],
                        params: node.metadata?.comfyParams,
                        clientTaskId: crypto.randomUUID(),
                        projectId,
                        nodeId: childId,
                        sourceNodeId: node.id,
                    },
                    controller.signal,
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, flushCanvasProjectBeforeGeneration, openConfigDialog, projectId, startGenerationRequest, t, updateProject],
    );

    const generateStyleTransferNode = useCallback(
        async (target: CanvasNodeData, style: CanvasNodeData, params: CanvasImageStyleTransferParams) => {
            const targetImage = canvasNodePrimaryImage(target) || canvasNodeImage(target);
            const styleImage = canvasNodePrimaryImage(style) || canvasNodeImage(style) || canvasEntityNodeImage(style);
            if (!targetImage || !styleImage) {
                message.warning(t("canvas.projectPage.styleTransferImageMissing"));
                return;
            }
            const childId = nanoid();
            const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
            const imageId = nanoid();
            const references = [
                { id: target.id, name: `${target.title || target.id}.png`, type: targetImage.mimeType || "image/png", dataUrl: targetImage.content, storageKey: targetImage.storageKey },
                { id: style.id, name: `${style.title || style.id}.png`, type: styleImage.mimeType || "image/png", dataUrl: styleImage.content, storageKey: styleImage.storageKey },
            ];
            setStyleTransferPair(null);
            setRunningNodeId(childId);
            const nextNodes: CanvasNodeData[] = [
                ...nodesRef.current,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: t("canvas.projectPage.styleTransferNodeTitle", { name: target.title || t("assets.kinds.image") }),
                    position: { x: target.position.x + target.width + 96, y: target.position.y },
                    width: imageConfig.width,
                    height: imageConfig.height,
                    metadata: {
                        prompt: "",
                        status: NODE_STATUS_IDLE,
                        images: [{ id: imageId, status: NODE_STATUS_IDLE, content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }],
                        generationType: "edit",
                        model: "local-style-transfer",
                        count: 1,
                        references: references.map(referenceUrl).filter((url): url is string => Boolean(url)),
                        referenceIds: [target.id, style.id],
                    },
                },
            ];
            const nextConnections = [...connectionsRef.current, { id: nanoid(), fromNodeId: target.id, toNodeId: childId }, { id: nanoid(), fromNodeId: style.id, toNodeId: childId }];
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            updateProject(projectId, { nodes: nextNodes, connections: nextConnections });
            setSelectedNodeIds(new Set([childId]));
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, target.id, childId);
            try {
                await flushCanvasProjectBeforeGeneration(projectId);
                await runCanvasImageTask(
                    {
                        mode: "image",
                        model: "local-style-transfer",
                        prompt: "",
                        referenceNodeIds: [target.id, style.id],
                        count: 1,
                        imageIds: [imageId],
                        params: { strength: params.strength, kind: params.kind, keepBlack: params.keepBlack, bgFollow: params.bgFollow },
                        clientTaskId: crypto.randomUUID(),
                        projectId,
                        nodeId: childId,
                        sourceNodeId: target.id,
                    },
                    controller.signal,
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [finishGenerationRequest, flushCanvasProjectBeforeGeneration, message, projectId, startGenerationRequest, t, updateProject],
    );

    const handleFontSizeChange = useCallback((nodeId: string, fontSize: number) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, fontSize } } : node)));
    }, []);

    const handleUploadRequest = useCallback((nodeId?: string, position?: Position) => {
        // 上传入口可能从“添加参考”状态下触发；先退出参考选择，避免上传后仍被锁在选择模式。
        setReferencePickerNodeId(null);
        uploadTargetRef.current = { nodeId, position };
        if (imageInputRef.current) {
            const target = nodeId ? nodesRef.current.find((node) => node.id === nodeId) : null;
            imageInputRef.current.accept = target && isImageConversionSource(target) ? "image/*,.svg" : "image/*,.svg,video/*,audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav";
        }
        imageInputRef.current?.click();
    }, []);

    const handleImageInputChange = useCallback(
        async (event: ReactChangeEvent<HTMLInputElement>) => {
            const uploadTargetNode = nodesRef.current.find((node) => node.id === uploadTargetRef.current?.nodeId);
            const imageTarget = Boolean(uploadTargetNode && isImageConversionSource(uploadTargetNode));
            const files = Array.from(event.target.files || []).filter((f) => imageTarget ? isImageFile(f) : isImageFile(f) || f.type.startsWith("video/") || isAudioFile(f));
            if (!files.length) {
                uploadTargetRef.current = null;
                event.target.value = "";
                return;
            }

            const target = uploadTargetRef.current;
            const basePosition = target?.position || screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
            const STAGGER = 40; // Offset between multiple imported files.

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
                    const nextSize = fitNodeSize(video.width || 1280, video.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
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
                                    ...(isImageConversionSource(node) && node.type === CanvasNodeType.Config ? { images: node.metadata?.images?.map((item) => item.id === (node.metadata?.primaryImageId || node.metadata?.images?.[0]?.id) ? { ...item, content: previewUrl, storageKey: undefined, status: NODE_STATUS_LOADING } : item) } : {}) } }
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
                                    ? isImageConversionSource(node) && node.type === CanvasNodeType.Config ? {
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
                for (let i = 0; i < rest.length; i++) {
                    const offsetPos = { x: basePosition.x + (i + 1) * STAGGER, y: basePosition.y + (i + 1) * STAGGER };
                    const f = rest[i];
                    if (isAudioFile(f)) {
                        void createAudioFileNode(f, offsetPos);
                    } else if (f.type.startsWith("video/")) {
                        void createVideoFileNode(f, offsetPos);
                    } else {
                        void createImageFileNode(f, offsetPos);
                    }
                }
            } else {
                // Without a replacement target, create all files near the canvas center.
                for (let i = 0; i < files.length; i++) {
                    const offsetPos = { x: basePosition.x + i * STAGGER, y: basePosition.y + i * STAGGER };
                    const f = files[i];
                    if (isAudioFile(f)) {
                        void createAudioFileNode(f, offsetPos);
                    } else if (f.type.startsWith("video/")) {
                        void createVideoFileNode(f, offsetPos);
                    } else {
                        void createImageFileNode(f, offsetPos);
                    }
                }
            }

            uploadTargetRef.current = null;
            event.target.value = "";
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, screenToCanvas, size.height, size.width],
    );

    const handleDrop = useCallback(
        (event: ReactDragEvent<HTMLDivElement>) => {
            event.preventDefault();
            if (event.dataTransfer.types.includes("application/x-smart-storyboard-slot")) return;

            // 内部引用拖拽：H3 输出视频 / 侧边栏素材 → 直接落库生成节点（复用 storageKey，不重新上传）
            const refPayload = event.dataTransfer.getData("application/x-infinite-canvas-ref");
            if (refPayload) {
                try {
                    const ref = JSON.parse(refPayload) as Parameters<typeof createNodeFromCanvasRef>[0];
                    if (ref.type === "character" || ref.kind === "character" || ref.url || ref.dataUrl || ref.storageKey) {
                        createNodeFromCanvasRef(ref, screenToCanvas(event.clientX, event.clientY));
                        return;
                    }
                } catch {
                    // 解析失败则继续走外部文件逻辑
                }
            }

            const files = Array.from(event.dataTransfer.files).filter((item) => isImageFile(item) || item.type.startsWith("video/") || isAudioFile(item));
            if (!files.length) return;

            const basePos = screenToCanvas(event.clientX, event.clientY);
            const STAGGER = 40;
            for (let i = 0; i < files.length; i++) {
                const pos = { x: basePos.x + i * STAGGER, y: basePos.y + i * STAGGER };
                const f = files[i];
                if (isAudioFile(f)) {
                    void createAudioFileNode(f, pos);
                } else if (f.type.startsWith("video/")) {
                    void createVideoFileNode(f, pos);
                } else {
                    void createImageFileNode(f, pos);
                }
            }
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, createNodeFromCanvasRef, screenToCanvas],
    );

    const startTitleEditing = useCallback(() => {
        setTitleDraft(currentProject?.title || t("canvas.projectPage.untitledCanvas"));
        setTitleEditing(true);
    }, [currentProject?.title, t]);

    const finishTitleEditing = useCallback(() => {
        const nextTitle = titleDraft.trim();
        if (nextTitle) renameProject(projectId, nextTitle);
        setTitleEditing(false);
    }, [projectId, renameProject, titleDraft]);

    const preventCanvasContextMenu = useCallback((event: ReactMouseEvent) => {
        const target = event.target as HTMLElement;
        if (target.closest("[data-node-id],[data-connection-id]")) return;
        event.preventDefault();
        setContextMenu(null);
        if (target.closest("[data-canvas-no-zoom],[data-connection-create-menu]")) return;
        if (refPickActive || characterImagePickerActive) return;
        setNodeCreatePosition(null);
        setPendingConnectionCreate({ connection: null, position: screenToCanvas(event.clientX, event.clientY) });
    }, [characterImagePickerActive, refPickActive, screenToCanvas]);

    const handleGenerateNode = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string, loopContext?: CanvasLoopRuntimeContext) => {
            // 同一源节点已有生成请求时，重复点击/重复事件只复用当前请求，
            // 不再新建结果节点，也不向 Backend 再提交一次模型任务。
            const requestKey = loopContext ? `${nodeId}:loop:${loopContext.nodeId}:${loopContext.index}` : nodeId;
            const activeRequest = generationRequestsRef.current.get(requestKey)
                || (!loopContext ? [...generationRequestsRef.current.values()].find((request) => request.originNodeId === nodeId) : undefined);
            if (activeRequest) {
                if (loopContext) throw new Error("下游节点已有生成任务，循环无法继续");
                return;
            }
            const loopOwner = loopContext?.nodeId ? loopContext.initialNodes?.get(loopContext.nodeId) || nodesRef.current.find((node) => node.id === loopContext.nodeId) : undefined;
            const storedSourceNode = nodesRef.current.find((node) => node.id === nodeId);
            const sourceNode = storedSourceNode || (loopContext?.loopOutput && loopOwner ? {
                ...loopOwner,
                id: nodeId,
                type: CanvasNodeType.Config,
                title: `第 ${loopContext.loopOutput.slotIndex + 1} 轮`,
                metadata: { ...loopOwner.metadata, smart: true, generationMode: mode, loopOutputSlot: true, loopSourceId: loopContext.nodeId,
                    loopOutputGroupId: loopContext.loopOutput.outputGroupId, loopSlotIndex: loopContext.loopOutput.slotIndex },
            } : undefined);
            const generationNodes = loopContext?.initialNodes && sourceNode
                ? [...loopContext.initialNodes.values()].filter((node) => node.id !== nodeId).concat({
                    ...sourceNode, type: CanvasNodeType.Config,
                    metadata: { ...sourceNode.metadata, smart: true, generationMode: mode },
                })
                : storedSourceNode || !sourceNode ? nodesRef.current : [...nodesRef.current, sourceNode];
            if (loopContext && !sourceNode) throw new Error("循环下游节点已不存在");
            const initialNode = loopContext?.initialNodes?.get(nodeId) || sourceNode;
            const loopNode = loopOwner;
            const configSource = loopContext?.loopOutput ? loopNode || sourceNode : sourceNode;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, configSource, mode), ...(loopContext ? { count: "1" } : {}) };
            if (generationConfig.model !== VIDEO_CONCAT_MODEL && !isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                if (loopContext) throw new Error("下游节点的模型配置不可用");
                return;
            }

            // useBuiltinPanel.writeBackToSelf reuses built-in generation while writing the result back to the plugin node.
            // Image mode currently supports display-only nodes such as panoramas, with a useBuiltinPanel.promptPrefix.
            const builtinPanel = sourceNode ? getNodeDefinition(sourceNode.type)?.useBuiltinPanel : undefined;
            if (sourceNode && builtinPanel?.writeBackToSelf && builtinPanel.mode === "image") {
                const scene = prompt.trim();
                if (!scene) {
                    if (loopContext) throw new Error("下游节点缺少提示词");
                    return;
                }
                if (!loopContext) setRunningNodeId(nodeId);
                const controller = startGenerationRequest(requestKey, nodeId, nodeId);
                const unlinkLoopAbort = linkLoopAbort(loopContext?.signal, controller);
                const nextNodes = nodesRef.current.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt: scene, status: NODE_STATUS_IDLE, errorDetails: undefined } } : node));
                nodesRef.current = nextNodes;
                setNodes(nextNodes);
                updateProject(projectId, { nodes: nextNodes });
                try {
                    const fullPrompt = (builtinPanel.promptPrefix || "") + scene;
                    const context = await hydrateNodeGenerationContext(buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, fullPrompt, undefined, loopContext), { preserveStorageKeys: true });
                    const refs = context.referenceImages;
                    await flushCanvasProjectBeforeGeneration(projectId);
                    const size = resolveComfyImageSize(generationConfig.size);
                    const task = await runCanvasImageTask(
                        {
                            mode: "image",
                            model: generationConfig.model,
                            prompt: context.prompt,
                            references: refs,
                            ...(context.loopInputImages.length ? { loopInputImages: context.loopInputImages } : {}),
                            ...size,
                            size: `${size.width}x${size.height}`,
                            quality: generationConfig.quality,
                            count: 1,
                            params: { ...(sourceNode.metadata?.comfyParams || {}), writeBackToTarget: true },
                            clientTaskId: crypto.randomUUID(),
                            projectId,
                            nodeId,
                            sourceNodeId: nodeId,
                        },
                        controller.signal,
                    );
                    recordLoopGenerationOutput(loopContext, sourceNode, "image", task);
                    setDialogNodeId(null);
                } catch (error) {
                    if (loopContext) throw error;
                    if (!isGenerationCanceled(error)) {
                        const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                        message.error(errorDetails);
                    }
                } finally {
                    unlinkLoopAbort();
                    finishGenerationRequest(requestKey, controller);
                }
                return;
            }

            if (!loopContext) setRunningNodeId(nodeId);
            const runController = startGenerationRequest(requestKey, nodeId, nodeId);
            const unlinkLoopAbort = linkLoopAbort(loopContext?.signal, runController);
            try {
                const outputBinding = loopContext?.loopOutput || singleLoopOutputBinding(sourceNode, nodesRef.current);
                const sourceTextContent = initialNode?.type === CanvasNodeType.Text ? initialNode.metadata?.content?.trim() || "" : "";
                const editingTextNode = !loopContext && mode === "text" && Boolean(sourceTextContent);
                const rawGenerationContext = buildNodeGenerationContext(nodeId, generationNodes, loopContext?.initialConnections || connectionsRef.current,
                    editingTextNode ? t("canvas.projectPage.editTextPrompt", { source: sourceTextContent, prompt }) : prompt, undefined, loopContext);
                const activeImageHistory = !loopContext && mode === "image" && sourceNode?.type === CanvasNodeType.Config && sourceNode.metadata?.smart && sourceNode.metadata.activeImageHistoryExplicit === true && sourceNode.metadata.activeImageHistoryId
                    ? sourceNode.metadata.images?.find((image) => image.id === sourceNode.metadata?.activeImageHistoryId)?.generationSnapshot
                    : undefined;
                const generationContext = activeImageHistory ? rawGenerationContext : await hydrateNodeGenerationContext(rawGenerationContext, { preserveStorageKeys: mode === "image" });
                const effectivePrompt = (activeImageHistory && activeImageHistory.prompt.trim() === prompt.trim()
                    ? activeImageHistory.effectivePrompt
                    : generationContext.prompt).trim();
                if (runController.signal.aborted) return;
                if (!effectivePrompt && (mode === "text" || mode === "audio")) {
                    if (loopContext) throw new Error("下游节点缺少提示词");
                    return;
                }
                if (mode === "image") {
                    if (loopContext?.loopOutput && generationContext.referenceVideos.length) throw new Error(t("canvas.loopNode.videoToImageUnsupported"));
                    const count = getGenerationCount(generationConfig.count);
                    const isImageNode = initialNode?.type === CanvasNodeType.Image;
                    const sourceReference =
                        isImageNode && !loopContext && initialNode?.metadata?.content && !productionImageInput(initialNode)
                            ? [{ id: initialNode.id, name: `${initialNode.title || initialNode.id}.png`, type: initialNode.metadata.mimeType || "image/png", dataUrl: initialNode.metadata.storageKey ? "" : initialNode.metadata.content, storageKey: initialNode.metadata.storageKey }]
                            : [];
                    const referenceImages = activeImageHistory
                        ? resolveImageGenerationReferences(activeImageHistory.references)
                        : [...new Map([...sourceReference, ...generationContext.referenceImages].map((image) => [image.id, image])).values()];
                    // 工作流路由、场景默认参数和渠道凭据由 Backend 统一解析；前端只提交节点手填参数。
                    const comfyParams = configSource?.metadata?.comfyParams;
                    // 稳定请求 ID 同时决定 Backend 创建的结果节点 ID；网页不再自行创建占位节点。
                    const clientTaskId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
                    await flushCanvasProjectBeforeGeneration(projectId);
                    if (!loopContext) {
                        setSelectedNodeIds(new Set([nodeId]));
                        setSelectedConnectionId(null);
                        setDialogNodeId(nodeId);
                    }
                    const size = resolveComfyImageSize(generationConfig.size);
                    const task = await runCanvasImageTask(
                        {
                            mode: "image",
                            ...(configSource?.metadata?.maskEdit ? { maskEdit: true } : {}),
                            model: generationConfig.model,
                            prompt: effectivePrompt,
                            references: referenceImages,
                            ...(generationContext.loopInputImages.length ? { loopInputImages: generationContext.loopInputImages } : {}),
                            ...size,
                            size: `${size.width}x${size.height}`,
                            quality: generationConfig.quality,
                            count: loopContext || outputBinding ? 1 : count,
                            ...(outputBinding ? { loopOutput: outputBinding } : {}),
                            runTarget: configSource?.metadata?.imageRunTarget,
                            // 角色/场景/道具是实体资产节点：生成结果直接回写本节点的权威图字段
                            // （characterImages[选中造型] / sceneImage / propImage），不新建结果节点。
                            params: isEntityAssetNode(sourceNode) ? { ...(comfyParams || {}), writeBackToTarget: true } : comfyParams,
                            ...(sourceNode?.type === CanvasNodeType.Config && sourceNode.metadata?.smart ? {
                                historySnapshot: { prompt, size: generationConfig.size, background: generationConfig.background, maskEdit: configSource?.metadata?.maskEdit },
                            } : {}),
                            clientTaskId,
                            projectId,
                            nodeId,
                            sourceNodeId: nodeId,
                        },
                        runController.signal,
                    );
                    if (sourceNode) recordLoopGenerationOutput(loopContext, sourceNode, "image", task);
                    return;
                }

                if (mode === "video") {
                    if (generationConfig.model === VIDEO_CONCAT_MODEL && generationContext.referenceVideos.length < 2) {
                        throw new Error("视频拼接至少需要连接两个视频");
                    }
                    // 首次生成、结果节点创建与重试统一由 Backend；自定义脚本再由唯一浏览器认领执行。
                    const clientTaskId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : undefined;
                    await flushCanvasProjectBeforeGeneration(projectId);
                    const task = await runCanvasVideoTask(
                        {
                            mode: "video",
                            model: generationConfig.model,
                            prompt: effectivePrompt,
                            references: generationContext.referenceImages,
                            videoReferences: generationContext.referenceVideos.map((item) => ({ id: item.id, name: item.name, url: item.url, storageKey: item.storageKey, mimeType: item.type })),
                            ...(outputBinding ? { loopOutput: outputBinding } : {}),
                            size: generationConfig.size,
                            seconds: generationConfig.videoSeconds,
                            resolution: generationConfig.vquality,
                            runTarget: configSource?.metadata?.videoRunTarget,
                            params: configSource?.metadata?.comfyParams,
                            clientTaskId,
                            projectId,
                            nodeId,
                            sourceNodeId: nodeId,
                        },
                        runController.signal,
                    );
                    if (sourceNode) recordLoopGenerationOutput(loopContext, sourceNode, "video", task);
                    return;
                }

                if (mode === "audio") {
                    const clientTaskId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : undefined;
                    await flushCanvasProjectBeforeGeneration(projectId);
                    const task = await runCanvasAudioTask(
                        {
                            mode: "audio",
                            model: generationConfig.model,
                            prompt: effectivePrompt,
                            audioReferences: generationContext.referenceAudios.map((item) => ({ id: item.id, name: item.name, url: item.url, storageKey: item.storageKey, mimeType: item.type })),
                            ...(outputBinding ? { loopOutput: outputBinding } : {}),
                            params: { voice: generationConfig.audioVoice, format: generationConfig.audioFormat, speed: generationConfig.audioSpeed, instructions: generationConfig.audioInstructions },
                            clientTaskId,
                            projectId,
                            nodeId,
                            sourceNodeId: nodeId,
                        },
                        runController.signal,
                    );
                    if (sourceNode) recordLoopGenerationOutput(loopContext, sourceNode, "audio", task);
                    return;
                }

                if (mode === "text") {
                    await flushCanvasProjectBeforeGeneration(projectId);
                    const task = await runCanvasTextTask(
                        {
                            mode: "text",
                            model: generationConfig.model,
                            prompt: effectivePrompt,
                            count: loopContext || outputBinding ? 1 : getGenerationCount(String(sourceNode?.metadata?.textCount || 1)),
                            references: generationContext.referenceImages,
                            ...(outputBinding ? { loopOutput: outputBinding } : {}),
                            params: { systemPrompt: generationConfig.systemPrompt, reasoningEffort: generationConfig.reasoningEffort, ...(sourceNode?.type === CanvasNodeType.Config && sourceNode.metadata?.smart ? { targetTextNodeId: nodeId } : {}) },
                            projectId,
                            nodeId,
                            sourceNodeId: nodeId,
                            resultPolicy: "replace-active",
                            clientTaskId: typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : undefined,
                        },
                        runController.signal,
                    );
                    if (sourceNode) recordLoopGenerationOutput(loopContext, sourceNode, "text", task);
                    return;
                }
            } catch (error) {
                if (loopContext) throw error;
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : t("canvas.projectPage.generationFailed");
                message.error(errorDetails);
            } finally {
                unlinkLoopAbort();
                finishGenerationRequest(requestKey, runController);
                if (!loopContext) setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, startGenerationRequest, t],
    );
    const runLoop = useCallback(
        async (loopNodeId: string) => {
            if (loopAbortRef.current || loopPreparingRef.current) return;
            loopPreparingRef.current = true;
            try {
                await flushCanvasProjectBeforeGeneration(projectId);
            } catch (error) {
                loopPreparingRef.current = false;
                message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                return;
            }
            const savedProject = useCanvasStore.getState().projects.find((project) => project.id === projectId);
            if (!savedProject) { loopPreparingRef.current = false; return; }
            nodesRef.current = savedProject.nodes;
            connectionsRef.current = savedProject.connections;
            const loopNode = nodesRef.current.find((node) => node.id === loopNodeId);
            if (!loopNode || loopNode.type !== CanvasNodeType.Loop) { loopPreparingRef.current = false; return; }
            const metadata = loopNode.metadata || {};
            const mode = generationModeForLoopTarget(loopNode);
            const inputs = buildLoopSourceInputs(loopNodeId, nodesRef.current, connectionsRef.current)
                .flatMap((input) => input.type === "group" ? input.children : [input]);
            const countSlots = (type: NodeGenerationInput["type"]) => new Set(inputs.filter((input) => input.type === type).map((input) => input.nodeId)).size;
            const promptCount = countSlots("text");
            const plan = buildLoopRunInputPlan(loopNodeId, nodesRef.current, connectionsRef.current);
            const mediaKinds = new Set(inputs.filter((input) => input.type === "image" || input.type === "video" || input.type === "audio").map((input) => input.type));
            if (mediaKinds.size > 1) {
                loopPreparingRef.current = false;
                message.warning(t("canvas.loopNode.mixedMedia"));
                return;
            }
            const inputKind = mediaKinds.values().next().value as "image" | "video" | "audio" | undefined;
            const supportsInput = !inputKind
                || mode === "image" && inputKind === "image"
                || mode === "video" && (inputKind === "image" || inputKind === "video")
                || mode === "audio" && inputKind === "audio"
                || mode === "text" && inputKind === "image";
            if (!supportsInput) {
                loopPreparingRef.current = false;
                message.warning(t("canvas.loopNode.mediaMismatch"));
                return;
            }
            if (plan.mediaKind && mediaKinds.size && !mediaKinds.has(plan.mediaKind)) {
                loopPreparingRef.current = false;
                message.warning(t("canvas.loopNode.mediaMismatch"));
                return;
            }
            if (plan.mediaKind && plan.availableRounds === 0) {
                loopPreparingRef.current = false;
                message.warning(t("canvas.loopNode.noMediaAtStart"));
                return;
            }
            const loopOwnInput = Boolean(metadata.composerContent?.trim() || metadata.prompt?.trim() || metadata.model);
            const hasInput = loopOwnInput
                || Boolean(metadata.loopPromptEnabled && ((metadata.loopPrompts !== undefined ? metadata.loopPrompts.some((value) => value.trim()) : metadata.loopPrompt?.trim()) || inputs.some((input) => input.type === "text")))
                || Boolean(plan.sourceCount || promptCount);
            if (!hasInput) {
                loopPreparingRef.current = false;
                message.warning(t("canvas.loopNode.noInput"));
                return;
            }
            const total = plan.rounds;
            const runId = crypto.randomUUID();
            const baseContext: CanvasLoopRuntimeContext = { index: 0, total, nodeId: loopNodeId };
            if (mode === "image") {
                const prompt = metadata.composerContent ?? metadata.prompt ?? "";
                const context = buildNodeGenerationContext(loopNodeId, nodesRef.current, connectionsRef.current, prompt, undefined, baseContext);
                const model = buildGenerationConfig(effectiveConfig, loopNode, mode).model;
                if (resolveModelChannel(effectiveConfig, model).kind === "comfyui") {
                    const requiredImages = context.referenceImages.length + context.loopInputImages.length;
                    const workflowName = resolveModelWorkflow(effectiveConfig, model, requiredImages);
                    if (workflowName) {
                        let detail: Awaited<ReturnType<typeof fetchWorkflowDetail>>;
                        try { detail = await fetchWorkflowDetail(workflowName); }
                        catch (error) {
                            loopPreparingRef.current = false;
                            message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                            return;
                        }
                        const availableImages = (detail.config?.fields || []).filter((field) => isWorkflowImageField(field, detail.workflow)).length;
                        if (requiredImages > availableImages) {
                            loopPreparingRef.current = false;
                            message.error(`工作流「${workflowName}」只有 ${availableImages} 个图片输入槽，本轮需要 ${requiredImages} 张；请配置支持当前参考数量的工作流`);
                            return;
                        }
                    }
                }
            }
            const controller = new AbortController();
            loopPreparingRef.current = false;
            const initialNodes = new Map(nodesRef.current.map((node) => [node.id, node]));
            const initialConnections = [...connectionsRef.current];
            loopAbortRef.current = controller;
            setRunningLoopId(loopNodeId);
            setLoopProgress({ current: 0, total });
            try {
                const prepared = await prepareCanvasLoop({ projectId, loopNodeId, runId, mode, totalRounds: total, roundInputNodeIds: plan.roundInputNodeIds });
                const parallelRounds = metadata.loopMode === "parallel" && total > 1;
                const model = buildGenerationConfig(effectiveConfig, loopNode, mode).model;
                const hasComfy = resolveModelChannel(effectiveConfig, model).kind === "comfyui";
                const configuredInstances = parallelRounds && hasComfy
                    ? await request<{ instances: string[] }>("GET", "/api/comfyui/instances", undefined, { signal: controller.signal }).then((response) => response.instances.filter((value) => value.trim()).length).catch(() => 1)
                    : 6;
                const parallelLimit = parallelRounds ? Math.min(6, Math.max(1, configuredInstances)) : 1;
                let completed = 0;
                const runRound = async (index: number) => {
                    controller.signal.throwIfAborted();
                    const roundIndex = plan.start + index * plan.batchSize;
                    const slotNodeId = prepared.slotNodeIds[index];
                    if (!slotNodeId) throw new Error(`循环结果槽缺失：第 ${index + 1} 轮`);
                    const loopContext: CanvasLoopRuntimeContext = {
                        index, total, nodeId: loopNodeId, signal: controller.signal, initialNodes, initialConnections,
                        loopOutput: { loopNodeId, roundIndex, slotIndex: index, totalRounds: total, slotNodeId, outputGroupId: prepared.outputGroupId },
                    };
                    const prompt = metadata.composerContent ?? metadata.prompt ?? "";
                    await handleGenerateNode(slotNodeId, mode, prompt, loopContext);
                    completed += 1;
                    setLoopProgress({ current: completed, total });
                };
                await runLoopGenerationRounds(total, parallelLimit, controller, runRound);
            } catch (error) {
                if (!isGenerationCanceled(error)) message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
            } finally {
                if (loopAbortRef.current === controller) loopAbortRef.current = null;
                setRunningLoopId(null);
                setLoopProgress(undefined);
            }
        },
        [effectiveConfig, flushCanvasProjectBeforeGeneration, handleGenerateNode, message, projectId, t],
    );

    const stopLoop = useCallback(() => {
        loopAbortRef.current?.abort();
    }, []);

    const runNodeOrLoop = useCallback(async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => {
        const loop = loopForGenerationCommand(nodeId, nodesRef.current, connectionsRef.current);
        if (loop) return runLoop(loop.id);
        return handleGenerateNode(nodeId, mode, prompt);
    }, [handleGenerateNode, runLoop]);
    useEffect(() => {
        generateNodeRef.current = runNodeOrLoop;
    }, [runNodeOrLoop]);

    const handleRetryNode = useCallback(
        async (initialNode: CanvasNodeData, imageId?: string) => {
            let node = initialNode;
            let projectFlushed = false;
            const activeRequest = generationRequestsRef.current.get(node.id);
            if (activeRequest) return;
            if (node.metadata?.maskEdit) {
                try {
                    await flushCanvasProjectBeforeGeneration(projectId);
                    projectFlushed = true;
                    node = useCanvasStore.getState().projects.find((project) => project.id === projectId)?.nodes.find((item) => item.id === node.id) || node;
                } catch (error) {
                    message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                    return;
                }
            }
            const sourceNode = findRetrySourceNode(node.id, nodesRef.current, connectionsRef.current) || node;
            // 失败结果节点的面板允许重新选择模型。重试时优先沿用结果节点当前模型，
            // 避免回溯到上游配置节点里的旧模型（例如“视频拼接”）而与面板显示不一致。
            const retryConfigSource = node.metadata?.model ? { ...sourceNode, metadata: { ...sourceNode.metadata, model: node.metadata.model } } : sourceNode;
            const smartMode = node.type === CanvasNodeType.Config && node.metadata?.smart ? node.metadata.generationMode || "image" : undefined;
            const retryUseCanvasDispatcher = node.type === CanvasNodeType.Image || (node.type === CanvasNodeType.Config && smartMode === "image");
            // A normal retry of a failed Backend image task should reuse the frozen
            // task input. Reconstructing from current canvas metadata can lose the
            // prompt or references on older/result nodes and send nothing useful.
            if (!imageId && retryUseCanvasDispatcher && typeof node.metadata?.runtimeTaskId === "string") {
                try {
                    const { task } = await fetchBackendTask(node.metadata.runtimeTaskId);
                    const input = task?.input;
                    const belongsToNode = task?.projectId === projectId
                        && (task.nodeId === node.id || input?.sourceNodeId === sourceNode.id);
                    if (task?.kind === "canvas-image" && belongsToNode && ["failed", "cancelled"].includes(task.status)) {
                        await retryBackendTask(task.id);
                        return;
                    }
                } catch (error) {
                    message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                    return;
                }
            }
            const baseSavedImageMetadata = node.type === CanvasNodeType.Image || (node.type === CanvasNodeType.Config && smartMode === "image") ? node.metadata : undefined;
            // A smart image node follows its current incoming references by default.
            // Only an explicit history selection (or retrying a specific history slot)
            // should freeze the old reference snapshot, matching handleGenerateNode.
            const selectedImageHistoryId = imageId || (node.type === CanvasNodeType.Config
                ? node.metadata?.activeImageHistoryExplicit === true ? node.metadata?.activeImageHistoryId || node.metadata?.primaryImageId : undefined
                : node.metadata?.primaryImageId);
            const selectedImageHistory = selectedImageHistoryId ? baseSavedImageMetadata?.images?.find((image) => image.id === selectedImageHistoryId)?.generationSnapshot : undefined;
            const savedImageMetadata = selectedImageHistory && baseSavedImageMetadata ? {
                ...baseSavedImageMetadata,
                model: selectedImageHistory.model,
                quality: selectedImageHistory.quality,
                size: selectedImageHistory.size,
                background: selectedImageHistory.background,
                count: selectedImageHistory.count,
                comfyParams: selectedImageHistory.params,
                generationType: selectedImageHistory.maskEdit || selectedImageHistory.references.length ? "edit" as const : "generation" as const,
                maskEdit: selectedImageHistory.maskEdit,
            } : baseSavedImageMetadata;
            const hasSavedImageMetadata = Boolean(savedImageMetadata?.generationType);
            const generationConfig =
                hasSavedImageMetadata && savedImageMetadata
                    ? {
                          ...effectiveConfig,
                          model: savedImageMetadata.model || effectiveConfig.imageModel || effectiveConfig.model,
                          quality: savedImageMetadata.quality || effectiveConfig.quality,
                          size: savedImageMetadata.size || effectiveConfig.size,
                          background: savedImageMetadata.background ?? effectiveConfig.background,
                          count: "1",
                      }
                    : {
                          ...buildGenerationConfig(effectiveConfig, retryConfigSource, smartMode || (node.type === CanvasNodeType.Text ? "text" : node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image")),
                          count: "1",
                      };
            if (generationConfig.model !== VIDEO_CONCAT_MODEL && !isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }

            const retrySourcePrompt = sourceNode.metadata?.composerContent || sourceNode.metadata?.prompt || node.metadata?.prompt || "";
            const context = selectedImageHistory
                ? null
                : await (async () => {
                      const sourceContext = await hydrateNodeGenerationContext(buildNodeGenerationContext(sourceNode.id, nodesRef.current, connectionsRef.current, retrySourcePrompt), { preserveStorageKeys: retryUseCanvasDispatcher });
                      if (sourceNode.id === node.id) return sourceContext;
                      // 结果节点面板展示的是结果节点自己的参考图。重试时不能只回溯到配置节点，
                      // 否则配置节点没有直接连图时，H3 会收到空的 references。
                      const targetContext = await hydrateNodeGenerationContext(buildNodeGenerationContext(node.id, nodesRef.current, connectionsRef.current, retrySourcePrompt), { preserveStorageKeys: retryUseCanvasDispatcher });
                      return targetContext.referenceImages.length || targetContext.referenceVideos.length || targetContext.referenceAudios.length ? targetContext : sourceContext;
                  })();
            const prompt = (selectedImageHistory?.effectivePrompt || (
                savedImageMetadata?.maskEdit && typeof savedImageMetadata.composerContent === "string"
                    ? savedImageMetadata.composerContent
                    : savedImageMetadata?.prompt || retrySourcePrompt || context?.prompt || ""
            )).trim();
            if (!prompt) {
                message.warning(t("canvas.projectPage.retryPromptMissing"));
                return;
            }
            const useReferenceImages = selectedImageHistory
                ? Boolean(selectedImageHistory.maskEdit || selectedImageHistory.references.length)
                : Boolean(context?.referenceImages.length || savedImageMetadata?.maskEdit || savedImageMetadata?.generationType === "edit");
            let retryReferenceImages: ReferenceImage[] | null;
            if (selectedImageHistory) {
                retryReferenceImages = resolveImageGenerationReferences(selectedImageHistory.references);
            } else if (context?.referenceImages.length) {
                // Live links are the default source for smart-node retries, same as a new run.
                retryReferenceImages = context.referenceImages;
            } else {
                const savedReferences = hasSavedImageMetadata && savedImageMetadata
                    ? await resolveMetadataReferences(savedImageMetadata)
                    : null;
                retryReferenceImages = savedReferences?.length ? savedReferences : sourceNodeReferenceImages(sourceNode);
            }
            if (useReferenceImages && !retryReferenceImages?.length) {
                message.error(t("canvas.projectPage.referenceMissing"));
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === node.id
                            ? {
                                  ...item,
                                  metadata: {
                                      ...item.metadata,
                                      status: item.metadata?.content ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR,
                                      errorDetails: item.metadata?.content ? undefined : t("canvas.projectPage.referenceMissing"),
                                      images: item.metadata?.images?.map((image) => (image.id === imageId ? { ...image, status: NODE_STATUS_ERROR, errorDetails: t("canvas.projectPage.referenceMissing") } : image)),
                                  },
                              }
                            : item,
                    ),
                );
                return;
            }
            const retryImages = retryReferenceImages || [];
            // 客户端预生成 taskId 只交给 Backend 调度任务；直连请求刷新后无法续跑。
            const retryClientTaskId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
            const retryUseVideoDispatcher = node.type === CanvasNodeType.Video || (node.type === CanvasNodeType.Config && smartMode === "video");
            const retryUseTextDispatcher = node.type === CanvasNodeType.Text || (node.type === CanvasNodeType.Config && smartMode === "text");
            const retryUseAudioDispatcher = node.type === CanvasNodeType.Audio || (node.type === CanvasNodeType.Config && smartMode === "audio");

            setRunningNodeId(node.id);
            if (retryUseCanvasDispatcher) {
                const targetImageId = imageId || node.metadata?.primaryImageId || node.metadata?.images?.[0]?.id;
                const controller = startGenerationRequest(node.id, sourceNode.id, node.id);
                try {
                    if (!projectFlushed) await flushCanvasProjectBeforeGeneration(projectId);
                    const size = resolveComfyImageSize(generationConfig.size);
                    await runCanvasImageTask(
                        {
                            mode: "image",
                            ...(savedImageMetadata?.maskEdit ? { maskEdit: true } : {}),
                            model: generationConfig.model,
                            prompt,
                            references: retryImages,
                            ...size,
                            size: `${size.width}x${size.height}`,
                            quality: generationConfig.quality,
                            count: 1,
                            ...(targetImageId ? { imageIds: [targetImageId] } : {}),
                            runTarget: sourceNode.metadata?.imageRunTarget,
                            params: savedImageMetadata?.comfyParams ?? sourceNode.metadata?.comfyParams,
                            clientTaskId: retryClientTaskId,
                            projectId,
                            nodeId: node.id,
                            sourceNodeId: sourceNode.id,
                        },
                        controller.signal,
                    );
                } catch (error) {
                    if (!isGenerationCanceled(error)) message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                } finally {
                    finishGenerationRequest(node.id, controller);
                    setRunningNodeId(null);
                }
                return;
            }
            if (retryUseVideoDispatcher) {
                const retryVideos = context?.referenceVideos || [];
                if (generationConfig.model === VIDEO_CONCAT_MODEL && retryVideos.length < 2) {
                    message.error("视频拼接至少需要连接两个视频");
                    setRunningNodeId(null);
                    return;
                }
                const controller = startGenerationRequest(node.id, sourceNode.id, node.id);
                try {
                    await flushCanvasProjectBeforeGeneration(projectId);
                    await runCanvasVideoTask(
                        {
                            mode: "video",
                            model: generationConfig.model,
                            prompt,
                            references: retryImages,
                            videoReferences: retryVideos.map((item) => ({ id: item.id, name: item.name, url: item.url, storageKey: item.storageKey, mimeType: item.type })),
                            size: generationConfig.size,
                            seconds: generationConfig.videoSeconds,
                            resolution: generationConfig.vquality,
                            params: sourceNode.metadata?.comfyParams,
                            clientTaskId: retryClientTaskId,
                            projectId,
                            nodeId: node.id,
                            sourceNodeId: sourceNode.id,
                        },
                        controller.signal,
                    );
                } catch (error) {
                    if (!isGenerationCanceled(error)) message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                } finally {
                    finishGenerationRequest(node.id, controller);
                    setRunningNodeId(null);
                }
                return;
            }
            if (retryUseTextDispatcher) {
                const controller = startGenerationRequest(node.id, sourceNode.id, node.id);
                try {
                    await flushCanvasProjectBeforeGeneration(projectId);
                    await runCanvasTextTask(
                        {
                            mode: "text",
                            model: generationConfig.model,
                            prompt,
                            count: getGenerationCount(String(sourceNode.metadata?.textCount || 1)),
                            references: retryImages,
                            params: { systemPrompt: generationConfig.systemPrompt, reasoningEffort: generationConfig.reasoningEffort, targetTextNodeId: node.id },
                            clientTaskId: retryClientTaskId,
                            projectId,
                            nodeId: sourceNode.id,
                            sourceNodeId: sourceNode.id,
                            resultPolicy: "replace-active",
                        },
                        controller.signal,
                    );
                } catch (error) {
                    if (!isGenerationCanceled(error)) message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                } finally {
                    finishGenerationRequest(node.id, controller);
                    setRunningNodeId(null);
                }
                return;
            }
            if (retryUseAudioDispatcher) {
                const controller = startGenerationRequest(node.id, sourceNode.id, node.id);
                try {
                    await flushCanvasProjectBeforeGeneration(projectId);
                    await runCanvasAudioTask(
                        {
                            mode: "audio",
                            model: generationConfig.model,
                            prompt,
                            audioReferences: (context?.referenceAudios || []).map((item) => ({ id: item.id, name: item.name, url: item.url, storageKey: item.storageKey, mimeType: item.type })),
                            params: { voice: generationConfig.audioVoice, format: generationConfig.audioFormat, speed: generationConfig.audioSpeed, instructions: generationConfig.audioInstructions },
                            clientTaskId: retryClientTaskId,
                            projectId,
                            nodeId: node.id,
                            sourceNodeId: sourceNode.id,
                        },
                        controller.signal,
                    );
                } catch (error) {
                    if (!isGenerationCanceled(error)) message.error(error instanceof Error ? error.message : t("canvas.projectPage.generationFailed"));
                } finally {
                    finishGenerationRequest(node.id, controller);
                    setRunningNodeId(null);
                }
                return;
            }
            setRunningNodeId(null);
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, startGenerationRequest, t],
    );

    const deleteBatchImage = useCallback((nodeId: string, imageId: string) => {
        const node = nodesRef.current.find((item) => item.id === nodeId);
        if (node?.type === CanvasNodeType.Character) {
            const images = node.metadata?.characterImages || [];
            if (images.length <= 1) return; // 至少保留 1 张 outfit
            const index = images.findIndex((_, idx) => String(idx) === imageId);
            if (index < 0) return;
            const nextImages = images.filter((_, idx) => idx !== index);
            setNodes((prev) =>
                prev.map((item) => {
                    if (item.id !== nodeId) return item;
                    const previousPrimary = item.metadata?.characterPrimaryIndex || 0;
                    const newPrimary = previousPrimary === index ? 0 : previousPrimary > index ? previousPrimary - 1 : previousPrimary;
                    const primaryImage = nextImages[newPrimary];
                    return {
                        ...item,
                        metadata: {
                            ...item.metadata,
                            characterImages: nextImages,
                            characterPrimaryIndex: newPrimary,
                            content: primaryImage?.url,
                            storageKey: primaryImage?.storageKey,
                            naturalWidth: primaryImage?.width,
                            naturalHeight: primaryImage?.height,
                            bytes: primaryImage?.bytes,
                            mimeType: primaryImage?.mimeType,
                        },
                    };
                }),
            );
            return;
        }
        if ((node?.metadata?.images?.length || 0) <= 2) setExpandedBatchNodeIds((current) => new Set([...current].filter((id) => id !== nodeId)));
        setNodes((prev) =>
            prev.map((item) => {
                if (item.id !== nodeId) return item;
                const images = item.metadata?.images?.filter((image) => image.id !== imageId) || [];
                const nextPrimaryId = item.metadata?.primaryImageId === imageId ? images[0]?.id : item.metadata?.primaryImageId;
                const nextHistoryId = item.metadata?.activeImageHistoryId === imageId ? null : item.metadata?.activeImageHistoryId;
                return { ...item, metadata: { ...item.metadata, images, count: item.type === CanvasNodeType.Config && item.metadata?.smart ? item.metadata.count : images.length, primaryImageId: nextPrimaryId, activeImageHistoryId: nextHistoryId, activeImageHistoryExplicit: nextHistoryId ? item.metadata?.activeImageHistoryExplicit : false } };
            }),
        );
    }, []);

    const retryBatchImage = useCallback((node: CanvasNodeData, imageId: string) => void handleRetryNode(node, imageId), [handleRetryNode]);

    const generateImageFromTextNode = useCallback(
        (node: CanvasNodeData) => {
            const prompt = (node.metadata?.content || node.metadata?.prompt || "").trim();
            if (!prompt) {
                message.warning(t("canvas.projectPage.emptyTextImage"));
                return;
            }
            const sourceNode = nodesRef.current.find((item) => item.id === node.id);
            if (!sourceNode) return;
            const nodeSize = getNodeSpec(CanvasNodeType.Config);
            const configNode = createCanvasNode(
                CanvasNodeType.Config,
                {
                    x: sourceNode.position.x + sourceNode.width + 96 + nodeSize.width / 2,
                    y: sourceNode.position.y + sourceNode.height / 2,
                },
                {
                    prompt: "",
                    model: effectiveConfig.imageModel || effectiveConfig.model,
                    size: effectiveConfig.size,
                    count: getGenerationCount(effectiveConfig.count || effectiveConfig.canvasImageCount),
                },
            );
            const connection = { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: configNode.id };
            const nextNodes = nodesRef.current.map((item) => (item.id === sourceNode.id ? { ...item, metadata: { ...item.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS } } : item)).concat(configNode);
            const nextConnections = [...connectionsRef.current, connection];
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            setSelectedNodeIds(new Set([configNode.id]));
            setSelectedConnectionId(null);
            setDialogNodeId(configNode.id);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.size, message, t],
    );

    const insertAssistantImage = useCallback(
        async (image: CanvasAssistantImage) => {
            const storedImage = image.storageKey ? { url: image.dataUrl, storageKey: image.storageKey, width: 1, height: 1, bytes: 0, mimeType: "image/png" } : await uploadImage(image.dataUrl);
            const meta = storedImage.width === 1 && storedImage.height === 1 ? await readImageMeta(storedImage.url) : storedImage;
            const config = fitNodeSize(meta.width, meta.height);
            const placement = placeNewNodeAt(undefined, config);
            const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const node: CanvasNodeData = {
                id,
                type: CanvasNodeType.Image,
                title: image.prompt.slice(0, 32) || "Generated Image",
                position: { x: placement.x, y: placement.y },
                width: config.width,
                height: config.height,
                metadata: { ...imageMetadata({ ...storedImage, width: meta.width, height: meta.height }), prompt: image.prompt },
            };

            nodesRef.current = [...nodesRef.current, node];
            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionId(null);
            setDialogNodeId(id);
        },
        [placeNewNodeAt],
    );

    const insertAssistantText = useCallback(
        (text: string, title?: string) => {
            const spec = getNodeSpec(CanvasNodeType.Text);
            const placement = placeNewNodeAt(undefined, spec);
            const node = {
                ...createCanvasNode(CanvasNodeType.Text, { x: placement.x + spec.width / 2, y: placement.y + spec.height / 2 }, { content: text, status: NODE_STATUS_SUCCESS }),
                title: title || text.slice(0, 32) || "Assistant Text",
            };

            nodesRef.current = [...nodesRef.current, node];
            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionId(null);
        },
        [placeNewNodeAt],
    );

    const handleAssetInsert = useCallback(
        (payload: InsertAssetPayload) => {
            const resolver = assetPickerResolverRef.current;
            if (resolver) {
                assetPickerResolverRef.current = null;
                setAssetPickerOpen(false);
                setAssetPickerAllowedKinds(undefined);
                if (payload.kind === "image") resolver(payload);
                else resolver(null);
                return;
            }
            if (payload.sharedAssetSource) {
                const asset = useAssetStore.getState().assets.find(asset => asset.id === payload.sharedAssetSource!.assetId);
                if (!asset) { message.error(t("canvas.sharedLibrary.unavailable")); return; }
                const source = payload.sharedAssetSource;
                const spec = NODE_DEFAULT_SIZE[asset.kind as CanvasNodeType];
                const placement = placeNewNodeAt(undefined, spec);
                const id = nanoid();
                const sourceNode = libraryAssetNode(asset);
                const node = { ...sourceNode, id, position: { x: placement.x, y: placement.y }, width: spec.width, height: spec.height,
                    metadata: { ...sourceNode.metadata, sharedAssetReference: source, status: NODE_STATUS_SUCCESS } };
                nodesRef.current = [...nodesRef.current, node];
                setNodes(prev => [...prev, node]);
                setSelectedNodeIds(new Set([id]));
                return;
            }
            if (payload.kind === "text") {
                insertAssistantText(payload.content, payload.title);
            } else if (payload.kind === "video") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const nextSize = fitNodeSize(payload.width || spec.width, payload.height || spec.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                const placement = placeNewNodeAt(undefined, nextSize);
                const node = {
                    id,
                    type: CanvasNodeType.Video,
                    title: payload.title,
                    position: { x: placement.x, y: placement.y },
                    width: nextSize.width,
                    height: nextSize.height,
                    metadata: { content: payload.url, storageKey: payload.storageKey, status: NODE_STATUS_SUCCESS, naturalWidth: payload.width, naturalHeight: payload.height },
                };
                nodesRef.current = [...nodesRef.current, node];
                setNodes((prev) => [...prev, node]);
                setSelectedNodeIds(new Set([id]));
            } else if (payload.kind === "audio") {
                const spec = { width: 320, height: 80 };
                const placement = placeNewNodeAt(undefined, spec);
                const id = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const node = {
                    id,
                    type: CanvasNodeType.Audio,
                    title: payload.title,
                    position: { x: placement.x, y: placement.y },
                    width: spec.width,
                    height: spec.height,
                    metadata: { content: payload.url, storageKey: payload.storageKey, status: NODE_STATUS_SUCCESS, durationMs: payload.durationMs },
                };
                nodesRef.current = [...nodesRef.current, node];
                setNodes((prev) => [...prev, node]);
                setSelectedNodeIds(new Set([id]));
            } else if (payload.kind === "character") {
                // 角色资产：从资产库选择 / 工具栏 + 角色 / 拖入 → 统一创建 1 个 Character 节点，
                // 不再展开为 Group + N 张 Image（旧的"快速散开"路径移除）。
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Character];
                const placement = placeNewNodeAt(undefined, spec);
                const id = `character-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const firstImage = payload.images.find((image) => image.url);
                const node = {
                    id,
                    type: CanvasNodeType.Character,
                    title: payload.title || "角色",
                    position: { x: placement.x, y: placement.y },
                    width: spec.width,
                    height: spec.height,
                    metadata: {
                        status: NODE_STATUS_SUCCESS,
                        characterName: payload.title,
                        characterAssetId: payload.assetId,
                        characterDescription: payload.description,
                        characterImages: payload.images,
                        characterPrimaryIndex: Math.min(Math.max(payload.primaryIndex, 0), Math.max(payload.images.length - 1, 0)),
                        characterVoiceUrl: payload.voice || undefined,
                        characterVoiceName: payload.voiceName || undefined,
                        characterVoiceDescription: payload.voiceDescription || undefined,
                        characterVoiceStorageKey: payload.voiceStorageKey || undefined,
                        characterVoiceAssetId: payload.voiceAssetId || undefined,
                        content: firstImage?.url,
                        storageKey: firstImage?.storageKey,
                        naturalWidth: firstImage?.width,
                        naturalHeight: firstImage?.height,
                        bytes: firstImage?.bytes,
                        mimeType: firstImage?.mimeType,
                    },
                };
                nodesRef.current = [...nodesRef.current, node];
                setNodes((prev) => [...prev, node]);
                setSelectedNodeIds(new Set([id]));
            } else if (payload.kind === "scene") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Scene];
                const placement = placeNewNodeAt(undefined, spec);
                const id = `scene-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const node = {
                    id,
                    type: CanvasNodeType.Scene,
                    title: payload.title || "场景",
                    position: { x: placement.x, y: placement.y },
                    width: spec.width,
                    height: spec.height,
                    metadata: { status: NODE_STATUS_SUCCESS, sceneAssetId: payload.assetId, sceneName: payload.title, sceneDescription: payload.description, sceneImage: payload.image, sceneColorCard: payload.colorCard, sceneColorPalette: payload.colorPalette, sceneColorCardPrompt: payload.colorCardPrompt },
                };
                nodesRef.current = [...nodesRef.current, node];
                setNodes((prev) => [...prev, node]);
                setSelectedNodeIds(new Set([id]));
            } else if (payload.kind === "prop") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Prop];
                const placement = placeNewNodeAt(undefined, spec);
                const id = `prop-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const node = {
                    id,
                    type: CanvasNodeType.Prop,
                    title: payload.title || "道具",
                    position: { x: placement.x, y: placement.y },
                    width: spec.width,
                    height: spec.height,
                    metadata: { status: NODE_STATUS_SUCCESS, productionAssetId: payload.assetId, propAssetId: payload.assetId, propName: payload.title, propDescription: payload.description, propImage: payload.image },
                };
                nodesRef.current = [...nodesRef.current, node];
                setNodes((prev) => [...prev, node]);
                setSelectedNodeIds(new Set([id]));
            } else {
                insertAssistantImage({ id: `asset-${Date.now()}`, prompt: payload.title, dataUrl: payload.dataUrl, storageKey: payload.storageKey });
            }
            setAssetPickerOpen(false);
        },
        [insertAssistantImage, insertAssistantText, placeNewNodeAt],
    );

    const closeAssetPicker = useCallback(() => {
        assetPickerResolverRef.current?.(null);
        assetPickerResolverRef.current = null;
        setAssetPickerAllowedKinds(undefined);
        setAssetPickerOpen(false);
    }, []);

    // Memoize every callback and render function passed to CanvasNode.
    // CanvasNode uses React.memo, but new prop references would invalidate it on every render and rerender every node
    // during click, hover, or viewport changes, which is especially expensive for Markdown. These useCallback values
    // and their memoized map/handler dependencies remain stable during interaction, so unchanged nodes do not rerender.
    const closeNodePanel = useCallback(() => setDialogNodeId(null), []);
    const handleNodeHoverStart = useCallback((nodeId: string) => {
        if (nodeDraggingRef.current) return;
        setHoveredNodeId(nodeId);
    }, []);
    const handleNodeHoverEnd = useCallback((nodeId: string) => {
        setHoveredNodeId((current) => (current === nodeId ? null : current));
    }, []);
    const handleNodeViewImage = useCallback((node: CanvasNodeData, imageId?: string) => {
        setPreviewNodeId(node.id);
        setPreviewImageId(imageId || node.metadata?.primaryImageId || node.metadata?.images?.[0]?.id || null);
    }, []);
    const openVideoTrim = useCallback((node: CanvasNodeData) => {
        const video = Array.from(containerRef.current?.querySelectorAll<HTMLVideoElement>("video[data-canvas-video]") || [])
            .find((item) => item.dataset.canvasVideo === node.id);
        const storageKey = node.metadata?.storageKey;
        const url = storageKey ? backendMediaUrl(storageKey) : video?.currentSrc || video?.src || resolveComfyMediaUrl(node.metadata?.content || node.metadata?.url || "");
        if (!url) return;
        video?.pause();
        openMediaPreview({ type: "video", url, name: node.title || t("assets.kinds.video") });
        setToolbarNodeId(null);
        setDialogNodeId(null);
        setContextMenu(null);
    }, [openMediaPreview, t]);
    const openVideoComparison = useCallback((sourceNode: CanvasNodeData) => {
        // 同屏对比弹窗会用同一份 URL 渲染一份新 <video>；打开时先暂停画布里所有视频节点，
        // 避免两边同时播放造成音轨叠加；用户关掉弹窗后画布视频保持暂停状态，需要重新点播放。
        const canvasVideos = Array.from(containerRef.current?.querySelectorAll<HTMLVideoElement>("video[data-canvas-video]") || []);
        for (const video of canvasVideos) video.pause();
        const displayedVideos = new Map(canvasVideos.map((video) => [video.dataset.canvasVideo || "", video.currentSrc || video.src]));
        const videoItem = (node: CanvasNodeData): CanvasVideoCompareItem | null => {
            const smartVideo = node.type === CanvasNodeType.Config && node.metadata?.smart === true && node.metadata.generationMode === "video";
            if (node.type !== CanvasNodeType.Video && !smartVideo) return null;
            const latest = node.metadata?.loopOutputHistory?.at(-1);
            const storageKey = node.metadata?.storageKey || latest?.storageKey;
            const storedUrl = storageKey ? backendMediaUrl(storageKey) : "";
            const storedContent = node.metadata?.content || node.metadata?.url || latest?.content || latest?.url || "";
            // Prefer archived media over the canvas element's currentSrc: that URL may
            // be a temporary ComfyUI/blob address and can fail in the new compare player.
            const url = storedUrl || resolveComfyMediaUrl(storedContent || displayedVideos.get(node.id) || "");
            return url ? { id: node.id, title: node.title || t("assets.kinds.video"), url, durationMs: node.metadata?.durationMs || latest?.durationMs, storageKey: storageKey || undefined } : null;
        };
        const source = videoItem(sourceNode);
        if (!source) return;
        const candidates = nodesRef.current.filter((node) => node.id !== source.id).map(videoItem).filter((item): item is CanvasVideoCompareItem => Boolean(item));
        if (!candidates.length) { void message.warning(t("canvas.videoCompare.noCandidates")); return; }
        setPendingVideoComparison({ source, candidates });
        setSelectedNodeIds(new Set([source.id]));
        setSelectedConnectionId(null);
        setToolbarNodeId(null);
        setDialogNodeId(null);
        setContextMenu(null);
    }, [message, t]);
    const extractVideoAudio = useCallback(async (sourceNode: CanvasNodeData) => {
        if (extractingAudioNodeIdsRef.current.has(sourceNode.id)) return;
        const latest = sourceNode.metadata?.loopOutputHistory?.at(-1);
        const storageKey = sourceNode.metadata?.storageKey || latest?.storageKey || "";
        const videoElement = Array.from(containerRef.current?.querySelectorAll<HTMLVideoElement>("video[data-canvas-video]") || [])
            .find((video) => video.dataset.canvasVideo === sourceNode.id);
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
            const position = { x: sourceNode.position.x + sourceNode.width + 96, y: sourceNode.position.y + sourceNode.height / 2 - spec.height / 2 };
            while (nodesRef.current.some((node) => node.position.x < position.x + spec.width && node.position.x + node.width > position.x && node.position.y < position.y + spec.height && node.position.y + node.height > position.y)) {
                position.y += spec.height + 24;
            }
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
    }, [message, projectId, t]);
    const handleNodeRetry = useCallback(
        (node: CanvasNodeData) => {
            if (node.type === CanvasNodeType.Text && (node.metadata?.textCount || 1) > 1) {
                void generateNodeRef.current?.(node.id, "text", node.metadata?.prompt || "");
                return;
            }
            void handleRetryNode(node);
        },
        [handleRetryNode],
    );
    const handleNodeContextMenu = useCallback((event: ReactMouseEvent, nodeId: string) => {
        event.preventDefault();
        event.stopPropagation();
        const imageId = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-canvas-image-id]')?.dataset.canvasImageId : undefined;
        setContextMenu({ type: "node", x: event.clientX, y: event.clientY, nodeId, ...(imageId ? { imageId } : {}) });
    }, []);

    const renderLoopPanel = useCallback(
        (loopNode: CanvasNodeData) => {
            const upstreamInputs = buildLoopSourceInputs(loopNode.id, nodesRef.current, connectionsRef.current)
                .flatMap((input) => input.type === "group" ? input.children : [input]);
            const upstreamPromptItems = upstreamInputs.flatMap((input) => input.type === "text" ? splitLoopPromptItems(input.text || "") : []);
            const plan = buildLoopRunInputPlan(loopNode.id, nodesRef.current, connectionsRef.current);
            const activeLoop = runningLoopId === loopNode.id;
            return (
                <div className="flex flex-col gap-2">
                    {/* 循环参数：次数、串并行、提示词列表、起始序号、批量。 */}
                    <CanvasLoopNode
                node={loopNode}
                        theme={theme}
                        isRunning={activeLoop}
                        progress={activeLoop ? loopProgress : undefined}
                        upstreamPromptItems={upstreamPromptItems}
                        plan={plan}
                        onChange={(patch) => handleConfigNodeChange(loopNode.id, patch)}
                        onRun={() => void runLoop(loopNode.id)}
                        onStop={stopLoop}
                    />
                    {/* 智能生成配置：模型、提示词、参考图。循环节点自己就是生成节点，所以直接用同一套面板。 */}
                    <Suspense fallback={<div className="min-h-24 w-full" aria-busy="true" />}><CanvasNodePromptPanel
                        node={loopNode}
                        nodes={nodes}
                        isRunning={activeLoop}
                        mentionReferences={mentionReferencesByNodeId.get(loopNode.id) || EMPTY_REFERENCES}
                        candidateReferences={candidateReferencesByNodeId.get(loopNode.id) || EMPTY_REFERENCES}
                        connectedNodes={getFixedReferenceNodes(loopNode.id, nodes, graphIndex)}
                        loopInputCount={loopImageInputCount(loopNode.id, nodes, connections, graphIndex)}
                        onConfigChange={handleConfigNodeChange}
                        onGenerate={runNodeOrLoop}
                        onStop={stopLoop}
                        onDisconnectReference={(fromNodeId, toNodeId) => disconnectNodeReference(fromNodeId, toNodeId)}
                        onReorderReference={(fromNodeId, overNodeId) => reorderNodeReferences(loopNode.id, fromNodeId, overNodeId)}
                        reorderableSourceNodeIds={directReferenceSourceIds(loopNode.id)}
                        onStartReferenceSelection={startNodeReferenceSelection}
                        onImageSettingsOpenChange={(open) => {
                            setNodeImageSettingsOpen(open);
                            if (open) setToolbarNodeId(null);
                        }}
                    /></Suspense>
                </div>
            );
        },
        [connections, directReferenceSourceIds, disconnectNodeReference, graphIndex, handleConfigNodeChange, mentionReferencesByNodeId, nodes, reorderNodeReferences, runLoop, runNodeOrLoop, startNodeReferenceSelection, stopLoop, theme],
    );

    const renderNodePanel = useCallback(
        (panelNode: CanvasNodeData) => {
            // 循环节点的面板是它自己的配置表单，和智能生成节点一样使用当前对象的编辑面板。
            // 不要再把循环的浮层转发给下游生成节点——那会让循环自己的参数无处可改。
            if (panelNode.type === CanvasNodeType.Loop) return renderLoopPanel(panelNode);
            const target = panelNode;
            if (!target) return null;
            const activeLoop = upstreamLoopForGeneration(target.id, nodes, connections);
            const hasBackendTask = Boolean(target.metadata?.runtimeTaskId && (target.metadata.status === NODE_STATUS_LOADING || target.metadata.status === "queued"));
            const isRunning = runningNodeId === target.id || hasBackendTask || Boolean(activeLoop && runningLoopId === activeLoop.id);
            const stop = (nodeId: string) => activeLoop && runningLoopId === activeLoop.id ? stopLoop() : confirmStopGeneration(nodeId);
            const disconnectReference = (fromNodeId: string, toNodeId: string) => {
                const throughLoop = activeLoop && !connections.some((connection) => connection.fromNodeId === fromNodeId && connection.toNodeId === toNodeId)
                    && connections.some((connection) => connection.fromNodeId === fromNodeId && connection.toNodeId === activeLoop.id);
                disconnectNodeReference(fromNodeId, throughLoop ? activeLoop!.id : toNodeId);
            };
            return getNodeDefinition(target.type)?.Panel ? (
                renderPluginPanel(target)
            ) : target.type === CanvasNodeType.Config ? (
                target.metadata?.smart ? (
                    <Suspense fallback={<div className="min-h-24 w-full" aria-busy="true" />}><CanvasNodePromptPanel
                        node={target}
                        nodes={nodes}
                        isRunning={isRunning}
                        mentionReferences={mentionReferencesByNodeId.get(target.id) || EMPTY_REFERENCES}
                        candidateReferences={candidateReferencesByNodeId.get(target.id) || EMPTY_REFERENCES}
                        connectedNodes={getFixedReferenceNodes(target.id, nodes, graphIndex)}
                        loopInputCount={loopImageInputCount(target.id, nodes, connections, graphIndex)}
                        onConfigChange={handleConfigNodeChange}
                        onGenerate={runNodeOrLoop}
                        onStop={stop}
                        onDisconnectReference={disconnectReference}
                        onReorderReference={(fromNodeId, overNodeId) => reorderNodeReferences(target.id, fromNodeId, overNodeId)}
                        reorderableSourceNodeIds={directReferenceSourceIds(target.id)}
                        onStartReferenceSelection={startNodeReferenceSelection}
                        onImageSettingsOpenChange={(open) => {
                            setNodeImageSettingsOpen(open);
                            if (open) setToolbarNodeId(null);
                        }}
                    /></Suspense>
                ) : (
                    <CanvasConfigComposer
                        nodeId={target.id}
                        nodes={nodes}
                        value={target.metadata?.composerContent ?? target.metadata?.prompt ?? ""}
                        inputs={configInputsById.get(target.id) || []}
                        connectedNodes={getFixedReferenceNodes(target.id, nodes, graphIndex)}
                        onChange={(composerContent) => handleConfigNodeChange(target.id, { composerContent })}
                        onClose={() => setDialogNodeId(null)}
                        onDisconnectReference={disconnectReference}
                        onReorderReference={(fromNodeId, overNodeId) => reorderNodeReferences(target.id, fromNodeId, overNodeId)}
                        reorderableSourceNodeIds={directReferenceSourceIds(target.id)}
                        onStartReferenceSelection={startNodeReferenceSelection}
                    />
                )
            ) : (
                <Suspense fallback={<div className="min-h-24 w-full" aria-busy="true" />}><CanvasNodePromptPanel
                    node={target}
                    nodes={nodes}
                    isRunning={isRunning}
                    mentionReferences={mentionReferencesByNodeId.get(target.id) || EMPTY_REFERENCES}
                    candidateReferences={candidateReferencesByNodeId.get(target.id) || EMPTY_REFERENCES}
                    connectedNodes={getFixedReferenceNodes(target.id, nodes, graphIndex)}
                    loopInputCount={loopImageInputCount(target.id, nodes, connections, graphIndex)}
                    onConfigChange={handleConfigNodeChange}
                    onGenerate={runNodeOrLoop}
                    onStop={stop}
                    onDisconnectReference={disconnectReference}
                    onReorderReference={(fromNodeId, overNodeId) => reorderNodeReferences(target.id, fromNodeId, overNodeId)}
                    reorderableSourceNodeIds={directReferenceSourceIds(target.id)}
                    onStartReferenceSelection={startNodeReferenceSelection}
                    modeOverride={getNodeDefinition(target.type)?.useBuiltinPanel?.mode}
                    onImageSettingsOpenChange={(open) => {
                        setNodeImageSettingsOpen(open);
                        if (open) setToolbarNodeId(null);
                    }}
                /></Suspense>
            );
        },
        [
            configInputsById,
            confirmStopGeneration,
            connections,
            directReferenceSourceIds,
            disconnectNodeReference,
            graphIndex,
            handleConfigNodeChange,
            runNodeOrLoop,
            mentionReferencesByNodeId,
            nodes,
            renderPluginPanel,
            reorderNodeReferences,
            runningLoopId,
            runningNodeId,
            startNodeReferenceSelection,
            stopLoop,
        ],
    );

    const renderNodeContentPanel = useCallback(
        (contentNode: CanvasNodeData) => {
            // 循环节点本体不再内联表单：配置全部在节点下方的浮层里（renderLoopPanel）。
            // 本体只留一个紧凑摘要，提示当前轮次和运行进度。
            if (contentNode.type === CanvasNodeType.Loop) {
                const activeLoop = runningLoopId === contentNode.id;
                const upstreamInputs = buildLoopSourceInputs(contentNode.id, nodesRef.current, connectionsRef.current)
                    .flatMap((input) => input.type === "group" ? input.children : [input]);
                const countSlots = (type: NodeGenerationInput["type"]) => new Set(upstreamInputs.filter((input) => input.type === type).map((input) => input.nodeId)).size;
                const plan = resolveLoopInputPlan(contentNode.metadata || {}, countSlots("image"), countSlots("video"), countSlots("audio"), countSlots("text"));
                return (
                    <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 p-4" style={{ color: theme.node.text }}>
                        <span className="text-2xl font-semibold tabular-nums">{plan.rounds} ×</span>
                        <span className="text-[11px] opacity-60">
                            {activeLoop && loopProgress ? t("canvas.loopNode.running", loopProgress) : t("canvas.loopNode.title")}
                        </span>
                    </div>
                );
            }
            if (contentNode.metadata?.smart) return null;
            return (
                <CanvasConfigNodePanel
                    node={contentNode}
                    isRunning={runningNodeId === contentNode.id}
                    inputSummary={getInputSummary(configInputsById.get(contentNode.id) || [])}
                    onConfigChange={handleConfigNodeChange}
                    onComposerToggle={() => setDialogNodeId((current) => (current === contentNode.id ? null : contentNode.id))}
                    onStop={confirmStopGeneration}
                    onGenerate={(nodeId) => {
                        const target = nodesRef.current.find((item) => item.id === nodeId);
                        void runNodeOrLoop(nodeId, target?.metadata?.generationMode || "image", target?.metadata?.composerContent ?? target?.metadata?.prompt ?? "");
                    }}
                />
            );
        },
        [configInputsById, confirmStopGeneration, handleConfigNodeChange, loopProgress, runLoop, runNodeOrLoop, runningLoopId, runningNodeId, stopLoop, theme],
    );

    if (!projectLoaded && projectLoadError)
        return (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6">
                <p role="alert">{projectLoadError}</p>
                <Button type="text" onClick={() => setProjectLoadAttempt((attempt) => attempt + 1)}>
                    重新加载
                </Button>
                <Button type="text" onClick={() => navigate("/canvas")}>
                    返回画布库
                </Button>
            </div>
        );
    const missingTarget = active && projectLoaded && (searchParams.get("nodeId") ? !nodes.some(node => node.id === searchParams.get("nodeId")) : searchParams.get("segmentId") ? !nodes.some(node => Array.isArray(node.metadata?.segments) && (node.metadata.segments as Array<{ id: string }>).some(segment => segment.id === searchParams.get("segmentId"))) : false);
    if (!projectLoaded) return <CanvasRefreshShell />;
    const screenEditorOpen = Boolean(dialogNodeId
        && !getNodeDefinition(nodeById.get(dialogNodeId)?.type || "")?.Panel
        && !(nodeById.get(dialogNodeId)?.type === CanvasNodeType.Config && nodeById.get(dialogNodeId)?.metadata?.smart === true));
    const pickerTargetName = nodeById.get(pendingVideoComparison?.source.id || (characterImagePickerActive ? characterEditNodeId : sceneImagePickerActive ? sceneEditNodeId : propImagePickerActive ? propEditNodeId : pluginReferencePickNodeId || referencePickerNodeId) || "")?.title;

    return (
        <main data-canvas-project-id={projectId} data-canvas-active={active} className="relative flex h-full min-h-0 overflow-hidden" style={{ background: theme.canvas.background, color: theme.node.text }}>
            <CanvasSidePanel onSelectionChange={selectCanvasNodes} projectId={projectId} nodes={nodes} selectedNodeIds={selectedNodeIds} onFocusNode={focusNode} onPreviewNode={setPreviewNodeId} onNodeContextMenu={handleNodeContextMenu} onInsertAsset={handleAssetInsert} />
            <section className="canvas-workspace-column relative min-w-0 flex-1 overflow-hidden">
                {missingTarget && <p role="status" className="absolute left-4 top-14 z-20 rounded bg-background px-3 py-2 text-xs text-muted-foreground">{t("director.canvasOverlay.targetMissing")}</p>}
                <CanvasTopBar
                    title={currentProject?.title || t("canvas.projectPage.untitledCanvas")}
                    titleDraft={titleDraft}
                    isTitleEditing={titleEditing}
                    onTitleDraftChange={setTitleDraft}
                    onStartTitleEditing={startTitleEditing}
                    onFinishTitleEditing={finishTitleEditing}
                    onCancelTitleEditing={() => setTitleEditing(false)}
                    canUndo={historyState.canUndo}
                    canRedo={historyState.canRedo}
                    onHome={() => canvasHost ? canvasHost.collapse() : navigate("/")}
                    onProjects={() => canvasHost ? canvasHost.collapse() : navigate("/canvas")}
                    onCreateProject={createAndOpenProject}
                    onDeleteProject={deleteCurrentProject}
                    onExportProject={exportCurrentProject}
                    exporting={exporting}
                    transferBusy={canvasTransferBusy}
                    onImportImage={() => handleUploadRequest()}
                    onOpenPlugins={() => setPluginManagerOpen(true)}
                    onUndo={undoCanvas}
                    onRedo={redoCanvas}
                    projectId={projectId}
                    collaborators={collaborators}
                />
                <div className="canvas-stage" data-canvas-stage>
                {canvasConflict ? (
                    <div className="pointer-events-auto absolute left-1/2 top-16 z-40 w-[min(680px,calc(100%-32px))] -translate-x-1/2">
                        <Alert
                            type="warning"
                            showIcon
                            closable
                            onClose={() => clearCanvasConflict(projectId)}
                            message={canvasConflict.message}
                            description={
                                <div className="space-y-2">
                                    <div>{t(canvasConflict.reason === "rejected" ? "canvasSave.rejected" : "canvasSave.conflict", { revision: canvasConflict.revision, count: canvasConflict.pendingOperations, conflicts: canvasConflict.conflictTargets.length })}</div>
                                    {canvasConflict.reason === "rejected" ? <div>{t(canvasConflict.canRecoverTimeline ? "canvasSave.timelineRecovery" : canvasConflict.canRetryStoryboardDurations ? "canvasSave.storyboardDurationRecovery" : canvasConflict.canRetryFormalClip ? "canvasSave.formalRecovery" : canvasConflict.canRetryBackendFailure ? "canvasSave.backendRecovery" : "canvasSave.rejectedHelp")}</div> : null}
                                    {canvasConflict.conflictTargets.length ? (
                                        <ul className="m-0 list-disc pl-5 text-xs opacity-80">
                                            {canvasConflict.conflictTargets.slice(0, 5).map((target) => (
                                                <li key={`${target.kind}:${target.id}`}>{target.detail}</li>
                                            ))}
                                            {canvasConflict.conflictTargets.length > 5 ? <li>{`…还有 ${canvasConflict.conflictTargets.length - 5} 个`}</li> : null}
                                        </ul>
                                    ) : null}
                                    <div className="flex gap-2 pt-1">
                                        <Button size="small" disabled={canvasConflict.reason === "rejected" && !canvasConflict.canRecoverTimeline && !canvasConflict.canRetryStoryboardDurations && !canvasConflict.canRetryFormalClip && !canvasConflict.canRetryBackendFailure} onClick={() => keepPendingOpsOnCanvasConflict(projectId)}>{t(canvasConflict.canRecoverTimeline ? "canvasSave.recover" : canvasConflict.canRetryStoryboardDurations ? "canvasSave.retryStoryboardDuration" : canvasConflict.canRetryFormalClip ? "canvasSave.retryFormal" : canvasConflict.canRetryBackendFailure ? "canvasSave.retrySaved" : "canvasSave.keep", { count: canvasConflict.pendingOperations })}</Button>
                                        <Button size="small" danger onClick={() => adoptRemoteOnCanvasConflict(projectId)}>{`采用远端（丢弃我的 ${canvasConflict.pendingOperations} 个操作）`}</Button>
                                    </div>
                                </div>
                            }
                        />
                    </div>
                ) : null}

                <InfiniteCanvas
                    containerRef={containerRef}
                    viewportRef={liveViewportRef}
                    registerViewportWriter={registerViewportWriter}
                    tool={canvasTool}
                    backgroundMode={backgroundMode}
                    onViewportChange={handleViewportChange}
                    overlay={
                        selectionBox ? (
                            <svg
                                ref={selectionOverlayRef}
                                className="pointer-events-none absolute z-[100] overflow-visible"
                                style={canvasSelectionOverlayBounds(selectionBox.startLocalX, selectionBox.startLocalY, selectionBox.currentLocalX, selectionBox.currentLocalY)}
                            >
                                <rect width="100%" height="100%" fill={theme.canvas.selectionFill} stroke={theme.canvas.selectionStroke} strokeOpacity={0.95} strokeWidth="2" strokeDasharray="7 5" vectorEffect="non-scaling-stroke" />
                            </svg>
                        ) : null
                    }
                    onCanvasMouseDown={(event) => {
                        if (!refPickActive && !characterImagePickerActive && !stitchSourceNodeId && !styleTransferSourceNodeId) handleCanvasMouseDown(event);
                    }}
                    onCanvasDeselect={refPickActive || characterImagePickerActive || stitchSourceNodeId || styleTransferSourceNodeId ? undefined : deselectCanvas}
                    onContextMenu={preventCanvasContextMenu}
                    onDrop={handleDrop}
                >
                    <svg className="absolute left-0 top-0 h-[10000px] w-[10000px] overflow-visible" style={{ pointerEvents: "none", transform: "translateZ(0)", zIndex: 0 }}>
                        {visibleConnectionOverviewBundles.map((bundle) => (
                            <ConnectionBundleOverviewPath key={bundle.id} bundle={bundle} theme={theme} />
                        ))}
                        {renderedConnections.map((connection) => {
                            const from = nodeById.get(connection.fromNodeId);
                            const to = nodeById.get(connection.toNodeId);
                            if (!from || !to) return null;

                            const touchesGroup = groupIdByNodeId.has(connection.fromNodeId) || groupIdByNodeId.has(connection.toNodeId);
                            const active = selectedConnectionId === connection.id || focusedConnectionIds.has(connection.id) || (!touchesGroup && relatedHighlight.connectionIds.has(connection.id));
                            if (compactConnectionOverview && !active) {
                                return <ConnectionOverviewPath key={connection.id} connection={connection} from={from} to={to} active={false} theme={theme} onSelect={handleConnectionSelect} onContextMenu={handleConnectionContextMenu} />;
                            }
                            return (
                                <ConnectionPath
                                    key={connection.id}
                                    projectId={projectId}
                                    connection={connection}
                                    from={from}
                                    to={to}
                                    theme={theme}
                                    active={active}
                                    onSelect={handleConnectionSelect}
                                    onContextMenu={handleConnectionContextMenu}
                                    onDelete={deleteConnection}
                                />
                            );
                        })}
                        <CanvasH3RefLinks projectId={projectId} nodes={nodes} visibleNodes={visibleNodes} selectedNodeIds={selectedNodeIds} />
                        {connectingParams ? <ActiveConnectionPath projectId={projectId} node={nodeById.get(connectingParams.nodeId)} handle={connectingParams} target={connectionTargetNodeId ? nodeById.get(connectionTargetNodeId) : undefined} /> : null}
                    </svg>

                    {visibleNodes.map((node) => {
                        const nodeDefinition = getNodeDefinition(node.type);
                        const showPanel = shouldShowCanvasNodePanel({ activeNodeId: dialogNodeId, nodeId: node.id, isNodeResizing, hasSelectionBox: Boolean(selectionBox), hidden: Boolean(nodeDefinition?.hidePanel) });
                        const needsPluginHost = Boolean(nodeDefinition?.Content || nodeDefinition?.Panel || nodeDefinition?.onDoubleClick || nodeDefinition?.forceInteractive);
                        return (
                            <CanvasNodeViewportItem
                                key={node.id}
                                projectId={projectId}
                                data={node}
                                theme={theme}
                                scale={viewport.k}
                                isSelected={selectedNodeIds.has(node.id)}
                                isHovered={hoveredNodeId === node.id}
                                overviewMode={denseOverviewMode}
                                isRelated={relatedHighlight.nodeIds.has(node.id)}
                                isFocusRelated={activeNodeId === node.id}
                                isConnectionTarget={connectionTargetNodeId === node.id}
                                isConnecting={Boolean(connectingParams)}
                                isConnectionSource={connectingParams?.nodeId === node.id}
                                referenceSelectionState={
                                    styleTransferSourceNodeId
                                        ? node.id === styleTransferSourceNodeId
                                            ? "target"
                                            : canvasNodeImage(node) || canvasEntityNodeImage(node) ? "available" : "disabled"
                                        : stitchSourceNodeId
                                        ? node.id === stitchSourceNodeId
                                            ? "target"
                                            : canvasNodeImage(node) ? "available" : "disabled"
                                        : pendingVideoComparison
                                        ? node.id === pendingVideoComparison.source.id
                                            ? "target"
                                            : compareCandidateIds.has(node.id) ? "available" : "disabled"
                                        : characterImagePickerActive || sceneImagePickerActive || propImagePickerActive
                                        ? node.id === (characterImagePickerActive ? characterEditNodeId : sceneImagePickerActive ? sceneEditNodeId : propEditNodeId)
                                            ? "target"
                                            : nodeResourceItems(node).some((item) => item.kind === "image" && item.url)
                                              ? "available"
                                              : "disabled"
                                        : !refPickActive
                                          ? undefined
                                          : node.id === refPickTargetNodeId
                                            ? "target"
                                            : (!pluginReferencePickNodeId && referenceConnectedNodeIds.has(node.id)) || !isCanvasReferenceNode(node, nodes, graphIndex)
                                              ? "disabled"
                                              : "available"
                                }
                                selectionPurpose={pendingVideoComparison ? "video-compare" : "reference"}
                                showPanel={showPanel}
                                groupChildCount={groupChildCountById.get(node.id) || 0}
                                isGroupDropTarget={dropTargetGroupId === node.id}
                                batchExpanded={expandedBatchNodeIds.has(node.id)}
                                showImageInfo={showImageInfo}
                                mentionReferences={mentionReferencesByNodeId.get(node.id) || EMPTY_REFERENCES}
                                pluginHost={needsPluginHost ? pluginHost : undefined}
                                registryVersion={nodeRegistryVersion}
                                // 图片/视频/音频/文本节点不会消费这些渲染器；不传无用函数，
                                // 避免生成状态或面板回调变化时让所有媒体节点失去 React.memo 命中。
                                panelContainer={showPanel && node.type === CanvasNodeType.Config && node.metadata?.smart !== true ? containerRef.current : undefined}
                                onClosePanel={showPanel ? closeNodePanel : undefined}
                                renderPanel={showPanel ? renderNodePanel : undefined}
                                renderNodeContent={node.type === CanvasNodeType.Config || node.type === CanvasNodeType.Loop ? renderNodeContentPanel : undefined}
                                onMouseDown={handleNodeMouseDown}
                                onSelectCapture={handleNodeSelectCapture}
                                onHoverStart={handleNodeHoverStart}
                                onHoverEnd={handleNodeHoverEnd}
                                onConnectStart={handleConnectStart}
                                onResizeStart={handleNodeResizeStart}
                                onResize={handleNodeResize}
                                onResizeEnd={handleNodeResizeEnd}
                                onTitleChange={handleNodeTitleChange}
                                onToggleBatch={toggleBatchExpanded}
                                onSetBatchPrimary={setBatchPrimary}
                                onSetCharacterGenerationTarget={setCharacterGenerationTarget}
                                onAddCharacterOutfitSlot={addCharacterOutfitSlot}
                                onSwitchCharacterVersion={switchCharacterOutfitVersion}
                                onDuplicateBatchImage={duplicateBatchImage}
                                onDownloadBatchImage={downloadBatchImage}
                                onRetryBatchImage={retryBatchImage}
                                onDeleteBatchImage={deleteBatchImage}
                                onRetry={handleNodeRetry}
                                onViewImage={handleNodeViewImage}
                                onSelectReference={handleSelectReference}
                                onContextMenu={handleNodeContextMenu}
                                onEditCharacter={openCharacterEditor}
                                onCharacterDrop={dropOnCharacterNode}
                                onEditScene={openSceneEditor}
                                onSceneDrop={dropOnSceneNode}
                                onEditProp={openPropEditor}
                                onPropDrop={dropOnPropNode}
                            />
                        );
                    })}

                    {orderedGroupDropPreview && (() => {
                        const group = nodeById.get(orderedGroupDropPreview.groupId);
                        if (!group) return null;
                        const slots = orderedGroupSlots(group, nodes);
                        const cells = orderedGroupLayout(group, orderedGroupDisplaySlots(slots, orderedGroupColumnCount(group)).length);
                        const index = orderedGroupDropPreview.drop.index;
                        const cell = cells[Math.min(index, cells.length - 1)];
                        if (!cell) return null;
                        const isInsert = orderedGroupDropPreview.drop.kind === "gap";
                        const sourceIndex = slots.indexOf(orderedGroupDropPreview.draggedId);
                        const finalIndex = isInsert && sourceIndex >= 0 && sourceIndex < index ? index - 1 : index;
                        const markerWidth = Math.max(6, 3 / viewport.k);
                        const left = group.position.x + cell.x + (index >= cells.length ? cell.width : 0);
                        return (
                            <div
                                className="pointer-events-none absolute z-[85] rounded-lg"
                                style={{
                                    left: isInsert ? left - markerWidth / 2 : group.position.x + cell.x,
                                    top: group.position.y + cell.y,
                                    width: isInsert ? markerWidth : cell.width,
                                    height: cell.height,
                                    background: isInsert ? theme.canvas.selectionStroke : `${theme.canvas.selectionStroke}22`,
                                    border: isInsert ? undefined : `2px solid ${theme.canvas.selectionStroke}`,
                                }}
                            >
                                <span className="absolute bottom-full left-1/2 mb-1 -translate-x-1/2 whitespace-nowrap rounded px-2 py-1 text-xs shadow-sm" style={{ background: theme.toolbar.panel, color: theme.node.text }}>
                                    {t(isInsert ? "canvas.orderedGroup.insertAt" : "canvas.orderedGroup.slotAt", { index: Math.min(finalIndex, slots.length) + 1 })}
                                </span>
                            </div>
                        );
                    })()}



                    {pendingConnectionCreate ? <ConnectionCreateMenu pending={pendingConnectionCreate} onCreate={(type) => type === CanvasNodeType.Group ? createGroupFromConnection(pendingConnectionCreate) : createConnectedNode(type, pendingConnectionCreate)} onClose={cancelPendingConnectionCreate} /> : null}
                    {nodeCreatePosition ? (
                        <NodeCreateMenu
                            position={nodeCreatePosition}
                            onCreate={(type) => {
                                createNode(type, nodeCreatePosition);
                                setNodeCreatePosition(null);
                            }}
                            onClose={() => setNodeCreatePosition(null)}
                        />
                    ) : null}
                </InfiniteCanvas>
                    {pendingVideoComparison ? (
                        <button type="button" data-canvas-transient-tool className="canvas-mode-notice" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }} onClick={exitReferencePick}>
                            {t("canvas.videoCompare.selectingHint")}<span className="max-w-40 truncate">{pickerTargetName}</span><span className="shrink-0 underline">{t("canvasChrome.exitMode")}</span>
                        </button>
                    ) : characterImagePickerActive ? (
                        <button
                            type="button"
                            data-canvas-transient-tool className="canvas-mode-notice"
                            style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }}
                            onClick={exitCharacterImageSelection}
                        >
                            {t("canvas.character.selectingImageHint")}<span className="max-w-40 truncate">{pickerTargetName}</span><span className="shrink-0 underline">{t("canvasChrome.exitMode")}</span>
                        </button>
                    ) : sceneImagePickerActive ? (
                        <button type="button" data-canvas-transient-tool className="canvas-mode-notice" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }} onClick={exitSceneImageSelection}>
                            {t("canvas.scene.selectingImageHint")}<span className="max-w-40 truncate">{pickerTargetName}</span><span className="shrink-0 underline">{t("canvasChrome.exitMode")}</span>
                        </button>
                    ) : propImagePickerActive ? (
                        <button type="button" data-canvas-transient-tool className="canvas-mode-notice" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }} onClick={exitPropImageSelection}>
                            {t("canvas.prop.selectingImageHint")}<span className="max-w-40 truncate">{pickerTargetName}</span><span className="shrink-0 underline">{t("canvasChrome.exitMode")}</span>
                        </button>
                    ) : refPickActive ? (
                        <button
                            type="button"
                            data-canvas-transient-tool className="canvas-mode-notice"
                            style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }}
                            onClick={exitReferencePick}
                        >
                            {t("canvas.references.selectingHint")}<span className="max-w-40 truncate">{pickerTargetName}</span><span className="shrink-0 underline">{t("canvasChrome.exitMode")}</span>
                        </button>
                    ) : null}
                {connectingParams && <button type="button" data-canvas-transient-tool className="canvas-mode-notice" onClick={cancelPendingConnectionCreate}>{t("canvasChrome.connecting", { name: nodeById.get(connectingParams.nodeId)?.title || connectingParams.nodeId })}<span className="shrink-0 underline">{t("canvasChrome.exitMode")}</span></button>}
                    {stitchSourceNodeId && <button type="button" data-canvas-transient-tool className="canvas-mode-notice" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }} onClick={exitImageStitchSelection}>{t("canvas.projectPage.stitchSelectHint")}<span className="max-w-40 truncate">{nodeById.get(stitchSourceNodeId)?.title}</span><span className="shrink-0 underline">{t("canvasChrome.exitMode")}</span></button>}
                    {styleTransferSourceNodeId && <button type="button" data-canvas-transient-tool className="canvas-mode-notice" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border }} onClick={exitStyleTransferSelection}>{t("canvas.projectPage.styleTransferSelectHint")}<span className="max-w-40 truncate">{nodeById.get(styleTransferSourceNodeId)?.title}</span><span className="shrink-0 underline">{t("canvasChrome.exitMode")}</span></button>}
                <CanvasRealtimePresenceLayer projectId={projectId} nodeById={nodeById} viewport={viewport} />

                <CanvasNodeHoverToolbar
                    savingAsset={Boolean(toolbarNode && savingAssetNodes.has(`${projectId}:${toolbarNode.id}`))}
                    canDeleteNode={!isProtectedSceneBoundH3Node(toolbarNode, connections)}
                    node={selectedNodeIds.size > 1 || isNodeDragging || isNodeResizing || nodeImageSettingsOpen || Boolean(referencePickerNodeId) || expandedBatchNodeIds.has(toolbarNode?.id || "") ? null : toolbarNode}
                    viewport={viewport}
                    extraTools={[...productionMoreActions, ...(pluginToolbarItems || [])]}
                    onDiscardSharedEdits={(node) => void discardSharedAssetEdits(node)}
                    productionActions={productionPrimaryActions}
                    productionStatus={toolbarState ? t(`productionCanvas.nodeStatus.${toolbarState.status}`) : undefined}
                    productionSelected={Boolean(toolbarNode && selectedNodeIds.has(toolbarNode.id))}
                    canvasSize={size}
                    onKeep={keepNodeToolbar}
                    onLeave={hideNodeToolbar}
                    onInfo={(node) => setInfoNodeId(node.id)}
                    onDecreaseFont={(node) => handleFontSizeChange(node.id, Math.max(10, (node.metadata?.fontSize || 14) - 2))}
                    onIncreaseFont={(node) => handleFontSizeChange(node.id, Math.min(32, (node.metadata?.fontSize || 14) + 2))}
                    onToggleDialog={(node) => setDialogNodeId((current) => (current === node.id ? null : node.id))}
                    onGenerateImage={generateImageFromTextNode}
                    onUpload={(node) => handleUploadRequest(node.id)}
                    onDownload={downloadNodeImage}
                    onSaveAsset={(node) => void saveNodeAsset(node).catch(error => message.error(libraryErrorText(error)))}
                    onCompareVideo={openVideoComparison}
                    onVideoEdit={openVideoEdit}
                    onViggleEdit={(node) => setViggleEditNodeId(node.id)}
                    onWorkflowParams={(node) => setWorkflowParamsNodeId(node.id)}
                    onTrimVideo={openVideoTrim}
                    onExtractAudio={(node) => void extractVideoAudio(node)}
                    extractingAudio={Boolean(toolbarNode && extractingAudioNodeIds.has(toolbarNode.id))}
                    onConvertToCharacter={convertImageNodeToCharacter}
                    onConvertToScene={convertImageNodeToScene}
                    onConvertToProp={convertImageNodeToProp}
                    onSaveCharacterToAsset={(node) => void saveCharacterNodeToAsset(node)}
                    onSaveSceneToAsset={(node) => void saveSceneNodeToAsset(node)}
                    onSavePropToAsset={(node) => void savePropNodeToAsset(node)}
                    onMaskEdit={(node) => setMaskEditNodeId(node.id)}
                    onCrop={(node) => setCropNodeId(node.id)}
                    onSplit={(node) => setSplitNodeId(node.id)}
                    onStitch={beginImageStitch}
                    onStyleTransfer={beginStyleTransfer}
                    onResizeImage={(node) => setResizeNodeId(node.id)}
                    onSuperResolve={(node) => setSuperResolveNodeId(node.id)}
                    onAutoLevels={(node) => void autoLevelsImageNode(node)}
                    onAngle={(node) => setAngleNodeId(node.id)}
                    onViewImage={handleNodeViewImage}
                    onReversePrompt={createImageReversePromptNodes}
                    onRetry={(node) => void handleRetryNode(node)}
                    onToggleFreeResize={(node) => toggleNodeFreeResize(node.id)}
                    onArrangeGroup={arrangeGroupNodes}
                    onCreateOrderedGroupCollage={createOrderedGroupCollage}
                    onToggleOrderedGroup={(node) => toggleOrderedGroup(node.id)}
                    onToggleGroupLock={(node) => setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, groupLocked: !item.metadata?.groupLocked } } : item)))}
                    onDelete={(node) => deleteNodes(new Set([node.id]))}
                />

                {renameTargetIds ? <CanvasBatchRename nodes={renameTargetIds.flatMap((id) => { const node = nodeById.get(id); return node ? [node] : []; })} onClose={() => setRenameTargetIds(null)} onApply={applyBatchRename} /> : null}

                <CanvasToolbar
                    onFocusSelection={focusSelection}
                    onBatchRename={openBatchRename}
                    onUnifySize={unifySelectedNodeSizes}
                    onBatchDownload={batchDownloadSelectedNodes}
                    downloading={batchDownloading}
                    selectedCount={selectedNodeIds.size}
                    deleteDisabled={!hasDeletableSelectedNode}
                    showSelectionActions={!screenEditorOpen}
                    canvasTool={canvasTool}
                    canUndo={historyState.canUndo}
                    canRedo={historyState.canRedo}
                    onAddImage={() => createNode(CanvasNodeType.Image)}
                    onAddVideo={() => createNode(CanvasNodeType.Video)}
                    onAddH3={() => createNode("minimax-h3:video")}
                    onAddAudio={() => createNode(CanvasNodeType.Audio)}
                    onAddText={() => createNode(CanvasNodeType.Text)}
                    onAddConfig={() => createNode(CanvasNodeType.Config)}
                    onAddLoop={() => createNode(CanvasNodeType.Loop)}
                    onAddCharacter={() => createNode(CanvasNodeType.Character)}
                    onAddScene={() => createNode(CanvasNodeType.Scene)}
                    onAddProp={() => createNode(CanvasNodeType.Prop)}
                    onAddGroup={addGroupNode}
                    groupSelection={groupableSelectedCount >= 2}
                    onAddExtensionNode={(type) => createNode(type)}
                    onUndo={undoCanvas}
                    onRedo={redoCanvas}
                    onUpload={() => handleUploadRequest()}
                    onDelete={() => deleteNodes(new Set(selectedNodeIds))}
                    onArrange={arrangeSelectedNodes}
                    onClear={() => setClearConfirmOpen(true)}
                    onCanvasToolChange={changeCanvasTool}
                />

                {isMiniMapOpen ? <Minimap onClose={() => setIsMiniMapOpen(false)} nodes={nodes} viewport={viewport} viewportSize={size} onViewportChange={commitViewport} /> : null}

                <CanvasZoomControls backgroundMode={backgroundMode} showImageInfo={showImageInfo} onBackgroundModeChange={setBackgroundMode} onShowImageInfoChange={setShowImageInfo} onFitAll={fitAllNodes} scale={viewport.k} onScaleChange={setZoomScale} onReset={resetViewport} isMiniMapOpen={isMiniMapOpen} onToggleMiniMap={() => setIsMiniMapOpen((value) => !value)} />

                {contextMenu ? (
                    <CanvasNodeContextMenu
                        menu={contextMenu}
                        canDelete={contextMenu.type === "connection" || !isProtectedSceneBoundH3Node(contextMenuNode, connections)}
                        canCaptureVideoFrame={contextMenuNode?.type === CanvasNodeType.Video && Boolean(contextMenuNode.metadata?.content)}
                        canGroup={contextMenu.type === "node" && selectedNodeIds.has(contextMenu.nodeId) && groupableSelectedCount > 1}
                        canCopyContent={Boolean(contextMenuImage || contextMenuText)}
                        canTranslate={Boolean(contextMenuNode?.type === CanvasNodeType.Text && contextMenuText)}

                        onClose={() => setContextMenu(null)}
                        onCaptureVideoFrame={(position) => {
                            if (contextMenu.type !== "node") return;
                            void captureVideoNodeFrame(contextMenu.nodeId, position);
                        }}
                        isExtractingKeyframes={extractingKeyframeNodeId === contextMenuNode?.id}
                        onExtractVideoKeyframes={
                            contextMenu.type === "node" ? () => void extractVideoNodeKeyframes(contextMenu.nodeId) : undefined
                        }
                        onGroup={() => {
                            groupSelectedNodes();
                            setContextMenu(null);
                        }}

                        onCopyContent={() => {
                            if (contextMenuImage && contextMenuNode) {
                                void copyCanvasImageContent(contextMenuNode, undefined, contextMenu.type === 'node' ? contextMenu.imageId : undefined).catch((error) => message.error(error instanceof Error ? error.message : t('canvas.projectPage.clipboardCopyFailed')));
                            } else if (contextMenuText) copyText(contextMenuText);
                            setContextMenu(null);
                        }}
                        onTranslate={(target) => {
                            const source = contextMenuNode;
                            const sourceText = contextMenuText;
                            setContextMenu(null);
                            if (!source || !sourceText) return;
                            void translateText(sourceText, target).then(({ translatedText }) => {
                                const translated = createCanvasNode(CanvasNodeType.Text, { x: source.position.x + 48, y: source.position.y + 48 });
                                translated.title = target === "zh-CN" ? `${source.title || "文本"}（中文）` : `${source.title || "文本"}（English）`;
                                translated.metadata = { ...translated.metadata, content: translatedText, status: NODE_STATUS_SUCCESS };
                                setNodes((prev) => [...prev, translated]);
                                setSelectedNodeIds(new Set([translated.id]));
                                setSelectedConnectionId(null);
                                message.success(target === "zh-CN" ? "已创建中文译文文本节点" : "已创建英文译文文本节点");
                            }).catch((error) => message.error(error instanceof Error ? error.message : "翻译失败"));
                        }}

                        onDuplicate={() => {
                            if (contextMenu.type !== "node") return;
                            duplicateNode(contextMenu.nodeId);
                            setContextMenu(null);
                        }}
                        onDelete={() => {
                            if (contextMenu.type === "node") {
                                deleteNodes(new Set([contextMenu.nodeId]));
                            } else {
                                deleteConnection(contextMenu.connectionId);
                            }
                            setContextMenu(null);
                        }}
                    />
                ) : null}

                <input ref={imageInputRef} type="file" multiple accept="image/*,.svg,video/*,audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav" className="hidden" onChange={handleImageInputChange} />

                <CanvasDialogHost>
                    <CanvasNodeInfoModal key="node-info" node={infoNode} open={Boolean(infoNode)} onClose={() => setInfoNodeId(null)} onRename={handleNodeTitleChange} />
                    {objectHistory ? <CanvasGenerationLogDialog key="object-history" open projectId={objectHistory.canvasId} nodeId={objectHistory.nodeId} segmentId={objectHistory.segmentId} objectTitle={objectHistory.clipIndex ? t("productionCanvas.clip", { number: objectHistory.clipIndex }) : objectHistory.title} currentStorageKey={String(productionRecord && nodes.find(node => node.id === objectHistory.nodeId) ? productionObjectState(productionRecord, objectHistory, nodes.find(node => node.id === objectHistory.nodeId)!).storageKey || "" : "")} onSelectResult={(log, output) => window.dispatchEvent(new CustomEvent("production-node-action", { detail: { owner: objectHistory.owner, object: objectHistory, action: "select-result", history: { generationLogId: log.id, storageKey: output.storageKey, mimeType: output.mimeType } } }))} onClose={() => setObjectHistory(null)} /> : null}
                    {pluginManagerOpen ? <CanvasPluginManagerModal key="plugin-manager" open onClose={() => setPluginManagerOpen(false)} /> : null}

                    {cropNode && imageToolUrl?.nodeId === cropNode.id ? <CanvasNodeCropDialog key="crop" dataUrl={imageToolUrl.url} open onClose={() => setCropNodeId(null)} onConfirm={(crop) => void cropImageNode(cropNode, crop)} /> : null}

                    {maskEditNode && imageToolUrl?.nodeId === maskEditNode.id ? (
                        <CanvasNodeMaskEditDialog key="mask-edit" dataUrl={imageToolUrl.url} open onClose={() => setMaskEditNodeId(null)} onConfirm={(payload) => void maskEditImageNode(maskEditNode, payload)} />
                    ) : null}

                    {/* 自由卡片：智能生成节点的工作流参数面板（工具栏入口触发） */}
                    {(() => {
                        const wpNode = workflowParamsNodeId ? nodeById.get(workflowParamsNodeId) || null : null;
                        if (!wpNode) return null;
                        const wpInputs = configInputsById.get(wpNode.id) || [];
                        const wpMode = wpNode.metadata?.generationMode || "image";
                        const referenceCount = wpMode === "image" ? wpInputs.filter((i) => i.type === "image").length
                            : wpMode === "video" ? wpInputs.filter((i) => i.type === "video").length
                            : wpMode === "audio" ? wpInputs.filter((i) => i.type === "audio").length : 0;
                        return (
                            <FreeCardWorkflowPanel
                                open
                                onClose={() => setWorkflowParamsNodeId(null)}
                                node={wpNode}
                                referenceCount={referenceCount}
                                onConfigChange={handleConfigNodeChange}
                            />
                        );
                    })()}

                    {/* 视频编辑：阶段一抽帧进度 */}
                    <Modal key="video-edit-capture" title="视频编辑" open={videoEditCapturing} centered footer={null} closable={false} maskClosable={false}>
                        <div className="py-10 text-center text-sm opacity-70" data-canvas-no-zoom>正在抽取视频帧…</div>
                    </Modal>

                    {/* 视频编辑：阶段一复用图片蒙版涂抹弹窗 */}
                    {videoEditNode && videoEditFrameUrl && videoEditMaskOpen ? (
                        <CanvasNodeMaskEditDialog
                            key="video-edit-mask"
                            dataUrl={videoEditFrameUrl}
                            open
                            onClose={closeVideoEdit}
                            onConfirm={(payload) => void videoEditGeneratePreview(videoEditNode, payload)}
                        />
                    ) : null}

                    {/* 视频编辑：预览图确认 → 生成视频 */}
                    <Modal
                        key="video-edit-preview"
                        title="视频编辑 · 预览图"
                        open={Boolean(videoEditNode && videoEditPreviewNodeId && !videoEditMaskOpen)}
                        centered
                        width={720}
                        onCancel={closeVideoEdit}
                        footer={
                            <div className="flex items-center justify-end gap-2">
                                <Button onClick={() => setVideoEditMaskOpen(true)}>重新涂抹</Button>
                                <Button onClick={closeVideoEdit}>取消</Button>
                                <Button type="primary" disabled={!videoEditPreviewUrl} onClick={() => void videoEditGenerateVideo()}>生成视频</Button>
                            </div>
                        }
                    >
                        <div className="space-y-3 py-2" data-canvas-no-zoom data-canvas-shortcuts-ignore>
                            <div className="text-sm opacity-70">
                                {videoEditPreviewNode?.metadata?.status === "error"
                                    ? String(videoEditPreviewNode.metadata.errorDetails || "预览图生成失败")
                                    : videoEditPreviewUrl
                                        ? "预览满意后点击「生成视频」，把该帧的修改应用到整条视频。"
                                        : "预览图生成中…"}
                            </div>
                            <div className="flex min-h-[240px] items-center justify-center rounded-lg border border-black/10 bg-black/5 dark:border-white/10 dark:bg-white/5">
                                {videoEditPreviewUrl ? (
                                    <img src={videoEditPreviewUrl} alt="视频编辑预览帧" className="max-h-[52vh] max-w-full object-contain" />
                                ) : (
                                    <span className="text-sm opacity-50">预览图生成中…</span>
                                )}
                            </div>
                            <div className="max-h-20 overflow-auto whitespace-pre-wrap break-words rounded-lg border p-2 text-xs opacity-70">{videoEditPrompt}</div>
                        </div>
                    </Modal>

                    {splitNode && imageToolUrl?.nodeId === splitNode.id ? <CanvasNodeSplitDialog key="split" dataUrl={imageToolUrl.url} open onClose={() => setSplitNodeId(null)} onConfirm={(params) => void splitImageNode(splitNode, params)} /> : null}

                    {resizeNode && imageToolUrl?.nodeId === resizeNode.id ? (
                        <CanvasNodeResizeDialog key="resize" dataUrl={imageToolUrl.url} open onClose={() => setResizeNodeId(null)} onConfirm={(params) => void resizeImageNode(resizeNode, params)} />
                    ) : null}

                    <Modal key="super-resolve" title={t("canvas.projectPage.superResolve")} open={Boolean(superResolveNode && canvasNodePrimaryImage(superResolveNode))} centered footer={null} onCancel={() => setSuperResolveNodeId(null)}>
                        <div className="py-8 text-center text-base font-medium">{t("canvas.projectPage.notImplemented")}</div>
                    </Modal>

                    {angleNode && imageToolUrl?.nodeId === angleNode.id ? <CanvasNodeAngleDialog key="angle" dataUrl={imageToolUrl.url} open onClose={() => setAngleNodeId(null)} onConfirm={(params) => void generateAngleNode(angleNode, params)} /> : null}

                    {styleTransferPair ? <CanvasNodeStyleTransferDialog key="style-transfer" targetUrl={styleTransferPair.targetUrl} styleUrl={styleTransferPair.styleUrl} open onClose={() => setStyleTransferPair(null)} onConfirm={(params) => void generateStyleTransferNode(styleTransferPair.target, styleTransferPair.style, params)} /> : null}
                    {viggleEditNode ? <CanvasViggleEditDialog key="viggle-edit" open node={viggleEditNode} imageNodes={viggleImageNodes} models={viggleEditModels} onClose={() => setViggleEditNodeId(null)} onConfirm={viggleEditGenerate} /> : null}

                    {characterEditNodeId ? <CharacterNodeEditModal
                        key="character-edit"
                        open={Boolean(characterEditNodeId)}
                        selectingCanvasImage={characterImagePickerActive}
                        canvasImagePick={characterCanvasImagePick}
                        node={characterEditNodeId ? nodesRef.current.find((node) => node.id === characterEditNodeId) || null : null}
                        onClose={closeCharacterEditor}
                        onPickCanvasImage={startCharacterImageSelection}
                        onSave={saveCharacterEdit}
                    /> : null}

                    {sceneEditNodeId ? <SceneNodeEditModal
                        key="scene-edit"
                        open={Boolean(sceneEditNodeId)}
                        selectingCanvasImage={Boolean(sceneImagePickerActive)}
                        canvasImagePick={sceneCanvasImagePick}
                        node={sceneEditNodeId ? nodesRef.current.find((node) => node.id === sceneEditNodeId) || null : null}
                        onClose={closeSceneEditor}
                        onPickCanvasImage={startSceneImageSelection}
                        onSave={saveSceneEdit}
                    /> : null}

                    {propEditNodeId ? <PropNodeEditModal
                        key="prop-edit"
                        open={Boolean(propEditNodeId)}
                        selectingCanvasImage={propImagePickerActive}
                        canvasImagePick={propCanvasImagePick}
                        node={nodesRef.current.find((node) => node.id === propEditNodeId) || null}
                        onClose={closePropEditor}
                        onPickCanvasImage={startPropImageSelection}
                        onSave={savePropEdit}
                    /> : null}

                    {videoComparison ? <CanvasVideoCompareModal key="video-comparison" comparison={videoComparison} onClose={() => setVideoComparison(null)} /> : null}

                    {stitchPreview ? (
                        <Modal
                            key="image-stitch-preview"
                            title={t("canvas.projectPage.stitchPreviewTitle")}
                            open
                            centered
                            width={760}
                            onCancel={() => setStitchPreview(null)}
                            footer={
                                <>
                                    <Button onClick={() => setStitchPreview(null)} disabled={stitchingImages}>{t("common.cancel")}</Button>
                                    <Button type="primary" loading={stitchingImages} onClick={() => void stitchImageNodes()}>{t("canvas.projectPage.stitchConfirm")}</Button>
                                </>
                            }
                        >
                            <div className="mb-4 flex items-center justify-between gap-3">
                                <div className="min-w-0 truncate text-sm opacity-70">{stitchPreview.reversed ? `${stitchPreview.target.title} + ${stitchPreview.source.title}` : `${stitchPreview.source.title} + ${stitchPreview.target.title}`}</div>
                                <div className="flex shrink-0 gap-2">
                                    <Button type={stitchPreview.direction === "vertical" ? "primary" : "default"} onClick={() => setStitchPreview((current) => current ? { ...current, direction: "vertical" } : current)}>{t("canvas.projectPage.stitchVertical")}</Button>
                                    <Button type={stitchPreview.direction === "horizontal" ? "primary" : "default"} onClick={() => setStitchPreview((current) => current ? { ...current, direction: "horizontal" } : current)}>{t("canvas.projectPage.stitchHorizontal")}</Button>
                                    <Button onClick={() => setStitchPreview((current) => current ? { ...current, reversed: !current.reversed } : current)}>{t("canvas.projectPage.stitchSwap")}</Button>
                                </div>
                            </div>
                            <div className="flex max-h-[55vh] min-h-56 items-center justify-center overflow-auto rounded-lg p-3" style={{ background: theme.node.panel }}>
                                {stitchPreviewDataUrl ? (
                                    <img src={stitchPreviewDataUrl} alt={t("canvas.projectPage.stitchPreviewTitle")} className="max-h-[50vh] max-w-full object-contain" />
                                ) : <span className="text-sm opacity-60">{t("common.loading")}</span>}
                            </div>
                        </Modal>
                    ) : null}

                    <Modal key="clear-confirm"
                        title={t("canvas.projectPage.clearTitle")}
                        open={clearConfirmOpen}
                        centered
                        onCancel={() => setClearConfirmOpen(false)}
                        footer={
                            <>
                                <Button onClick={() => setClearConfirmOpen(false)}>{t("common.cancel")}</Button>
                                <Button danger type="primary" onClick={clearCanvas}>
                                    {t("canvas.projectPage.clear")}
                                </Button>
                            </>
                        }
                    >
                        <p className="text-sm opacity-60">{t("canvas.projectPage.clearDescription")}</p>
                    </Modal>

                    {assetPickerOpen ? <AssetPickerModal key="asset-picker" open allowedKinds={assetPickerAllowedKinds} onInsert={handleAssetInsert} onClose={closeAssetPicker} /> : null}
                </CanvasDialogHost>
                </div>
            </section>
        </main>
    );
}

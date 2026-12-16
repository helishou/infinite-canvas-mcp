import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { App, Dropdown, Input, Modal, Segmented, Tooltip, type MenuProps } from "antd";
import { AudioLines, Columns2, Download, Ellipsis, FolderPlus, Image as ImageIcon, Images, Info, LayoutGrid, ListOrdered, LoaderCircle, Lock, MapPinned, MessageSquare, Minus, Music2, Package, Paintbrush, Plus, RefreshCw, Scissors, Settings2, Trash2, Unlock, Upload, User, Video, WandSparkles, Workflow as WorkflowIcon } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useMobileBack } from "@/hooks/use-mobile-back";
import { useCanvasHost } from "@/lib/canvas/canvas-host";
import { canvasThemes } from "@/lib/canvas-theme";
import { isH3NodeType } from "@/lib/canvas/canvas-delta";
import { canvasToolbarBottom, placeProductionCard } from "./canvas-toolbar-placement";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { formatBytes, getDataUrlByteSize } from "@/lib/image-utils";
import { useCopyText } from "@/hooks/use-copy-text";
import { useThemeStore } from "@/stores/use-theme-store";
import { useImageQuickToolsStore } from "@/stores/use-image-quick-tools-store";
import { CanvasNodeType, type CanvasNodeData, type ViewportTransform } from "@/types/canvas";
import { canvasNodeImage, canvasNodePrimaryImage } from "@/lib/canvas/canvas-image-renderability";
import { propNodeAssetImage } from "@/lib/canvas/prop-node-asset";
import type { CanvasNodeToolbarItem } from "@/types/canvas-plugin";
import { ImageToolSettingsModal, type ImageToolbarSettingsTool } from "./canvas-image-toolbar-settings-modal";
import { canvasNodeDropdownActions, groupCanvasNodeActions, nearbyCanvasNodeActions } from "./canvas-node-action-groups";
import { buildImageToolbarTools, type ImageQuickToolId } from "./canvas-image-toolbar-tools";

type CanvasNodeHoverToolbarProps = {
    node: CanvasNodeData | null;
    viewport: ViewportTransform;
    onKeep: (nodeId: string) => void;
    onLeave: () => void;
    onInfo: (node: CanvasNodeData) => void;
    onDecreaseFont: (node: CanvasNodeData) => void;
    onIncreaseFont: (node: CanvasNodeData) => void;
    onToggleDialog: (node: CanvasNodeData) => void;
    onGenerateImage: (node: CanvasNodeData) => void;
    onUpload: (node: CanvasNodeData) => void;
    onDownload: (node: CanvasNodeData) => void;
    onSaveAsset: (node: CanvasNodeData) => void;
    savingAsset?: boolean;
    onDiscardSharedEdits?: (node: CanvasNodeData) => void;
    onCompareVideo: (node: CanvasNodeData) => void;
    onTrimVideo: (node: CanvasNodeData) => void;
    onExtractAudio: (node: CanvasNodeData) => void;
    onVideoEdit?: (node: CanvasNodeData) => void;
    onViggleEdit?: (node: CanvasNodeData) => void;
    onWorkflowParams?: (node: CanvasNodeData) => void;
    extractingAudio?: boolean;
    onMaskEdit: (node: CanvasNodeData) => void;
    onCrop: (node: CanvasNodeData) => void;
    onSplit: (node: CanvasNodeData) => void;
    onStitch?: (node: CanvasNodeData) => void;
    onStyleTransfer?: (node: CanvasNodeData) => void;
    onResizeImage: (node: CanvasNodeData) => void;
    onSuperResolve: (node: CanvasNodeData) => void;
    onAutoLevels: (node: CanvasNodeData) => void;
    onAngle: (node: CanvasNodeData) => void;
    onViewImage: (node: CanvasNodeData) => void;
    onReversePrompt: (node: CanvasNodeData) => void;
    onRetry: (node: CanvasNodeData) => void;
    onConvertToCharacter: (node: CanvasNodeData) => void;
    onConvertToScene: (node: CanvasNodeData) => void;
    onConvertToProp: (node: CanvasNodeData) => void;
    onSaveCharacterToAsset: (node: CanvasNodeData) => void;
    onSaveSceneToAsset: (node: CanvasNodeData) => void;
    onSavePropToAsset: (node: CanvasNodeData) => void;
    onToggleFreeResize: (node: CanvasNodeData) => void;
    onArrangeGroup: (node: CanvasNodeData) => void;
    onCreateOrderedGroupCollage: (node: CanvasNodeData) => void;
    onToggleOrderedGroup: (node: CanvasNodeData) => void;
    onToggleGroupLock: (node: CanvasNodeData) => void;
    onDelete: (node: CanvasNodeData) => void;
    canDeleteNode?: boolean;
    extraTools?: CanvasNodeToolbarItem[];
    productionActions?: CanvasNodeToolbarItem[];
    productionSelected?: boolean;
    productionStatus?: string;
    canvasSize?: { width: number; height: number };
};

type ToolbarTool = {
    id: string;
    title: string;
    label: string;
    icon: ReactNode;
    onClick: () => void;
    active?: boolean;
    danger?: boolean;
    disabled?: boolean;
    loading?: boolean;
};

export function CanvasNodeHoverToolbar({
    node,
    viewport,
    onKeep,
    onLeave,
    onInfo,
    onDecreaseFont,
    onIncreaseFont,
    onToggleDialog,
    onGenerateImage,
    onUpload,
    onDownload,
    onSaveAsset,
    savingAsset = false,
    onDiscardSharedEdits,
    onCompareVideo,
    onTrimVideo,
    onExtractAudio,
    onVideoEdit,
    onViggleEdit,
    onWorkflowParams,
    extractingAudio = false,
    onMaskEdit,
    onCrop,
    onSplit,
    onStitch,
    onStyleTransfer,
    onResizeImage,
    onSuperResolve,
    onAutoLevels,
    onAngle,
    onViewImage,
    onReversePrompt,
    onRetry,
    onConvertToCharacter,
    onConvertToScene,
    onConvertToProp,
    onSaveCharacterToAsset,
    onSaveSceneToAsset,
    onSavePropToAsset,
    onToggleFreeResize,
    onArrangeGroup,
    onCreateOrderedGroupCollage,
    onToggleOrderedGroup,
    onToggleGroupLock,
    onDelete,
    canDeleteNode = true,
    extraTools = [],
    productionActions,
    productionSelected = false,
    productionStatus,
    canvasSize,
}: CanvasNodeHoverToolbarProps) {
    const quickImageToolIds = useImageQuickToolsStore((state) => state.ids);
    const showImageToolLabels = useImageQuickToolsStore((state) => state.showLabels);
    const [draftImageToolIds, setDraftImageToolIds] = useState<ImageQuickToolId[]>(quickImageToolIds);
    const [draftShowImageToolLabels, setDraftShowImageToolLabels] = useState(showImageToolLabels);
    const [imageToolSettingsOpen, setImageToolSettingsOpen] = useState(false);
    const toolbarRef = useRef<HTMLDivElement>(null);
    const [toolbarWidth, setToolbarWidth] = useState(0);
    const [actionsOpen, setActionsOpen] = useState(false);
    const actionsTriggerRef = useRef<HTMLButtonElement>(null);
    const productionToolbarRef = useRef<HTMLDivElement>(null);
    const [productionToolbarHeight, setProductionToolbarHeight] = useState(0);
    const hasProductionActions = Boolean(productionActions);
    const active = useCanvasHost()?.active ?? true;
    const productionMenuVisible = hasProductionActions && productionSelected;
    useMobileBack(active && actionsOpen && Boolean(node) && (!hasProductionActions || productionMenuVisible), () => {
        setActionsOpen(false);
        actionsTriggerRef.current?.focus({ preventScroll: true });
    });
    const { message } = App.useApp();
    const { t } = useTranslation();
    const copyText = useCopyText();
    const theme = canvasThemes[useThemeStore(state => state.theme)];

    useEffect(() => {
        setImageToolSettingsOpen(false);
        setActionsOpen(false);
    }, [node?.id, productionMenuVisible]);

    useLayoutEffect(() => {
        const element = productionToolbarRef.current;
        if (!element) return;
        const measure = () => setProductionToolbarHeight(element.getBoundingClientRect().height);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, [node?.id, hasProductionActions, productionSelected]);

    useLayoutEffect(() => {
        const element = toolbarRef.current;
        if (!element) return;
        const measure = () => setToolbarWidth(element.getBoundingClientRect().width);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, [node?.id, hasProductionActions]);

    if (!node || productionActions && !productionSelected) return null;

    const activeNode = node;
    const left = viewport.x + (node.position.x + node.width / 2) * viewport.k;
    const nodeTop = viewport.y + node.position.y * viewport.k;
    if (!Number.isFinite(left) || !Number.isFinite(nodeTop)) return null;
    const isSmartGenerationNode = node.type === CanvasNodeType.Config && node.metadata?.smart === true;
    const smartMode = isSmartGenerationNode ? node.metadata?.generationMode || "image" : undefined;
    const isImage = node.type === CanvasNodeType.Image || (isSmartGenerationNode && smartMode === "image");
    const isVideo = node.type === CanvasNodeType.Video || (isSmartGenerationNode && smartMode === "video");
    const isAudio = node.type === CanvasNodeType.Audio || (isSmartGenerationNode && smartMode === "audio");
    const isCharacter = node.type === CanvasNodeType.Character;
    const isScene = node.type === CanvasNodeType.Scene;
    const isProp = node.type === CanvasNodeType.Prop;
    const hasPropImage = Boolean(propNodeAssetImage(node));
    const hasImage = isImage && Boolean(canvasNodePrimaryImage(node));
    const hasVideo = isVideo && Boolean(node.metadata?.content);
    const hasAudio = isAudio && Boolean(node.metadata?.content);
    const isText = node.type === CanvasNodeType.Text || (isSmartGenerationNode && smartMode === "text");
    const hasText = isText && Boolean(node.metadata?.content?.trim());
    const isConfig = node.type === CanvasNodeType.Config && !isSmartGenerationNode;
    const isGroup = node.type === CanvasNodeType.Group;
    const canRetry = node.metadata?.status === "error";
    const quickImageToolIdSet = new Set(quickImageToolIds);
    const copyImagePrompt = (target: CanvasNodeData) => {
        const selectedImage = target.metadata?.images?.find((image) => image.id === (target.metadata?.primaryImageId || target.metadata?.images?.[0]?.id));
        const prompt = (selectedImage?.generationSnapshot?.effectivePrompt || target.metadata?.prompt)?.trim();
        if (!prompt) {
            message.warning(t("canvas.nodeToolbar.noPrompt"));
            return;
        }
        copyText(prompt, t("common.promptCopied"));
    };
    const imageTools = buildImageToolbarTools(node, { onUpload, onToggleFreeResize, onMaskEdit, onCrop, onSplit, onStitch: onStitch || (() => {}), onStyleTransfer: onStyleTransfer || (() => {}), onResizeImage, onSuperResolve, onAutoLevels, onAngle, onViewImage, onCopyPrompt: copyImagePrompt, onReversePrompt });

    function openImageToolSettings() {
        onKeep(activeNode.id);
        setDraftImageToolIds(quickImageToolIds);
        setDraftShowImageToolLabels(showImageToolLabels);
        setImageToolSettingsOpen(true);
    }

    const baseToolbarTools: ToolbarTool[] = [
        { id: "info", title: t("canvas.nodeToolbar.infoTitle"), label: t("canvas.nodeToolbar.info"), icon: <Info className="size-4" />, onClick: () => onInfo(node) },
        ...(isGroup ? [{ id: "arrangeGroup", title: t("canvas.nodeToolbar.arrangeGroupTitle"), label: t("canvas.nodeToolbar.arrangeGroup"), icon: <LayoutGrid className="size-4" />, onClick: () => onArrangeGroup(node) }] : []),
        ...(isGroup && node.metadata?.orderedGroup ? [{ id: "createOrderedGroupCollage", title: t("canvas.nodeToolbar.createOrderedGroupCollage"), label: t("canvas.nodeToolbar.createOrderedGroupCollage"), icon: <Images className="size-4" />, onClick: () => onCreateOrderedGroupCollage(node) }] : []),
        ...(isGroup ? [{ id: "toggleOrderedGroup", title: t(node.metadata?.orderedGroup ? "canvas.nodeActions.unorderedGroup" : "canvas.nodeActions.orderedGroup"), label: t(node.metadata?.orderedGroup ? "canvas.nodeActions.unorderedGroup" : "canvas.nodeActions.orderedGroup"), icon: <ListOrdered className="size-4" />, onClick: () => onToggleOrderedGroup(node), active: Boolean(node.metadata?.orderedGroup) }] : []),
        ...(canDeleteNode ? [{ id: "delete", title: t("canvas.nodeToolbar.removeTitle"), label: t("common.delete"), icon: <Trash2 className="size-4" />, onClick: () => onDelete(node), danger: true }] : []),
        ...(isGroup ? [{ id: "groupLock", title: t(node.metadata?.groupLocked ? "canvas.nodeActions.unlockGroup" : "canvas.nodeActions.lockGroup"), label: t(node.metadata?.groupLocked ? "canvas.nodeActions.unlockGroup" : "canvas.nodeActions.lockGroup"), icon: node.metadata?.groupLocked ? <Unlock className="size-4" /> : <Lock className="size-4" />, onClick: () => onToggleGroupLock(node), active: Boolean(node.metadata?.groupLocked) }] : []),
    ];
    const nodeToolbarTools: ToolbarTool[] = [
        ...(canRetry ? [{ id: "retry", title: t("canvas.nodeToolbar.retryTitle"), label: t("canvas.node.retry"), icon: <RefreshCw className="size-4" />, onClick: () => onRetry(node) }] : []),
        ...(isVideo && onViggleEdit && (hasVideo || Boolean(node.metadata?.storageKey)) ? [{ id: "viggleEdit", title: "视频编辑（源视频 + 参考图）", label: "视频编辑", icon: <WandSparkles className="size-4" />, onClick: () => onViggleEdit(node) }] : []),
        ...(isVideo && onVideoEdit && (hasVideo || Boolean(node.metadata?.storageKey)) ? [{ id: "videoEdit", title: "蒙版改帧：抽帧涂抹后重生成", label: "蒙版改帧", icon: <Paintbrush className="size-4" />, onClick: () => onVideoEdit(node) }] : []),
        ...(hasImage || hasVideo || isText ? [{ id: "saveAsset", disabled: savingAsset, loading: savingAsset, title: t(node.metadata?.sharedAssetReference ? "canvas.sharedLibrary.update" : "common.addToAssets"), label: t(node.metadata?.sharedAssetReference ? "canvas.sharedLibrary.update" : "canvas.nodeToolbar.saveAsset"), icon: <FolderPlus className="size-4" />, onClick: () => onSaveAsset(node) }] : []),
        ...(hasImage || hasVideo || hasAudio || hasText ? [{ id: "download", title: hasAudio ? t("canvas.nodeToolbar.downloadAudio") : hasVideo ? t("canvas.nodeToolbar.downloadVideo") : hasImage ? t("canvas.nodeToolbar.downloadImage") : t("common.download"), label: t("common.download"), icon: <Download className="size-4" />, onClick: () => onDownload(node) }] : []),
        ...(hasVideo ? [{ id: "compareVideo", title: t("canvas.videoCompare.title"), label: t("canvas.videoCompare.open"), icon: <Columns2 className="size-4" />, onClick: () => onCompareVideo(node) }] : []),
        ...(hasVideo ? [{ id: "trimVideo", title: t("canvas.videoTrim.range"), label: t("canvas.videoTrim.open"), icon: <Scissors className="size-4" />, onClick: () => onTrimVideo(node) }] : []),
        ...(hasVideo ? [{ id: "extractAudio", title: t("canvas.videoAudioExtract.title"), label: t("canvas.videoAudioExtract.extract"), icon: <AudioLines className="size-4" />, onClick: () => onExtractAudio(node), loading: extractingAudio, disabled: extractingAudio }] : []),
        ...(isVideo && !isSmartGenerationNode ? [{ id: "edit", title: t("common.edit"), label: t("common.edit"), icon: <MessageSquare className="size-4" />, onClick: () => onToggleDialog(node) }] : []),
        ...(isText && !isSmartGenerationNode ? [{ id: "generateImage", title: t("canvas.node.generateImage"), label: t("canvas.node.generate"), icon: <ImageIcon className="size-4" />, onClick: () => onGenerateImage(node) }] : []),
        ...(isConfig ? [{ id: "config", title: t("canvas.configNode.title"), label: t("canvas.configNode.title"), icon: <Settings2 className="size-4" />, onClick: () => onToggleDialog(node) }] : []),
        ...(isSmartGenerationNode && onWorkflowParams ? [{ id: "workflowParams", title: "工作流参数", label: "工作流参数", icon: <WorkflowIcon className="size-4" />, onClick: () => onWorkflowParams(node) }] : []),
        ...(isText ? [{ id: "decreaseFont", title: t("canvas.nodeToolbar.decreaseFont"), label: t("canvas.nodeToolbar.zoomOut"), icon: <Minus className="size-4" />, onClick: () => onDecreaseFont(node) }] : []),
        ...(isText ? [{ id: "increaseFont", title: t("canvas.nodeToolbar.increaseFont"), label: t("canvas.nodeToolbar.zoomIn"), icon: <Plus className="size-4" />, onClick: () => onIncreaseFont(node) }] : []),
        ...(isImage && !isSmartGenerationNode && !hasImage ? [{ id: "uploadImage", title: t("canvas.nodeToolbar.uploadImage"), label: t("canvas.nodeToolbar.uploadImage"), icon: <Upload className="size-4" />, onClick: () => onUpload(node) }] : []),
        ...(isVideo && !isSmartGenerationNode ? [{ id: "uploadVideo", title: t(hasVideo ? "canvas.nodeToolbar.replaceVideo" : "canvas.nodeToolbar.uploadVideo"), label: t(hasVideo ? "canvas.nodeToolbar.replaceVideo" : "canvas.nodeToolbar.uploadVideo"), icon: <Video className="size-4" />, onClick: () => onUpload(node) }] : []),
        ...(isAudio && !isSmartGenerationNode ? [{ id: "uploadAudio", title: t(hasAudio ? "canvas.nodeToolbar.replaceAudio" : "canvas.nodeToolbar.uploadAudio"), label: t(hasAudio ? "canvas.nodeToolbar.replaceAudio" : "canvas.nodeToolbar.uploadAudio"), icon: <Music2 className="size-4" />, onClick: () => onUpload(node) }] : []),
        ...(hasImage ? [{ id: "convertToCharacter", title: t("canvas.nodeToolbar.convertToCharacter"), label: t("canvas.nodeToolbar.convertToCharacter"), icon: <User className="size-4" />, onClick: () => onConvertToCharacter(node) }] : []),
        ...(hasImage ? [{ id: "convertToScene", title: t("canvas.nodeToolbar.convertToScene"), label: t("canvas.nodeToolbar.convertToScene"), icon: <MapPinned className="size-4" />, onClick: () => onConvertToScene(node) }] : []),
        ...(hasImage ? [{ id: "convertToProp", title: t("canvas.nodeToolbar.convertToProp"), label: t("canvas.nodeToolbar.convertToProp"), icon: <Package className="size-4" />, onClick: () => onConvertToProp(node) }] : []),
        ...(isCharacter ? [{ id: "saveCharacterToAsset", disabled: savingAsset, loading: savingAsset, title: t(node.metadata?.sharedAssetReference ? "canvas.sharedLibrary.update" : "canvas.nodeToolbar.saveCharacterToAsset"), label: t(node.metadata?.sharedAssetReference ? "canvas.sharedLibrary.update" : "canvas.nodeToolbar.saveCharacterToAsset"), icon: <FolderPlus className="size-4" />, onClick: () => onSaveCharacterToAsset(node) }] : []),
        ...(isScene ? [{ id: "saveSceneToAsset", disabled: savingAsset, loading: savingAsset, title: t(node.metadata?.sharedAssetReference ? "canvas.sharedLibrary.update" : "canvas.nodeToolbar.saveSceneToAsset"), label: t(node.metadata?.sharedAssetReference ? "canvas.sharedLibrary.update" : "canvas.nodeToolbar.saveSceneToAsset"), icon: <FolderPlus className="size-4" />, onClick: () => onSaveSceneToAsset(node) }] : []),
        ...(isProp && hasPropImage ? [{ id: "savePropToAsset", disabled: savingAsset, loading: savingAsset, title: t(node.metadata?.sharedAssetReference ? "canvas.sharedLibrary.update" : "canvas.nodeToolbar.savePropToAsset"), label: t(node.metadata?.sharedAssetReference ? "canvas.sharedLibrary.update" : "canvas.nodeToolbar.savePropToAsset"), icon: <FolderPlus className="size-4" />, onClick: () => onSavePropToAsset(node) }] : []),
        ...(hasImage ? imageTools.map((tool) => ({ id: tool.id, title: tool.title, label: tool.label, icon: tool.icon, active: tool.active, onClick: tool.onClick })) : []),
    ];
    const sharedTools: ToolbarTool[] = node.metadata?.sharedAssetReference && Object.keys(node.metadata.sharedAssetReference.edits || {}).length ? [
        { id: "discardShared", title: t("canvas.sharedLibrary.discard"), label: t("canvas.sharedLibrary.discard"), icon: <RefreshCw className="size-4" />, onClick: () => onDiscardSharedEdits?.(node) },
    ] : [];
    const toolbarTools = hasImage ? [...baseToolbarTools, ...nodeToolbarTools].filter((tool) => quickImageToolIdSet.has(tool.id as ImageQuickToolId)).concat(sharedTools) : [...baseToolbarTools, ...nodeToolbarTools, ...extraTools, ...sharedTools];
    const allToolbarTools: ToolbarTool[] = [...new Map([...baseToolbarTools, ...nodeToolbarTools, ...extraTools, ...sharedTools].map((tool) => [tool.id, tool])).values()];
    const availableWidth = canvasSize?.width || window.innerWidth;
    const nearby = nearbyCanvasNodeActions(allToolbarTools, hasImage ? quickImageToolIdSet : undefined);
    // Keep complete labels together on phones; the remaining commands go into More.
    const nearbyTools = availableWidth <= 600 ? nearby.slice(0, Math.max(1, Math.floor((availableWidth - 92) / 100))) : nearby;
    const nearbyToolIds = new Set(nearbyTools.map((tool) => tool.id));
    const moreTools = allToolbarTools.filter((tool) => !nearbyToolIds.has(tool.id));
    const dropdownTools = canvasNodeDropdownActions(allToolbarTools, moreTools, Boolean(productionActions));
    const actionMenuItems: MenuProps["items"] = groupCanvasNodeActions(dropdownTools).map((group) => ({
        type: "group",
        key: group.id,
        label: t(`canvas.nodeActions.groups.${group.id}`),
        children: group.actions.map((tool) => ({ key: tool.id, label: tool.label || tool.title, icon: tool.loading ? <LoaderCircle className="size-4 animate-spin" /> : tool.icon, danger: tool.danger || group.id === "danger", disabled: tool.disabled, onClick: tool.onClick })),
    }));
    if (hasImage) actionMenuItems.push({ type: "divider" }, { key: "customize", label: t("canvas.imageTools.customize"), icon: <Settings2 className="size-4" />, onClick: openImageToolSettings });
    const toolbarTop = canvasToolbarBottom(nodeTop, {
        width: availableWidth, height: canvasSize?.height || window.innerHeight,
    }, isH3NodeType(node.type) ? node.height * viewport.k : undefined);
    const toolbarLeft = Math.min(Math.max(8 + toolbarWidth / 2, left), Math.max(8 + toolbarWidth / 2, availableWidth - toolbarWidth / 2 - 8));
    const selectableImageToolbarTools = [...baseToolbarTools, ...nodeToolbarTools].filter((tool) => tool.id !== "retry") as ImageToolbarSettingsTool[];

    const closeImageToolSettings = () => {
        setImageToolSettingsOpen(false);
        onLeave();
    };

    const setDraftImageToolVisible = (id: ImageQuickToolId, visible: boolean) => {
        setDraftImageToolIds((current) => {
            const selected = new Set(current);
            if (visible) selected.add(id);
            else selected.delete(id);
            return selectableImageToolbarTools.filter((tool) => selected.has(tool.id)).map((tool) => tool.id);
        });
    };

    const saveImageToolSettings = () => {
        const config = { ids: draftImageToolIds, showLabels: draftShowImageToolLabels };
        useImageQuickToolsStore.getState().setConfig(config);
        closeImageToolSettings();
    };

    if (productionActions) {
        // 旧实现固定「居中放在节点上方 + 夹到 72px」，节点靠上或很高时卡片会直接盖住节点内容，
        // 也会压到相邻片段。现在交给 placeProductionCard 优先放到节点外侧，四边都放不下才退让。
        const canvasWidth = canvasSize?.width || window.innerWidth;
        const canvasHeight = canvasSize?.height || window.innerHeight;
        const cardWidth = Math.min(280, canvasWidth - 32);
        const cardHeight = productionToolbarHeight || 44;
        const { left: cardLeft, top: cardTop } = placeProductionCard({
            node: {
                left: viewport.x + node.position.x * viewport.k,
                top: viewport.y + node.position.y * viewport.k,
                width: node.width * viewport.k,
                height: node.height * viewport.k,
            },
            card: { width: cardWidth, height: cardHeight },
            canvas: { width: canvasWidth, height: canvasHeight },
        });
        return <div ref={productionToolbarRef} data-production-node-actions className="absolute z-[70] flex flex-wrap items-center gap-0.5 rounded-lg border p-1 text-sm shadow-lg" style={{ left: cardLeft, top: cardTop, width: cardWidth, background: theme.node.panel, borderColor: theme.node.stroke, color: theme.node.text }} onMouseDown={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()}>
        <span className="max-w-[132px] truncate px-1.5 text-xs font-medium" title={node.title}>{node.title || node.type}</span>
        {productionStatus && <span data-production-node-status className="px-1 text-[11px]" style={{ color: theme.node.muted }}>{productionStatus}</span>}
        {productionActions.map(action => <button key={action.id} type="button" disabled={action.disabled} className="rounded px-1.5 py-1 text-xs hover:bg-black/5 disabled:cursor-default disabled:opacity-40 dark:hover:bg-white/10" aria-label={action.title} onClick={action.onClick}>{action.label}</button>)}
        <Dropdown open={productionMenuVisible && actionsOpen} onOpenChange={setActionsOpen} trigger={["click"]} popupRender={(menu) => <div className="canvas-node-actions-menu">{menu}</div>} menu={{ items: dropdownTools.map(tool => ({ key: tool.id, label: tool.label || tool.title, icon: tool.loading ? <LoaderCircle className="size-4 animate-spin" /> : tool.icon, danger: tool.danger, disabled: "disabled" in tool && tool.disabled === true, onClick: tool.onClick })) }}><button ref={actionsTriggerRef} type="button" aria-expanded={actionsOpen} aria-label={t("productionCanvas.moreNodeActions")} className="inline-flex items-center gap-0.5 rounded px-1.5 py-1 text-xs hover:bg-black/5 dark:hover:bg-white/10">{t("productionCanvas.more")}<Ellipsis className="size-4" /></button></Dropdown>
    </div>;
    }

    return (
        <>
            <div
                ref={toolbarRef}
                data-canvas-node-toolbar
                className="absolute z-[70] flex h-12 min-w-0 -translate-x-1/2 -translate-y-full items-center rounded-lg border border-border bg-popover text-[13px] text-popover-foreground shadow-sm"
                style={{ left: toolbarLeft, top: toolbarTop, maxWidth: Math.max(0, availableWidth - 16) }}
                onMouseEnter={() => onKeep(node.id)}
                onMouseLeave={() => {
                    if (!imageToolSettingsOpen && !actionsOpen) onLeave();
                }}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
            >
                <div className="flex min-w-0 flex-1 items-center overflow-x-auto hide-scrollbar" data-canvas-no-zoom onWheel={(event) => event.stopPropagation()}>
                    {nearbyTools.map((tool) => (
                        <ToolbarAction key={tool.id} {...tool} showLabel={isImage ? showImageToolLabels : true} />
                    ))}
                </div>
                <Dropdown
                    trigger={["click"]}
                    open={actionsOpen}
                    autoFocus
                    popupRender={(menu) => <div className="canvas-blocking-overlay canvas-node-actions-menu" data-canvas-shortcuts-ignore data-canvas-no-zoom onKeyDown={(event) => {
                        event.stopPropagation();
                        if (event.key === "Escape") { event.preventDefault(); setActionsOpen(false); actionsTriggerRef.current?.focus(); }
                        if (event.key === "Tab") setActionsOpen(false);
                    }}>{menu}</div>}
                    onOpenChange={(open) => { setActionsOpen(open); if (open) onKeep(node.id); }}
                    menu={{ items: actionMenuItems, selectable: true, selectedKeys: moreTools.filter((tool) => tool.active).map((tool) => tool.id), onClick: () => setActionsOpen(false), style: { maxHeight: "min(560px, calc(100dvh - 32px))", overflowY: "auto", maxWidth: "calc(100vw - 24px)" } }}
                >
                    <button ref={actionsTriggerRef} type="button" data-canvas-shortcuts-ignore aria-label={t("canvas.nodeActions.all")} aria-expanded={actionsOpen} className="canvas-blocking-overlay flex h-12 shrink-0 items-center gap-1 border-l border-border px-3 hover:bg-muted">
                        <Ellipsis className="size-4" /><span>{t("canvas.imageTools.more")}</span>
                    </button>
                </Dropdown>
            </div>
            {hasImage ? (
                <ImageToolSettingsModal
                    open={imageToolSettingsOpen}
                    tools={selectableImageToolbarTools}
                    selectedIds={draftImageToolIds}
                    showLabels={draftShowImageToolLabels}
                    onToggle={setDraftImageToolVisible}
                    onShowLabelsChange={setDraftShowImageToolLabels}
                    onCancel={closeImageToolSettings}
                    onSave={saveImageToolSettings}
                />
            ) : null}
        </>
    );
}

export function CanvasNodeInfoModal({ node, open, onClose, onRename }: { node: CanvasNodeData | null; open: boolean; onClose: () => void; onRename: (nodeId: string, title: string) => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    const [view, setView] = useState<"info" | "json">("info");
    const [titleDraft, setTitleDraft] = useState("");
    const isSmartGenerationNode = node?.type === CanvasNodeType.Config && node.metadata?.smart === true;
    const smartMode = isSmartGenerationNode ? node?.metadata?.generationMode || "image" : undefined;
    const isMediaNode = node?.type === CanvasNodeType.Image || node?.type === CanvasNodeType.Video || (isSmartGenerationNode && (smartMode === "image" || smartMode === "video"));
    // 媒体分辨率只取真实媒体元数据，绝不用 node.width/height（那是卡片尺寸）兜底。
    const primaryImage = node ? canvasNodeImage(node) : null;
    const resolutionWidth = node?.metadata?.naturalWidth || primaryImage?.naturalWidth || 0;
    const resolutionHeight = node?.metadata?.naturalHeight || primaryImage?.naturalHeight || 0;
    const resolutionText = resolutionWidth && resolutionHeight ? `${resolutionWidth} x ${resolutionHeight}` : "";
    // 视频 content 常为 URL，getDataUrlByteSize 会返回 0，所以优先 metadata.bytes。
    const fileBytes = isMediaNode ? (node?.metadata?.bytes || (node?.metadata?.content ? getDataUrlByteSize(node.metadata.content) : 0)) : 0;
    const batchCount = node?.type === CanvasNodeType.Image || (isSmartGenerationNode && smartMode === "image") ? node.metadata?.images?.length || 0 : 0;
    const json = useMemo(() => {
        if (!node) return "";
        return JSON.stringify(
            node,
            (key, value) => {
                if (key === "content" && typeof value === "string" && value.startsWith("data:image/")) {
                    return "[base64 image]";
                }
                return value;
            },
            2,
        );
    }, [node]);

    useEffect(() => {
        if (open) setView("info");
    }, [node?.id, open]);

    useEffect(() => {
        if (open && node) setTitleDraft(node.title || "");
    }, [node?.id, node?.title, open]);

    const saveTitle = () => {
        if (!node) return;
        const nextTitle = titleDraft.trim() || node.title || t("canvas.node.untitled");
        setTitleDraft(nextTitle);
        if (nextTitle !== node.title) onRename(node.id, nextTitle);
    };

    const title = (
        <div className="flex items-center justify-between gap-4 pr-12">
            <span>{t("canvas.nodeToolbar.nodeInfo")}</span>
            <Segmented
                size="small"
                value={view}
                onChange={(value) => setView(value as "info" | "json")}
                options={[
                    { label: t("canvas.nodeToolbar.info"), value: "info" },
                    { label: "JSON", value: "json" },
                ]}
            />
        </div>
    );

    return (
        <Modal className="canvas-node-info-modal" title={title} open={open && Boolean(node)} centered footer={null} onCancel={onClose}>
            {node ? (
                <div className="h-[56vh] min-h-[360px] select-text text-sm" data-canvas-shortcuts-ignore>
                    {view === "info" ? (
                        <div className="thin-scrollbar h-full space-y-3 overflow-auto pr-1">
                            <InfoRow label="ID" value={node.id} />
                            <InfoRow
                                label={t("canvas.nodeToolbar.name")}
                                value={<Input size="small" value={titleDraft} placeholder={t("canvas.node.untitled")} onChange={(event) => setTitleDraft(event.target.value)} onPressEnter={saveTitle} onBlur={saveTitle} />}
                            />
                            <InfoRow label={t("canvas.nodeToolbar.type")} value={node.type === CanvasNodeType.Group ? t("canvas.node.group") : node.type === CanvasNodeType.Config ? t("canvas.configNode.title") : [CanvasNodeType.Image, CanvasNodeType.Video, CanvasNodeType.Audio, CanvasNodeType.Text].includes(node.type as CanvasNodeType) ? t(`assets.kinds.${node.type}`) : getNodeDefinition(node.type)?.title || node.type} />
                            <InfoRow label={t("canvas.nodeToolbar.cardSize")} value={`${Math.round(node.width)} x ${Math.round(node.height)}`} />
                            {isMediaNode && resolutionText ? <InfoRow label={t("canvas.nodeToolbar.resolution")} value={resolutionText} /> : null}
                            <InfoRow label={t("canvas.nodeToolbar.position")} value={`${Math.round(node.position.x)}, ${Math.round(node.position.y)}`} />
                            <InfoRow label={t("canvas.nodeToolbar.status")} value={node.metadata?.status || "idle"} />
                            {batchCount > 1 ? <InfoRow label={t("canvas.nodeToolbar.imageGroup")} value={t("canvas.configNode.images", { count: batchCount })} /> : null}
                            {node.metadata?.prompt && node.type !== "minimax-h3:video" ? <InfoRow label={t("canvas.configNode.prompt")} value={node.metadata.prompt} /> : null}
                            {fileBytes ? <InfoRow label={t("canvas.nodeToolbar.fileSize")} value={formatBytes(fileBytes)} /> : null}
                            {node.metadata?.errorDetails ? (
                                <div className="rounded-lg border p-3 text-red-400" style={{ borderColor: theme.node.stroke }}>
                                    {node.metadata.errorDetails}
                                </div>
                            ) : null}
                        </div>
                    ) : (
                        <pre className="thin-scrollbar h-full overflow-auto rounded-lg border p-3 text-xs leading-5" style={{ background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.text }}>
                            {json}
                        </pre>
                    )}
                </div>
            ) : null}
        </Modal>
    );
}

function ToolbarAction({ title, label, icon, onClick, showLabel, active = false, danger = false, disabled = false, loading = false }: ToolbarTool & { showLabel: boolean }) {
    const hasText = showLabel && Boolean(label);
    return (
        <Tooltip title={title} placement="top" mouseEnterDelay={0.2}>
            <button type="button" className={`group relative flex h-12 shrink-0 items-center whitespace-nowrap px-1.5 ${danger ? "text-destructive" : ""}`} onClick={onClick} disabled={disabled} aria-busy={loading || undefined} aria-label={title}>
                <span className={`flex h-9 items-center ${hasText ? "gap-2 px-2.5" : "justify-center px-2"} rounded-lg transition group-hover:bg-muted ${active ? "bg-accent" : ""}`}>
                    {loading ? <LoaderCircle className="size-4 animate-spin" /> : icon}
                    {hasText ? <span>{label}</span> : null}
                </span>
            </button>
        </Tooltip>
    );
}

function InfoRow({ label, value }: { label: string; value: ReactNode }) {
    return (
        <div className="grid grid-cols-[72px_minmax(0,1fr)] gap-3">
            <span className="opacity-50">{label}</span>
            <span className="min-w-0 whitespace-pre-wrap break-words">{value}</span>
        </div>
    );
}

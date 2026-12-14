import { propNodeAssetImage } from "@/lib/canvas/prop-node-asset";
import { useProductionWorkspaceStore } from "@/stores/use-production-workspace-store";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BackendApiError, updateBackendAsset, backendMediaUrl, fetchBackendCanvasDrama } from "@/services/backend-api";
import { nanoid } from "nanoid";
import { getDataUrlByteSize } from "@/lib/image-utils";
import { findCharacterVoiceAsset, resolveCharacterVoiceName } from "@/lib/character-voice";
import { useAssetStore, saveLibraryAsset, acceptLibraryAsset, libraryErrorText, type Asset, type AudioAsset } from "@/stores/use-asset-store";
import { canvasNodePrimaryImage } from "@/lib/canvas/canvas-image-renderability";
import { retainCharacterPrimaryIndex } from "@/lib/canvas/character-primary";
import { App } from "antd";
import { flushCanvasProjectBeforeGeneration } from "@/stores/canvas/use-canvas-store";
import type { useCanvasDocument } from "@/pages/canvas/hooks/use-canvas-document";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { canvasLibrarySaveAsset } from "@/lib/canvas/canvas-library-save";

export function useCanvasAssetSave(projectId: string, setNodes: ReturnType<typeof useCanvasDocument>["setNodes"]) {
    const { message, modal } = App.useApp();
    const { t } = useTranslation();
    const addAsset = useAssetStore((state) => state.addAsset);
    const getCurrentCanvasDramaId = useCallback(async () => {
        const context = useProductionWorkspaceStore.getState().context;
        if (context?.canvasId === projectId && context.dramaId) return context.dramaId;
        const result = await fetchBackendCanvasDrama(projectId);
        return result.episode?.dramaId || result.drama?.id || null;
    }, [projectId]);

    const assetSaveRequests = useRef(new Map<string, Promise<string>>());
    const [savingAssetNodes, setSavingAssetNodes] = useState<Set<string>>(() => new Set());
    const saveCanvasAsset = useCallback(async (node: CanvasNodeData, input: Parameters<typeof addAsset>[0]) => {
        const key = `${projectId}:${node.id}`;
        const pending = assetSaveRequests.current.get(key);
        if (pending) return pending;
        setSavingAssetNodes(current => new Set(current).add(key));
        const hideLoading = message.loading(t("canvas.sharedLibrary.saving"), 0);
        const job = (async () => {
            if (!input.dramaId) {
                if (!input.id) return addAsset(input);
                await useAssetStore.getState().updateAsset(input.id, input);
                return input.id;
            }
            await flushCanvasProjectBeforeGeneration(projectId);
            const asset = canvasLibrarySaveAsset(projectId, node, input, useAssetStore.getState().assets);
            const command = { operationId: nanoid(), canvasSource: { projectId, nodeId: node.id } };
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
        const ref = node.metadata?.sharedAssetReference;
        if (!ref) return;
        try {
            await flushCanvasProjectBeforeGeneration(projectId);
            const result = await updateBackendAsset(ref.assetId, {}, { operationId: nanoid(), canvasSource: { projectId, nodeId: node.id }, discardLocal: true });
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
        [saveCanvasAsset, getCurrentCanvasDramaId, message, projectId, t],
    );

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

    return {
        savingAssetNodes, discardSharedAssetEdits, saveNodeAsset,
        saveCharacterNodeToAsset, saveSceneNodeToAsset, savePropNodeToAsset,
    };
}

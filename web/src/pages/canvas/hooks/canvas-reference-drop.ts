import { backendMediaUrl } from "@/services/backend-api";
import { findCharacterVoiceAsset, resolveCharacterVoiceName } from "@/lib/character-voice";
import { useAssetStore, type AudioAsset } from "@/stores/use-asset-store";
import { fitNodeSize, fitVideoNodeSize } from "@/lib/canvas/canvas-node-size";
import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { CanvasNodeType, type CanvasNodeData, type Position } from "@/types/canvas";
import type { CanvasInsertionTarget } from "./use-canvas-file-import";

export type DroppedCanvasReference = {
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
};

export function droppedCanvasNode(
    ref: DroppedCanvasReference,
    position: Position,
    placeNewNodeAt: CanvasInsertionTarget["placeNewNodeAt"],
): CanvasNodeData | undefined {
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
        return node;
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
        return node;
    }
    const resolvedUrl = ref.storageKey ? backendMediaUrl(ref.storageKey) : ref.url || ref.dataUrl || "";
    if (!resolvedUrl) return;
    const id = `${type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    if (type === "video") {
        const size = fitVideoNodeSize(ref.width || 1280, ref.height || 720);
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
        return node;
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
        return node;
    }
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
    return node;
}

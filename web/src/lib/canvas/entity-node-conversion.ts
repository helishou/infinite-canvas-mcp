import { NODE_DEFAULT_SIZE } from "@/constant/canvas";
import { backendMediaUrl } from "@/services/backend-api";
import { CanvasNodeType, type CanvasEntityType, type CanvasNodeData, type CanvasNodeMetadata, type Position } from "@/types/canvas";
import { canvasNodePrimaryImage } from "./canvas-image-renderability";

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

function convertedAssetNodeMetadata(metadata: CanvasNodeData["metadata"]): CanvasNodeMetadata {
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

/** Convert the displayed result, not the image selected for downstream references. */
export function convertImageNodeToEntity(node: CanvasNodeData, type: CanvasEntityType): CanvasNodeData | null {
    const source = canvasNodePrimaryImage(node);
    if (!source) return null;

    // 道具保留原图节点尺寸和存储句柄；角色、场景按内置规格创建。
    const prop = type === CanvasNodeType.Prop;
    const { width, height } = prop ? node : NODE_DEFAULT_SIZE[type];
    const title = prop ? node.title?.trim() || "道具" : node.title || NODE_DEFAULT_SIZE[type].title;
    const description = typeof node.metadata?.prompt === "string" ? node.metadata.prompt : "";
    const image = {
        url: source.content || (!prop && source.storageKey ? backendMediaUrl(source.storageKey) : ""),
        storageKey: source.storageKey,
        name: title || "image",
        width: source.naturalWidth || node.width,
        height: source.naturalHeight || node.height,
        bytes: source.bytes || 0,
        mimeType: source.mimeType || "image/png",
    };
    const metadata = convertedAssetNodeMetadata(node.metadata);
    metadata.status = "success";
    switch (type) {
        case CanvasNodeType.Character:
            metadata.characterAssetId = undefined;
            metadata.characterName = title;
            metadata.characterDescription = description;
            metadata.characterImages = [{ ...image, outfit: "", outfitDescription: "" }];
            metadata.characterPrimaryIndex = 0;
            break;
        case CanvasNodeType.Scene:
            metadata.sceneAssetId = undefined;
            metadata.sceneName = title;
            metadata.sceneDescription = description;
            metadata.sceneImage = image;
            metadata.sceneColorCard = undefined;
            metadata.sceneColorPalette = undefined;
            metadata.sceneColorCardPrompt = undefined;
            break;
        case CanvasNodeType.Prop:
            metadata.propName = title;
            metadata.propDescription = description;
            metadata.propImage = image;
            break;
    }
    return { ...node, type, title, width, height, metadata };
}

/** Read the source inside the document update so a deleted or replaced image is never copied from a stale toolbar. */
export function appendConvertedEntity(nodes: CanvasNodeData[], sourceId: string, type: CanvasEntityType, id: string) {
    const source = nodes.find(node => node.id === sourceId);
    if (!source) return nodes;
    const converted = convertImageNodeToEntity(source, type);
    if (!converted) return nodes;
    const position = convertedAssetNodePosition(source, nodes, converted.width, converted.height);
    return [...nodes, { ...converted, id, position }];
}

import { CanvasNodeType, type CanvasNodeData, type CanvasNodeMetadata } from "@/types/canvas";

type Outfit = NonNullable<CanvasNodeMetadata["characterImages"]>[number];
type OutfitVersion = Partial<Outfit> & { replacedAt?: string };
type VersionedOutfit = Outfit & { history?: OutfitVersion[] };

export function primaryOutfit(image: Outfit | undefined) {
    return {
        content: image?.url,
        storageKey: image?.storageKey,
        naturalWidth: image?.width,
        naturalHeight: image?.height,
        bytes: image?.bytes,
        mimeType: image?.mimeType,
    };
}

export function restoreOutfitVersion(node: CanvasNodeData, outfitIndex: number, versionIndex: number): CanvasNodeData {
    if (node.type !== CanvasNodeType.Character) return node;
    const images: VersionedOutfit[] = Array.isArray(node.metadata?.characterImages) ? [...node.metadata.characterImages] : [];
    const current = images[outfitIndex];
    if (!current || !Array.isArray(current.history)) return node;
    const chosen = current.history[versionIndex];
    if (!chosen) return node;
    const history = current.history.filter((_, index) => index !== versionIndex);
    if (current.storageKey || current.url) {
        const { storageKey, url, mimeType, width, height, bytes, outfit, name } = current;
        history.push({ storageKey, url, mimeType, width, height, bytes, outfit, name, replacedAt: new Date().toISOString() });
    }
    images[outfitIndex] = { ...current, ...chosen, history };
    return {
        ...node,
        metadata: { ...node.metadata, characterImages: images, characterPrimaryIndex: outfitIndex, characterGenerationTargetIndex: outfitIndex },
    };
}

/** Character slots are indexed and must retain an outfit. Result thumbnails use persistent ids. */
export function removeBatchItem(node: CanvasNodeData, itemId: string): CanvasNodeData {
    if (node.type === CanvasNodeType.Character) {
        const images = node.metadata?.characterImages || [];
        if (images.length <= 1) return node;
        const index = images.findIndex((_, idx) => String(idx) === itemId);
        if (index < 0) return node;
        const nextImages = images.filter((_, idx) => idx !== index);
        const previousPrimary = node.metadata?.characterPrimaryIndex || 0;
        const newPrimary = previousPrimary === index ? 0 : previousPrimary > index ? previousPrimary - 1 : previousPrimary;
        return {
            ...node,
            metadata: {
                ...node.metadata,
                characterImages: nextImages,
                characterPrimaryIndex: newPrimary,
                ...primaryOutfit(nextImages[newPrimary]),
            },
        };
    }
    const images = node.metadata?.images?.filter(image => image.id !== itemId) || [];
    const nextHistoryId = node.metadata?.activeImageHistoryId === itemId ? null : node.metadata?.activeImageHistoryId;
    return {
        ...node,
        metadata: {
            ...node.metadata,
            images,
            count: node.type === CanvasNodeType.Config && node.metadata?.smart ? node.metadata.count : images.length,
            primaryImageId: node.metadata?.primaryImageId === itemId ? images[0]?.id : node.metadata?.primaryImageId,
            activeImageHistoryId: nextHistoryId,
            activeImageHistoryExplicit: nextHistoryId ? node.metadata?.activeImageHistoryExplicit : false,
        },
    };
}

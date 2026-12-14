export type LookImage = {
    id?: string; name?: string; outfit?: string; storageKey?: string; url?: string; locked?: boolean;
    imageStyleId?: string; imageStyleName?: string; imageStylePrompt?: string; imagePrompt?: string; appearance?: string;
    _srcNodeId?: string; _srcCanvasId?: string; _srcRevision?: number; _srcCastId?: string;
};
export type LookOwner = { nodeId: string; canvasId: string; canvasRevision: number; images: LookImage[] };

/** 按来源节点分组造型图：被删光的来源节点也必须保留空桶，写回时才能真的清掉旧图。 */
export function groupLookImagesByNode(owner: LookOwner, images: LookImage[]): Array<{ nodeId: string; canvasId: string; revision: number; images: LookImage[] }> {
    const byNode = new Map<string, { nodeId: string; canvasId: string; revision: number; images: LookImage[] }>();
    for (const im of owner.images) {
        const key = im._srcNodeId || owner.nodeId;
        if (!byNode.has(key)) byNode.set(key, {
            nodeId: key, canvasId: im._srcCanvasId || owner.canvasId,
            revision: im._srcRevision ?? owner.canvasRevision, images: [],
        });
    }
    for (const im of images) {
        const key = im._srcNodeId || owner.nodeId;
        let bucket = byNode.get(key);
        if (!bucket) {
            bucket = { nodeId: key, canvasId: im._srcCanvasId || owner.canvasId, revision: im._srcRevision ?? owner.canvasRevision, images: [] };
            byNode.set(key, bucket);
        }
        bucket.images.push(im);
    }
    return [...byNode.values()];
}

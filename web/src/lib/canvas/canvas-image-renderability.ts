import { selectSmartImageResult } from "@basketikun/canvas-agent/reference-contract";
import { CanvasNodeType, type CanvasEntityType, type CanvasNodeData, type CanvasNodeImage } from "@/types/canvas";

/**
 * 智能图片节点被引用的图片跟随当前主图；显式的节点引用策略可以锁定历史结果或跟随最新。
 * 主图失效时回落到最新成功归档结果。
 * 解析交给共享的 `selectSmartImageResult`，保证预览和真正提交的字节是同一张。
 * 字段缺失（只有顶层 content/storageKey 的旧画布）继续走顶层兜底。
 */
function resolveSmartImageReference(metadata: CanvasNodeData["metadata"]) {
    // 失效/非法的钉选不能让引用方拿到空图：回落到最新成功归档结果，与 Backend 解析一致。
    let resolved = selectSmartImageResult(metadata, { mode: "node_selection" });
    if (resolved.error) resolved = selectSmartImageResult(metadata, { mode: "latest_success" });
    if (resolved.error) return null;
    const image = resolved.image as CanvasNodeImage | undefined;
    if (!image || (!image.content && !image.storageKey)) return null;
    return {
        content: image.content || "",
        storageKey: image.storageKey,
        naturalWidth: image.naturalWidth || 0,
        naturalHeight: image.naturalHeight || 0,
        bytes: image.bytes || 0,
        mimeType: image.mimeType || metadata?.mimeType || "image/png",
    };
}

/** 实体资产节点的主图保存在各自的权威图字段。 */
export function isEntityAssetNode(node?: CanvasNodeData | null): node is CanvasNodeData & { type: CanvasEntityType } {
    return Boolean(node && (node.type === CanvasNodeType.Character || node.type === CanvasNodeType.Scene || node.type === CanvasNodeType.Prop));
}

export function isCanvasImageNode(node: CanvasNodeData) {
    return node.type === CanvasNodeType.Image || (node.type === CanvasNodeType.Config && node.metadata?.smart === true && (node.metadata.generationMode || "image") === "image");
}

/** The image shown by an image node or an image-mode smart node. */
export function canvasNodeImage(node: CanvasNodeData) {
    if (!isCanvasImageNode(node)) return null;
    const metadata = node.metadata;
    // 有归档结果集合时（智能节点，或带 images[] 的图片节点）：由共享策略解析当前主图。
    if (node.metadata?.images?.length) {
        const resolved = resolveSmartImageReference(metadata);
        if (resolved) return resolved;
    }
    // 没有归档历史，或归档集合里没有可引用结果：回落到顶层字段（旧画布 / 结果写在顶层）。
    if (!metadata?.content && !metadata?.storageKey) return null;
    return {
        content: metadata.content || "",
        storageKey: metadata.storageKey,
        naturalWidth: metadata.naturalWidth || 0,
        naturalHeight: metadata.naturalHeight || 0,
        bytes: metadata.bytes || 0,
        mimeType: metadata.mimeType || "image/png",
    };
}

/** The image node's visible primary result, for actions that save the image currently shown to the user. */
export function canvasNodePrimaryImage(node: CanvasNodeData) {
    const metadata = node.metadata;
    if (!isCanvasImageNode(node)) return null;
    const isImageNode = node.type === CanvasNodeType.Image;
    const images = metadata?.images || [];
    if (images.length) {
        // Match ImageContent exactly: a missing or stale primaryImageId displays images[0].
        const primary = images.find(image => image.id === metadata?.primaryImageId) || images[0];
        if (primary && (isImageNode || primary.status === "success" || primary.status === undefined) && (primary.content || primary.storageKey)) {
            return {
                content: primary.content || "",
                storageKey: primary.storageKey,
                naturalWidth: primary.naturalWidth || 0,
                naturalHeight: primary.naturalHeight || 0,
                bytes: primary.bytes || 0,
                mimeType: primary.mimeType || metadata?.mimeType || "image/png",
            };
        }
        return null;
    }
    return canvasNodeImage(node);
}

export function hasRenderableCanvasImage(node: CanvasNodeData) {
    return Boolean(canvasNodeImage(node) || node.metadata?.images?.some((image) => image.content || image.storageKey));
}

/**
 * 实体节点（角色/场景/道具）的当前主图：场景与道具读嵌套的 sceneImage/propImage，
 * 角色读 characterImages 中由 characterPrimaryIndex 指定的主图。嵌套图缺失时回落到
 * 顶层 content/storageKey（旧投影）。共享引用节点在本地不存正文，字段在水合后由
 * resolveSharedAssetNode 填入，故与普通实体节点走同一条读取路径。
 */
export function canvasEntityNodeImage(node: CanvasNodeData) {
    const metadata = node.metadata as Record<string, any> | undefined;
    if (!metadata) return null;
    const fromNested = (image: any) => {
        if (!image || typeof image !== "object" || Array.isArray(image)) return null;
        const content = String(image.url || image.dataUrl || image.content || "");
        const storageKey = image.storageKey as string | undefined;
        if (!content && !storageKey) return null;
        return {
            content,
            storageKey,
            naturalWidth: image.width ?? image.naturalWidth ?? 0,
            naturalHeight: image.height ?? image.naturalHeight ?? 0,
            bytes: image.bytes || 0,
            mimeType: image.mimeType || metadata.mimeType || "image/png",
        };
    };
    if (node.type === CanvasNodeType.Scene) {
        const nested = fromNested(metadata.sceneImage) || fromNested(
            Array.isArray(metadata.sceneImages) && metadata.sceneImages.length === 1 ? metadata.sceneImages[0] : null,
        );
        if (nested) return nested;
    } else if (node.type === CanvasNodeType.Prop) {
        const nested = fromNested(metadata.propImage);
        if (nested) return nested;
    } else if (node.type === CanvasNodeType.Character) {
        const gallery = Array.isArray(metadata.characterImages) ? metadata.characterImages : [];
        const primaryIndex = Number(metadata.characterPrimaryIndex || 0);
        const nested = fromNested(gallery[primaryIndex] && typeof gallery[primaryIndex] === "object" ? gallery[primaryIndex] : gallery.find((item: any) => item?.url || item?.storageKey));
        if (nested) return nested;
    } else {
        return null;
    }
    if (!metadata.content && !metadata.storageKey) return null;
    return {
        content: String(metadata.content || ""),
        storageKey: metadata.storageKey as string | undefined,
        naturalWidth: metadata.naturalWidth || 0,
        naturalHeight: metadata.naturalHeight || 0,
        bytes: metadata.bytes || 0,
        mimeType: metadata.mimeType || "image/png",
    };
}

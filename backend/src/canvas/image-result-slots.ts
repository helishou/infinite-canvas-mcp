import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { CanvasProject, MediaFile, RuntimeTask } from "../db.js";
import { commandFingerprint } from "./collaboration.js";
import type { CanvasOperation } from "./project-ops.js";

export function imageSourceStatus(project: CanvasProject, nodeId: string, sourceNodeId: string | undefined, taskId: string, status: string, binding = false): CanvasOperation[] {
    if (!sourceNodeId || sourceNodeId === nodeId) return [];
    const source = (project.nodes as Array<Record<string, any>>).find((node) => node.id === sourceNodeId);
    if (source?.type !== "config" || (!binding && source.metadata?.runtimeTaskId !== taskId)) return [];
    return [{ type: "update_node", id: sourceNodeId, metadata: { status, ...(binding ? { runtimeTaskId: taskId } : {}) },
        metadataDelete: binding ? ["errorDetails"] : ["runtimeTaskId", "errorDetails"] }];
}

/** Keep character images explicitly linked to a smart image node on its latest successful output. */
export function linkedCharacterImageUpdates(project: CanvasProject, sourceNodeId: string, outputs: Record<string, unknown>[]) {
    const media = outputs.filter(output => output.url).at(-1);
    if (!media) return [] as CanvasOperation[];
    const nodes = Array.isArray(project.nodes) ? project.nodes as Array<Record<string, any>> : [];
    return nodes.flatMap((node): CanvasOperation[] => {
        if (node.type !== "character" || !Array.isArray(node.metadata?.characterImages)) return [];
        let changed = false;
        const characterImages = node.metadata.characterImages.map((image: Record<string, unknown>) => {
            if (String(image.sourceNodeId || "") !== sourceNodeId) return image;
            changed = true;
            return { ...image, url: media.url, storageKey: media.storageKey || "", width: media.width || image.width,
                height: media.height || image.height, bytes: media.bytes || 0, mimeType: media.mimeType || "image/png" };
        });
        return changed ? [{ type: "update_node", id: String(node.id), metadata: { characterImages } }] : [];
    });
}

function generationSlot(metadata: Record<string, any>, length: number) {
    const requested = Number(metadata.characterGenerationTargetIndex ?? metadata.characterPrimaryIndex ?? 0);
    return Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 0), length) : 0;
}

/** Freeze only the destination and its prior media, not sibling outfits, layout or display names. */
export function entityImageTarget(node: Record<string, any>) {
    if (!["character", "scene", "prop"].includes(node.type)) return undefined;
    const metadata = node.metadata || {};
    const ref = metadata.sharedAssetReference;
    const index = node.type === "character" ? generationSlot(metadata, metadata.characterImages?.length || 0) : undefined;
    const image = index === undefined ? metadata[node.type + "Image"] : metadata.characterImages?.[index];
    return commandFingerprint([node.type, ref?.sourceProjectId, ref?.sourceNodeId, ref?.assetId, ref?.writeThrough,
        index, image?.id, image?.storageKey || image?.url]);
}

/** Verify the exact shared output before the ops write lock. Never persist a provider URL or file path. */
export function sharedEntityOutput(task: RuntimeTask, output: Record<string, unknown>, media: MediaFile | null) {
    const storageKey = String(output.storageKey || "");
    if (task.status !== "succeeded" || !Array.isArray(task.result?.media)
        || !task.result.media.some(item => item?.storageKey === storageKey)) {
        throw new Error("共享实体生成结果与本次任务不匹配");
    }
    if (!media?.mimeType.startsWith("image/") || !media.bytes || media.storageKey !== storageKey) {
        throw new Error("共享实体生成结果缺少归档媒体");
    }
    const bytes = readFileSync(media.filePath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== media.bytes || media.sha256 && sha256 !== media.sha256) {
        throw new Error("共享实体归档媒体摘要不匹配");
    }
    return { storageKey, url: `/media/${encodeURIComponent(storageKey)}`, mimeType: media.mimeType, bytes: media.bytes,
        width: media.width ?? output.width, height: media.height ?? output.height, sha256, generationTaskId: task.id };
}

/**
 * 实体节点（角色/场景/道具）原地生成的结果写回权威图字段：
 * 场景/道具直接替换 sceneImage/propImage；角色写入被选中的造型槽（characterGenerationTargetIndex，
 * 缺省用 characterPrimaryIndex），并把旧图推进对应槽的 history 作为版本记录。
 * 只认真实归档媒体（有 storageKey），不伪造。
 */
export function entityNodeImageUpdates(project: CanvasProject, nodeId: string, outputs: Record<string, unknown>[]) {
    const media = outputs.findLast(output => output.storageKey);
    if (!media) return [] as CanvasOperation[];
    const node = (project.nodes as Array<Record<string, any>>).find(item => String(item.id || "") === nodeId);
    if (!node) return [] as CanvasOperation[];
    const type = String(node.type || "");
    if (!["character", "scene", "prop"].includes(type)) return [] as CanvasOperation[];
    const metadata = (node.metadata && typeof node.metadata === "object" ? node.metadata : {}) as Record<string, any>;
    const image = { url: String(media.url || ""), storageKey: String(media.storageKey || ""),
        ...(media.generationTaskId ? { generationTaskId: media.generationTaskId, sha256: media.sha256 } : {}),
        mimeType: String(media.mimeType || "image/png"), bytes: Number(media.bytes || 0),
        width: Number(media.width || 0), height: Number(media.height || 0) };
    if (type === "character") {
        const images = Array.isArray(metadata.characterImages) ? [...metadata.characterImages] : [];
        // 空槽位 = 「新增一套造型」：前端点「+」会先追加一个只有占位 id 的空槽并把生成目标指向它，
        // 结果回来时若该槽还没有媒体，就原地填充而不是覆盖上一套造型。
        const isEmptySlot = (slot: Record<string, any> | undefined) => !slot?.storageKey && !slot?.url;
        const index = generationSlot(metadata, images.length);
        const atEnd = index === images.length;
        const prior = atEnd ? undefined : images[index];
        const outfitName = String(metadata.characterPendingOutfitName || "").trim();
        if (atEnd || isEmptySlot(prior)) {
            images[index] = { ...(prior || {}), ...image,
                name: prior?.name || outfitName || metadata.characterName || node.title || "",
                ...(prior?.outfit ? { outfit: prior.outfit } : outfitName ? { outfit: outfitName } : {}) };
        } else {
            // 覆盖前把旧图推进该造型的 history，便于制作台按造型切回历史版本。
            const history = Array.isArray(prior?.history) ? [...prior.history] : [];
            if (prior && (prior.storageKey || prior.url) && prior.storageKey !== image.storageKey) {
                history.push({
                    storageKey: prior.storageKey, url: prior.url, mimeType: prior.mimeType,
                    width: prior.width, height: prior.height, bytes: prior.bytes,
                    outfit: prior.outfit, name: prior.name, sha256: prior.sha256, generationTaskId: prior.generationTaskId,
                    replacedAt: new Date().toISOString(),
                });
            }
            // Keep outfit identity and settings, never the prior image's digest, task or preview.
            const { sha256, generationTaskId, content, naturalWidth, naturalHeight, ...outfit } = prior;
            images[index] = { ...outfit, ...image, name: prior.name || metadata.characterName || node.title || "", history };
        }
        return [{ type: "update_node", id: nodeId, metadata: { characterImages: images,
            characterGenerationTargetIndex: index,
            ...(metadata.characterPrimaryIndex === undefined ? { characterPrimaryIndex: index } : {}) },
            ...(outfitName ? { metadataDelete: ["characterPendingOutfitName"] } : {}) } as CanvasOperation];
    }
    const field = type === "scene" ? "sceneImage" : "propImage";
    const nameField = type === "scene" ? "sceneName" : "propName";
    return [{ type: "update_node", id: nodeId, metadata: {
        [field]: { ...image, name: metadata[nameField] || node.title || "" },
        storageKey: image.storageKey, content: image.url,
    } } as CanvasOperation];
}

/** 仅修改本次绑定的现有槽位；远端删除的槽位不能被迟到结果重建。 */
export function imageSlotStatus(project: CanvasProject, nodeId: string, ids: string[] | undefined, status: string, errorDetails?: string) {
    if (!ids) return {};
    const node = (project.nodes as Array<Record<string, any>>).find((node) => node.id === nodeId);
    return { images: (node?.metadata?.images || []).map((image: Record<string, unknown>) => ids.includes(String(image.id))
        ? { ...image, status, errorDetails } : image) };
}

/**
 * 失败/取消槽位自动从 `images[]` 历史中清出；若主图指针指向被移除的槽，
 * 回退到剩余槽位中第一个带 content/storageKey 的成功图，没有则置 null，
 * 同步修正顶层 content/storageKey/mimeType/bytes/naturalWidth/naturalHeight。
 */
export function dropImageSlots(project: CanvasProject, nodeId: string, ids: string[]) {
    if (!ids.length) return {};
    const node = (project.nodes as Array<Record<string, any>>).find((node) => node.id === nodeId);
    if (!node) return {};
    const metadata = (node.metadata && typeof node.metadata === "object" && !Array.isArray(node.metadata)
        ? node.metadata as Record<string, unknown>
        : {});
    const images: Array<Record<string, unknown>> = Array.isArray(metadata.images) ? metadata.images : [];
    const idSet = new Set(ids.map(String));
    const kept = images.filter((image) => !idSet.has(String(image.id || "")));
    if (kept.length === images.length) return {};
    const patch: Record<string, unknown> = { images: kept };
    const primaryId = metadata.primaryImageId ? String(metadata.primaryImageId) : "";
    if (primaryId && idSet.has(primaryId)) {
        const fallback = kept.find((image) => Boolean(image.content || image.storageKey));
        if (fallback) {
            patch.primaryImageId = fallback.id;
            patch.content = fallback.content;
            patch.storageKey = fallback.storageKey;
            patch.mimeType = fallback.mimeType;
            patch.bytes = fallback.bytes;
            patch.naturalWidth = fallback.naturalWidth;
            patch.naturalHeight = fallback.naturalHeight;
        } else {
            patch.primaryImageId = null;
            patch.content = null;
            patch.storageKey = null;
            patch.mimeType = null;
            patch.bytes = null;
            patch.naturalWidth = null;
            patch.naturalHeight = null;
        }
    }
    const activeId = metadata.activeImageHistoryId ? String(metadata.activeImageHistoryId) : "";
    if (activeId && idSet.has(activeId)) {
        patch.activeImageHistoryId = null;
        patch.activeImageHistoryExplicit = false;
    }
    return patch;
}

export function completedImageSlots(metadata: Record<string, any>, ids: string[], media: Array<Record<string, unknown>>, generationTaskId?: string, generationTaskSequence?: number) {
    const completedIds = new Set<string>();
    const keptImages: Array<Record<string, unknown>> = [];
    const oldImages: Array<Record<string, unknown>> = Array.isArray(metadata.images) ? metadata.images : [];
    const hasImageIds = media.some((item) => item.imageId);
    for (const image of oldImages) {
        const index = ids.indexOf(String(image.id));
        if (index < 0) {
            // Extra outputs have deterministic IDs; rebuild them on replay instead of duplicating.
            const replayedExtra = generationTaskId && ids.some(id => String(image.id).startsWith(`${id}:output:${generationTaskId}:`));
            if (!replayedExtra) keptImages.push(image);
            continue;
        }
        // One invocation / reserved slot can yield several output nodes or batch images.
        // Only expand an existing slot: a remotely deleted slot must stay deleted.
        const outputs = hasImageIds ? media.filter(item => item.imageId === image.id) : ids.length === 1 ? media : media.slice(index, index + 1);
        outputs.forEach((output, outputIndex) => {
            if (!output.url) return;
            const id = outputIndex === 0 ? String(image.id) : `${image.id}:output:${generationTaskId || "result"}:${outputIndex}`;
            completedIds.add(id);
            const generationOutputIndex = media.indexOf(output);
            keptImages.push({ ...image, id, status: "success", errorDetails: undefined, content: output.url,
                storageKey: output.storageKey, naturalWidth: output.width, naturalHeight: output.height,
                bytes: output.bytes, mimeType: output.mimeType || "image/png", ...(generationTaskId ? { generationTaskId } : {}),
                ...(generationTaskSequence !== undefined ? { generationTaskSequence } : {}), ...(generationOutputIndex >= 0 ? { generationOutputIndex } : {}) });
        });
    }
    // 批量结果保持折叠；单张自动展示。运行中选择了另一张主图时不抢回选择。
    const primaryId = metadata.primaryImageId || (keptImages.length === 1 ? keptImages[0].id : undefined);
    const primary = keptImages.find((image) => String(image.id) === String(primaryId) && completedIds.has(String(image.id)));
    const patch: Record<string, unknown> = { images: keptImages };
    if (primary) {
        patch.primaryImageId = primary.id;
        patch.content = primary.content;
        patch.storageKey = primary.storageKey;
        patch.naturalWidth = primary.naturalWidth;
        patch.naturalHeight = primary.naturalHeight;
        patch.bytes = primary.bytes;
        patch.mimeType = primary.mimeType;
    }
    return patch;
}

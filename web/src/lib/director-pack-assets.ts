import { productionBytesHash } from "@basketikun/canvas-agent/drama/compilation-scope";
import type { ReferenceRole } from "@basketikun/canvas-agent/reference-contract";
import { nanoid } from "nanoid";

import { BackendApiError, backendMediaUrl, fetchBackendAssets, upsertBackendAsset, uploadBackendMedia } from "@/services/backend-api";

import { packImageType } from "./director-pack";
import { packReferenceIndex, packReferenceKey } from "./director-pack-retry";

/** 库标签用于检索；真正的提交顺序以每段的绑定为准。 */
export type ImportedReference = {
    id: string; assetId: string; label: string; storageKey: string; order: number;
    role: ReferenceRole; tags: string[]; mediaType: "image"; enabled: true; usage: "reference";
};

export const PACK_REF_TAG = "导演包";
export const packEpisodeTag = (episodeId: string) => `${PACK_REF_TAG}:${episodeId}`;
export const packGroupTag = (episodeId: string, groupIndex: number) => `${packEpisodeTag(episodeId)}:${groupIndex}`;

/** 从标签里取段号；不是本集的导演包资产返回 null。 */
export function packGroupOf(asset: Record<string, unknown>, episodeId: string): number | null {
    const tags = Array.isArray(asset.tags) ? (asset.tags as unknown[]).map(String) : [];
    const prefix = `${packGroupTag(episodeId, 0)}`.replace(/:0$/, ":");
    const hit = tags.find((tag) => tag.startsWith(prefix));
    if (!hit) return null;
    const index = Number(hit.slice(prefix.length));
    return Number.isFinite(index) && index > 0 ? index : null;
}

type PackRefImage = { name: string; bytes: Uint8Array };
export type PackRefs = Map<number, { images: PackRefImage[]; refs: Array<{ index: number; fileName: string; type: "input"; subfolder: string; imageFile: string }> }>;

/** 包里的图片 → 画布图片资产（一个段一组，标题带段号，标签带本集 ID）。 */
export async function importPackRefs(input: {
    episodeId: string;
    dramaId: string;
    packName: string;
    groups: Array<{ index: number; segment: { id: string }; images: Array<{ name: string; bytes: Uint8Array; role?: ReferenceRole }> }>;
}): Promise<{ uploaded: number; failed: number; bindings: Map<number, ImportedReference[]> }> {
    const bindings = new Map<number, ImportedReference[]>();
    let uploaded = 0, failed = 0;
    if (!input.groups.some(group => group.images.length)) return { uploaded, failed, bindings };
    if (!input.dramaId || !input.episodeId) throw new Error("缺少目标剧目或分集，不能导入参考图");
    const loadIndex = async () => packReferenceIndex((await fetchBackendAssets(
        { kind: "image", dramaId: input.dramaId }, new AbortController().signal,
    )).assets ?? []);
    let findExisting = await loadIndex();
    for (const group of input.groups) {
        if (!group.images.length) continue;
        const groupRefs: ImportedReference[] = [];
        bindings.set(group.index, groupRefs);
        for (let i = 0; i < group.images.length; i += 1) {
            const image = group.images[i];
            try {
                const { mime, extension } = packImageType(image.bytes);
                const role = image.role || "other";
                const key = packReferenceKey({
                    dramaId: input.dramaId, episodeId: input.episodeId, segmentId: group.segment.id,
                    group: group.index, slot: i, role,
                }, image.bytes);
                const { operationId, storageKey } = key;
                let id = findExisting(key);
                if (id) {
                    // 库中已有上一次成功写入的同槽图片；再次核验真实媒体，不能只凭名称或标签。
                    const media = await fetch(backendMediaUrl(storageKey), { cache: "no-store" });
                    if (!media.ok || productionBytesHash(new Uint8Array(await media.arrayBuffer())) !== key.sha256) {
                        throw new Error("原参考图缺失或字节已更改，未覆盖");
                    }
                } else {
                    // 二进制上传若丢回执，后台按不可覆盖的归档键逐字节校验；并发登记由 operationId 去重。
                    const blob = new Blob([image.bytes as unknown as BlobPart], { type: mime });
                    const file = await uploadBackendMedia({
                        name: `director-pack-${group.index}-${i + 1}.${extension}`, blob, category: "library", mimeType: mime,
                        storageKey, preserveExisting: true,
                    });
                    if (file.storageKey !== storageKey) throw new Error("参考图存储标识不匹配");
                    const candidate = `PACKREF_${nanoid()}`;
                    const registration = {
                        id: candidate, operationId, metadata: { directorPackRef: operationId },
                        kind: "image",
                        title: `${input.packName} · 第 ${group.index} 段参考图 ${i + 1}`,
                        coverUrl: file.url,
                        tags: [PACK_REF_TAG, packEpisodeTag(input.episodeId), packGroupTag(input.episodeId, group.index)],
                        folderId: null,
                        dramaId: input.dramaId,
                        data: { dataUrl: file.url, storageKey, mimeType: mime, bytes: file.bytes, width: file.width, height: file.height },
                        source: "导演包导入",
                        note: `${input.packName}/${image.name}`,
                    };
                    try {
                        const { asset } = await upsertBackendAsset(registration);
                        id = packReferenceIndex([asset])(key);
                    } catch (error) {
                        // 并发者使用不同候选资产 ID，后端按完整请求指纹返回 409，而不是返回另一请求的 ID。
                        if (!(error instanceof BackendApiError && error.status === 409 && error.details.code === "OPERATION_ID_REUSED")) throw error;
                        findExisting = await loadIndex();
                        id = findExisting(key);
                    }
                    if (!id) throw new Error("素材登记回执不匹配");
                }
                groupRefs.push({ id, assetId: id, storageKey, label: `<Picture ${i + 1}>`, order: i,
                    role, tags: [], mediaType: "image", enabled: true, usage: "reference" });
                uploaded += 1;
            } catch {
                failed += 1;
            }
        }
    }
    return { uploaded, failed, bindings };
}

/** 导出前把本集导入过的参考图取回来（按段号分组，带真实字节）。 */
export async function collectPackRefs(input: { episodeId: string; dramaId?: string }): Promise<PackRefs> {
    const response = await fetchBackendAssets({ kind: "image", ...(input.dramaId ? { dramaId: input.dramaId } : {}) });
    const assets = (response.assets || []) as Array<Record<string, unknown>>;
    const buckets = new Map<number, Array<Record<string, unknown>>>();
    for (const asset of assets) {
        const group = packGroupOf(asset, input.episodeId);
        if (group === null) continue;
        const list = buckets.get(group) || [];
        list.push(asset);
        buckets.set(group, list);
    }
    const result: PackRefs = new Map();
    for (const [group, list] of buckets) {
        const sorted = [...list].sort((left, right) => String(left.title || "").localeCompare(String(right.title || ""), "zh-Hans-CN", { numeric: true }));
        const images: PackRefImage[] = [];
        for (const asset of sorted) {
            const data = (asset.data || {}) as Record<string, unknown>;
            const storageKey = String(data.storageKey || "");
            if (!storageKey) continue;
            try {
                const responseBytes = await fetch(backendMediaUrl(storageKey));
                if (!responseBytes.ok) continue;
                const bytes = new Uint8Array(await responseBytes.arrayBuffer());
                images.push({ name: `Picture${images.length + 1}.${packImageType(bytes).extension}`, bytes });
            } catch {
                // 单张失败不影响其余；缺的图片不会进包，也不会写假的 refs。
            }
        }
        if (!images.length) continue;
        const subfolder = `asset_groups/${String(group).padStart(2, "0")}`;
        result.set(group, {
            images,
            refs: images.map((image, index) => ({ index, fileName: image.name, type: "input" as const, subfolder, imageFile: `${subfolder}/${image.name}` })),
        });
    }
    return result;
}

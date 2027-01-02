import { compilationHash, productionBytesHash } from "@basketikun/canvas-agent/drama/compilation-scope";
import type { ReferenceRole } from "@basketikun/canvas-agent/reference-contract";

type Scope = { dramaId: string; episodeId: string; segmentId: string; group: number; slot: number; role: ReferenceRole };

/** 只用导入目标、真实槽位和媒体字节建立身份。包文件名、旧 assetId 和 storageKey 均不可信。 */
export function packReferenceKey(scope: Scope, bytes: Uint8Array) {
    const sha256 = productionBytesHash(bytes);
    const digest = compilationHash(["director-pack-ref-v1", scope.dramaId, scope.episodeId, scope.segmentId,
        scope.group, scope.slot, scope.role, sha256]);
    return { dramaId: scope.dramaId, sha256, operationId: "director-pack-ref:" + digest, storageKey: "image:pack-" + digest };
}

type PackAsset = {
    id?: string; kind?: string; dramaId?: string;
    data?: { storageKey?: string };
    metadata?: {
        directorPackRef?: string;
        sharedAssetMissing?: boolean;
        sharedAssetSource?: { dramaId?: string; assetId?: string };
    };
};

/** 不接管被用户改图、挪走、断开共享来源或来源不明的记录。 */
export function packReferenceIndex(assets: unknown[]) {
    const byOperation = new Map<string, PackAsset>();
    for (const asset of assets as PackAsset[]) {
        const op = asset?.metadata?.directorPackRef;
        if (!op) continue;
        byOperation.set(op, byOperation.has(op) ? {} : asset);
    }
    return (key: ReturnType<typeof packReferenceKey>) => {
        const asset = byOperation.get(key.operationId);
        if (!asset) return;
        const owner = asset.metadata?.sharedAssetSource;
        if (!asset.id || asset.kind !== "image" || asset.dramaId !== key.dramaId || owner?.dramaId !== key.dramaId
            || owner.assetId !== asset.id || asset.metadata?.sharedAssetMissing || asset.data?.storageKey !== key.storageKey) {
            throw new Error("原参考图已更改或归属不符，未覆盖");
        }
        return asset.id;
    };
}

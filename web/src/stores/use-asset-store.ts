import { assetEditPatch } from "@/services/asset-edit-patch";
import { ASSET_LIBRARY_PATH, assetLibraryItemPath, type AssetWriteReceipt } from "@basketikun/canvas-agent/asset-library-api";
import localforage from "localforage";
import i18n from "@/i18n";
import { writeAssetIntent } from "@/services/asset-write-intent";
import { request, getBackendUrl, getCanvasDraftSessionId, isBackendAvailabilityError } from "@/services/backend-api";
import { create } from "zustand";

import { nanoid } from "nanoid";
import { cleanupUnusedImages } from "@/services/image-storage";
import { cleanupUnusedMedia } from "@/services/file-storage";
import { deleteBackendAsset, deleteBackendAssetFolder, upsertBackendAssetFolder, BackendApiError, type SharedAssetWrite } from "@/services/backend-api";
import { useBackendStore } from "@/stores/use-backend-store";

export type AssetKind = "text" | "image" | "video" | "audio" | "character" | "scene" | "prop";
export type TextAsset = AssetBase<"text"> & { data: { content: string } };
export type ImageAsset = AssetBase<"image"> & { data: { dataUrl: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type VideoAsset = AssetBase<"video"> & { data: { url: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string } };
export type AudioAsset = AssetBase<"audio"> & {
    data: { url: string; storageKey?: string; bytes: number; mimeType: string; durationMs?: number };
};
/** 角色资产的一张参考图：参考源项目（Infinite-Canvas）的字段，含 outfit/outfitDescription/assetId。 */
export type CharacterImage = {
    url: string;
    storageKey?: string;
    name: string;
    assetId?: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
    outfit: string;
    outfitDescription: string;
    role?: string;
};
export type CharacterAsset = AssetBase<"character"> & {
    data: {
        name: string;
        englishName: string;
        description: string;
        voice: string;
        voiceName: string;
        voiceDescription: string;
        voiceStorageKey?: string;
        voiceAssetId: string;
        images: CharacterImage[];
        primaryIndex?: number;
        /** 影策 definition.aliases：同一人物的其它称呼，归一后指同一份共享资产。 */
        aliases?: string[];
        role?: string;
    };
};
export type SceneImage = {
    url: string;
    storageKey?: string;
    name: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};
export type SceneAsset = AssetBase<"scene"> & {
    data: {
        name: string;
        description: string;
        image: SceneImage;
        colorCard?: SceneImage;
        colorPalette?: string[];
        colorCardPrompt: string;
    };
};
export type PropAsset = AssetBase<"prop"> & { data: { name: string; description: string; image: SceneImage } };
export type Asset = TextAsset | ImageAsset | VideoAsset | AudioAsset | CharacterAsset | SceneAsset | PropAsset;

type AssetBase<T extends AssetKind> = {
    id: string;
    kind: T;
    title: string;
    coverUrl: string;
    tags: string[];
    folderId?: string | null;
    dramaId?: string | null;
    source?: string;
    note?: string;
    createdAt: string;
    updatedAt: string;
    metadata?: Record<string, unknown>;
};

export type AssetFolder = { id: string; name: string; parentId: string | null; createdAt: string };

type AssetStore = {
    hydrated: boolean;
    /** 已尝试过后台读取且失败的真实原因；非空表示列表为空是"读不到"而不是"确实没有"。
     *  素材页据此把空状态换成读取失败提示，避免连错后台时给出误导性的"没有找到资产"。 */
    hydrateError: string;
    assets: Asset[];
    folders: AssetFolder[];
    addAsset: (asset: Omit<Asset, "id" | "createdAt" | "updatedAt"> & { id?: string }) => Promise<string>;
    updateAsset: (id: string, patch: Partial<Omit<Asset, "id" | "createdAt">>, base?: Asset, resolveConflicts?: "local") => Promise<void>;
    removeAsset: (id: string) => Promise<void>;
    removeAssets: (ids: string[]) => Promise<void>;
    replaceAssets: (assets: Asset[], base?: Asset[]) => Promise<void>;
    addFolder: (name: string, parentId?: string | null) => Promise<string>;
    renameFolder: (id: string, name: string) => Promise<void>;
    removeFolder: (id: string) => Promise<void>;
    cleanupImages: (extra?: unknown) => void;
};

/**
 * A library item is identified by its source node when it has one. Backend list
 * reads project shared sources canonically, but realtime writes can arrive under
 * a legacy asset ID for the same node. Keep one client-side row for that source
 * so an update cannot resurrect a duplicate card until reload.
 */
function assetSourceIdentity(asset: Asset): string | null {
    const shared = asset.metadata?.sharedAssetSource as { dramaId?: string; sourceProjectId?: string; sourceNodeId?: string } | undefined;
    if (shared?.dramaId && shared.sourceProjectId && shared.sourceNodeId) {
        return `shared\0${shared.dramaId}\0${shared.sourceProjectId}\0${shared.sourceNodeId}\0${asset.kind}`;
    }
    const projectId = asset.metadata?.projectId;
    const nodeId = asset.metadata?.nodeId;
    if (asset.dramaId && typeof projectId === "string" && projectId && typeof nodeId === "string" && nodeId) {
        return `canvas\0${asset.dramaId}\0${projectId}\0${nodeId}\0${asset.kind}`;
    }
    return null;
}

export function dedupeAssetSources(assets: Asset[]): Asset[] {
    const result: Asset[] = [];
    const indexBySource = new Map<string, number>();
    for (const asset of assets) {
        const identity = assetSourceIdentity(asset);
        if (!identity) {
            result.push(asset);
            continue;
        }
        const existingIndex = indexBySource.get(identity);
        if (existingIndex === undefined) {
            indexBySource.set(identity, result.length);
            result.push(asset);
            continue;
        }
        const existing = result[existingIndex];
        const shared = asset.metadata?.sharedAssetSource as { assetId?: string } | undefined;
        const existingShared = existing.metadata?.sharedAssetSource as { assetId?: string } | undefined;
        const assetIsCanonical = Boolean(shared?.assetId && shared.assetId === asset.id);
        const existingIsCanonical = Boolean(existingShared?.assetId && existingShared.assetId === existing.id);
        if (assetIsCanonical !== existingIsCanonical ? assetIsCanonical : asset.updatedAt > existing.updatedAt) result[existingIndex] = asset;
    }
    return result;
}

/** Realtime events are authoritative invalidations. Do not let a slow
 * snapshot overwrite an event or a confirmed write that arrived meanwhile. */
let libraryEpoch = 0;

let hydrationInFlight: Promise<boolean> | undefined;

// ---------------------------------------------------------------------------
// 旧 composite 资产 → character 的一次性迁移
// ---------------------------------------------------------------------------
// 旧 schema：{ kind: "composite", data: { items: CompositeItem[] } }
//   CompositeItem 可能是 text / image / video / audio / assetRef。
// 迁移规则（与用户确认的方案）：
//   - text items  → 拼接进 description
//   - image items → character.images[]（outfit/outfitDescription/assetId 留空）
//   - video/audio items → 丢弃，但写入 metadata.legacyItems 备查
//   - assetRef items → 若指向 image，则解析为 character image；其余按其 kind 决定
//   旧 schema 的 kind 字段会被抹除，导出/导入也由本函数清洗。
// ---------------------------------------------------------------------------

type LegacyCompositeItem =
    | { itemType: "text"; content: string }
    | { itemType: "image"; url: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string }
    | { itemType: "video"; url: string; storageKey?: string; width: number; height: number; bytes: number; mimeType: string }
    | { itemType: "audio"; url: string; storageKey?: string; bytes: number; mimeType: string; durationMs?: number }
    | { itemType: "assetRef"; refId: string; refKind: "text" | "image" | "video" | "audio" | "composite" };

type LegacyCompositeAsset = {
    id: string;
    kind: "composite";
    title: string;
    coverUrl: string;
    tags: string[];
    folderId?: string | null;
    dramaId?: string | null;
    source?: string;
    note?: string;
    createdAt: string;
    updatedAt: string;
    metadata?: Record<string, unknown>;
    data: { items: LegacyCompositeItem[] };
};

function isLegacyComposite(asset: unknown): asset is LegacyCompositeAsset {
    if (!asset || typeof asset !== "object") return false;
    const record = asset as Record<string, unknown>;
    if (record.kind !== "composite") return false;
    const data = record.data as { items?: unknown } | undefined;
    return Boolean(data && Array.isArray(data.items));
}

/** 把单个旧 CompositeItem 解析为 character image 或 legacy 记录项。 */
function resolveLegacyItem(item: LegacyCompositeItem, allAssets: Asset[]): { image?: CharacterImage; legacy?: Record<string, unknown> } {
    if (item.itemType === "image") {
        return {
            image: {
                url: item.url,
                storageKey: item.storageKey,
                name: item.url.split("/").pop() || "image",
                width: item.width || 0,
                height: item.height || 0,
                bytes: item.bytes || 0,
                mimeType: item.mimeType || "image/*",
                outfit: "",
                outfitDescription: "",
            },
        };
    }
    if (item.itemType === "text") {
        return { legacy: { itemType: "text", content: item.content } };
    }
    if (item.itemType === "video" || item.itemType === "audio") {
        return { legacy: { ...item } };
    }
    // assetRef：尝试在当前资产里找到引用
    const ref = allAssets.find((candidate) => candidate.id === item.refId);
    if (!ref) return { legacy: { ...item, missing: true } };
    if (ref.kind === "image") {
        return {
            image: {
                url: ref.data.dataUrl,
                storageKey: ref.data.storageKey,
                name: ref.title || ref.data.dataUrl.split("/").pop() || "image",
                assetId: ref.id,
                width: ref.data.width,
                height: ref.data.height,
                bytes: ref.data.bytes,
                mimeType: ref.data.mimeType,
                outfit: "",
                outfitDescription: "",
            },
        };
    }
    if (ref.kind === "text") {
        return { legacy: { itemType: "text", content: ref.data.content, sourceAssetId: ref.id } };
    }
    return { legacy: { ...item, refKind: ref.kind, sourceAssetId: ref.id } };
}

/** 把 legacy composite 资产转换为 character 资产；调用方负责写回 store。 */
export function migrateCompositeToCharacter(asset: LegacyCompositeAsset, allAssets: Asset[]): CharacterAsset {
    const images: CharacterImage[] = [];
    const descriptionParts: string[] = [];
    const legacyItems: Array<Record<string, unknown>> = [];
    for (const item of asset.data.items) {
        const resolved = resolveLegacyItem(item, allAssets);
        if (resolved.image) images.push(resolved.image);
        if (resolved.legacy) legacyItems.push(resolved.legacy);
        if (item.itemType === "text" && item.content?.trim()) descriptionParts.push(item.content.trim());
    }
    const description = descriptionParts.join("\n\n");
    const coverUrl = images[0]?.url || asset.coverUrl || "";
    return {
        id: asset.id,
        kind: "character",
        title: asset.title,
        coverUrl,
        tags: asset.tags || [],
        folderId: asset.folderId ?? null,
        dramaId: asset.dramaId ?? null,
        source: asset.source,
        note: asset.note,
        createdAt: asset.createdAt,
        updatedAt: asset.updatedAt,
        metadata: {
            ...(asset.metadata || {}),
            // 把无法放入新 schema 的旧 items 保留在 metadata，便于将来追溯或回退
            ...(legacyItems.length ? { legacyItems } : {}),
            migratedFrom: "composite",
        },
        data: {
            name: asset.title,
            englishName: "",
            description,
            voice: "",
            voiceName: "",
            voiceDescription: "",
            voiceAssetId: "",
            images,
            primaryIndex: 0,
        },
    };
}

/** 对一批资产做迁移；返回新数组（已过滤掉 composite）。 */
function migrateAssetsInPlace(assets: Asset[]): Asset[] {
    const result: Asset[] = [];
    for (const asset of assets) {
        if (isLegacyComposite(asset)) {
            // 旧 composite 资产：转换为 character
            result.push(migrateCompositeToCharacter(asset, assets));
        } else if (asset && (asset as { kind?: string }).kind === "composite") {
            // 兜底：任何无法识别的 composite 都丢弃
            continue;
        } else {
            result.push(asset);
        }
    }
    return result;
}

async function hydrateAssetsFromBackend(): Promise<boolean> {
    if (!useBackendStore.getState().connected) return false;
    if (hydrationInFlight) return hydrationInFlight;
    const run = async () => {
        try {
            for (let attempt=0;attempt<3;attempt++) {
                const epoch=libraryEpoch, backend=getBackendUrl();
                const response = await request<{assets?:unknown[];folders?:unknown[]}>("GET", ASSET_LIBRARY_PATH);
                if (epoch !== libraryEpoch || backend !== getBackendUrl()) continue;
                const remoteAssets = Array.isArray(response.assets) ? response.assets as unknown as Asset[] : [];
                const remoteFolders = Array.isArray(response.folders) ? response.folders as unknown as AssetFolder[] : [];
                // Display old composite data compatibly; reading never mutates the library.
                const migrated = dedupeAssetSources(migrateAssetsInPlace(remoteAssets));
                useAssetStore.setState({ assets: migrated, folders: remoteFolders, hydrateError: "" });
                return true;
            }
            return false;
        } catch(error) {
            if (!isBackendAvailabilityError(error)) useAssetStore.setState({hydrateError: `读取素材失败：${libraryErrorText(error)}`});
            return false;
        }
    };
    const promise=run();
    hydrationInFlight=promise;
    try {return await promise;} finally {if(hydrationInFlight===promise)hydrationInFlight=undefined;}
}

export async function hydrateAssets() {
    await hydrateAssetsFromBackend();
    useAssetStore.setState({ hydrated: true });
}

export const useAssetStore = create<AssetStore>()((set, get) => ({
            hydrated: false,
            hydrateError: "",
            assets: [],
            folders: [],
            addAsset: async (asset) => {
                const now = new Date().toISOString();
                const id = asset.id || nanoid();
                await saveLibraryAsset({ ...asset, id, createdAt: now, updatedAt: now } as Asset, {createOnly:true,creationIntent:"manual",operationId:nanoid()});
                return id;
            },
            updateAsset: async (id, patch, base, resolveConflicts) => {
                const current = get().assets.find(asset => asset.id === id);
                if (!current) throw new Error("素材不存在，请刷新后重试");
                const snapshot=base ?? current;
                const changes=assetEditPatch(snapshot as unknown as Record<string,unknown>, patch as Record<string,unknown>);
                if (!Object.keys(changes.patch).length) return;
                // Shared content already has its node-field merge contract. Preserve it;
                // directory edits and ordinary assets use an exact per-field base.
                const shared=Boolean(current.dramaId || current.metadata?.sharedAssetSource || patch.dramaId);
                const expectedFields={...changes.expectedFields};
                if(shared) {delete expectedFields.title;delete expectedFields.data;}
                const epoch=libraryEpoch;
                const response = await commitLibraryWrite("PATCH", assetLibraryItemPath(id), {
                    ...changes.patch, expectedFields, ...(shared ? { assetBase: { title: snapshot.title, data: snapshot.data } } : {}),
                    ...(resolveConflicts ? { resolveConflicts } : {}), operationId: nanoid()
                }, `asset:${id}`);
                await acceptWriteReceipt(response,epoch);
            },
            removeAsset: async (id) => {
                const current = get().assets.find(asset => asset.id === id);
                await deleteBackendAsset(id, current?.metadata?.sharedAssetSource as { sourceProjectId: string; sourceNodeId: string } | undefined);
                libraryEpoch++;
                set(state=>({assets:state.assets.filter(asset=>asset.id!==id)}));
                get().cleanupImages({assets:get().assets});
            },
            removeAssets: async (ids) => {
                for (const id of ids) await get().removeAsset(id);
            },
            replaceAssets: async (assets, baseline) => {
                // Explicit merge/import: do not delete items absent from a remote snapshot.
                // Each edited asset carries the original observed base.
                const before=new Map((baseline ?? get().assets).map(asset=>[asset.id,asset]));
                for (const asset of dedupeAssetSources(migrateAssetsInPlace(assets))) {
                    const base=before.get(asset.id);
                    if(base) await get().updateAsset(asset.id,asset,base);
                    else await saveLibraryAsset(asset,{createOnly:true,creationIntent:"manual",operationId:nanoid()});
                }
            },
            addFolder: async (name, parentId = null) => {
                const id = nanoid();
                const response=await upsertBackendAssetFolder({id,name:name.trim() || "新文件夹",parentId,createdAt:new Date().toISOString(),createOnly:true});
                if(!response.folder)throw new Error("后台未确认文件夹创建");
                acceptFolder(response.folder as AssetFolder);
                return id;
            },
            renameFolder: async (id, name) => {
                const folder=get().folders.find(item=>item.id===id);
                if(!folder)throw new Error("文件夹不存在");
                const response=await upsertBackendAssetFolder({...folder,name:name.trim()||folder.name,expectedName:folder.name});
                if(!response.folder)throw new Error("后台未确认文件夹编辑");
                acceptFolder(response.folder as AssetFolder);
            },
            removeFolder: async (id) => {
                await deleteBackendAssetFolder(id);
                libraryEpoch++;
                await hydrateAssetsFromBackend();
            },
            cleanupImages: (extra) => {
                window.setTimeout(async () => {
                    const { loadAllCanvasProjects } = await import("@/stores/canvas/use-canvas-store");
                    const projects = await loadAllCanvasProjects();
                    await cleanupUnusedImages({ assets: get().assets, projects, extra });
                    await cleanupUnusedMedia({ assets: get().assets, projects, extra });
                }, 0);
            },
        }));

if (typeof window !== "undefined") {
    window.addEventListener("backend-connected", () => {
        void hydrateAssets();
    });
    window.addEventListener("backend-events-reset",()=>{libraryEpoch++;void hydrateAssets();});
    window.addEventListener("backend-retry", () => {
        if (useBackendStore.getState().connected) void hydrateAssets();
    });
    window.addEventListener("backend-event", (event) => {
        const detail = (event as CustomEvent<{ type?: string; entityId?: string; payload?: { deleted?: number } }>).detail;
        if (detail?.type !== "canvas-folder.updated" || !detail.entityId || !detail.payload?.deleted) return;
        useAssetStore.setState((state) => ({
            assets: state.assets.map((asset) => asset.dramaId === detail.entityId ? { ...asset, dramaId: null } : asset),
        }));
    });
}

export { migrateAssetsInPlace, isLegacyComposite };

export function acceptLibraryAsset(asset: Asset) {
    libraryEpoch++;
    useAssetStore.setState(state => {
        const current=state.assets.find(item=>item.id===asset.id);
        if(current && current.updatedAt > asset.updatedAt) return state;
        return {assets:dedupeAssetSources([asset,...state.assets.filter(item=>item.id!==asset.id)])};
    });
}
function acceptFolder(folder:AssetFolder) {
    libraryEpoch++;
    useAssetStore.setState(state=>({folders:[...state.folders.filter(item=>item.id!==folder.id),folder]}));
}
async function acceptWriteReceipt(response:AssetWriteReceipt,epoch:number) {
    if(!response.asset)throw new Error("Backend 未返回资产保存结果");
    // The response may precede a newer event or a deletion. Refresh through the
    // snapshot fence instead of reintroducing the old payload.
    if(epoch===libraryEpoch) {acceptLibraryAsset(response.asset as unknown as Asset);return;}
    // A fresh authoritative list also handles an intervening deletion. If the
    // server is unavailable after a confirmed write, leave the existing view
    // intact until reconnect instead of inserting a possibly stale response.
    libraryEpoch++;
    await hydrateAssetsFromBackend();
}
export function libraryErrorText(error: unknown) {
    return error instanceof BackendApiError ? String(error.details.error || error.message) : error instanceof Error ? error.message : String(error);
}
const assetWriteLanes = new Map<string,Promise<unknown>>();
const assetIntents = localforage.createInstance({ name: "infinite-canvas-asset-write-intents" });
async function commitLibraryWrite(method: "POST" | "PATCH", path: string, body: Record<string, unknown>, key: string) {
    const scope = `${getBackendUrl()}\0${getCanvasDraftSessionId()}\0${key}`;
    const preceding=assetWriteLanes.get(scope);
    const pending=(preceding?.catch(()=>{}) ?? Promise.resolve()).then(()=> {
        if(getBackendUrl() !== scope.split("\0")[0])throw new Error("后台地址已切换，请重新确认素材修改");
        return writeAssetIntent<AssetWriteReceipt>(assetIntents, scope, { method, path, body },
            intent => request(intent.method, intent.path, intent.body), i18n.t("canvas.sharedLibrary.restoredRequest"));
    });
    assetWriteLanes.set(scope,pending);
    try{return await pending;}finally{if(assetWriteLanes.get(scope)===pending)assetWriteLanes.delete(scope);}
}
export async function saveLibraryAsset(asset: Asset, command?: SharedAssetWrite) {
    const source = command?.canvasSource;
    const key = source ? `${source.projectId}:${source.nodeId}:${asset.kind}` : `asset:${asset.id}`;
    const epoch=libraryEpoch;
    const response = await commitLibraryWrite("POST", ASSET_LIBRARY_PATH, { ...asset, operationId: command?.operationId || nanoid(), ...command }, key);
    if (!response.asset) throw new Error("Backend 未返回资产保存结果");
    const saved = response.asset as unknown as Asset;
    await acceptWriteReceipt(response,epoch);
    return saved;
}
if (typeof window !== "undefined") window.addEventListener("backend-event", event => {
    const value = (event as CustomEvent).detail;
    if (value?.type !== "asset.updated") return;
    libraryEpoch++;
    if (value.payload?.deleted && value.entityId) useAssetStore.setState(state => ({ assets: state.assets.filter(asset => asset.id !== value.entityId), folders:state.folders.filter(folder=>folder.id!==value.entityId) }));
    else if (value.payload?.id && value.payload?.kind) acceptLibraryAsset(value.payload as Asset);
    else if (value.payload?.id && typeof value.payload?.name === "string" && "parentId" in value.payload) acceptFolder(value.payload as AssetFolder);
    else void hydrateAssetsFromBackend();
});

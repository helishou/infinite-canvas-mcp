import { ASSET_LIBRARY_PATH, assetLibraryItemPath, type AssetWriteReceipt } from "@basketikun/canvas-agent/asset-library-api";
import localforage from "localforage";
import i18n from "@/i18n";
import { writeAssetIntent } from "@/services/asset-write-intent";
import { request, getBackendUrl, getCanvasDraftSessionId, isBackendAvailabilityError } from "@/services/backend-api";
import { create } from "zustand";

import { nanoid } from "nanoid";
import { cleanupUnusedImages } from "@/services/image-storage";
import { cleanupUnusedMedia } from "@/services/file-storage";
import { deleteBackendAsset, deleteBackendAssetFolder, fetchBackendAssets, upsertBackendAsset, upsertBackendAssetFolder, BackendApiError, updateBackendAsset, type SharedAssetWrite } from "@/services/backend-api";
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
    replaceAssets: (assets: Asset[]) => void;
    addFolder: (name: string, parentId?: string | null) => string;
    renameFolder: (id: string, name: string) => void;
    removeFolder: (id: string) => void;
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

/** 同步素材到总后台。 */
let knownAssetIds = new Set<string>();
let knownFolderIds = new Set<string>();

async function syncAssetsToBackend(assets: Asset[], folders: AssetFolder[]) {
    if (!useBackendStore.getState().connected) return;
    assets = assets.filter(asset => !asset.dramaId && !asset.metadata?.sharedAssetSource);
    try {
        const assetIds = new Set(assets.map((asset) => asset.id));
        const folderIds = new Set(folders.map((folder) => folder.id));
        await Promise.all([
            ...assets.map((asset) => upsertBackendAsset(asset as unknown as Record<string, unknown>)),
            ...folders.map((folder) => upsertBackendAssetFolder(folder as unknown as Record<string, unknown>)),
            ...[...knownAssetIds].filter((id) => !assetIds.has(id)).map((id) => deleteBackendAsset(id)),
            ...[...knownFolderIds].filter((id) => !folderIds.has(id)).map((id) => deleteBackendAssetFolder(id)),
        ]);
        knownAssetIds = new Set(useAssetStore.getState().assets.filter(asset => !asset.dramaId && !asset.metadata?.sharedAssetSource).map(asset => asset.id));
        knownFolderIds = folderIds;
    } catch { /* Backend 是唯一写入目标，失败由下一次同步重试 */ }
}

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

async function hydrateAssetsFromBackend() {
    if (!useBackendStore.getState().connected) {
        // 全局 BackendBanner 统一说明断连，素材页避免重复显示同一原因。
        useAssetStore.setState({ hydrateError: "" });
        return false;
    }
    try {
        const response = await fetchBackendAssets();
        const remoteAssets = Array.isArray(response.assets) ? response.assets as unknown as Asset[] : [];
        const remoteFolders = Array.isArray(response.folders) ? response.folders as unknown as AssetFolder[] : [];
        // 任何来自后端的 composite 资产都要先做迁移，确保前端 store 不会有 composite
        const migrated = dedupeAssetSources(migrateAssetsInPlace(remoteAssets));
        knownAssetIds = new Set(migrated.filter(asset => !asset.dramaId && !asset.metadata?.sharedAssetSource).map((asset) => asset.id));
        knownFolderIds = new Set(remoteFolders.map((folder) => folder.id));
        useAssetStore.setState({ assets: migrated, folders: remoteFolders, hydrateError: "" });
        // 如果发生了迁移，立即把清洗结果写回后端，避免老数据反复出现
        if (migrated.length !== remoteAssets.length || remoteAssets.some((a) => (a as { kind?: string }).kind === "composite")) {
            void syncAssetsToBackend(migrated, remoteFolders);
        }
        return true;
    } catch (error) {
        if (isBackendAvailabilityError(error)) {
            useAssetStore.setState({ hydrateError: "" });
            return false;
        }
        // 之前这里静默吞错，把"连错后台/接口 404"伪装成"素材库是空的"。保留真实原因，
        // 由 BackendBanner 与素材页空状态显示；不写回任何数据，避免用空列表覆盖后台。
        const reason = error instanceof BackendApiError ? error.message : (error instanceof Error ? error.message : String(error));
        useAssetStore.setState({ hydrateError: `读取素材失败：${reason}` });
        return false;
    }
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
                if (asset.dramaId) { await saveLibraryAsset({ ...asset, id, createdAt: now, updatedAt: now } as Asset); return id; }
                set((state) => ({ assets: [{ ...asset, id, createdAt: now, updatedAt: now } as Asset, ...state.assets] }));
                scheduleAssetSync();
                return id;
            },
            updateAsset: async (id, patch, base, resolveConflicts) => {
                const current = get().assets.find(asset => asset.id === id);
                if (current && (current.dramaId || patch.dramaId || current.metadata?.sharedAssetSource)) {
                    const response = await commitLibraryWrite("PATCH", assetLibraryItemPath(id), { ...patch, ...(base ? { assetBase: { title: base.title, data: base.data } } : {}), ...(resolveConflicts ? { resolveConflicts } : {}), operationId: nanoid() }, `asset:${id}`);
                    acceptLibraryAsset(response.asset as unknown as Asset);
                    return;
                }
                set((state) => ({
                    assets: state.assets.map((asset) => (asset.id === id ? ({ ...asset, ...patch, updatedAt: new Date().toISOString() } as Asset) : asset)),
                }));
                scheduleAssetSync();
            },
            removeAsset: async (id) => {
                const current = get().assets.find(asset => asset.id === id);
                if (current?.dramaId || current?.metadata?.sharedAssetSource) await deleteBackendAsset(id, current.metadata?.sharedAssetSource as { sourceProjectId: string; sourceNodeId: string } | undefined);
                set((state) => {
                    const assets = state.assets.filter((asset) => asset.id !== id);
                    get().cleanupImages({ assets });
                    return { assets };
                });
                scheduleAssetSync();
            },
            removeAssets: async (ids) => {
                for (const id of ids) await get().removeAsset(id);
            },
            replaceAssets: (assets) => {
                // 写入前先迁移：调用方如果传了 composite（如来自导入包或回放），由 store 兜底转换为 character
                const migrated = dedupeAssetSources(migrateAssetsInPlace(assets));
                for (const asset of migrated.filter(asset => asset.dramaId || asset.metadata?.sharedAssetSource)) void saveLibraryAsset(asset).catch(error => useAssetStore.setState({ hydrateError: String(error) }));
                set({ assets: [...migrated.filter(asset => !asset.dramaId && !asset.metadata?.sharedAssetSource), ...get().assets.filter(asset => asset.dramaId || asset.metadata?.sharedAssetSource)] });
                scheduleAssetSync();
            },
            addFolder: (name, parentId = null) => {
                const id = nanoid();
                set((state) => ({ folders: [...state.folders, { id, name: name.trim() || "新文件夹", parentId, createdAt: new Date().toISOString() }] }));
                scheduleAssetSync();
                return id;
            },
            renameFolder: (id, name) => {
                set((state) => ({ folders: state.folders.map((folder) => (folder.id === id ? { ...folder, name: name.trim() || folder.name } : folder)) }));
                scheduleAssetSync();
            },
            removeFolder: (id) => {
                set((state) => {
                    const folders = state.folders.filter(folder => folder.id !== id && folder.parentId !== id);
                    const remaining = new Set(folders.map(folder => folder.id));
                    const assets = state.assets.map((asset) => (asset.folderId && asset.folderId !== id && remaining.has(asset.folderId) ? asset : { ...asset, folderId: null }));
                    return { folders, assets };
                });
                scheduleAssetSync();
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

let assetSaveTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleAssetSync() {
    if (assetSaveTimer) clearTimeout(assetSaveTimer);
    assetSaveTimer = setTimeout(() => {
        assetSaveTimer = null;
        const state = useAssetStore.getState();
        void syncAssetsToBackend(state.assets, state.folders);
    }, 400);
}

if (typeof window !== "undefined") {
    window.addEventListener("backend-connected", () => {
        void hydrateAssets();
    });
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

export { syncAssetsToBackend, migrateAssetsInPlace, isLegacyComposite };

export function acceptLibraryAsset(asset: Asset) {
    if (asset.dramaId || asset.metadata?.sharedAssetSource) knownAssetIds.delete(asset.id);
    else knownAssetIds.add(asset.id);
    useAssetStore.setState(state => ({ assets: dedupeAssetSources([asset, ...state.assets.filter(item => item.id !== asset.id)]) }));
}
export function libraryErrorText(error: unknown) {
    return error instanceof BackendApiError ? String(error.details.error || error.message) : error instanceof Error ? error.message : String(error);
}
const assetIntents = localforage.createInstance({ name: "infinite-canvas-asset-write-intents" });
async function commitLibraryWrite(method: "POST" | "PATCH", path: string, body: Record<string, unknown>, key: string) {
    const scope = `${getBackendUrl()}\0${getCanvasDraftSessionId()}\0${key}`;
    return writeAssetIntent<AssetWriteReceipt>(assetIntents, scope, { method, path, body },
        intent => request(intent.method, intent.path, intent.body), i18n.t("canvas.sharedLibrary.restoredRequest"));
}
export async function saveLibraryAsset(asset: Asset, command?: SharedAssetWrite) {
    const source = command?.canvasSource;
    const key = source ? `${source.projectId}:${source.nodeId}:${asset.kind}` : `asset:${asset.id}`;
    const response = await commitLibraryWrite("POST", ASSET_LIBRARY_PATH, { ...asset, operationId: command?.operationId || nanoid(), ...command }, key);
    if (!response.asset) throw new Error("Backend 未返回资产保存结果");
    const saved = response.asset as unknown as Asset;
    acceptLibraryAsset(saved);
    return saved;
}
if (typeof window !== "undefined") window.addEventListener("backend-event", event => {
    const value = (event as CustomEvent).detail;
    if (value?.type !== "asset.updated") return;
    if (value.payload?.deleted && value.entityId) useAssetStore.setState(state => ({ assets: state.assets.filter(asset => asset.id !== value.entityId) }));
    else if (value.payload?.id && value.payload?.kind) acceptLibraryAsset(value.payload as Asset);
    else void hydrateAssetsFromBackend();
});

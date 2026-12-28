import { normalizeEntityPrimaryMedia } from "@basketikun/canvas-agent/shared-asset-reference";
import type { CanvasExportAsset, CanvasExportFile } from "@/types/canvas-export";
import type { CanvasProject } from "@/stores/canvas/use-canvas-store";
import type { CanvasNodeData } from "@/types/canvas";
import { normalizeViewportTransform } from "./canvas-viewport";

const identityFields = ["sharedAssetReference", "sharedAssetOrigin", "sharedPromotionOrigin", "sharedLibraryAssetId", "sharedAssetMissing", "sharedAssetMissingReason", "sharedAssetHistoricalAlias", "productionEntity", "productionAssetId", "characterAssetId", "sceneAssetId", "assetId"] as const;
const sourceFields = ["sharedAssetReference", "sharedAssetOrigin", "sharedPromotionOrigin", "sharedLibraryAssetId", "sharedAssetHistoricalAlias"] as const;
const provenanceKey = "sharedAssetArchiveOrigin";

/** A ZIP opened as a new canvas is an independent snapshot, not a new live consumer. */
export function portableCanvasArchiveProject(project: CanvasProject): CanvasProject {
    return { ...project, nodes: project.nodes.map(node => {
        const metadata = node.metadata as Record<string, unknown> | undefined;
        if (!metadata || !sourceFields.some(field => Boolean(metadata[field]))) return node;
        const lineage = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).filter(([field, value]) => field !== "writeThrough" && field !== "edits" && ["string", "number", "boolean"].includes(typeof value)))
            : value;
        const originalIdentity = Object.fromEntries(identityFields.filter(field => Object.hasOwn(metadata, field)).map(field => [field, lineage(metadata[field])]));
        const snapshot = { ...metadata };
        for (const field of identityFields) delete snapshot[field];
        snapshot[provenanceKey] = originalIdentity;
        if (["character", "scene", "prop"].includes(node.type)) {
            const imageField = node.type === "character" ? "characterImages" : node.type === "scene" ? "sceneImage" : "propImage";
            const source = Object.hasOwn(snapshot, imageField) ? node.type === "character" ? "gallery" : "nested" : "legacy";
            return { ...node, metadata: normalizeEntityPrimaryMedia(node.type, snapshot, source) as CanvasNodeData["metadata"] };
        }
        return { ...node, metadata: snapshot as CanvasNodeData["metadata"] };
    }) };
}

/** Reconstruct a new ordinary canvas without adopting the archive's project identity. */
export function createImportedCanvasProject(source: Partial<CanvasProject>, id: string, now: string, fallbackTitle: string): CanvasProject {
    return {
        id, title: source.title || fallbackTitle, folderId: source.folderId ?? null,
        createdAt: source.createdAt || now, updatedAt: now, nodes: source.nodes || [],
        connections: source.connections || [], chatSessions: source.chatSessions || [], activeChatId: source.activeChatId || null,
        backgroundMode: source.backgroundMode || "lines", showImageInfo: source.showImageInfo || false,
        globalPrompt: source.globalPrompt || "", viewport: normalizeViewportTransform(source.viewport),
        ...(Array.isArray(source.referenceCatalog) ? { referenceCatalog: structuredClone(source.referenceCatalog) } : {}),
    };
}

/** Archive slots reference keys, not captions or character names. Preserve explicit [] as-is. */
export function canvasArchiveMediaKeys(value: unknown): string[] {
    const keys = new Set<string>();
    const pending = [value];
    const add = (key: unknown) => {
        if (typeof key === "string" && key.includes(":") && !/^(?:https?|data|blob|file):/i.test(key)) keys.add(key);
    };
    while (pending.length) {
        const item = pending.pop();
        if (!item || typeof item !== "object") continue;
        for (const [field, nested] of Object.entries(item)) {
            if (field === provenanceKey) continue; // inert source lineage, not displayed media
            if (field === "storageKey" || field.endsWith("StorageKey") || /(?:^|_)storage_key$/.test(field)) add(nested);
            else if (field === "imageKeys" && Array.isArray(nested)) nested.forEach(add);
            else if (nested && typeof nested === "object") pending.push(nested);
        }
    }
    return [...keys];
}

const mediaUrlFields = new Set(["url", "content", "dataUrl", "imageUrl", "characterVoiceUrl", "result", "coverUrl", "src"]);

/** Remove old host/auth from packaged media locators; keep unrelated URLs and authored text. */
export function rebaseCanvasArchiveMedia<T>(value: T, keys: ReadonlySet<string>, urlForKey: (key: string) => string): T {
    const visit = (item: unknown): unknown => {
        if (Array.isArray(item)) return item.map(visit);
        if (!item || typeof item !== "object") return item;
        return Object.fromEntries(Object.entries(item).map(([field, child]) => {
            if (typeof child === "string" && mediaUrlFields.has(field)) {
                const match = /^(?:https?:\/\/[^/]+)?\/media\/([^/?#]+)(?:[?#].*)?$/.exec(child);
                if (match) {
                    try {
                        const key = decodeURIComponent(match[1]);
                        if (keys.has(key)) return [field, urlForKey(key)];
                    } catch { /* opaque legacy locator */ }
                }
            }
            return [field, visit(child)];
        }));
    };
    return visit(value) as T;
}

export async function canvasArchiveSha256(blob: Blob) {
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
}

type ArchiveMedia = { item: CanvasExportAsset; blob: Blob; sha256: string };

/** Validate all package-local collisions and hashes before any registered media or project changes. */
export async function prepareCanvasArchive(zip: ReadonlyMap<string, Blob>, urlForKey = (key: string) => `/media/${encodeURIComponent(key)}`) {
    const descriptor = zip.get("projects.json");
    if (!descriptor) throw new Error("导出包缺少 projects.json");
    const archive = JSON.parse(await descriptor.text()) as CanvasExportFile;
    if (archive?.app !== "infinite-canvas" || ![3, 4].includes(Number(archive.version)) || !Array.isArray(archive.projects)) throw new Error("不支持的画布导出包");
    const media = new Map<string, ArchiveMedia>();
    const historicalMissingKeys = new Set<string>();
    const hashesByPath = new Map<string, string>();
    for (const entry of archive.projects) {
        if (!entry?.project || !Array.isArray(entry.project.nodes) || !Array.isArray(entry.project.connections) || !Array.isArray(entry.files)) throw new Error("画布导出包记录不完整");
        if (entry.project.nodes.some(node => !node || typeof node.id !== "string" || typeof node.type !== "string")) throw new Error("画布导出包包含无效节点");
        const declaredKeys = new Set<string>();
        for (const item of entry.files) {
            if (typeof item?.storageKey !== "string" || !item.storageKey || item.storageKey.trim() !== item.storageKey || typeof item.path !== "string") throw new Error("导出包媒体标识无效");
            const blob = zip.get(item.path);
            if (!blob) throw new Error("导出包缺少媒体文件");
            const typed = blob.type ? blob : blob.slice(0, blob.size, item.mimeType);
            const sha256 = hashesByPath.get(item.path) ?? await canvasArchiveSha256(typed);
            hashesByPath.set(item.path, sha256);
            if ((item.sha256 && sha256 !== item.sha256) || (typeof item.bytes === "number" && blob.size !== item.bytes)) throw new Error(`媒体校验失败：${item.storageKey}`);
            const previous = media.get(item.storageKey);
            if (previous && previous.sha256 !== sha256) throw new Error(`导出包以同一个媒体键记录不同内容：${item.storageKey}`);
            if (!previous) media.set(item.storageKey, { item, blob: typed, sha256 });
            declaredKeys.add(item.storageKey);
        }
        // Older archives did not guarantee a complete media manifest. Keep them
        // readable without presenting a destination-side media lookup as an archived file.
        const missing = canvasArchiveMediaKeys({ project: entry.project, logs: entry.logs, taskSummaries: entry.taskSummaries }).filter(key => !declaredKeys.has(key));
        if (missing.length && archive.assetSnapshot === "portable-v1") throw new Error(`导出包缺少引用媒体：${missing[0]}`);
        missing.forEach(key => historicalMissingKeys.add(key));
    }
    const keys = new Set(media.keys());
    return {
        projects: archive.projects.map(entry => rebaseCanvasArchiveMedia({ ...portableCanvasArchiveProject(entry.project), logs: entry.logs || [] }, keys, urlForKey)),
        folders: archive.folders,
        media: [...media.values()],
        historicalMissingMediaCount: historicalMissingKeys.size,
    };
}

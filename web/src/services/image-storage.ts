import localforage from "localforage";
import { nanoid } from "nanoid";
import i18n from "@/i18n";
import { CANVAS_IMAGE_PREVIEW_MAX_EDGE, createImageThumbnail } from "@/lib/image-thumbnail";
import { coalesceInFlightRequest } from "@/lib/in-flight-request";
import { uploadBackendMedia, deleteBackendMedia, backendMediaUrl, backendThumbUrl, resolveComfyMediaUrl } from "@/services/backend-api";
import { useBackendStore } from "@/stores/use-backend-store";

export type UploadedImage = {
    url: string;
    storageKey?: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

const IMAGE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const IMAGE_REMOTE_LOAD_TIMEOUT_MS = 10 * 60_000;
const IMAGE_DECODE_TIMEOUT_MS = 10_000;
const IMAGE_RESPONSE_ERROR = "ImageResponseError";
const IMAGE_TIMEOUT_ERROR = "ImageTimeoutError";
const IMAGE_PREVIEW_VERSION = 1;
const MAX_CACHED_IMAGE_PREVIEW_URLS = 128;
const previewStore = localforage.createInstance({ name: "infinite-canvas", storeName: "image_previews" });
const previewUrls = new Map<string, string>();
const previewListeners = new Set<() => void>();
const previewListenersByKey = new Map<string, Set<() => void>>();
const previewRevisionsByKey = new Map<string, number>();
const previewJobs = new Set<string>();
let previewRevision = 0;
let previewQueue: Promise<unknown> = Promise.resolve();

type ImageReadOptions = { signal?: AbortSignal; category?: "input" | "output" | "library" };
type StoredImagePreview = { version: number; blob?: Blob };

export function isImageFile(file: File): boolean {
    return file.type.startsWith("image/") || isSvgFile(file);
}

export function isSvgFile(file: File): boolean {
    return file.type === "image/svg+xml" || /\.svg$/i.test(file.name);
}

// 预览是浏览器本地的可丢弃缓存；同一个 storageKey 在不同 Backend 中不能共用。
function previewCacheKey(storageKey: string) {
    return `${useBackendStore.getState().url || "local"}\u0000${storageKey}`;
}

export async function uploadImage(input: string | Blob, options?: ImageReadOptions): Promise<UploadedImage> {
    if (typeof input !== "string") return storeImage(input, options);

    let blob: Blob;
    try {
        blob = await fetchImageBlob(input, options);
    } catch (error) {
        if (options?.signal?.aborted || isNamedError(error, IMAGE_RESPONSE_ERROR) || isNamedError(error, IMAGE_TIMEOUT_ERROR) || !/^https?:\/\//i.test(input)) throw error;
        const meta = await loadImageMeta(input, options, IMAGE_REMOTE_LOAD_TIMEOUT_MS);
        if (!meta) throw error;
        return { url: input, width: meta.width, height: meta.height, bytes: 0, mimeType: "" };
    }
    return storeImage(blob, options);
}

async function storeImage(blob: Blob, options?: ImageReadOptions): Promise<UploadedImage> {
    const localKey = `image:${nanoid()}`;
    const isSvg = blob.type === "image/svg+xml" || (blob instanceof File && /\.svg$/i.test(blob.name));
    const uploadBlob = isSvg && blob.type !== "image/svg+xml" ? new Blob([blob], { type: "image/svg+xml" }) : blob;
    const url = URL.createObjectURL(uploadBlob);
    try {
        const meta = await loadImageMeta(url, options);
        if (!meta) throw new Error(i18n.t("common.imageReadFailed"));
        throwIfAborted(options?.signal);
        if (!useBackendStore.getState().connected) throw new Error("总后台未连接，无法上传图片");
        throwIfAborted(options?.signal);
        const mimeType = uploadBlob.type || "image/png";
        const name = blob instanceof File && blob.name && (!isSvg || /\.svg$/i.test(blob.name)) ? blob.name : `${localKey}.${isSvg ? "svg" : "png"}`;
        const result = await uploadBackendMedia({ name, blob: uploadBlob, mimeType, width: meta.width, height: meta.height, category: options?.category });
        if (!isSvg) queueImagePreview(result.storageKey, uploadBlob);
        return { url: backendMediaUrl(result.storageKey), storageKey: result.storageKey, width: meta.width, height: meta.height, bytes: blob.size, mimeType: result.mimeType };
    } finally {
        URL.revokeObjectURL(url);
    }
}

async function fetchImageBlob(url: string, options?: ImageReadOptions) {
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    if (options?.signal?.aborted) abort();
    else options?.signal?.addEventListener("abort", abort, { once: true });
    const timer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, IMAGE_DOWNLOAD_TIMEOUT_MS);
    try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw namedError(IMAGE_RESPONSE_ERROR);
        return await response.blob();
    } catch (error) {
        if (timedOut) throw namedError(IMAGE_TIMEOUT_ERROR);
        if (options?.signal?.aborted) throw abortReason(options.signal);
        throw error;
    } finally {
        window.clearTimeout(timer);
        options?.signal?.removeEventListener("abort", abort);
    }
}

function loadImageMeta(url: string, options?: ImageReadOptions, timeoutMs = IMAGE_DECODE_TIMEOUT_MS) {
    return new Promise<{ width: number; height: number } | null>((resolve, reject) => {
        if (options?.signal?.aborted) return reject(abortReason(options.signal));
        const image = new Image();
        let settled = false;
        const finish = (value: { width: number; height: number } | null) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            options?.signal?.removeEventListener("abort", abort);
            image.onload = null;
            image.onerror = null;
            resolve(value);
        };
        const abort = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            image.onload = null;
            image.onerror = null;
            reject(abortReason(options!.signal!));
        };
        const timer = window.setTimeout(() => finish(null), timeoutMs);
        options?.signal?.addEventListener("abort", abort, { once: true });
        image.onload = () => finish(image.naturalWidth && image.naturalHeight ? { width: image.naturalWidth, height: image.naturalHeight } : null);
        image.onerror = () => finish(null);
        image.src = url;
    });
}

function namedError(name: string) {
    const error = new Error(i18n.t("common.imageReadFailed"));
    error.name = name;
    return error;
}

function isNamedError(error: unknown, name: string) {
    return error instanceof Error && error.name === name;
}

function abortReason(signal: AbortSignal) {
    return signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw abortReason(signal);
}

export async function resolveImageUrl(storageKey?: string, fallback = "") {
    if (storageKey) {
        if (!useBackendStore.getState().connected) return fallback;
        return backendMediaUrl(storageKey);
    }
    return resolveComfyMediaUrl(fallback);
}

export async function getImageBlob(storageKey: string) {
    if (!useBackendStore.getState().connected) return null;
    const response = await fetch(backendMediaUrl(storageKey));
    return response.ok ? response.blob() : null;
}

// 原图由 Backend 媒体库持有；这里仅缓存可随时重建的 WebP 画布预览。
export function previewUrlFor(storageKey?: string) {
    return storageKey ? previewUrls.get(previewCacheKey(storageKey)) : undefined;
}

export function subscribeImagePreviews(listener: () => void) {
    previewListeners.add(listener);
    return () => {
        previewListeners.delete(listener);
    };
}

export function getImagePreviewRevision() {
    return previewRevision;
}

export function subscribeImagePreview(storageKey: string | undefined, listener: () => void) {
    if (!storageKey) return () => undefined;
    const key = previewCacheKey(storageKey);
    const listeners = previewListenersByKey.get(key) || new Set<() => void>();
    listeners.add(listener);
    previewListenersByKey.set(key, listeners);
    return () => {
        listeners.delete(listener);
        if (!listeners.size) {
            previewListenersByKey.delete(key);
            evictInactiveImagePreviewUrls();
        }
    };
}

export function getImagePreviewRevisionFor(storageKey?: string) {
    return storageKey ? previewRevisionsByKey.get(previewCacheKey(storageKey)) || 0 : 0;
}

export async function ensureImagePreview(storageKey?: string, usage: "canvas" | "card" = "canvas") {
    if (!storageKey) return undefined;
    const cacheKey = previewCacheKey(storageKey);
    const cached = previewUrls.get(cacheKey);
    if (cached) return cached;
    if (usage === "card") {
        // Capture the backend before the asynchronous disk read. StrictMode, recent
        // canvases and the resume card can all request the same cover at once.
        const url = backendThumbUrl(storageKey, CANVAS_IMAGE_PREVIEW_MAX_EDGE);
        return coalesceInFlightRequest(`card-preview:${url}`, () => loadImagePreview(storageKey, cacheKey, url));
    }
    return loadImagePreview(storageKey, cacheKey);
}

async function loadImagePreview(storageKey: string, cacheKey: string, cardUrl?: string) {
    const stored = await previewStore.getItem<StoredImagePreview>(cacheKey).catch(() => null);
    const cached = previewUrls.get(cacheKey);
    if (cached) return cached;
    if (stored?.version === IMAGE_PREVIEW_VERSION) {
        if (stored.blob) return cacheImagePreview(storageKey, stored.blob, cacheKey);
        if (!cardUrl) return undefined;
    }
    if (cardUrl) {
        // Cards need a visible thumbnail now, not a full download queued behind
        // other canvases. A failed/unsupported thumbnail falls back to the <img>.
        const response = await fetch(cardUrl);
        if (!response.ok) return undefined;
        const source = await response.blob();
        if (!source.type.startsWith("image/") || source.type === "image/svg+xml") return undefined;
        // The server constrains width, the shared cache constrains the long edge.
        // Reuse an already-small WebP without another lossy encode.
        const preview = await createImageThumbnail(source) || (source.type === "image/webp" ? source : undefined);
        if (!preview) return undefined;
        return saveImagePreview(storageKey, preview, cacheKey);
    }
    queueImagePreview(storageKey, undefined, cacheKey);
    return undefined;
}

function queueImagePreview(storageKey: string, original?: Blob, cacheKey = previewCacheKey(storageKey)) {
    if (previewJobs.has(cacheKey)) return;
    previewJobs.add(cacheKey);
    scheduleIdle(() => {
        previewQueue = previewQueue
            .then(async () => {
                const source = original || (await getImageBlob(storageKey));
                if (source) await storeImagePreview(storageKey, source, cacheKey);
            })
            .catch(() => undefined)
            .finally(() => previewJobs.delete(cacheKey));
    });
}

function scheduleIdle(callback: () => void) {
    const idle = (globalThis as typeof globalThis & { requestIdleCallback?: (task: () => void, options?: { timeout: number }) => number }).requestIdleCallback;
    if (idle) idle(callback, { timeout: 1500 });
    else window.setTimeout(callback, 0);
}

async function storeImagePreview(storageKey: string, original: Blob, cacheKey = previewCacheKey(storageKey)) {
    const preview = original.type === "image/svg+xml" ? undefined : await createImageThumbnail(original).catch(() => undefined);
    return saveImagePreview(storageKey, preview, cacheKey);
}

async function saveImagePreview(storageKey: string, preview: Blob | undefined, cacheKey: string) {
    await previewStore.setItem<StoredImagePreview>(cacheKey, { version: IMAGE_PREVIEW_VERSION, blob: preview }).catch(() => undefined);
    return preview ? cacheImagePreview(storageKey, preview, cacheKey) : undefined;
}

function cacheImagePreview(storageKey: string, preview: Blob, cacheKey = previewCacheKey(storageKey)) {
    const previous = previewUrls.get(cacheKey);
    if (previous) URL.revokeObjectURL(previous);
    const url = URL.createObjectURL(preview);
    previewUrls.set(cacheKey, url);
    previewRevision += 1;
    previewRevisionsByKey.set(cacheKey, (previewRevisionsByKey.get(cacheKey) || 0) + 1);
    previewListenersByKey.get(cacheKey)?.forEach((listener) => listener());
    previewListeners.forEach((listener) => listener());
    evictInactiveImagePreviewUrls();
    return url;
}

function evictInactiveImagePreviewUrls() {
    while (previewUrls.size > MAX_CACHED_IMAGE_PREVIEW_URLS) {
        const oldest = Array.from(previewUrls.keys()).find((key) => !previewListenersByKey.get(key)?.size);
        if (!oldest) return;
        const url = previewUrls.get(oldest);
        if (url) URL.revokeObjectURL(url);
        previewUrls.delete(oldest);
        previewRevisionsByKey.delete(oldest);
    }
}

async function deleteImagePreview(storageKey: string, knownCacheKey?: string) {
    const cacheKey = knownCacheKey || previewCacheKey(storageKey);
    const url = previewUrls.get(cacheKey);
    if (url) URL.revokeObjectURL(url);
    previewUrls.delete(cacheKey);
    previewJobs.delete(cacheKey);
    previewRevisionsByKey.delete(cacheKey);
    await previewStore.removeItem(cacheKey).catch(() => undefined);
}

export async function setImageBlob(storageKey: string, blob: Blob) {
    if (!useBackendStore.getState().connected) throw new Error("总后台未连接，无法写入图片");
    const result = await uploadBackendMedia({ name: `${storageKey}.png`, storageKey, blob, mimeType: blob.type || "image/png" });
    await deleteImagePreview(storageKey);
    queueImagePreview(result.storageKey, blob);
    return backendMediaUrl(result.storageKey);
}

export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string }, options?: ImageReadOptions) {
    const url = image.dataUrl || (await resolveImageUrl(image.storageKey, image.url || ""));
    if (!url || url.startsWith("data:")) return url;
    return blobToDataUrl(await fetchImageBlob(url, options));
}

export async function deleteStoredImages(keys: Iterable<string>) {
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            await deleteImagePreview(key);
            await deleteBackendMedia(key);
        }),
    );
}

export async function cleanupUnusedImages(usedData: unknown) {
    // previewStore 的 key 是 previewCacheKey(storageKey)（带 Backend 地址前缀），
    // collectImageStorageKeys 收集的是裸 storageKey。直接比较会把所有缓存判成孤儿，
    // 而 deleteImagePreview 又会对孤儿 key 再包一层前缀，结果一个也删不掉。
    const usedKeys = new Set([...collectImageStorageKeys(usedData)].map((key) => previewCacheKey(key)));
    const orphanPreviews: string[] = [];
    await previewStore.iterate((_value, key) => {
        if (!usedKeys.has(key)) orphanPreviews.push(key);
    });
    await Promise.all(orphanPreviews.map(async (cacheKey) => {
        const storageKey = cacheKey.split("\u0000").pop() || cacheKey;
        await deleteImagePreview(storageKey, cacheKey);
    }));
}

export function collectImageStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && value.storageKey.startsWith("image:")) keys.add(value.storageKey);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectImageStorageKeys(child, keys)) : collectImageStorageKeys(item, keys)));
    return keys;
}

function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error(i18n.t("common.imageReadFailed")));
        reader.readAsDataURL(blob);
    });
}

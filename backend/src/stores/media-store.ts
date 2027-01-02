import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { BackendDatabase, MediaFile } from "../db.js";
import { MEDIA_DIR } from "../config.js";
import { needsProbe, probeMedia } from "../engine-contract/media-tools.js";
import { extensionForMime, mediaKindForMime, type MediaCategory, type MediaStore, type MediaStats, type NamedMedia } from "./types.js";

const MAX_MEDIA_BYTES = 200 * 1024 * 1024;
// Only server-owned, locally assembled videos may use the larger disk-stream limit.
const MAX_ASSEMBLED_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * 生成端（引擎/画布执行器）常常不带 mime 或只给 application/octet-stream，
 * 此时扩展名会退化成 `.bin`，而 ACHENG 编译只接受 png/jpg/webp 这类真实扩展名，
 * 会把 `.bin` 参考图判成「asset prompt or JSON」直接拒编。
 * 因此入库前按文件头补齐 mime，补不到才沿用调用方的值。
 */
function sniffMediaMime(data: Buffer): string | null {
    const head = data.subarray(0, 16);
    if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
    if (head.length >= 6 && head.subarray(0, 3).toString("ascii") === "GIF") return "image/gif";
    if (head.length >= 12 && head.subarray(0, 4).toString("ascii") === "RIFF" && head.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
    if (head.length >= 12 && head.subarray(4, 8).toString("ascii") === "ftyp") return "video/mp4";
    if (head.length >= 3 && head.subarray(0, 3).toString("ascii") === "ID3") return "audio/mpeg";
    if (head.length >= 4 && head.subarray(0, 4).toString("ascii") === "%PDF") return "application/pdf";
    return null;
}

const OCTET_STREAM = "application/octet-stream";

function declaredMediaMime(mime: string | null | undefined): string | undefined {
    const normalized = mime?.trim();
    return normalized && normalized.split(";", 1)[0].trim().toLowerCase() !== OCTET_STREAM ? normalized : undefined;
}

function archiveMediaFormat(name: string, prefix: Buffer, mime?: string | null, resolvedMime?: string | null) {
    const mimeType = declaredMediaMime(resolvedMime) ?? declaredMediaMime(mime) ?? sniffMediaMime(prefix) ?? OCTET_STREAM;
    const suffix = path.extname(name).replace(/[^a-z0-9.]/gi, "").slice(0, 12);
    const extension = suffix && suffix.toLowerCase() !== ".bin" ? suffix : extensionForMime(mimeType);
    return { mimeType, extension };
}

/**
 * 内容寻址去重：同 sha256、同字节数、且文件仍在盘上时，复用同一份物理文件，
 * 只登记新的 storageKey（文件不重复落盘）。
 *
 * 为什么不能删掉共享文件：`media_files.storage_key` 才是业务身份，
 * 画布/回执/编译产物引用的是 key，不是路径；同一份内容被多个 key 引用是正常的。
 * 因此删除（`delete()`）必须先确认没有其它 key 还指向该文件。
 */
function reusableCandidate(db: BackendDatabase, sha256: string, bytes: number, extension: string): string | null {
    const existing = db.getMediaFileByDigest(sha256, extension);
    if (!existing || existing.bytes !== bytes || path.extname(existing.filePath).toLowerCase() !== extension.toLowerCase()) return null;
    return existing.filePath;
}

function reusablePath(db: BackendDatabase, sha256: string, bytes: number, extension: string): string | null {
    const file = reusableCandidate(db, sha256, bytes, extension);
    if (!file) return null;
    let fd: number | undefined;
    try {
        fd = fs.openSync(file, "r");
        const before = fs.fstatSync(fd);
        if (!before.isFile() || before.size !== bytes) return null;
        const digest = createHash("sha256"), buffer = Buffer.allocUnsafe(Math.min(bytes, 1024 * 1024));
        let read = 0;
        while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) digest.update(buffer.subarray(0, read));
        const after = fs.statSync(file);
        return digest.digest("hex") === sha256 && before.ino === after.ino && before.dev === after.dev
            && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs ? file : null;
    } catch { return null; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
}

async function reusableStreamPath(db: BackendDatabase, sha256: string, bytes: number, extension: string): Promise<string | null> {
    const file = reusableCandidate(db, sha256, bytes, extension);
    if (!file) return null;
    try {
        const before = await fs.promises.stat(file);
        if (!before.isFile() || before.size !== bytes) return null;
        const digest = createHash("sha256");
        for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
        const after = await fs.promises.stat(file);
        return digest.digest("hex") === sha256 && before.ino === after.ino && before.dev === after.dev
            && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs ? file : null;
    } catch { return null; }
}

function immutableArchiveMedia(db: BackendDatabase, key: string, data: Buffer): MediaFile | null {
    const existing = db.getMediaFile(key);
    if (!existing) return null;
    // Legacy rows may lack a digest, and matching database metadata alone does not prove the bytes.
    try {
        if (existing.bytes === data.length && fs.readFileSync(existing.filePath).equals(data)) return existing;
    } catch { /* a missing file is not evidence that a key can be overwritten */ }
    throw Object.assign(new Error(`媒体键 ${key} 已归档为不同内容或原文件缺失，未覆盖现有媒体`), { code: "MEDIA_ARCHIVE_KEY_CONFLICT" });
}

/** 媒体 store：media_files 表 + runtime-media/{input,output,library} 文件系统。 */
export function createMediaStore(db: BackendDatabase, mediaDir = MEDIA_DIR): MediaStore {
    const kindFor = (mime: string, fileName = "") => mediaKindForMime(mime, fileName);

    return {
        /** 入库媒体（web 双写 / 生成结果落地），storageKey 由后台生成。 */
        store(data, options) {
            if (!data.length) throw new Error("媒体为空");
            if (data.length > MAX_MEDIA_BYTES) throw new Error("媒体超过 200 MB 限制");
            const name = path.basename(options.name || "media.bin");
            const { mimeType, extension } = archiveMediaFormat(name, data, options.mimeType);
            const storageKey = options.storageKey || `${kindFor(mimeType, name)}:${randomUUID()}`;
            const category = safeCategory(options.category);
            const categoryDir = path.join(mediaDir, category);
            const preserveExisting = options.preserveExisting === true && Boolean(options.storageKey);
            const existing = preserveExisting ? immutableArchiveMedia(db, storageKey, data) : null;
            if (existing) return existing;
            const sha256 = createHash("sha256").update(data).digest("hex");
            // 只复用扩展名一致的物理文件：早期以 .bin 落盘的同一份内容被复用后，
            // 编译仍会拿 .bin 去当参考图并被拒，宁可多存一份也不复用错扩展名。
            const reuse = reusablePath(db, sha256, data.length, extension);
            const filePath = reuse ?? path.join(categoryDir, `${randomUUID()}${extension}`);
            if (!reuse) {
                fs.mkdirSync(categoryDir, { recursive: true, mode: 0o700 });
                fs.writeFileSync(filePath, data, { mode: 0o600 });
            }
            const media: MediaFile = {
                storageKey,
                filePath,
                mimeType,
                bytes: data.length,
                width: options.width ?? null,
                height: options.height ?? null,
                durationMs: options.durationMs ?? null,
                createdAt: new Date().toISOString(),
                sha256,
            };
            try {
                if (db.upsertMediaFile(media, preserveExisting)) return media;
            } catch (error) {
                if (preserveExisting && !reuse) fs.rmSync(filePath, { force: true });
                throw error;
            }
            // A competing writer claimed this key after the first lookup. Remove only our
            // unregistered file, then compare the winner's bytes without changing its metadata.
            if (!reuse) fs.rmSync(filePath, { force: true });
            const winner = immutableArchiveMedia(db, storageKey, data);
            if (winner) return winner;
            throw new Error(`媒体键 ${storageKey} 在导入时发生变化，请重试`);
        },

        async storeStream(source, options) {
            const assembled = options.localAssembledVideo === true;
            if (assembled && (options.category !== "output" || options.mimeType !== "video/mp4")) throw new Error("仅本地合成 MP4 成片支持大文件归档");
            const maxBytes = assembled ? MAX_ASSEMBLED_VIDEO_BYTES : MAX_MEDIA_BYTES;
            const name = path.basename(options.name || "media.bin");
            const categoryDir = path.join(mediaDir, safeCategory(options.category));
            const tempPath = path.join(categoryDir, `.incoming-${randomUUID()}.tmp`);
            fs.mkdirSync(categoryDir, { recursive: true, mode: 0o700 });
            let bytes = 0;
            let prefix = Buffer.alloc(0);
            const digest = createHash("sha256");
            const limit = new Transform({
                transform(chunk, _encoding, callback) {
                    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                    bytes += data.length;
                    if (bytes > maxBytes) callback(new Error(assembled ? "合成成片超过 2 GiB 限制" : "媒体超过 200 MB 限制"));
                    else {
                        digest.update(data);
                        if (prefix.length < 64) prefix = Buffer.concat([prefix, data.subarray(0, 64 - prefix.length)]);
                        callback(null, data);
                    }
                },
            });
            let filePath = "";
            let createdPath = "";
            try {
                await pipeline(source, limit, fs.createWriteStream(tempPath, { flags: "wx", mode: 0o600 }));
                if (!bytes) throw new Error("媒体为空");
                const { mimeType, extension } = archiveMediaFormat(name, prefix, options.mimeType, options.resolveMimeType?.(prefix, bytes));
                const storageKey = options.storageKey || `${kindFor(mimeType, name)}:${randomUUID()}`;
                const sha256 = digest.digest("hex");
                if (options.expectedSha256 && options.expectedSha256 !== sha256) throw new Error("合成文件在归档前发生变化");
                const reuse = await reusableStreamPath(db, sha256, bytes, extension);
                if (reuse) {
                    // 已有同内容文件：丢弃刚落盘的临时文件，登记同一份物理文件。
                    filePath = reuse;
                    try { await fs.promises.unlink(tempPath); } catch { /* 临时文件已不在 */ }
                } else {
                    filePath = path.join(categoryDir, `${randomUUID()}${extension}`);
                    createdPath = filePath;
                    await fs.promises.rename(tempPath, filePath);
                }
                const media: MediaFile = {
                    storageKey,
                    filePath,
                    mimeType,
                    bytes,
                    width: options.width ?? null,
                    height: options.height ?? null,
                    durationMs: options.durationMs ?? null,
                    createdAt: new Date().toISOString(),
                    sha256,
                };
                // 视频/音频的宽高与时长由容器决定，调用方通常不传。
                // 在这里补一次探测，产物就自带规格，任何消费方不必再自己跑 ffprobe。
                if (needsProbe(mimeType) && (media.width === null || media.height === null || media.durationMs === null)) {
                    const probe = await probeMedia(filePath);
                    if (probe) {
                        media.width = media.width ?? probe.width;
                        media.height = media.height ?? probe.height;
                        media.durationMs = media.durationMs ?? probe.durationMs;
                    }
                }
                db.upsertMediaFile(media);
                return { ...media, sha256, prefix };
            } catch (error) {
                try { fs.unlinkSync(tempPath); } catch { /* partial media may not have been created */ }
                // 只清理由本次调用真实创建的文件；`filePath` 可能是复用来的共享文件，绝不能删。
                if (createdPath) try { fs.unlinkSync(createdPath); } catch { /* archived media may not have been committed */ }
                throw error;
            }
        },

        /** 按 base64 dataUrl 落地（兼容旧 Agent /runtime/media 与 H3 ref 落地），返回稳定可读路径。 */
        storeDataUrl(dataUrl: string, name: string, extra: MediaStats & { storageKey?: string } = {}): MediaFile & { path: string; url: string } {
            const match = /^data:([^;,]+);base64,(.+)$/s.exec(String(dataUrl).trim());
            if (!match) throw new Error("媒体必须是 base64 data URL");
            const [, mimeType, b64] = match;
            const media = this.store(Buffer.from(b64, "base64"), { name, mimeType, ...extra });
            return { ...media, path: media.filePath, url: this.url(media) };
        },

        /** 按 name 幂等读写 runtime 媒体（H3 ref 落地）。 */
        storeNamed(name, data, mimeType = "application/octet-stream"): NamedMedia {
            const safeName = path.basename(name);
            if (!safeName || safeName.includes("..")) throw new Error("运行时媒体文件名无效");
            const id = cryptoStableId(`runtime-media:${safeName}`);
            const createdAt = new Date().toISOString();
            const filePath = path.join(mediaDir, safeName);
            const sha256 = createHash("sha256").update(data).digest("hex");
            if (fs.existsSync(filePath) && fs.statSync(filePath).size === data.length
                && createHash("sha256").update(fs.readFileSync(filePath)).digest("hex") === sha256) {
                db.upsertMediaFile({ storageKey: id, filePath, mimeType, bytes: data.length, width: null, height: null, durationMs: null, createdAt, sha256 });
                return { id, name: safeName, path: filePath, size: data.length, bytes: data.length, mimeType, url: runtimeMediaUrl(safeName) };
            }
            fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(filePath, data, { mode: 0o600 });
            db.upsertMediaFile({ storageKey: id, filePath, mimeType, bytes: data.length, width: null, height: null, durationMs: null, createdAt, sha256 });
            return { id, name: safeName, path: filePath, size: data.length, bytes: data.length, mimeType, url: runtimeMediaUrl(safeName) };
        },

        meta: (storageKey) => db.getMediaFile(storageKey),
        list: () => db.listMediaFiles(),

        async read(storageKey: string): Promise<Buffer> {
            const media = db.getMediaFile(storageKey);
            if (!media) throw new Error("media not found");
            try {
                return await fs.promises.readFile(media.filePath);
            } catch {
                throw new Error("媒体文件丢失");
            }
        },

        /** runtime 媒体按文件名读（对应旧 Agent /runtime/media-file）。 */
        readNamed(name: string): Buffer {
            const safeName = path.basename(name);
            if (!safeName || safeName.includes("..")) throw new Error("运行时媒体文件名无效");
            return fs.readFileSync(path.join(mediaDir, safeName));
        },

        url: (m) => `/media/${encodeURIComponent(m.storageKey)}`,

        delete(storageKey: string): number {
            const media = db.getMediaFile(storageKey);
            if (!media) return 0;
            db.deleteMediaFile(storageKey);
            // 内容寻址后同一份文件可能被多个 storage_key 共享：最后一个引用消失才删文件。
            if (db.countMediaFileSharers(media.filePath, storageKey) === 0) {
                try { fs.unlinkSync(media.filePath); } catch { /* 文件可能已不在 */ }
            }
            return 1;
        },
    };
}

/** 稳定 id：同名同一 id，改名换 id。 */
function cryptoStableId(source: string): string {
    return createHash("sha256").update(source).digest("hex").slice(0, 16);
}

function safeCategory(value: MediaCategory | undefined): MediaCategory {
    return value === "output" || value === "library" ? value : "input";
}

export function runtimeMediaUrl(name: string) {
    return `/runtime/media-file?name=${encodeURIComponent(name)}`;
}

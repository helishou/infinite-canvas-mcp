import { createHash } from "node:crypto";
import fs from "node:fs";

type ArchivedMedia = { filePath?: string; sha256?: string | null };

/**
 * 归档媒体在入库时已异步算好 SHA-256。计划身份、冻结快照和资产记录直接复用它，
 * 不在同步请求路径上整文件读盘重算。仅旧记录缺摘要时才回退重算，避免改变既有语义。
 * 需要核验真实字节的场合（审核、共享素材、编译提交）不调用这里。
 */
export function archivedMediaDigest(media: ArchivedMedia | null | undefined): string | null {
    if (!media?.filePath || !fs.existsSync(media.filePath)) return null;
    if (media.sha256) return media.sha256;
    return createHash("sha256").update(fs.readFileSync(media.filePath)).digest("hex");
}

// Review binds actual bytes, not only a catalog claim. Cache a bounded stat-versioned
// fingerprint so repeated review reads do not hash the same unchanged video.
const selectedVideoDigests = new Map<string, string | null>();
export function selectedVideoArchiveDigest(media: ArchivedMedia | null | undefined): string | null {
    if (!media?.filePath) return null;
    try {
        const stat = fs.statSync(media.filePath);
        if (!stat.isFile() || !stat.size) return null;
        const key = JSON.stringify([media.filePath, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, media.sha256??null]);
        if (selectedVideoDigests.has(key)) return selectedVideoDigests.get(key) ?? null;
        const hash = createHash("sha256");
        const fd = fs.openSync(media.filePath, "r");
        try {
            const chunk = Buffer.allocUnsafe(1024 * 1024);
            for (let n = fs.readSync(fd, chunk, 0, chunk.length, null); n > 0; n = fs.readSync(fd, chunk, 0, chunk.length, null)) {
                hash.update(chunk.subarray(0, n));
            }
            const after = fs.fstatSync(fd);
            if (stat.ino !== after.ino || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) return null;
        } finally { fs.closeSync(fd); }
        const digest = hash.digest("hex");
        const verified = media.sha256 && media.sha256 !== digest ? null : digest;
        if (selectedVideoDigests.size >= 128) {
            const first = selectedVideoDigests.keys().next().value;
            if (first) selectedVideoDigests.delete(first);
        }
        selectedVideoDigests.set(key, verified);
        return verified;
    } catch { return null; }
}

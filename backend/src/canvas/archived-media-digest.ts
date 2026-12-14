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

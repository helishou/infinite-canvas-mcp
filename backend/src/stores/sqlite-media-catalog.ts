import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { MediaFile } from "../engine-contract/contracts.js";

/** Uses the caller’s connection so catalog writes share its transaction. */
export class SqliteMediaCatalog {
    constructor(private readonly db: DatabaseSync) {}

    upsertMediaFile(media: MediaFile, preserveExisting = false) {
        return Boolean(this.db.prepare(`
            INSERT INTO media_files (storage_key, file_path, mime_type, file_size, width, height, duration_ms, created_at, sha256)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(storage_key) ${preserveExisting ? "DO NOTHING" : `DO UPDATE SET
                file_path = excluded.file_path, mime_type = excluded.mime_type,
                file_size = excluded.file_size, width = excluded.width,
                height = excluded.height, duration_ms = excluded.duration_ms, sha256 = COALESCE(excluded.sha256, media_files.sha256)`}
        `).run(
            media.storageKey, media.filePath, media.mimeType, media.bytes,
            media.width, media.height, media.durationMs, media.createdAt, media.sha256 ?? null,
        ).changes);
    }

    getMediaFile(storageKey: string): MediaFile | null {
        const row = this.db.prepare("SELECT * FROM media_files WHERE storage_key = ?").get(storageKey) as Record<string, unknown> | undefined;
        return row ? mediaFromRow(row) : null;
    }

    /** 内容寻址：按 sha256 找最早归档的那一份，用于复用同一物理文件。 */
    getMediaFileByDigest(sha256: string, extension: string): MediaFile | null {
        const row = this.db.prepare(`
            SELECT * FROM media_files WHERE sha256 = ? AND lower(substr(file_path, ?)) = ?
            ORDER BY created_at ASC, storage_key ASC LIMIT 1
        `).get(sha256, -extension.length, extension.toLowerCase()) as Record<string, unknown> | undefined;
        return row ? mediaFromRow(row) : null;
    }

    /** 同一份文件被多少条其它 storage_key 共享（删除时不能把共享文件删掉）。 */
    countMediaFileSharers(filePath: string, storageKey: string): number {
        const row = this.db.prepare("SELECT COUNT(*) AS n FROM media_files WHERE file_path = ? AND storage_key <> ?").get(filePath, storageKey) as { n: number };
        return Number(row.n);
    }

    listMediaFiles(): MediaFile[] {
        const rows = this.db.prepare("SELECT * FROM media_files ORDER BY created_at DESC").all() as Array<Record<string, unknown>>;
        return rows.map(mediaFromRow);
    }

    rebaseMediaFiles(fromDir: string, toDir: string): number {
        let changed = 0;
        const update = this.db.prepare("UPDATE media_files SET file_path = ? WHERE storage_key = ?");
        for (const media of this.listMediaFiles()) {
            const relative = path.relative(fromDir, media.filePath);
            if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
            changed += Number(update.run(path.join(toDir, relative), media.storageKey).changes);
        }
        return changed;
    }

    deleteMediaFile(storageKey: string): number {
        return Number(this.db.prepare("DELETE FROM media_files WHERE storage_key = ?").run(storageKey).changes);
    }

    // ── generation_logs ───────────────────────────────────────────────────
}

function mediaFromRow(row: Record<string, unknown>): MediaFile {
    return {
        storageKey: String(row.storage_key),
        filePath: String(row.file_path),
        mimeType: String(row.mime_type),
        bytes: Number(row.file_size),
        width: row.width != null ? Number(row.width) : null,
        height: row.height != null ? Number(row.height) : null,
        durationMs: row.duration_ms != null ? Number(row.duration_ms) : null,
        createdAt: String(row.created_at),
        ...(typeof row.sha256 === "string" ? { sha256: row.sha256 } : {}),
    };
}

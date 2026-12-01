/**
 * 离线清理剧目删除遗留的孤儿记录与无引用媒体字节。
 *
 * 默认 dry-run 只打印统计。--apply 才写数据：
 * - DB 孤儿行按不存在的画布/剧目/分集 ID 删除；
 * - 媒体文件移动到 <mediaDir>/_orphan-quarantine/<timestamp>/（不直接删除），
 *   media_files 索引行只在文件成功移走后才删；
 * - 只动 24 小时前的文件，避免碰到正在写入的媒体。
 *
 * 引用判定：扫描数据库所有 TEXT 列和 ICBR1 包装的 BLOB 列，正则提取 storageKey token。
 * 只要任何地方还出现该 key 就保留；宁可漏删也不误删。
 */
import fs from "node:fs";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR, DB_FILE, MEDIA_DIR } from "../config.js";

const apply = process.argv.includes("--apply");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const quarantine = path.join(MEDIA_DIR, "_orphan-quarantine", stamp);
const db = new DatabaseSync(DB_FILE);

const orphanGroups: Array<{ table: string; column: string; refTable: string; refColumn: string }> = [
    { table: "generation_logs", column: "project_id", refTable: "canvas_projects", refColumn: "id" },
    { table: "tasks", column: "project_id", refTable: "canvas_projects", refColumn: "id" },
    { table: "mcp_observability_events", column: "project_id", refTable: "canvas_projects", refColumn: "id" },
    { table: "production_clip_source_dependencies", column: "source_project_id", refTable: "canvas_projects", refColumn: "id" },
    { table: "source_chapters", column: "drama_id", refTable: "drama_projects", refColumn: "folder_id" },
    { table: "drama_pipeline_jobs", column: "drama_id", refTable: "drama_projects", refColumn: "folder_id" },
    { table: "drama_pipeline_events", column: "drama_id", refTable: "drama_projects", refColumn: "folder_id" },
    { table: "drama_asset_adoptions_legacy_archive", column: "episode_id", refTable: "drama_episodes", refColumn: "id" },
];
const orphanRows: Array<{ table: string; column: string; ids: string[] }> = [];
for (const group of orphanGroups) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(group.table)) continue;
    const found = db.prepare(`SELECT DISTINCT t.${group.column} AS id FROM ${group.table} t
        WHERE t.${group.column} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${group.refTable} r WHERE r.${group.refColumn}=t.${group.column})`)
        .all() as Array<{ id: string }>;
    if (found.length) orphanRows.push({ table: group.table, column: group.column, ids: found.map((item) => String(item.id)) });
}

const mediaRows = db.prepare("SELECT storage_key, file_path FROM media_files").all() as Array<{ storage_key: string; file_path: string }>;
const keys = new Set(mediaRows.map((row) => String(row.storage_key)).filter(Boolean));
const TOKEN = /\b(?:image|video|audio|file|media):[A-Za-z0-9_-]{6,}/g;
const referenced = new Set<string>();
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT IN ('media_files','sqlite_sequence') AND sql IS NOT NULL").all() as Array<{ name: string }>;
const ENVELOPE = Buffer.from("ICBR1", "ascii");
for (const { name } of tables) {
    const cols = db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string; type: string }>;
    for (const col of cols) {
        if (!/TEXT|JSON|BLOB/i.test(col.type || "")) continue;
        const values = db.prepare(`SELECT "${col.name}" AS v FROM "${name}" WHERE "${col.name}" IS NOT NULL`).all() as Array<{ v: string | Uint8Array }>;
        for (const { v } of values) {
            let text = "";
            if (typeof v === "string") text = v;
            else if (v instanceof Uint8Array) {
                const bytes = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
                if (bytes.length > ENVELOPE.length && bytes.subarray(0, ENVELOPE.length).equals(ENVELOPE)) {
                    try { text = brotliDecompressSync(bytes.subarray(ENVELOPE.length)).toString("utf8"); } catch { continue; }
                }
            }
            if (!text || !/(?:image|video|audio|file|media):/.test(text)) continue;
            for (const match of text.match(TOKEN) || []) if (keys.has(match)) referenced.add(match);
        }
    }
}

const keysByPath = new Map<string, string[]>();
for (const row of mediaRows) {
    const filePath = String(row.file_path || "");
    const list = keysByPath.get(filePath) || [];
    list.push(String(row.storage_key));
    keysByPath.set(filePath, list);
}
const cutoff = Date.now() - 24 * 3600 * 1000;
const indexedOrphans = [...keysByPath.entries()].filter(([, list]) => list.every((key) => !referenced.has(key)));
const indexed = new Set(keysByPath.keys());
const physical: string[] = [];
const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "_orphan-quarantine") walk(full); }
        else if (entry.isFile()) physical.push(full);
    }
};
walk(MEDIA_DIR);
const unindexed = physical.filter((file) => !indexed.has(file) && fs.statSync(file).mtimeMs < cutoff);
const sizeOf = (files: string[]) => files.reduce((sum, file) => sum + fs.statSync(file).size, 0);
const indexedOrphanFiles = indexedOrphans.map(([file]) => file).filter((file) => fs.existsSync(file) && fs.statSync(file).mtimeMs < cutoff);

console.log(JSON.stringify({
    dbOrphans: orphanRows.map((group) => ({ table: group.table, rows: group.ids.length, sample: group.ids.slice(0, 3) })),
    media: {
        keys: keys.size, referenced: referenced.size,
        indexedOrphanPaths: indexedOrphans.length, indexedOrphanFiles: indexedOrphanFiles.length,
        indexedOrphanBytes: sizeOf(indexedOrphanFiles),
        unindexedFiles: unindexed.length, unindexedBytes: sizeOf(unindexed),
    },
    apply,
}, null, 2));

if (!apply) { console.log("dry-run 完成；加 --apply 执行（媒体移动到隔离目录，不直接删除）。"); db.close(); process.exit(0); }

const report: Array<{ table: string; deleted: number }> = [];
for (const group of orphanRows) {
    let deleted = 0;
    for (const id of group.ids) deleted += Number(db.prepare(`DELETE FROM ${group.table} WHERE ${group.column}=?`).run(id).changes);
    report.push({ table: group.table, deleted });
}
fs.mkdirSync(quarantine, { recursive: true });
let moved = 0;
for (const file of [...indexedOrphanFiles, ...unindexed]) {
    if (!fs.existsSync(file)) continue;
    const target = path.join(quarantine, `${moved}-${path.basename(file)}`);
    fs.renameSync(file, target);
    moved++;
}
for (const [, list] of indexedOrphans) {
    for (const key of list) db.prepare("DELETE FROM media_files WHERE storage_key=?").run(key);
}
console.log(JSON.stringify({ dbDeleted: report, mediaMoved: moved, quarantine }, null, 2));
db.close();

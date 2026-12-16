import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { BackendDatabase } from "./db.js";

test("低于支持版本的 v6 库明确拒绝升级且不搬动画布归属", (context) => {
    const directory = mkdtempSync(path.join(tmpdir(), "infinite-canvas-folder-v7-"));
    context.after(() => rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, "runtime.sqlite");
    // 模拟 v6 老库：canvas_projects.folder_id 存在，画布挂在 drama 下
    const legacy = new DatabaseSync(file);
    legacy.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        INSERT INTO schema_migrations (version, applied_at) VALUES (6, '2026-01-01');
        CREATE TABLE canvas_folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE canvas_projects (
            id TEXT PRIMARY KEY,
            data_json TEXT NOT NULL,
            folder_id TEXT REFERENCES canvas_folders(id) ON DELETE SET NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX canvas_projects_folder_id ON canvas_projects(folder_id);
        CREATE TABLE drama_projects (
            folder_id TEXT PRIMARY KEY REFERENCES canvas_folders(id) ON DELETE CASCADE,
            outline TEXT NOT NULL DEFAULT '',
            description TEXT NOT NULL DEFAULT '',
            cover_storage_key TEXT,
            tags_json TEXT NOT NULL DEFAULT '[]',
            updated_at TEXT NOT NULL
        );
        INSERT INTO canvas_folders (id, name, created_at) VALUES
            ('folder-1', '剧目一', '2026-01-01'),
            ('folder-2', '剧目二无画布', '2026-01-01'),
            ('folder-3', '普通画布文件夹', '2026-01-01');
        INSERT INTO drama_projects (folder_id, outline, description, tags_json, updated_at) VALUES
            ('folder-1', '总纲一', 'desc', '[]', '2026-01-01'),
            ('folder-2', '总纲二', 'desc', '[]', '2026-01-01');
        INSERT INTO canvas_projects (id, data_json, folder_id, updated_at) VALUES
            ('project-1', '{"id":"project-1","title":"第一集","folderId":"folder-1","createdAt":"2026-01-01","updatedAt":"2026-01-02","nodes":[],"connections":[]}', 'folder-1', '2026-01-02'),
            ('project-2', '{"id":"project-2","title":"无画布","createdAt":"2026-01-01","updatedAt":"2026-01-01","nodes":[],"connections":[]}', NULL, '2026-01-01'),
            ('project-3', '{"id":"project-3","title":"普通文件夹画布","folderId":"folder-3","createdAt":"2026-01-01","updatedAt":"2026-01-01","nodes":[],"connections":[]}', 'folder-3', '2026-01-01');
    `);
    legacy.close();

    assert.throws(() => new BackendDatabase(file), /Unsupported database schema version 6.*previous Backend/);
    const preserved = new DatabaseSync(file, { readOnly: true });
    try {
        assert.equal((preserved.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number }).version, 6);
        assert.equal(preserved.prepare("SELECT name FROM sqlite_master WHERE name='drama_episodes'").get(), undefined);
        assert.equal((preserved.prepare("SELECT folder_id FROM canvas_projects WHERE id='project-1'").get() as { folder_id: string }).folder_id, "folder-1");
        assert.equal((preserved.prepare("SELECT COUNT(*) AS count FROM drama_projects").get() as { count: number }).count, 2);
    } finally { preserved.close(); }
});

/** 成片真列：新库/老库都有列；setEpisodeFinalResource 双写可回读，列空不影响老数据。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BackendDatabase } from "./db.js";
import { DATABASE_SCHEMA_VERSION } from "./database-upgrade.js";

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

function fixture(oldSchema = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "episode-final-"));
    const file = path.join(dir, "runtime.sqlite");
    if (oldSchema) {
        // 模拟老库：先建基础表再补三列，验证 ensureEpisodeFinalColumns 幂等可用。
        const seed = new DatabaseSync(file);
        seed.exec(`CREATE TABLE canvas_folders(id TEXT PRIMARY KEY,name TEXT,parent_id TEXT,created_at TEXT,is_drama INTEGER DEFAULT 0);
            CREATE TABLE canvas_projects(id TEXT PRIMARY KEY,title TEXT,created_at TEXT,updated_at TEXT);
            CREATE TABLE drama_projects(folder_id TEXT PRIMARY KEY,outline TEXT,description TEXT,cover_storage_key TEXT,tags_json TEXT,updated_at TEXT,shared_asset_canvas_id TEXT,production_plan_json TEXT);
            CREATE TABLE drama_episodes(id TEXT PRIMARY KEY,drama_id TEXT,episode_number INTEGER,title TEXT,synopsis TEXT,full_plot TEXT,canvas_id TEXT,created_at TEXT,updated_at TEXT,source_format TEXT,source_text TEXT,chapter_ids_json TEXT);
            CREATE TABLE episode_productions(episode_id TEXT PRIMARY KEY,revision INTEGER,draft_json TEXT NOT NULL,published_json TEXT,published_version INTEGER DEFAULT 0,updated_at TEXT,archived_at TEXT);
            CREATE TABLE generation_logs(id TEXT PRIMARY KEY,project_id TEXT,status TEXT,platform TEXT,started_at TEXT,created_at TEXT,updated_at TEXT);
            CREATE TABLE source_chapters(id TEXT PRIMARY KEY,drama_id TEXT,chapter_index INTEGER,title TEXT,body TEXT,body_hash TEXT,chars INTEGER,created_at TEXT);
            CREATE TABLE schema_migrations(version INTEGER,applied_at TEXT);`);
        seed.prepare("INSERT INTO schema_migrations VALUES(?,?)").run(DATABASE_SCHEMA_VERSION, '2026-01-01');
        seed.close();
    }
    const db = new BackendDatabase(file);
    db.upsertCanvasFolder({ id: "drama-final", name: "剧目", createdAt: "2026-01-01", isDrama: true });
    db.upsertDramaEpisode({ id: "ep-final", dramaId: "drama-final", episodeNumber: 1, title: "第1集", synopsis: "" });
    return { dir, file, db, close: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

for (const oldSchema of [false, true]) {
    test(oldSchema ? "老库补列后仍可写入成片真值" : "新库有 final_resource/final_stale/subtitle_srt 三列并可双写回读", () => {
        const f = fixture(oldSchema);
        try {
            const columns = f.db.db.prepare("PRAGMA table_info(drama_episodes)").all() as Array<{ name: string }>;
            for (const name of ["final_resource", "final_stale", "subtitle_srt"]) {
                assert.ok(columns.some(c => c.name === name), `应有列 ${name}`);
            }
            const raw = f.db.db.prepare("SELECT final_resource, final_stale, subtitle_srt FROM drama_episodes WHERE id=?").get("ep-final") as Record<string, unknown>;
            assert.equal(raw.final_resource, "");
            assert.equal(raw.final_stale, 0);

            f.db.setEpisodeFinalResource("ep-final", { storageKey: "video:final-1", stale: false, subtitleSrt: "1\n00:00:00,000 --> 00:00:02,000\n你好" });
            const written = f.db.db.prepare("SELECT final_resource, final_stale, subtitle_srt FROM drama_episodes WHERE id=?").get("ep-final") as Record<string, unknown>;
            assert.equal(written.final_resource, "video:final-1");
            assert.equal(written.final_stale, 0);
            assert.match(String(written.subtitle_srt), /你好/);

            // 读取端投影真列；老数据列空时回退制作稿 JSON。
            f.db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,updated_at) VALUES(?,?,?,?,?)")
                .run("ep-final", 1, JSON.stringify({ director: { workflow: { finalResource: { storageKey: "video:old", stale: true, subtitleSrt: "旧稿字幕" } } } }), null, "2026-01-01");
            assert.equal(f.db.getDramaEpisode("ep-final")?.finalResource, "video:final-1", "列非空优先真列");

            f.db.setEpisodeFinalResource("ep-final", { stale: true });
            const stale = f.db.db.prepare("SELECT final_resource, final_stale FROM drama_episodes WHERE id=?").get("ep-final") as Record<string, unknown>;
            assert.equal(stale.final_resource, "video:final-1", "只更新 stale 不应抹掉 storageKey");
            assert.equal(stale.final_stale, 1);

            // 老数据：列空 → 回退制作稿 JSON，不迁移、不写回。
            f.db.upsertDramaEpisode({ id: "ep-legacy", dramaId: "drama-final", episodeNumber: 2, title: "第2集", synopsis: "" });
            f.db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,updated_at) VALUES(?,?,?,?,?)")
                .run("ep-legacy", 1, JSON.stringify({ director: { workflow: { finalResource: { storageKey: "video:legacy", stale: true, subtitleSrt: "旧字幕" } } } }), null, "2026-01-01");
            const legacy = f.db.getDramaEpisode("ep-legacy")!;
            assert.equal(legacy.finalResource, "video:legacy");
            assert.equal(legacy.finalStale, true);
            assert.equal(legacy.subtitleSrt, "旧字幕");
        } finally { f.close(); }
    });
}

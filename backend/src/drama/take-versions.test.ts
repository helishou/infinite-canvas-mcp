/** take 版本库：递增版本、taskId 幂等、adopt 唯一当前、老库补列。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BackendDatabase } from "../db.js";
import { DATABASE_SCHEMA_VERSION } from "../database-upgrade.js";
import { adoptTake, listTakes, recordTake } from "./clip-video-versions.js";

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

function fixture(oldSchema = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "take-versions-"));
    const file = path.join(dir, "runtime.sqlite");
    if (oldSchema) {
        const seed = new DatabaseSync(file);
        seed.exec(`CREATE TABLE clip_video_versions(episode_id TEXT,version INTEGER,clip_id TEXT,segment_id TEXT,title TEXT,storage_key TEXT,duration_ms INTEGER,source TEXT,generation_log_id TEXT,status TEXT,created_at TEXT,updated_at TEXT,PRIMARY KEY(episode_id,version,clip_id));
            CREATE TABLE generation_logs(id TEXT PRIMARY KEY,project_id TEXT,status TEXT,platform TEXT,started_at TEXT,created_at TEXT,updated_at TEXT);
            CREATE TABLE source_chapters(id TEXT PRIMARY KEY,drama_id TEXT,chapter_index INTEGER,title TEXT,body TEXT,body_hash TEXT,chars INTEGER,created_at TEXT);
            CREATE TABLE canvas_folders(id TEXT PRIMARY KEY,name TEXT,parent_id TEXT,created_at TEXT,is_drama INTEGER DEFAULT 0);
            CREATE TABLE canvas_projects(id TEXT PRIMARY KEY,title TEXT,created_at TEXT,updated_at TEXT);
            CREATE TABLE drama_projects(folder_id TEXT PRIMARY KEY,outline TEXT,description TEXT,cover_storage_key TEXT,tags_json TEXT,updated_at TEXT,shared_asset_canvas_id TEXT,production_plan_json TEXT);
            CREATE TABLE drama_episodes(id TEXT PRIMARY KEY,drama_id TEXT,episode_number INTEGER,title TEXT,synopsis TEXT,full_plot TEXT,canvas_id TEXT,created_at TEXT,updated_at TEXT,source_format TEXT,source_text TEXT,chapter_ids_json TEXT);
            CREATE TABLE schema_migrations(version INTEGER,applied_at TEXT);`);
        seed.prepare("INSERT INTO schema_migrations VALUES(?,?)").run(DATABASE_SCHEMA_VERSION, '2026-01-01');
        seed.close();
    }
    const db = new BackendDatabase(file);
    return { dir, db, close: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

for (const oldSchema of [false, true]) {
    test(oldSchema ? "老库补 take 列后仍可记录/采用" : "take 版本递增、taskId 幂等、adopt 唯一当前", () => {
        const f = fixture(oldSchema);
        try {
            const first = recordTake(f.db, { episodeId: "ep1", ownerId: "final:ep1", kind: "final", storageKey: "video:v1", taskId: "t1", durationMs: 9250 });
            assert.deepEqual(first, { version: 1, inserted: true });
            assert.equal(Number((listTakes(f.db, "ep1", "final:ep1", "final")[0] as Record<string, unknown>).duration_ms), 9250, "实测时长按真实毫秒入库");
            const second = recordTake(f.db, { episodeId: "ep1", ownerId: "final:ep1", kind: "final", storageKey: "video:v2", taskId: "t2" });
            assert.equal(second.version, 2);
            const dup = recordTake(f.db, { episodeId: "ep1", ownerId: "final:ep1", kind: "final", storageKey: "video:v2", taskId: "t2" });
            assert.deepEqual(dup, { version: 2, inserted: false }, "同一 taskId 不重复插版本");
            assert.equal(listTakes(f.db, "ep1", "final:ep1", "final").length, 2);

            assert.equal(adoptTake(f.db, "ep1", "final:ep1", "final", 1), true);
            const takes = listTakes(f.db, "ep1", "final:ep1", "final");
            const adopted = takes.filter(row => Number(row.adopted) === 1);
            assert.equal(adopted.length, 1);
            assert.equal(Number(adopted[0].version), 1);
            assert.equal(adoptTake(f.db, "ep1", "final:ep1", "final", 99), false, "不存在的版本拒绝");

            // cast 取：参考图按稳定 assetId 作为 owner，与 final/video 互不串版本。
            const cast = recordTake(f.db, { episodeId: "ep1", ownerId: "asset-hero", kind: "cast", storageKey: "image:hero-v1", taskId: "t-cast" });
            assert.equal(cast.version, 1);
            assert.equal(listTakes(f.db, "ep1", "asset-hero", "cast").length, 1);
            assert.equal(listTakes(f.db, "ep1", "final:ep1", "final").length, 2, "cast 不影响 final 版本序列");
        } finally { f.close(); }
    });
}

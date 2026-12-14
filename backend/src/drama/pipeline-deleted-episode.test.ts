import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BackendDatabase } from "../db.js";
import { DRAMA_PIPELINE_DDL } from "../database-schema.js";
import { DramaPipeline } from "./pipeline.js";
import { PipelineStore } from "./pipeline-store.js";

const DRAMA = "drama-deleted-episode";
const LIVE = "ep-live";
const GONE = "ep-gone";

function tempDb(): { file: string; raw: DatabaseSync; close: () => void } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pipeline-deleted-"));
    const file = path.join(dir, "runtime.sqlite");
    const raw = new DatabaseSync(file);
    raw.exec(DRAMA_PIPELINE_DDL);
    raw.exec("CREATE TABLE drama_episodes (id TEXT PRIMARY KEY, drama_id TEXT, episode_number INTEGER, title TEXT, synopsis TEXT, created_at TEXT, updated_at TEXT)");
    return { file, raw, close: () => { try { raw.close(); } catch { /* already closed */ } try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* open handles on Windows */ } } };
}

function seedJob(raw: DatabaseSync, id: string, episodeId: string, status: string) {
    raw.prepare("INSERT INTO drama_pipeline_jobs (id,drama_id,episode_id,kind,stage,status,priority,attempt,dedupe_key,label,payload_json,attempts_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, DRAMA, episodeId, "text", "script", status, 0, 1, `key-${id}`, "改编拆镜", "{}", "[]", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
}

test("活动状态视图不返回已删除分集的作业，历史仍可原样读取", () => {
    const f = tempDb();
    let store: PipelineStore | undefined;
    try {
        f.raw.prepare("INSERT INTO drama_episodes (id,drama_id,episode_number,title,synopsis,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
            .run(LIVE, DRAMA, 1, "存活集", "", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
        seedJob(f.raw, "job-live", LIVE, "failed");
        seedJob(f.raw, "job-gone", GONE, "failed");
        store = new PipelineStore(f.file);
        const pipeline = new DramaPipeline({ store, token: "t", baseUrl: "http://127.0.0.1:9", resolveTextModel: () => "m", resolveImageModel: () => "m" });

        const all = (pipeline.status(DRAMA).jobs as Array<{ id: string }>).map(j => j.id);
        assert.deepEqual(all.sort(), ["job-gone", "job-live"]);
        const active = (pipeline.status(DRAMA, { excludeMissingEpisodes: true }).jobs as Array<{ id: string }>).map(j => j.id);
        assert.deepEqual(active, ["job-live"], "已删除分集的失败作业不再出现在活动视图");
        assert.equal(store.listJobs(DRAMA).length, 2, "历史行未被删除");
    } finally { store?.close(); f.close(); }
});

test("删除分集时取消在途作业，已失败的作业作为历史保持原状", () => {
    const db = new BackendDatabase(":memory:");
    try {
        db.upsertCanvasFolder({ id: DRAMA, name: "待删剧目", createdAt: "2026-01-01T00:00:00.000Z", isDrama: true });
        db.upsertDramaEpisode({ id: GONE, dramaId: DRAMA, episodeNumber: 1, title: "待删", synopsis: "" });
        const now = "2026-01-01T00:00:00.000Z";
        for (const [id, status] of [["job-queued", "queued"], ["job-running", "running"], ["job-failed", "failed"]] as const) {
            db.db.prepare("INSERT INTO drama_pipeline_jobs (id,drama_id,episode_id,kind,stage,status,priority,attempt,dedupe_key,label,payload_json,attempts_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
                .run(id, DRAMA, GONE, "text", "script", status, 0, 1, `key-${id}`, "改编拆镜", "{}", "[]", now, now);
        }
        assert.equal(db.deleteDramaEpisode(GONE), 1);
        assert.equal(db.getDramaEpisode(GONE), null);
        const rows = db.db.prepare("SELECT id,status,error FROM drama_pipeline_jobs ORDER BY id").all() as Array<{ id: string; status: string; error: string | null }>;
        assert.equal(rows.find(r => r.id === "job-queued")?.status, "canceled");
        assert.equal(rows.find(r => r.id === "job-running")?.status, "canceled");
        assert.equal(rows.find(r => r.id === "job-running")?.error, "EPISODE_DELETED");
        const failed = rows.find(r => r.id === "job-failed");
        assert.equal(failed?.status, "failed", "历史失败不改语义、不删除");
        assert.equal(failed?.error, null);
    } finally { db.close(); }
});

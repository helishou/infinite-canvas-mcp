import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { BackendDatabase } from "./db.js";

/** 剧目删除必须连没有外键的历史表一起清掉，否则目录/队列会留下孤儿记录、画布会被本地缓存复活。 */
test("deleteDramaProject 清掉画布、原文、生成日志与任务", (context) => {
    const directory = mkdtempSync(path.join(tmpdir(), "drama-delete-"));
    const db = new BackendDatabase(path.join(directory, "runtime.sqlite"));
    context.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
    db.upsertCanvasFolder({ id: "drama-del", name: "剧目", createdAt: "2026-01-01", isDrama: true });
    db.createCanvasProject({ id: "canvas-del", title: "画布", nodes: [], connections: [], createdAt: "2026-01-01", updatedAt: "2026-01-01", chatSessions: [], activeChatId: null, backgroundMode: "lines", showImageInfo: false, globalPrompt: "", viewport: { x: 0, y: 0, k: 1 } } as never);
    db.upsertDramaEpisode({ id: "ep-del", dramaId: "drama-del", episodeNumber: 1, title: "第1集", synopsis: "", canvasId: "canvas-del" });
    const raw = db["db"];
    const now = "2026-01-01T00:00:00.000Z";
    raw.prepare("INSERT INTO generation_logs (id,project_id,status,platform,source,started_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .run("log-del", "canvas-del", "succeeded", "local", "pipeline", now, now, now);
    raw.prepare("INSERT INTO tasks (id,kind,status,input_json,params_json,created_at,updated_at,project_id) VALUES (?,?,?,?,?,?,?,?)")
        .run("task-del", "text", "succeeded", "{}", "{}", now, now, "canvas-del");
    raw.prepare("INSERT INTO source_chapters (id,drama_id,chapter_index,title,body,body_hash,chars,created_at,source_format,revision,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .run("chapter-del", "drama-del", 1, "第一章", "正文", "hash", 2, now, "novel", 1, now);
    raw.prepare("INSERT INTO mcp_observability_events (id,session_id,trace_id,event,tool,project_id,created_at) VALUES (?,?,?,?,?,?,?)")
        .run("obs-del", "session", "trace", "tool", "read", "canvas-del", now);
    raw.prepare("INSERT INTO drama_asset_adoptions_legacy_archive (id,approved_id,episode_id,target_asset_id,expected_revision,status,updated_at) VALUES (?,?,?,?,?,?,?)")
        .run("adopt-del", "approved", "ep-del", "asset", 1, "approved", now);
    assert.equal(db.isDramaProject("drama-del"), true);

    assert.equal(db.deleteDramaProject("drama-del"), 1);
    assert.equal(db.isDramaProject("drama-del"), false);
    const count = (table: string, where: string, ...args: unknown[]) =>
        Number((raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(...args) as { n: number }).n);
    assert.equal(count("canvas_projects", "id=?", "canvas-del"), 0);
    assert.equal(count("canvas_nodes", "project_id=?", "canvas-del"), 0);
    assert.equal(count("generation_logs", "project_id=?", "canvas-del"), 0, "生成日志随画布删除");
    assert.equal(count("tasks", "project_id=?", "canvas-del"), 0, "任务随画布删除");
    assert.equal(count("source_chapters", "drama_id=?", "drama-del"), 0, "原文章节随剧目删除");
    assert.equal(count("mcp_observability_events", "project_id=?", "canvas-del"), 0, "观测记录随画布删除");
    assert.equal(count("drama_asset_adoptions_legacy_archive", "episode_id=?", "ep-del"), 0, "改编前采纳记录随分集删除");
});

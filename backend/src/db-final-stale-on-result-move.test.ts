/** 成片换件核对：段重跑换件后 final_stale 点亮；同 key / 无清单 / 非本集不误标。 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BackendDatabase } from "./db.js";

type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供，项目自身不需要该依赖
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}

function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "final-stale-move-"));
    const file = path.join(dir, "runtime.sqlite");
    const db = new BackendDatabase(file);
    db.upsertCanvasFolder({ id: "drama-fs", name: "剧目", createdAt: "2026-01-01", isDrama: true });
    db.db.prepare("INSERT INTO canvas_projects(id,data_json,updated_at,node_count,connection_count,nodes_present,connections_present) VALUES('proj-fs','{}','2026-01-01',0,0,0,0)").run();
    db.upsertDramaEpisode({ id: "ep-fs", dramaId: "drama-fs", episodeNumber: 1, title: "第1集", synopsis: "", canvasId: "proj-fs" });
    const draft = {
        director: {
            workflow: {
                finalResource: {
                    storageKey: "video:final-x",
                    stale: false,
                    clipManifest: { version: 1, clips: [
                        { targetId: "clip-t1", segmentId: "clip-s1", storageKey: "video:old-1", duration: 10 },
                        { targetId: "clip-t2", segmentId: "clip-s2", storageKey: "video:old-2", duration: 10 },
                    ] },
                },
            },
        },
    };
    db.db.prepare("INSERT INTO episode_productions(episode_id,revision,draft_json,published_json,updated_at) VALUES(?,1,?,?,'now')")
        .run("ep-fs", JSON.stringify(draft), "{}");
    return { dir, db, close: () => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test("段换件后清单仍指旧 key → 点亮 final_stale", () => {
    const f = fixture();
    try {
        const moved = f.db.markFinalStaleOnResultMove("proj-fs", "clip-s1", "video:new-1");
        assert.equal(moved, true);
        assert.equal(f.db.getDramaEpisode("ep-fs")?.finalStale, true);
    } finally { f.close(); }
});

test("换件 key 与清单一致 → 不标过期", () => {
    const f = fixture();
    try {
        assert.equal(f.db.markFinalStaleOnResultMove("proj-fs", "clip-s1", "video:old-1"), false);
        assert.equal(f.db.getDramaEpisode("ep-fs")?.finalStale, false);
    } finally { f.close(); }
});

test("segment 不在清单 / 无成片清单 / 非本集画布 → 不标过期", () => {
    const f = fixture();
    try {
        assert.equal(f.db.markFinalStaleOnResultMove("proj-fs", "clip-unknown", "video:new-x"), false);
        assert.equal(f.db.markFinalStaleOnResultMove("proj-other", "clip-s1", "video:new-1"), false);
        assert.equal(f.db.markFinalStaleOnResultMove("proj-fs", "", "video:new-1"), false);
        assert.equal(f.db.getDramaEpisode("ep-fs")?.finalStale, false);
    } finally { f.close(); }
});

test("targetId 命中也核对（manifest 双键形态）", () => {
    const f = fixture();
    try {
        assert.equal(f.db.markFinalStaleOnResultMove("proj-fs", "clip-t2", "video:new-2"), true);
    } finally { f.close(); }
});
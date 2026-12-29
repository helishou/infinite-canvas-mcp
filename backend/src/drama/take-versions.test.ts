/** take 版本库：递增版本、taskId 幂等、adopt 唯一当前、老库补列。 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BackendDatabase } from "../db.js";
import { DATABASE_SCHEMA_VERSION } from "../database-upgrade.js";
import { adoptTake, adoptTakeAsCanvasSelection, listTakes, recordTake, recordClipVideoVersions, readClipVideoVersions, countClipVideoVersions } from "./clip-video-versions.js";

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

test("takes are not publish snapshots, and a physical key collision preserves the existing row", () => {
    const f = fixture();
    try {
        const { db } = f;
        const release = { clipId: "clip", segmentId: "physical", title: "Clip", storageKey: "video:published",
            durationMs: 4000, source: null, generationLogId: null, status: "success" };
        recordTake(db, { episodeId: "ep", ownerId: "clip", kind: "video", storageKey: "video:take" });
        recordTake(db, { episodeId: "ep", ownerId: "character", kind: "cast", storageKey: "image:reference", taskId: "cast" });
        recordTake(db, { episodeId: "ep", ownerId: "final", kind: "final", storageKey: "video:episode", taskId: "final" });
        assert.equal(adoptTake(db, "ep", "clip", "video", 1), true);
        const take = listTakes(db, "ep", "clip", "video");
        assert.equal(recordClipVideoVersions(db, "ep", 1, [release, { ...release, clipId: "other" }]), 1);
        assert.deepEqual(listTakes(db, "ep", "clip", "video"), take);
        assert.equal(recordClipVideoVersions(db, "ep", 2, [release]), 1);
        assert.equal(recordClipVideoVersions(db, "ep", 2, [{ ...release, storageKey: "video:later-change" }]), 0);
        assert.deepEqual([...countClipVideoVersions(db, "ep")], [[1, 1], [2, 1]]);
        const history = readClipVideoVersions(db, "ep", [1, 2]);
        assert.deepEqual(history.get(1)?.map(row => row.clipId), ["other"]);
        assert.deepEqual(history.get(2), [release]);
        assert.equal(adoptTake(db, "ep", "clip", "video", 2), false);
        assert.deepEqual(listTakes(db, "ep", "clip", "video"), take);
        assert.deepEqual(recordTake(db, { episodeId: "ep", ownerId: "clip", kind: "video", storageKey: "video:next" }),
            { version: 3, inserted: true });
        assert.equal(adoptTake(db, "ep", "clip", "video", 3), true);
        assert.deepEqual(readClipVideoVersions(db, "ep", [2]).get(2), [release]);
    } finally { f.close(); }
});


test("采纳局部修正 take 会同步画布正式选片，而不是只改 adopted 标记", () => {
    const f = fixture();
    try {
        const { db } = f;
        const filePath = path.join(f.dir, "fixed.mp4");
        const bytes = Buffer.from("audio-fixed-video-bytes");
        fs.writeFileSync(filePath, bytes);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        db.db.prepare("INSERT INTO media_files(storage_key,file_path,mime_type,file_size,sha256,created_at) VALUES(?,?,?,?,?,?)")
            .run("video:fixed", filePath, "video/mp4", bytes.length, sha256, "2026-01-01T00:00:00.000Z");
        db.db.prepare("INSERT INTO canvas_projects(id,data_json,updated_at,node_count,connection_count,nodes_present,connections_present) VALUES(?,?,?,?,?,?,?)")
            .run("canvas", JSON.stringify({ id: "canvas", revision: 1 }), "2026-01-01", 1, 0, 1, 0);
        db.db.prepare("INSERT INTO canvas_folders(id,name,created_at) VALUES(?,?,?)")
            .run("d", "Drama", "2026-01-01");
        db.db.prepare("INSERT INTO drama_projects(folder_id,outline,description,tags_json,updated_at) VALUES(?,?,?,?,?)")
            .run("d", "", "", "[]", "2026-01-01");
        db.db.prepare("INSERT INTO drama_episodes(id,drama_id,episode_number,title,canvas_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
            .run("ep", "d", 1, "Episode", "canvas", "2026-01-01", "2026-01-01");
        const node = { id: "h3", type: "minimax-h3:video", title: "H3", position: { x: 0, y: 0 },
            metadata: { productionOwnerKind: "episode", productionOwnerId: "ep", segments: [{
                id: "phys", title: "Clip", duration: 15, status: "success", resultStorageKey: "video:old",
                results: [{ url: "/media/video%3Aold", storageKey: "video:old" }],
                productionClipProjection: { targetId: "clip-1", sourceHash: "h" },
            }] } };
        db.db.prepare("INSERT INTO canvas_nodes(project_id,node_id,ordinal,node_json) VALUES(?,?,?,?)")
            .run("canvas", "h3", 0, JSON.stringify(node));
        const applied: Array<Record<string, unknown>> = [];
        db.applyCanvasProjectOperations = ((_id: string, _rev: number | undefined, ops: Array<Record<string, unknown>>) => {
            applied.push(...ops);
            for (const op of ops) {
                const patch = op.patch as Record<string, unknown> | undefined;
                if (!patch?.resultStorageKey) continue;
                node.metadata.segments[0].resultStorageKey = patch.resultStorageKey;
                node.metadata.segments[0].archivedResultOrigin = patch.archivedResultOrigin;
                db.db.prepare("UPDATE canvas_nodes SET node_json=? WHERE project_id=? AND node_id=?")
                    .run(JSON.stringify(node), "canvas", "h3");
            }
            return { revision: 2 };
        }) as never;
        const take = recordTake(db, { episodeId: "ep", ownerId: "clip-1", kind: "video", storageKey: "video:fixed", sha256 });
        const result = adoptTakeAsCanvasSelection(db, { episodeId: "ep", ownerId: "clip-1", kind: "video", version: take.version });
        assert.equal(result.changed, true);
        assert.equal(result.storageKey, "video:fixed");
        assert.equal(applied.length, 1);
        assert.equal(applied[0].type, "update_h3_segment");
        assert.equal(applied[0].nodeId, "h3");
        assert.equal(applied[0].segmentId, "phys");
        const patch = applied[0].patch as Record<string, unknown>;
        assert.equal(patch.resultStorageKey, "video:fixed");
        assert.equal((patch.archivedResultOrigin as Record<string, unknown>).storageKey, "video:fixed");
        assert.equal(Number(listTakes(db, "ep", "clip-1", "video").find(row => Number(row.adopted) === 1)?.version), take.version);
        const repeat = adoptTakeAsCanvasSelection(db, { episodeId: "ep", ownerId: "clip-1", kind: "video", version: take.version });
        assert.equal(repeat.changed, false, "同一版本重复采纳不重复写画布");
        assert.equal(applied.length, 1);
    } finally { f.close(); }
});

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { directorProductionSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { h3Prompt } from "../../tests/h3-prompt.js";
import { readRawProject } from "../stores/canvas-project-storage.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { migrationCanvasPreservationIssues } from "./director-source-migration.js";
import { directorHash } from "./director.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { EpisodeProductionRunner } from "./production-runner.js";
import { EpisodeProductionService } from "./production.js";

const SOURCE = { version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
    scene_registry: [{ id: "room", name: "Room" }], script_scenes: [{ id: "entry", scene_id: "room", scene_name: "Visit", text: "Arrival", beat_ids: ["b1"] }],
    subject_registry: [], asset_plan: [],
    shots: [{ id: "s", title: "Visitor", scene_id: "room", timeline_id: "main", story_beat_ids: ["b1"], story_order: 0, duration_frames: 120, visual: "Enter", camera: "static" }],
    segments: [{ id: "c", timeline_id: "main", shot_ids: ["s"], mode: "Ref2VA" }],
    ledger: { contract_version: 2, facts: [], timelines: [{ id: "main", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] } };

async function setup(t: test.TestContext, options: { legacy?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "director-migration-"));
    const db = new BackendDatabase(join(dir, "db.sqlite")), events = new BackendEventBus();
    const service = new EpisodeProductionService(db, events, dir, false, () => {});
    t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    db.upsertCanvasFolder({ id: "drama", name: "Drama", createdAt: new Date().toISOString(), isDrama: true });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "" });
    const projectId = ensureProductionCanvas(db, "episode", "ep").project.id;
    const source = structuredClone(SOURCE);
    const director = directorProductionSchema.parse({ schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "test" },
        source, sourceHash: directorHash(source), assets: {}, shotInputs: { s: { assetIds: [], keyframePolicy: "none" } }, modules: {}, artifacts: [], boundaries: [], unresolved: [], workflow: {}, executionAuthorized: false });
    const seeded = await service.edit("ep", { operationId: "init", expectedRevision: 0, ops: [{ type: "set_director_production", director }] });
    const runner = new EpisodeProductionRunner(service, createStores(db), {} as CanvasGenerationService);
    const ready = await runner.prepareTargets("ep", seeded.revision, ["segment:c"], "prepare");
    const { nodeId, segmentId } = ready.draft.clipGroups.find(group => group.id === "c")!;
    const prompt = h3Prompt("A visitor enters the room.");
    const refs = ["one", "two"].map(id => ({ id, assetId: id, storageKey: "image:" + id, mediaType: "image", usage: "reference", enabled: true }));
    const rev = Number(db.getCanvasProject(projectId)!.revision);
    db.applyCanvasProjectOperations(projectId, rev, [{
        type: "update_h3_segment", nodeId: nodeId!, segmentId: segmentId!,
        patch: { prompt, referenceBindings: refs, referenceOrder: ["one", "two"], resultStorageKey: "video:take-1", results: [{ storageKey: "video:take-1", generationLogId: "g1" }], generationLogId: "g1" },
    }], { operationId: "seed-clip", runtimeWrite: true });

    const projected = service.get("ep");
    if (options.legacy) {
        const legacyDraft = structuredClone(projected.draft) as any;
        legacyDraft.director.source.version = "2.0" as any;
        legacyDraft.director.sourceHash = directorHash(legacyDraft.director.source);
        db.db.prepare("UPDATE episode_productions SET draft_json=?, published_json=NULL, published_version=0 WHERE episode_id='ep'").run(JSON.stringify(legacyDraft));
    } else {
        const mirrored = structuredClone(projected.draft);
        db.db.prepare("UPDATE episode_productions SET draft_json=?, published_json=?, published_version=1 WHERE episode_id='ep'")
            .run(JSON.stringify(mirrored), JSON.stringify(structuredClone(mirrored)));
    }
    const prodRow = () => db.db.prepare("SELECT revision, draft_json, published_json, published_version, updated_at, archived_at FROM episode_productions WHERE episode_id='ep'").get() as Record<string, any>;
    const canvasRaw = () => JSON.parse(JSON.stringify(readRawProject(db.db, projectId)));
    const canvas = () => db.getCanvasProject(projectId)!;
    const clip = () => (canvas().nodes as any[]).find(node => node.id === nodeId)!.metadata.segments.find((item: any) => item.id === segmentId);
    const journalRows = () => db.db.prepare("SELECT * FROM director_source_migrations WHERE owner_kind='episode' AND owner_id='ep' ORDER BY created_at").all() as Array<Record<string, any>>;
    const versionRows = () => db.db.prepare("SELECT version, snapshot_json FROM episode_production_versions WHERE episode_id='ep' ORDER BY version").all() as Array<Record<string, any>>;
    const { revision: revision0 } = prodRow();
    return { dir, db, events, service, projectId, nodeId: nodeId!, segmentId: segmentId!, prompt, refs, prodRow, canvasRaw, canvas, clip, journalRows, versionRows, revision0: Number(revision0), canvasRevision0: Number(canvas().revision) };
}

test("混合稿去重走统一事务：基线校验、快照台账、H3/参考保持、幂等回放、逐段回读、回滚不倒退版本", async t => {
    const f = await setup(t);
    const beforeProd = f.prodRow();
    const beforeCanvasRaw = f.canvasRaw();
    const beforeVersions = f.versionRows();
    const beforeLayout = f.db.db.prepare("SELECT plan_json FROM production_layout_plans WHERE project_id=?").get(f.projectId) as any;
    const beforeNodes = (f.canvas().nodes as any[]).length;
    const beforeSegments = (f.canvas().nodes as any[]).flatMap((node: any) => node.metadata?.segments || []).length;
    const tasksBefore = Number((f.db.db.prepare("SELECT COUNT(*) AS c FROM tasks").get() as any).c);

    const migrated = f.service.applySingleSourceStorage("ep", f.revision0, "migrate-mixed", { expectedCanvasRevision: f.canvasRevision0 });
    assert.equal(migrated.revision, f.revision0 + 1);
    assert.equal(migrated.storageFormat, "v2-single-source");
    const storedAfter = JSON.parse(f.prodRow().draft_json);
    for (const field of ["scenes", "shots", "clipGroups"]) assert.equal(Object.hasOwn(storedAfter, field), false);
    assert.equal(Object.hasOwn(JSON.parse(f.prodRow().published_json), "shots"), false, "发布稿旧镜像也随同一次事务清除");

    // H3 节点/Clip、提示词、参考身份与已选视频在迁移后保持。
    assert.equal((f.canvas().nodes as any[]).length, beforeNodes);
    assert.equal((f.canvas().nodes as any[]).flatMap((node: any) => node.metadata?.segments || []).length, beforeSegments);
    assert.equal(f.clip().prompt, f.prompt);
    assert.deepEqual(f.clip().referenceOrder, ["one", "two"]);
    assert.deepEqual(f.clip().referenceBindings.map((item: any) => [item.id, item.storageKey]), [["one", "image:one"], ["two", "image:two"]]);
    assert.equal(f.clip().resultStorageKey, "video:take-1");
    assert.equal(Number((f.db.db.prepare("SELECT COUNT(*) AS c FROM tasks").get() as any).c), tasksBefore, "迁移不派生成任务");
    assert.deepEqual(f.versionRows(), beforeVersions, "历史版本快照原样保留");

    const journal = f.journalRows();
    assert.equal(journal.length, 1);
    assert.equal(journal[0].operation_id, "migrate-mixed");
    assert.equal(journal[0].mode, "dedupe_mirror");
    assert.equal(journal[0].source_revision, f.revision0);
    assert.equal(journal[0].result_revision, f.revision0 + 1);
    assert.equal(journal[0].canvas_revision, f.canvasRevision0);
    assert.equal(Number(journal[0].result_canvas_revision), Number(f.canvas().revision));
    assert.equal(journal[0].status, "applied");
    const beforeSnapshot = JSON.parse(journal[0].before_snapshot_json);
    assert.equal(beforeSnapshot.production.revision, f.revision0);
    assert.equal(beforeSnapshot.canvas.projectId, f.projectId);
    assert.equal(beforeSnapshot.canvas.revision, f.canvasRevision0);
    assert.equal(beforeSnapshot.layoutPlan, beforeLayout.plan_json);

    const readback = f.service.readbackDirectorSourceStorage("ep");
    assert.equal(readback.format, "unified");
    assert.deepEqual(readback.issues, []);
    assert.equal(readback.segments.length, 1);
    assert.equal(readback.segments[0].segmentId, "c");
    assert.deepEqual(readback.segments[0].shotIds, ["s"]);
    assert.equal(readback.segments[0].canvasBound, true);
    assert.equal(readback.segments[0].promptSha256, crypto.createHash("sha256").update(f.prompt).digest("hex"));
    assert.equal(readback.segments[0].selectedVideoStorageKey, "video:take-1");
    assert.deepEqual(readback.segments[0].referenceIds, ["one", "two"]);

    // 同一迁移重复提交返回原回执，不能再建节点/段/任务，也不再写台账。
    const canvasAfterMigrate = f.canvasRaw();
    const replay = f.service.applySingleSourceStorage("ep", f.revision0, "migrate-mixed", { expectedCanvasRevision: f.canvasRevision0 });
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, migrated.revision);
    assert.deepEqual(f.canvasRaw(), canvasAfterMigrate);
    assert.equal(f.journalRows().length, 1);
    assert.throws(() => f.service.applySingleSourceStorage("ep", f.revision0, "migrate-mixed", { expectedCanvasRevision: f.canvasRevision0 + 1 }), /operationId|IDEMPOTENCY/);

    const rolledBack = f.service.rollbackDirectorSourceStorage("ep", "migrate-mixed");
    const canvasUnchanged = JSON.stringify(beforeCanvasRaw) === JSON.stringify(canvasAfterMigrate);
    if (canvasUnchanged) {
        assert.deepEqual(rolledBack, { ok: true, mode: "direct_restore", operationId: "migrate-mixed", revision: migrated.revision + 1, canvasRevision: f.canvasRevision0 });
        assert.equal(f.prodRow().draft_json, beforeProd.draft_json);
        assert.equal(f.prodRow().published_json, beforeProd.published_json);
        assert.deepEqual(f.canvasRaw(), beforeCanvasRaw);
        assert.equal(f.journalRows()[0].status, "rolled_back");
        assert.equal(f.service.rollbackDirectorSourceStorage("ep", "migrate-mixed").mode, "already_rolled_back");
        assert.throws(() => f.service.applySingleSourceStorage("ep", migrated.revision + 1, "migrate-mixed", { expectedCanvasRevision: f.canvasRevision0 }), /ALREADY_ROLLED_BACK/);
    } else {
        assert.equal(rolledBack.mode, "recovery_copy");
        assert.deepEqual(f.canvasRaw(), canvasAfterMigrate, "不倒退有变化的画布或丢弃协作批次");
        assert.equal(f.prodRow().revision, migrated.revision);
        assert.equal(f.journalRows()[0].status, "applied");
    }
    assert.deepEqual(f.versionRows(), beforeVersions);
    assert.ok(f.db.db.prepare("SELECT 1 FROM production_operation_keys WHERE operation_id='migrate-mixed'").get());
});

test("迁移提交前同时校验制作稿与画布基线；提交中途失败整次回滚（含画布与台账）", async t => {
    const f = await setup(t);
    const beforeProd = f.prodRow();
    const beforeCanvas = f.canvasRaw();
    assert.throws(() => f.service.applySingleSourceStorage("ep", f.revision0, "omitted-canvas"), /CANVAS_BASELINE_REQUIRED/);
    assert.throws(() => f.service.applySingleSourceStorage("ep", f.revision0, "null-canvas", { expectedCanvasRevision: null }), /CANVAS_REVISION_CHANGED/);
    assert.throws(
        () => f.service.applySingleSourceStorage("ep", f.revision0, "stale-canvas", { expectedCanvasRevision: f.canvasRevision0 + 1 }),
        /CANVAS_REVISION_CHANGED/,
    );
    assert.deepEqual(f.prodRow(), beforeProd);
    assert.deepEqual(f.canvasRaw(), beforeCanvas);
    assert.equal(f.journalRows().length, 0);

    f.db.db.exec("CREATE TEMP TRIGGER fail_journal BEFORE INSERT ON director_source_migrations WHEN NEW.operation_id='late-fail' BEGIN SELECT RAISE(ABORT, 'simulated journal failure'); END");
    assert.throws(() => f.service.applySingleSourceStorage("ep", f.revision0, "late-fail", { expectedCanvasRevision: f.canvasRevision0 }), /simulated journal failure/);
    assert.deepEqual(f.prodRow(), beforeProd, "晚到失败必须回滚制作稿行");
    assert.deepEqual(f.canvasRaw(), beforeCanvas, "晚到失败必须回滚画布投影/参考与历史");
    assert.equal(f.journalRows().length, 0);
    assert.equal((f.db.db.prepare("SELECT COUNT(*) AS c FROM episode_production_operations WHERE operation_id='late-fail'").get() as any).c, 0);
    assert.equal((f.db.db.prepare("SELECT COUNT(*) AS c FROM production_operation_keys WHERE operation_id='late-fail'").get() as any).c, 0);

    f.db.db.exec("DROP TRIGGER temp.fail_journal");
    const applied = f.service.applySingleSourceStorage("ep", f.revision0, "late-fail", { expectedCanvasRevision: f.canvasRevision0 });
    assert.equal(applied.revision, f.revision0 + 1);
    assert.equal(f.journalRows().length, 1);
});

test("旧版纯旧稿经 prepared v2 source 迁移：原子提交+快照台账+回读；后续编辑后回滚不改最新版，只生成冲突对照恢复副本", async t => {
    const f = await setup(t, { legacy: true });
    assert.throws(() => f.service.get("ep"), /UNSUPPORTED_PRODUCTION_FORMAT|旧版 Acheng/);
    const beforeProd = f.prodRow();
    const beforeCanvas = f.canvasRaw();
    const beforeVersions = f.versionRows();
    const prepared = structuredClone(SOURCE) as any;
    prepared.shots[0].visual = "Migrated visual";
    const migrated = await f.service.migrateDirectorSourceStorage("ep", {
        operationId: "migrate-legacy", expectedRevision: f.revision0, expectedCanvasRevision: f.canvasRevision0, source: prepared,
    });
    assert.equal(migrated.migrationMode, "legacy_to_v2_source");
    assert.equal(migrated.revision, f.revision0 + 1);
    const stored = JSON.parse(f.prodRow().draft_json);
    assert.equal(stored.director.source.version, 2);
    for (const field of ["scenes", "shots", "clipGroups"]) assert.equal(Object.hasOwn(stored, field), false);
    assert.equal(f.clip().prompt, f.prompt, "legacy 迁移不得覆盖已有人工 Clip 正文");
    assert.equal(f.clip().resultStorageKey, "video:take-1");
    assert.deepEqual(f.versionRows(), beforeVersions);
    const journal = f.journalRows();
    assert.equal(journal.length, 1);
    assert.equal(journal[0].mode, "legacy_to_v2_source");
    const readback = f.service.readbackDirectorSourceStorage("ep");
    assert.equal(readback.format, "unified");
    assert.deepEqual(readback.issues, []);
    assert.equal(readback.segments[0].canvasBound, true);
    const replay = await f.service.migrateDirectorSourceStorage("ep", {
        operationId: "migrate-legacy", expectedRevision: f.revision0, expectedCanvasRevision: f.canvasRevision0, source: prepared,
    });
    assert.equal(replay.replayed, true);
    assert.equal(f.journalRows().length, 1);

    // 迁移后有人继续工作：修改了迁移同时改过的镜头 visual（同字段冲突）。
    const later = await f.service.edit("ep", { operationId: "later-edit", expectedRevision: migrated.revision, ops: [{ type: "patch_director_source", entity: "shot", id: "s", patch: { visual: "User later visual" } }] });
    assert.equal(later.revision, migrated.revision + 1);
    const liveProd = f.prodRow(), liveCanvas = f.canvasRaw();
    const rollback = f.service.rollbackDirectorSourceStorage("ep", "migrate-legacy");
    assert.equal(rollback.mode, "recovery_copy");
    assert.equal(rollback.mode === "recovery_copy" && rollback.reason, "subsequent_edits");
    assert.equal(rollback.productionChanged, true);
    assert.deepEqual(f.prodRow(), liveProd, "后续编辑后回滚不得覆盖最新制作稿");
    assert.deepEqual(f.canvasRaw(), liveCanvas, "后续编辑后回滚不得覆盖最新画布");
    assert.equal(f.journalRows()[0].status, "applied", "未执行直接回滚，台账保持 applied");
    assert.ok(rollback.recovery.draft.conflicts.some(item => item.path === "director.source.shots[0].visual"), JSON.stringify(rollback.recovery.draft.conflicts));
    const copy = rollback.recovery.draft.recoveryCopy as any;
    assert.equal(copy.director.source.shots[0].visual, "User later visual", "同字段冲突保留最新编辑");
    assert.equal(copy.director.source.version, "2.0", "迁移单独改过且之后无人触碰的字段在恢复副本中还原为基线");
    assert.ok(Array.isArray(copy.shots), "基线中被迁移删掉的镜像在恢复副本中还原");
    assert.ok(rollback.recovery.draft.restoredPaths.includes("director.source.version"));
    assert.ok(!rollback.recovery.draft.restoredPaths.includes("director.source.shots[0].visual"));
});

test("运行中的 Clip 阻止迁移，失败不留下台账或回执", async t => {
    const f = await setup(t);
    const patch = { type: "update_h3_segment" as const, nodeId: f.nodeId, segmentId: f.segmentId,
        patch: { status: "loading", runtimeTaskId: "unknown-task" } };
    f.db.applyCanvasProjectOperations(f.projectId, f.canvasRevision0, [patch], { runtimeWrite: true });
    const rev = Number(f.canvas().revision), before = f.prodRow();
    assert.throws(() => f.service.applySingleSourceStorage("ep", f.revision0, "busy", { expectedCanvasRevision: rev }), /MIGRATION_TARGET_BUSY/);
    assert.deepEqual(f.prodRow(), before);
    assert.equal(f.journalRows().length, 0);
});

test("同 revision 有新回执时也只能恢复到副本；老台账无完整基线亦如此", async t => {
    const f = await setup(t);
    const migrated = f.service.applySingleSourceStorage("ep", f.revision0, "migration", { expectedCanvasRevision: f.canvasRevision0 });
    f.db.db.prepare("INSERT INTO production_operation_keys(owner_kind,owner_id,operation_id,request_hash,committed_revision,created_at) VALUES ('episode','ep','later-noop','noop',?,?)").run(migrated.revision, migrated.updatedAt);
    const before = f.prodRow();
    const recovery = f.service.rollbackDirectorSourceStorage("ep", "migration");
    assert.equal(recovery.mode, "recovery_copy");
    assert.equal(recovery.reason, "subsequent_edits");
    assert.equal(recovery.productionChanged, true);
    assert.deepEqual(f.prodRow(), before);
    f.db.db.prepare("UPDATE director_source_migrations SET after_snapshot_json=json_remove(after_snapshot_json,'$.productionFence','$.canvasFence')").run();
    const old = f.service.rollbackDirectorSourceStorage("ep", "migration");
    assert.equal(old.mode, "recovery_copy");
    assert.equal(old.reason, "baseline_unverified");
    assert.deepEqual(f.prodRow(), before);
});

test("迁移保护识别选中 take、重复绑定和 Clip 节点变化", () => {
    const clip = (storageKey: string) => ({ id: "clip", productionClipProjection: { targetId: "c" }, resultStorageKey: storageKey, results: [{ storageKey }] });
    const canvas = (clips: unknown[], id = "node") => ({ nodes: [{ id, metadata: { segments: clips } }] });
    const original = canvas([clip("video:a")]);
    assert.deepEqual(migrationCanvasPreservationIssues(original, original), []);
    assert.deepEqual(migrationCanvasPreservationIssues(original, canvas([clip("video:b")])), ["CLIP_SELECTED_VIDEO_CHANGED: c"]);
    assert.deepEqual(migrationCanvasPreservationIssues(original, canvas([clip("video:a"), clip("video:a")])), ["CLIP_TARGET_DUPLICATE: c"]);
    assert.deepEqual(migrationCanvasPreservationIssues(original, canvas([clip("video:a")], "elsewhere")), ["CLIP_LOCATION_CHANGED: c"]);
});

test("旧库迁移台账主键升级为 (owner_kind, owner_id, operation_id)，保留已有回执且落库不再报 ON CONFLICT", async t => {
    const dir = mkdtempSync(join(tmpdir(), "director-migration-ledger-"));
    const file = join(dir, "db.sqlite");
    new BackendDatabase(file).close();
    const raw = new DatabaseSync(file);
    raw.exec("DROP TABLE director_source_migrations");
    raw.exec(`CREATE TABLE director_source_migrations (
        operation_id TEXT PRIMARY KEY,
        owner_kind TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        source_revision INTEGER NOT NULL,
        result_revision INTEGER NOT NULL,
        canvas_id TEXT,
        canvas_revision INTEGER,
        result_canvas_revision INTEGER,
        before_snapshot_json TEXT NOT NULL,
        after_snapshot_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'applied',
        created_at TEXT NOT NULL,
        rolled_back_at TEXT
    )`);
    raw.prepare(`INSERT INTO director_source_migrations (operation_id, owner_kind, owner_id, mode, source_revision, result_revision, before_snapshot_json, after_snapshot_json, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run("legacy-op", "episode", "ep", "dedupe_mirror", 1, 2, "{}", "{}", "applied", "2026-01-01T00:00:00.000Z");
    raw.close();
    const db = new BackendDatabase(file);
    t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    const pk = (db.db.prepare("PRAGMA table_info(director_source_migrations)").all() as Array<{ name: string; pk: number }>)
        .filter(column => Number(column.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map(column => column.name);
    assert.deepEqual(pk, ["owner_kind", "owner_id", "operation_id"]);
    assert.equal((db.db.prepare("SELECT mode FROM director_source_migrations WHERE operation_id='legacy-op'").get() as any).mode, "dedupe_mirror", "旧回执保留");
    db.db.prepare(`INSERT INTO director_source_migrations (operation_id, owner_kind, owner_id, mode, source_revision, result_revision, before_snapshot_json, after_snapshot_json, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(owner_kind, owner_id, operation_id) DO UPDATE SET mode=excluded.mode`)
        .run("rehearsal-op", "episode", "ep", "dedupe_mirror", 1, 2, "{}", "{}", "applied", "2026-01-02T00:00:00.000Z");
    assert.equal((db.db.prepare("SELECT COUNT(*) AS c FROM director_source_migrations").get() as any).c, 2);
});

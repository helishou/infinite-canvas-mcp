import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "./production.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { directorHash, projectDirector, promptHash, withoutDirectorProjection } from "./director.js";
import { buildDirectorSourceStorageReport } from "../maintenance/director-source-report.js";
import { classifyDirectorStorageRow } from "./director-storage-inspection.js";
import { emptyEpisodeProduction, type DirectorProduction } from "@basketikun/canvas-agent/drama/production-contract";

function fixture(t: test.TestContext) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "director-source-report-"));
    const file = path.join(directory, "db.sqlite"), db = new BackendDatabase(file);
    db.upsertCanvasFolder({ id: "drama", name: "Drama", createdAt: new Date().toISOString(), isDrama: true });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "" });
    db.upsertDramaEpisode({ id: "ep2", dramaId: "drama", episodeNumber: 2, title: "Episode 2", synopsis: "" });
    db.upsertDramaEpisode({ id: "ep3", dramaId: "drama", episodeNumber: 3, title: "Episode 3", synopsis: "" });
    const episode = new EpisodeProductionService(db, undefined, directory, false, () => {});
    t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    return { db, episode, directory, file };
}

function director(): DirectorProduction {
    const source = { version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, style_policy: "waived", style_policy_reason: "one existing identity reference",
        subject_registry: [], character_registry: [], scene_registry: [{ id: "room", name: "Room" }], script_scenes: [{ id: "morning", scene_id: "room", scene_name: "Morning", text: "First visit", beat_ids: ["b1"] }, { id: "night", scene_id: "room", scene_name: "Night", text: "Return", beat_ids: ["b2"] }],
        asset_plan: [{ asset_id: "ROLE", asset_name: "Character", version: "v1", depends_on: [] }, { asset_id: "FRAME", asset_name: "Opening frame", version: "v1", depends_on: ["ROLE"] }],
        shots: [{ id: "s1", title: "Entrance", scene_id: "room", timeline_id: "main", story_beat_ids: ["b1"], story_order: 0, duration_frames: 120, visual: "Enter", camera: "static" },
            { id: "s2", title: "Return", scene_id: "room", timeline_id: "main", story_beat_ids: ["b2"], story_order: 1, duration_frames: 120, visual: "Return", camera: "static" }],
        segments: [{ id: "seg1", timeline_id: "main", shot_ids: ["s1"], mode: "T2VA" }, { id: "seg2", timeline_id: "main", shot_ids: ["s2"], mode: "T2VA" }], ledger: { contract_version: 2, facts: [], timelines: [{ id: "main", start_frame: 0 }], initial: [], events: [], requirements: [], coverage: [] } };
    const sourceHash = directorHash(source), engine = { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test-engine", version: "4.3.9" };
    const artifacts: DirectorProduction["artifacts"] = ["ROLE", "FRAME", "seg1", "seg2"].map(id => {
        const prompt = `integrated_multimodal_description:\n[Shot 1] Complete ${id}.\n\noverall_soundscape:\nN/A\n\nnon_diegetic_music:\nN/A\n`, sha256 = promptHash(prompt);
        return { id, targetId: id, kind: id.startsWith("seg") ? "h3" : "image", prompt, sha256, sourceHash, status: "ready", references: [], receipt: { sourceHash, promptHash: sha256, engineRuntimeId: engine.runtimeId, validator: "fixture" } };
    });
    return { schemaVersion: 1, engine, source, sourceHash, artifacts, assets: { ROLE: { version: "v1", status: "planned" } },
        modules: { story: { status: "committed", evidence: [], unresolved: [] } }, shotInputs: { s1: { assetIds: ["ROLE"], keyframePolicy: "new", keyframeAssetId: "FRAME" }, s2: { assetIds: ["ROLE"], keyframePolicy: "none" } },
        boundaries: [{ from: "seg1", to: "seg2", tailFrame: false, motionContext: false, reason: "Authored cut" }], executionAuthorized: false, unresolved: [], workflow: { mediaProductionMode: "automatic" } };
}

function save(service: EpisodeProductionService, id: string, d: DirectorProduction) {
    d.sourceHash = directorHash(d.source);
    for (const artifact of d.artifacts) {
        if (artifact.status === "ready") {
            artifact.sourceHash = d.sourceHash;
            artifact.receipt.sourceHash = d.sourceHash;
        }
    }
    const current = service.get(id);
    const compiledTargets = new Set(d.artifacts.filter(artifact => artifact.status === "ready").map(artifact => artifact.targetId));
    return service.edit(id, { operationId: crypto.randomUUID(), expectedRevision: current.revision, ops: [{ type: "set_director_production", director: d }] }, undefined, false, undefined, undefined, compiledTargets);
}

function publish(service: EpisodeProductionService, id: string) {
    return service.publish(id, { operationId: crypto.randomUUID(), expectedRevision: service.get(id).revision, stage: "director" });
}

const mirrored = (snapshot: any) => structuredClone(snapshot);
const storedRows = (f: ReturnType<typeof fixture>) =>
    JSON.stringify(f.db.db.prepare("SELECT episode_id, revision, draft_json, published_json FROM episode_productions ORDER BY episode_id").all());

test("classifyDirectorStorageRow 与后端存储判据一致：纯旧版、旧新混合、已统一", () => {
    const base = emptyEpisodeProduction();
    base.director = director();
    projectDirector(base);
    const withMirror = structuredClone(base);
    const singleSource = withoutDirectorProjection(structuredClone(base));
    const legacy = structuredClone(base);
    legacy.director!.source.version = "2.0" as any;

    assert.deepEqual(classifyDirectorStorageRow(singleSource, null), {
        format: "unified", action: "none", draftMirrorFields: [], publishedMirrorFields: [], draftSourceFailures: [],
    });
    const mixedDraft = classifyDirectorStorageRow(withMirror, singleSource);
    assert.equal(mixedDraft.format, "mixed");
    assert.equal(mixedDraft.action, "deduplicate_mirror");
    assert.deepEqual(mixedDraft.draftMirrorFields, ["scenes", "shots", "clipGroups"]);
    // 只查草稿会漏：草稿已单源、发布稿仍带镜像，同样是混合态，必须走去重。
    const mixedPublished = classifyDirectorStorageRow(singleSource, withMirror);
    assert.equal(mixedPublished.format, "mixed");
    assert.deepEqual(mixedPublished.publishedMirrorFields, ["scenes", "shots", "clipGroups"]);
    // 字符串 "2.0" 不是数字 2：纯旧版只能走 prepared v2 source。
    const legacyRow = classifyDirectorStorageRow(legacy, null);
    assert.equal(legacyRow.format, "legacy");
    assert.equal(legacyRow.action, "prepare_v2_source");
    assert.deepEqual(legacyRow.draftSourceFailures, [{ field: "source.version", expected: 2, actual: "2.0" }]);
    // 旧版发布稿被保留时不影响草稿单源判定，但要标记 legacy-maintenance-required。
    const legacyPublished = classifyDirectorStorageRow(singleSource, legacy);
    assert.equal(legacyPublished.format, "unified");
    assert.equal(legacyPublished.publishedFormatStatus, "legacy-maintenance-required");
});

test("只读迁移预演同时报告纯旧版/混合/已统一，且不写库", async t => {
    const f = fixture(t);
    // 已统一：正常 v2 单源保存 + 发布。
    ensureProductionCanvas(f.db, "episode", "ep");
    save(f.episode, "ep", director());
    await publish(f.episode, "ep");
    // 旧新混合：v2 单源基础上，草稿和发布稿都带着旧镜像字段。
    ensureProductionCanvas(f.db, "episode", "ep2");
    save(f.episode, "ep2", director());
    await publish(f.episode, "ep2");
    const projected = f.episode.get("ep2");
    f.db.db.prepare("UPDATE episode_productions SET draft_json=?, published_json=? WHERE episode_id='ep2'")
        .run(JSON.stringify(mirrored(projected.draft)), JSON.stringify(mirrored(projected.published)));
    // 纯旧版：source.version 是字符串 "2.0"，普通读取会拒绝。
    const legacy = director();
    legacy.source.version = "2.0" as any;
    legacy.sourceHash = directorHash(legacy.source);
    const legacyDraft = emptyEpisodeProduction();
    legacyDraft.director = legacy;
    projectDirector(legacyDraft);
    const legacyRaw = { ...structuredClone(legacyDraft), scenes: legacyDraft.scenes, shots: legacyDraft.shots, clipGroups: legacyDraft.clipGroups };
    f.db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_json, published_version, updated_at) VALUES ('ep3', 12, ?, NULL, 0, ?)")
        .run(JSON.stringify(legacyRaw), new Date().toISOString());
    // 先锁定后端真实判据，再证明报告与之一致。
    assert.equal(f.episode.get("ep").storageFormat, "v2-single-source");
    assert.equal(f.episode.get("ep2").storageFormat, "v2-projection-migration-required");
    assert.throws(() => f.episode.get("ep3"), /UNSUPPORTED_PRODUCTION_FORMAT|旧版 Acheng/);

    const before = storedRows(f);
    const report = buildDirectorSourceStorageReport(f.file);
    assert.equal(storedRows(f), before, "只读预演不得改动任何生产稿行");
    assert.equal(report.ok, true);
    assert.equal(report.dryRun, true);
    assert.deepEqual(report.summary, {
        owners: 3, unified: 1, mixedReady: 1, mixedBlocked: 0, legacy: 1, noDirector: 0, unreadable: 0,
        migratableNow: 1, needsPreparedV2Source: 1, historicalVersionSnapshotsRewritten: 0,
    });

    const byId = Object.fromEntries(report.owners.map(owner => [owner.id, owner]));
    assert.equal(byId.ep.format, "unified");
    assert.equal(byId.ep.disposition, "already_unified");
    assert.equal(byId.ep.migratable, false);
    assert.deepEqual(byId.ep.draftMirrorFields, []);
    assert.deepEqual(byId.ep.blockers, []);

    assert.equal(byId.ep2.format, "mixed");
    assert.equal(byId.ep2.disposition, "ready_to_dedupe");
    assert.equal(byId.ep2.migratable, true);
    assert.deepEqual(byId.ep2.draftMirrorFields, ["scenes", "shots", "clipGroups"]);
    assert.deepEqual(byId.ep2.publishedMirrorFields, ["scenes", "shots", "clipGroups"]);
    assert.deepEqual(byId.ep2.blockers, []);
    assert.deepEqual(byId.ep2.blockers, f.episode.inspectSingleSourceStorage("ep2").blockers, "预演阻塞项必须与服务门禁一致");
    assert.deepEqual(byId.ep2.diff.dropDraftMirrorFields, ["scenes", "shots", "clipGroups"]);
    assert.deepEqual(byId.ep2.diff.dropPublishedMirrorFields, ["scenes", "shots", "clipGroups"]);
    assert.equal(byId.ep2.diff.sourceContentChanged, false);
    assert.equal(byId.ep2.diff.historicalVersionSnapshotsRewritten, 0);
    assert.deepEqual(byId.ep2.diff.differences, [], "干净镜像与 source 投影一致，无信息丢失或冲突差异");

    assert.equal(byId.ep3.format, "legacy");
    assert.equal(byId.ep3.disposition, "needs_prepared_v2_source");
    assert.equal(byId.ep3.migratable, false);
    assert.deepEqual(byId.ep3.draftSourceFailures, [{ field: "source.version", expected: 2, actual: "2.0" }]);
    assert.ok(byId.ep3.blockers.some(blocker => blocker.includes("source.version") && blocker.includes("2.0")));
});

test("混合稿镜像与 source 投影冲突时报告为 blocked，差异定位到具体字段", async t => {
    const f = fixture(t);
    ensureProductionCanvas(f.db, "episode", "ep");
    save(f.episode, "ep", director());
    await publish(f.episode, "ep");
    const projected = f.episode.get("ep");
    const tampered = mirrored(projected.draft);
    tampered.shots[0].title = "被篡改的标题";
    f.db.db.prepare("UPDATE episode_productions SET draft_json=?, published_json=NULL WHERE episode_id='ep'").run(JSON.stringify(tampered));

    const report = buildDirectorSourceStorageReport(f.file);
    const owner = report.owners.find(item => item.id === "ep")!;
    assert.equal(owner.format, "mixed");
    assert.equal(owner.disposition, "blocked");
    assert.equal(owner.migratable, false);
    assert.equal(report.summary.mixedBlocked, 1);
    assert.ok(owner.blockers.some(blocker => blocker.includes("shots.s1.title")), `expected shots.s1.title blocker, got ${JSON.stringify(owner.blockers)}`);
    assert.deepEqual(owner.blockers, f.episode.inspectSingleSourceStorage("ep").blockers, "预演阻塞项与服务门禁逐字一致");
    const difference = owner.diff.differences.find(item => item.kind === "value_mismatch" && item.field === "shots" && item.key === "title");
    assert.ok(difference, `expected a shots.title value_mismatch diff, got ${JSON.stringify(owner.diff.differences)}`);
    assert.equal(difference!.id, "s1");
    assert.equal(difference!.mirrorValue, "被篡改的标题");
    assert.equal(difference!.projectedValue, "Entrance");
});

test("applySingleSourceStorage 只精简当前草稿/发布稿，不重写历史版本快照", async t => {
    const f = fixture(t);
    ensureProductionCanvas(f.db, "episode", "ep");
    save(f.episode, "ep", director());
    await publish(f.episode, "ep");
    const projected = f.episode.get("ep");
    f.db.db.prepare("UPDATE episode_productions SET draft_json=?, published_json=? WHERE episode_id='ep'")
        .run(JSON.stringify(mirrored(projected.draft)), JSON.stringify(mirrored(projected.published)));
    const historicalSnapshot = JSON.stringify({ ...mirrored(projected.published), historicalMarker: "keep-mirror" });
    f.db.db.prepare("INSERT INTO episode_production_versions (episode_id, version, stage, snapshot_json, impact_json, created_at) VALUES ('ep', 999, 'director', ?, '{}', ?)")
        .run(historicalSnapshot, new Date().toISOString());
    const revisionBefore = (f.db.db.prepare("SELECT revision FROM episode_productions WHERE episode_id='ep'").get() as any).revision;

    const report = f.episode.inspectSingleSourceStorage("ep");
    assert.equal(report.status, "ready");
    const applied = f.episode.applySingleSourceStorage("ep", revisionBefore, "dedupe-keep-history", { expectedCanvasRevision: f.db.getCanvasProjectRevision(f.db.getDramaEpisode("ep")!.canvasId!) });
    assert.equal(applied.revision, revisionBefore + 1);
    assert.equal(applied.storageFormat, "v2-single-source");

    const versions = f.db.db.prepare("SELECT snapshot_json FROM episode_production_versions WHERE episode_id='ep' AND version=999").get() as any;
    assert.equal(versions.snapshot_json, historicalSnapshot, "历史版本快照必须原样保留");
    const current = f.db.db.prepare("SELECT draft_json, published_json FROM episode_productions WHERE episode_id='ep'").get() as any;
    for (const raw of [current.draft_json, current.published_json]) for (const field of ["scenes", "shots", "clipGroups"]) {
        assert.equal(Object.hasOwn(JSON.parse(raw), field), false);
    }
});

test("非空但损坏的发布稿不会被误当成没有发布稿", t => {
    const f = fixture(t);
    ensureProductionCanvas(f.db, "episode", "ep");
    save(f.episode, "ep", director());
    for (const draft of [null, f.episode.get("ep").draft]) {
        if (draft) f.db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id='ep'").run(JSON.stringify(mirrored(draft)));
        f.db.db.prepare("UPDATE episode_productions SET published_json=? WHERE episode_id='ep'").run("{broken");
        const before = storedRows(f);
        const report = buildDirectorSourceStorageReport(f.file);
        const owner = report.owners.find(item => item.id === "ep");
        assert.equal(owner?.disposition, "blocked");
        assert.equal(owner?.migratable, false);
        assert.match(owner?.blockers.join(";") || "", /PUBLISHED_SNAPSHOT_UNREADABLE/);
        assert.equal(report.summary.unreadable, 1);
        assert.equal(storedRows(f), before);
    }
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BackendDatabase } from "../db.js";
import { EpisodeProductionService, ProductionConflictError } from "./production.js";
import { directorHash, promptHash } from "./director.js";
import { ProductionValidationError } from "@basketikun/canvas-agent/drama/production-validation";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { EpisodeProductionRunner } from "./production-runner.js";
import { createStores } from "../stores/index.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import type { CanvasGenerationCommand } from "@basketikun/canvas-agent/generation-contract";

const scene = { id: "scene-a", heading: "内景", location: "客厅", timeOfDay: "夜", blocks: [{ id: "action-a", kind: "action" as const, text: "她发现信封。" }] };
const shot = (id: string, sceneId = "scene-a") => ({ id, sceneId, title: id, duration: 5, visual: "她拿起信封。", camera: "近景", openingState: "站在桌边", endingState: "打开信封", sound: "纸张声", assetNodeIds: [], keyframePolicy: "new" as const });

function fixture(t: test.TestContext) {
    const dir = mkdtempSync(join(tmpdir(), "episode-production-"));
    const file = join(dir, "production.sqlite");
    const db = new BackendDatabase(file);
    db.upsertCanvasFolder({ id: "drama", name: "测试剧目", createdAt: new Date().toISOString(), isDrama: true });
    db.createCanvasProject({ id: "canvas", title: "第一集", revision: 0, nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title: "首集", synopsis: "梗概", fullPlot: "原有剧情原文", canvasId: "canvas" });
    const service = new EpisodeProductionService(db, undefined, dir);
    t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    return { db, dir, file, service };
}

test("readiness distinguishes writable story drafts from registered generation targets", async t => {
    const { service } = fixture(t);
    const fresh = service.workflowReadiness("episode");
    assert.equal(fresh.stage?.draftInitialized, false);
    assert.equal(fresh.presentation?.action, "author");
    assert.deepEqual(fresh.targets, []);
    await service.edit("episode", { operationId: "native-story", ops: [
        { type: "set_director_story_beats", hook: "门被推开", cliffhanger: "灯突然熄灭" },
    ] });
    const draft = service.workflowReadiness("episode");
    assert.equal(draft.stage?.draftInitialized, true);
    assert.equal(draft.stage?.structuredShots, 0);
    assert.equal(draft.presentation?.status, "ready");
    assert.deepEqual(draft.targets, []);
    assert.deepEqual(draft.unresolved, []);
    const unpublished = service.workflowReadiness("episode", "published");
    assert.equal(unpublished.stage?.draftInitialized, false, "unpublished native beats cannot stand in for a published snapshot");
    assert.equal(unpublished.presentation?.status, "blocked");
    assert.match(unpublished.unresolved[0] ?? "", /尚无已发布版本/);

    const saved = await service.edit("episode", { operationId: "existing-storyboard", ops: [
        { type: "upsert_scene", scene }, { type: "upsert_shot", shot: shot("s1") },
    ] });
    assert.equal(saved.draft.director, undefined);
    const before = service.get("episode");
    const legacy = service.workflowReadiness("episode");
    assert.equal(legacy.stage?.scriptBlocks, 1);
    assert.equal(legacy.stage?.structuredShots, 1);
    assert.deepEqual(legacy.targets, []);
    assert.deepEqual(service.get("episode"), before, "readiness never migrates or rewrites an existing storyboard");
});

test("省略 expectedRevision：不做基线比较、事务内以当前版本提交；更新基线仍拒绝", async (t) => {
    const { service } = fixture(t);
    await service.edit("episode", { operationId: "rev-free-seed", ops: [{ type: "set_director_brief", brief: "A quiet scene." }] });
    const rev1 = service.get("episode").revision;
    await service.edit("episode", { operationId: "rev-free-second", ops: [{ type: "set_director_brief", brief: "Another quiet scene." }] });
    assert.equal(service.get("episode").revision, rev1 + 1);
    await assert.rejects(async () => await service.edit("episode", { operationId: "rev-too-new", expectedRevision: 99, ops: [{ type: "set_director_brief", brief: "x" }] }));
});

test("background music defaults off and the saved setting owns the compiler source flag", async (t) => {
    const { service } = fixture(t);
    assert.equal(service.get("episode").draft.settings.backgroundMusicEnabled, false);
    await service.edit("episode", { operationId: "music-seed", expectedRevision: 0, ops: [{ type: "set_director_brief", brief: "A quiet scene with dialogue and footsteps." }] });
    const before = service.get("episode");
    assert.notEqual(before.draft.director?.source.background_music_enabled, true);
    const originalScenes = structuredClone(before.draft.director?.source.script_scenes);
    await service.edit("episode", { operationId: "music-on", expectedRevision: before.revision, ops: [{ type: "set_settings", patch: { backgroundMusicEnabled: true } }] });
    const enabled = service.get("episode");
    assert.equal(enabled.draft.settings.backgroundMusicEnabled, true);
    assert.equal(enabled.draft.director?.source.background_music_enabled, true);
    const incoming = structuredClone(enabled.draft.director!);
    incoming.source.background_music_enabled = false;
    await service.edit("episode", { operationId: "music-source", expectedRevision: enabled.revision, ops: [{ type: "set_director_production", director: incoming }] });
    assert.equal(service.get("episode").draft.director?.source.background_music_enabled, true);
    const current = service.get("episode");
    const request = { operationId: "music-off", expectedRevision: current.revision, ops: [{ type: "set_settings" as const, patch: { backgroundMusicEnabled: false } }] };
    await service.edit("episode", request);
    const disabled = service.get("episode");
    assert.equal(disabled.draft.settings.backgroundMusicEnabled, false);
    assert.equal(disabled.draft.director?.source.background_music_enabled, false);
    assert.deepEqual(disabled.draft.director?.source.script_scenes, originalScenes);
    await service.edit("episode", request);
    assert.equal(service.get("episode").revision, disabled.revision);
});

test("new episodes inherit only the explicitly confirmed drama background music choice", (t) => {
    const { db, service } = fixture(t);
    const folder = db.listCanvasFolders().find(item => item.id === "drama")!;
    db.upsertCanvasFolder({ ...folder, outline: "Confirmed outline", expectedPlanningUpdatedAt: folder.updatedAt || folder.createdAt,
        productionPlan: { requirements: "", imageModel: "", imageModelsByKind: {}, h3Model: "", backgroundMusicEnabled: true, confirmedOutline: "Confirmed outline", confirmedAt: new Date().toISOString() } });
    assert.equal(service.get("episode").draft.settings.backgroundMusicEnabled, true);
});

test("a new director draft inherits the confirmed drama media rhythm", async (t) => {
    const { db, service } = fixture(t);
    const folder = db.listCanvasFolders().find(item => item.id === "drama")!;
    db.upsertCanvasFolder({ ...folder, outline: "Confirmed outline", expectedPlanningUpdatedAt: folder.updatedAt || folder.createdAt,
        productionPlan: { requirements: "", imageModel: "", imageModelsByKind: {}, h3Model: "", mediaProductionMode: "prompt_only", sourceSplit: { excluded: [3], perEpisode: 2 }, confirmedOutline: "Confirmed outline", confirmedAt: new Date().toISOString() } });
    // 分集口径随规划一起落库，读回来仍是同一份（改编面板据此判断预留章节）。
    const stored = db.listCanvasFolders().find(item => item.id === "drama")!.productionPlan!;
    assert.deepEqual(stored.sourceSplit, { excluded: [3], perEpisode: 2, maxChars: 0 });
    assert.equal(stored.mediaProductionMode, "prompt_only");
    const saved = await service.edit("episode", { operationId: "init-rhythm", expectedRevision: 0, ops: [{ type: "initialize_director_from_demand" }] });
    assert.equal(saved.draft.director?.workflow.mediaProductionMode, "prompt_only");
});

test("an unconfirmed drama plan leaves the director media rhythm at its default", async (t) => {
    const { db, service } = fixture(t);
    const folder = db.listCanvasFolders().find(item => item.id === "drama")!;
    db.upsertCanvasFolder({ ...folder, outline: "Draft outline", expectedPlanningUpdatedAt: folder.updatedAt || folder.createdAt,
        productionPlan: { requirements: "", imageModel: "", imageModelsByKind: {}, h3Model: "", mediaProductionMode: "automatic" } });
    const saved = await service.edit("episode", { operationId: "init-default-rhythm", expectedRevision: 0, ops: [{ type: "initialize_director_from_demand" }] });
    assert.equal(saved.draft.director?.workflow.mediaProductionMode, "per_item");
});

test("选题没填时不排场次与分镜，补齐后直接放行", async (t) => {
    const { db, service } = fixture(t);
    const folder = db.listCanvasFolders().find(item => item.id === "drama")!;
    db.upsertCanvasFolder({ ...folder, expectedPlanningUpdatedAt: folder.updatedAt || folder.createdAt,
        productionPlan: { requirements: "", imageModel: "", imageModelsByKind: {}, h3Model: "", topic: { themes: [], logline: "  " } } });
    let gateMessage = "";
    try {
        await service.edit("episode", { operationId: "gate-scene", expectedRevision: 0, ops: [{ type: "upsert_scene", scene }] });
    } catch (error) { gateMessage = (error as Error).message; }
    assert.match(gateMessage, /PLANNING_TOPIC_REQUIRED/);
    assert.match(gateMessage, /题材/);
    assert.match(gateMessage, /一句话故事/);
    // 补齐选题后同一条操作直接通过，不需要另开流程。
    const filled = db.listCanvasFolders().find(item => item.id === "drama")!;
    db.upsertCanvasFolder({ ...filled, expectedPlanningUpdatedAt: filled.updatedAt || filled.createdAt,
        productionPlan: { ...filled.productionPlan!, topic: { themes: ["古装"], logline: "持铁鞭的后生上山除蟒，娶了蟒妻。" } } });
    const saved = await service.edit("episode", { operationId: "gate-scene", expectedRevision: 0, ops: [{ type: "upsert_scene", scene }] });
    assert.equal(saved.draft.scenes.length, 1);
});

test("current v2 draft remains usable with an older published snapshot, while restoring that snapshot is rejected without mutation", async (t) => {
    const { db, service } = fixture(t);
    await service.edit("episode", { operationId: "seed", expectedRevision: 0, ops: [{ type: "upsert_scene", scene }] });
    await service.publish("episode", { operationId: "publish", expectedRevision: 1, stage: "script" });
    const draft = emptyEpisodeProduction();
    draft.scenes = [scene];
    draft.director = { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" }, source: { version: 2, prompt_assembly: { version: 2 }, subject_registry: [], shots: [], segments: [], utterances: [], asset_plan: [], character_registry: [], scene_registry: [], ledger: { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] } }, sourceHash: "b".repeat(64), modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {} };
    const historical = structuredClone(draft);
    const source = historical.director!.source as Record<string, any>;
    delete source.prompt_assembly;
    source.ledger = { contract_version: 1, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] };
    source.character_registry = [];
    source.scene_registry = [];
    source.asset_plan = [];
    source.shots = [];
    source.segments = [];
    db.db.prepare("UPDATE episode_productions SET draft_json=?, published_json=?, published_version=1 WHERE episode_id=?").run(JSON.stringify(draft), JSON.stringify(historical), "episode");
    db.db.prepare("UPDATE episode_production_versions SET snapshot_json=? WHERE episode_id=? AND version=1").run(JSON.stringify(historical), "episode");

    const readable = service.get("episode");
    assert.equal((readable.draft.director?.source as any)?.prompt_assembly?.version, 2);
    assert.equal((readable.published?.director?.source as Record<string, any>).prompt_assembly, undefined);
    assert.throws(() => service.version("episode", 1), error => {
        assert.ok(error instanceof ProductionValidationError);
        assert.ok(error.diagnostics.some(item => item.code === "UNSUPPORTED_PRODUCTION_FORMAT"));
        return true;
    });
    assert.throws(() => service.restore("episode", 1, "restore-legacy", readable.revision), error => {
        assert.ok(error instanceof ProductionValidationError);
        assert.ok(error.diagnostics.some(item => item.code === "UNSUPPORTED_PRODUCTION_FORMAT"));
        return true;
    });
    assert.equal(service.get("episode").revision, readable.revision);
    assert.equal((service.get("episode").draft.director?.source as any)?.prompt_assembly?.version, 2);
});

test("initializes the first v2 Director draft from the saved demand and projects its full text into the script", async (t) => {
    const { db, service } = fixture(t);
    const demand = "《首集》\n【场景】草庐·柴门前 / 廊下\n【时间】暴雨深夜\n【剧本正文】\n沈砚推开柴门。红绡倒在泥水中。";
    db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title: "雨夜恶祟", synopsis: demand, fullPlot: "fallback", canvasId: "canvas" });
    const saved = await service.edit("episode", { operationId: "init-from-demand", expectedRevision: 0, ops: [{ type: "initialize_director_from_demand" }] });
    const director = saved.draft.director!;
    const source = director.source as Record<string, any>;
    assert.equal(saved.revision, 1);
    assert.equal(source.version, 2);
    assert.equal(source.prompt_assembly.version, 2);
    assert.deepEqual(source.character_registry, []);
    assert.equal(source.scene_registry[0].name, "草庐·柴门前 / 廊下");
    assert.equal(source.script_scenes[0].time_of_day, "暴雨深夜");
    assert.equal(saved.draft.scenes[0].timeOfDay, "暴雨深夜");
    assert.equal(source.script_scenes[0].text, demand);
    assert.equal(saved.draft.scenes[0].blocks[0].text, demand);
    assert.deepEqual(source.shots, []);
    assert.equal(director.sourceHash, directorHash(source));
    assert.equal((await service.edit("episode", { operationId: "init-from-demand", expectedRevision: 0, ops: [{ type: "initialize_director_from_demand" }] })).replayed, true);
    await assert.rejects(async () => await service.edit("episode", { operationId: "init-again", expectedRevision: 1, ops: [{ type: "initialize_director_from_demand" }] }), /DIRECTOR_ALREADY_INITIALIZED/);
});

test("initialize_director_from_demand never registers an episode/chapter title as a scene when the demand has no 场景 marker", async (t) => {
    // 集名回退组：需求无「场景：」标记，标题是纯编号「第 4 集」。复用 fixture 内置 episode（重绑回它自己的 canvas）。
    const { db, service } = fixture(t);
    db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title: "第 4 集", synopsis: "少年剑客雨夜遇少女，反派追至。", fullPlot: "fallback", canvasId: "canvas" });
    const saved = await service.edit("episode", { operationId: "init-no-scene-marker", expectedRevision: 0, ops: [{ type: "initialize_director_from_demand" }] });
    const source = saved.draft.director!.source as Record<string, any>;
    assert.deepEqual(source.scene_registry, [], "纯集名标题不得被写进 scene_registry 当场景");
    // 位置式标题也可能只是集名；没有正文证据时同样不能登记。
    const { db: db2, service: service2 } = fixture(t);
    db2.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title: "澜河河底", synopsis: "没有场景标记的正文。", fullPlot: "fallback", canvasId: "canvas" });
    const saved2 = await service2.edit("episode", { operationId: "init-location-title", expectedRevision: 0, ops: [{ type: "initialize_director_from_demand" }] });
    const source2 = saved2.draft.director!.source as Record<string, any>;
    assert.deepEqual(source2.scene_registry, [], "没有正文证据时，地点式标题也不能登记为场景");
    assert.equal(source2.script_scenes[0].text, "没有场景标记的正文。");
});

test("first extracted asset can initialize an imported episode draft atomically without guessing a scene", async (t) => {
    const { db, service } = fixture(t);
    db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title: "虎口脱险",
        synopsis: "", fullPlot: "", sourceText: "小叶拿出铜铃。", sourceFormat: "script", canvasId: "canvas" });
    const saved = await service.edit("episode", { operationId: "extract-first-asset", expectedRevision: 0, ops: [
        { type: "set_director_brief", brief: "《虎口脱险》；本集设定从已保存剧本中提取。" },
        { type: "create_manual_director_asset",
            assetPlan: { id: "PROP_BELL", kind: "prop", asset_name: "铜铃", version: "v1", description: "青铜小铃",
                purpose: "剧本参考", depends_on: [], status: "planned" },
            assetCard: { id: "PROP_BELL", asset_id: "PROP_BELL", asset_kind: "prop", asset_version: "v1", prompt: "青铜小铃", references: [] },
        },
    ] });
    assert.equal(saved.revision, 1);
    assert.deepEqual(saved.draft.director?.source.scene_registry, []);
    assert.equal(saved.draft.director?.source.asset_plan?.[0].asset_name, "铜铃");
    assert.equal(db.getDramaEpisode("episode")?.sourceText, "小叶拿出铜铃。");
});

test("initializes explicit shot-marked demand as editable script blocks without inventing production Shots", async (t) => {
    const { db, service } = fixture(t);
    const demand = "【时间】暴雨深夜\n人物与道具说明。\n\n【镜头1】雨水落在石板上。\n\n【镜头9A】闪回白貉倒下。";
    db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title: "雨夜恶祟", synopsis: demand, fullPlot: "fallback", canvasId: "canvas" });
    const saved = await service.edit("episode", { operationId: "init-marked-demand", expectedRevision: 0, ops: [{ type: "initialize_director_from_demand" }] });
    const source = saved.draft.director!.source as Record<string, any>;
    assert.equal(source.script_scenes.length, 3, "preamble and two explicit shot sections are independently editable script blocks");
    assert.equal(source.script_scenes.map((block: any) => block.text).join(""), demand, "block concatenation preserves the saved demand byte-for-byte");
    assert.deepEqual(saved.draft.scenes[0].blocks.map(block => block.text), source.script_scenes.map((block: any) => block.text));
    const projected = (db.getCanvasProject("canvas")!.nodes as any[]).filter(node => node.metadata?.productionScriptId);
    assert.equal(projected.length, 0, "formal script saves do not create scene text nodes on the canvas");
    assert.equal(source.shots.length, 0, "shot labels are not silently promoted to timed production Shots");
    const readiness = service.workflowReadiness("episode") as any;
    assert.equal(readiness.stage.explicitShotCues, 2);
    assert.equal(readiness.stage.structuredShots, 0);
    assert.equal(readiness.stage.compileGate, "blocked");
    assert.match(readiness.nextAction, /2 个镜头标记/);
});

test("fills an empty v2 Director shell from the saved demand without replacing its existing brief", async (t) => {
    const { db, service } = fixture(t);
    const demand = "【场景】沈砚草庐·柴门前 / 廊下\n【时间】暴雨深夜\n完整的当前需求正文。";
    db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title: "雨夜恶祟", synopsis: demand, fullPlot: "fallback", canvasId: "canvas" });
    const shell = await service.edit("episode", { operationId: "save-empty-shell", expectedRevision: 0, ops: [{ type: "set_director_brief", brief: "1111" }] });
    const saved = await service.edit("episode", { operationId: "seed-empty-shell", expectedRevision: shell.revision, ops: [{ type: "initialize_director_from_demand" }] });
    const director = saved.draft.director!;
    const source = director.source as Record<string, any>;
    assert.equal(saved.revision, 2);
    assert.equal(source.brief, "1111");
    assert.equal(source.script_scenes[0].text, demand);
    assert.equal(saved.draft.scenes[0].blocks[0].text, demand);
    assert.equal(director.sourceHash, directorHash(source));
});

test("does not seed an empty-looking Director shell while scene work is active", async (t) => {
    const { db, service } = fixture(t);
    db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 1, title: "雨夜恶祟", synopsis: "需求正文。", fullPlot: "", canvasId: "canvas" });
    const shell = await service.edit("episode", { operationId: "save-shell-with-work", expectedRevision: 0, ops: [{ type: "set_director_brief", brief: "现有 brief" }] });
    const seededDirector = service.get("episode").draft.director!;
    const active = await service.edit("episode", { operationId: "start-scene-work", expectedRevision: shell.revision, ops: [{ type: "set_director_workflow", patch: { sceneWorks: { workA: { workId: "workA", sceneId: "scene", inputRevision: shell.revision, sourceHash: seededDirector.sourceHash, inputHash: "a".repeat(64), status: "running", stage: "create", policy: { mode: "manual", shared: "manual", scene: "manual" }, updatedAt: new Date().toISOString() } } } }] }, undefined, true);
    await assert.rejects(async () => await service.edit("episode", { operationId: "seed-during-work", expectedRevision: active.revision, ops: [{ type: "initialize_director_from_demand" }] }), /DIRECTOR_ALREADY_INITIALIZED/);
    assert.equal((service.get("episode").draft.director!.source.script_scenes as any[]).length, 0);
});

function continuityDirector() {
    return {
        schemaVersion: 1 as const,
        engine: { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" },
        source: { version: 2, prompt_assembly: { version: 2 }, subject_registry: [{ id: "SUB_CHAR_1", kind: "character", entityRef: { ownerKind: "episode", ownerId: "episode", kind: "character", id: "CHAR_1" }, pictureBindings: [] }], character_registry: [{ id: "CHAR_1", name: "Character" }], shots: [], segments: [], ledger: { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] } },
        sourceHash: "b".repeat(64), modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {},
    };
}

test("current Director source version edits continuity when the full v2 envelope is present", async (t) => {
    const { service } = fixture(t);
    const director = continuityDirector();
    await service.edit("episode", { operationId: "current-source", expectedRevision: 0, ops: [{ type: "set_director_production", director }] });
    const fact = { id: "FACT_1", object_kind: "character", object_id: "CHAR_1", allowed_values: ["outside"], value_descriptions: { outside: "The character stays outside." } };
    const saved = await service.edit("episode", { operationId: "current-ledger-edit", expectedRevision: 1, ops: [{ type: "edit_director_continuity", changes: [{ collection: "facts", action: "upsert", id: fact.id, value: fact }] }] });
    assert.equal(saved.revision, 2);
    assert.deepEqual((saved.draft.director!.source.ledger as any).facts, [fact]);
});

test("delayed continuity edits reconcile by field and cannot delete or resurrect a concurrently edited row", async t => {
    const { service, db } = fixture(t);
    const director = continuityDirector();
    await service.edit("episode", { operationId: "seed", expectedRevision: 0, ops: [{ type: "set_director_production", director }] });
    const fact = { id: "FACT_1", object_kind: "character", object_id: "CHAR_1", display_name: "Position",
        allowed_values: ["inside", "outside"], value_descriptions: { inside: "Inside.", outside: "Outside." } };
    const change = async (operationId: string, expectedRevision: number, value?: typeof fact) => service.edit("episode", {
        operationId, expectedRevision, ops: [{ type: "edit_director_continuity",
            changes: [{ collection: "facts", action: value ? "upsert" : "delete", id: fact.id, value }] }],
    });
    await change("add", 1, fact);
    const live = { ...fact, value_descriptions: { ...fact.value_descriptions, inside: "At the window." } };
    await change("edit", 2, live);
    await assert.rejects(change("stale-delete", 2), ProductionConflictError);
    await assert.rejects(change("collision", 2, { ...fact, value_descriptions: { ...fact.value_descriptions, inside: "At the door." } }), ProductionConflictError);
    assert.equal(service.get("episode").revision, 3);
    const merged = await change("unrelated", 2, { ...fact, value_descriptions: { ...fact.value_descriptions, outside: "In the garden." } });
    assert.deepEqual((merged.draft.director!.source.ledger as any).facts, [{ ...live, value_descriptions: { ...live.value_descriptions, outside: "In the garden." } }]);
    await change("remove", 4);
    await assert.rejects(change("resurrect", 4, live), ProductionConflictError);
    assert.equal((await change("add", 1, fact)).replayed, true);
    assert.deepEqual((service.get("episode").draft.director!.source.ledger as any).facts, []);
    db.db.prepare("DELETE FROM episode_production_operations WHERE episode_id=? AND operation_id=?").run("episode", "seed");
    await assert.rejects(change("missing-receipt", 1, fact), ProductionConflictError);
    assert.equal(service.get("episode").revision, 5);
});

test("edit, publication, replay, conflict, impact and version restore retain identities", async (t) => {
    const { service } = fixture(t);
    const input = { operationId: "write-scene", expectedRevision: 0, ops: [{ type: "upsert_scene", scene }] };
    const first = await service.edit("episode", input);
    assert.equal(first.revision, 1);
    assert.equal((await service.edit("episode", input)).replayed, true);
    const stale = await service.edit("episode", { operationId: "stale", expectedRevision: 0, ops: [{ type: "upsert_scene", scene }] }); // 乐观锁放行：过期 revision 写入仍落地
    assert.equal(stale.revision, 2);
    const script = await service.publish("episode", { operationId: "publish-script", expectedRevision: 1, stage: "script" });
    assert.equal(script.publishedVersion, 1);
    assert.equal((await service.publish("episode", { operationId: "publish-script", expectedRevision: 1, stage: "script" })).replayed, true);
    const edited = await service.edit("episode", { operationId: "write-shots", expectedRevision: 2, ops: [{ type: "upsert_shot", shot: shot("shot-a") }, { type: "upsert_shot", shot: shot("shot-b") }] });
    assert.deepEqual(edited.draft.shots.map((item) => item.id), ["shot-a", "shot-b"]);
    const preview = await service.previewImpact("episode", "shots");
    assert.deepEqual(preview.affectedShotIds, ["shot-a", "shot-b"]);
    assert.deepEqual(preview.clipGroupIds, []);
    const published = await service.publish("episode", { operationId: "publish-shots", expectedRevision: 3, stage: "shots" });
    assert.deepEqual(published.impact, preview);
    assert.equal(published.published?.clipGroups.length, 0);
    assert.deepEqual(service.versions("episode").map((item) => item.version), [2, 1]);
    assert.equal(service.version("episode", 2).snapshot.shots[0].id, "shot-a");
    assert.match(service.exportMarkdown("episode", "script", 1).markdown, /她发现信封/);
    assert.match(service.exportMarkdown("episode", "shots", 2).markdown, /镜头 ID：shot-a/);
    const reordered = await service.edit("episode", { operationId: "reorder", expectedRevision: 4, ops: [{ type: "reorder_shots", sceneId: "scene-a", ids: ["shot-b", "shot-a"] }] });
    assert.deepEqual(reordered.draft.shots.map((item) => item.id), ["shot-b", "shot-a"]);
    assert.deepEqual((await service.previewImpact("episode", "shots")).affectedShotIds, ["shot-b", "shot-a"]);
    const restored = service.restore("episode", 2, "restore", 5);
    assert.deepEqual(restored.draft.shots.map((item) => item.id), ["shot-a", "shot-b"]);
    assert.equal(restored.publishedVersion, 2);
});

test("scene reorder keeps shot IDs but changes their production order", async (t) => {
    const { service } = fixture(t);
    const second = { ...scene, id: "scene-b", heading: "门口", blocks: [{ id: "action-b", kind: "action" as const, text: "她推开门。" }] };
    await service.edit("episode", { operationId: "scenes", expectedRevision: 0, ops: [{ type: "upsert_scene", scene }, { type: "upsert_scene", scene: second }] });
    await service.publish("episode", { operationId: "script", expectedRevision: 1, stage: "script" });
    await service.edit("episode", { operationId: "shots", expectedRevision: 2, ops: [{ type: "upsert_shot", shot: shot("shot-a") }, { type: "upsert_shot", shot: shot("shot-b", "scene-b") }] });
    await service.publish("episode", { operationId: "shots-pub", expectedRevision: 3, stage: "shots" });
    const reordered = await service.edit("episode", { operationId: "reorder-scene", expectedRevision: 4, ops: [{ type: "reorder_scenes", ids: ["scene-b", "scene-a"] }] });
    assert.deepEqual(reordered.draft.shots.map((item) => item.id), ["shot-b", "shot-a"]);
    assert.deepEqual((await service.previewImpact("episode", "script")).changedSceneIds, ["scene-b", "scene-a"]);
});

test("dialogue and action blocks can be inserted, edited and reordered by stable ID", async (t) => {
    const { service } = fixture(t);
    await service.edit("episode", { operationId: "scene", expectedRevision: 0, ops: [{ type: "upsert_scene", scene }] });
    const inserted = await service.edit("episode", { operationId: "insert-dialogue", expectedRevision: 1, ops: [{ type: "upsert_script_block", sceneId: "scene-a", beforeBlockId: "action-a", block: { id: "dialogue-a", kind: "dialogue", speaker: "她", text: "是谁寄来的？" } }] });
    assert.deepEqual(inserted.draft.scenes[0].blocks.map((item) => item.id), ["dialogue-a", "action-a"]);
    const edited = await service.edit("episode", { operationId: "edit-blocks", expectedRevision: 2, ops: [{ type: "upsert_script_block", sceneId: "scene-a", block: { ...scene.blocks[0], text: "她看见信封上的署名。" } }, { type: "reorder_script_blocks", sceneId: "scene-a", ids: ["action-a", "dialogue-a"] }] });
    assert.equal(edited.draft.scenes[0].blocks[1].speaker, "她");
    assert.equal(edited.draft.scenes[0].blocks[0].text, "她看见信封上的署名。");
    const deleted = await service.edit("episode", { operationId: "delete-block", expectedRevision: 3, ops: [{ type: "delete_script_block", sceneId: "scene-a", id: "dialogue-a" }] });
    assert.deepEqual(deleted.draft.scenes[0].blocks.map((item) => item.id), ["action-a"]);
});

test("saving a shot's dialogue edits its shared text slice and keeps the other shot's part", async (t) => {
    const { service } = fixture(t);
    await service.edit("episode", { operationId: "scene", expectedRevision: 0, ops: [{ type: "upsert_scene", scene }] });
    // UTT_SH_A_8 「这只信封搬不走。」(8 chars) is spoken by SUB_P across two shots: SH_A covers frames 0-96 with text 0-5,
    // SH_B continues on frames 0-48 with text 5-8 — a legitimate cross-cut shared utterance.
    const sharedLine = "这只信封搬不走。";
    const shots = [
        { id: "SH_A", scene_id: "scene-a", timeline_id: "main", story_order: 0, duration_frames: 96, visual: "她盯着桌上的信封。", camera: { description: "static close-up" }, subject_usages: [], keyframes: [], utterance_refs: [{ utteranceId: "UTT_SH_A_8", role: "speaker", localStartFrame: 0, localEndFrame: 96, textStart: 0, textEnd: 5 }] },
        { id: "SH_B", scene_id: "scene-a", timeline_id: "main", story_order: 1, duration_frames: 96, visual: "特写：信封口被拆开。", camera: { description: "static insert" }, subject_usages: [], keyframes: [], utterance_refs: [{ utteranceId: "UTT_SH_A_8", role: "speaker", localStartFrame: 0, localEndFrame: 48, textStart: 5, textEnd: 8 }] },
    ];
    const source = { version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, character_registry: [{ id: "P", name: "小夏" }], scene_registry: [], subject_registry: [{ id: "SUB_P", kind: "character", entityRef: { ownerKind: "episode", ownerId: "episode", kind: "character", id: "P" }, pictureBindings: [] }], script_scenes: [{ id: "scene-a", scene_id: "scene-a", text: "她发现信封。" }], shots, segments: [{ id: "CLIP_1", shot_ids: ["SH_A", "SH_B"], mode: "T2VA" }], utterances: [{ id: "UTT_SH_A_8", speakerSubjectId: "SUB_P", text: sharedLine, voiceover: true, start: { shotId: "SH_A", localFrame: 0 }, end: { shotId: "SH_B", localFrame: 48 } }], asset_plan: [], ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] } };
    const engine = { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" };
    const director = { schemaVersion: 1, engine, source, sourceHash: directorHash(source), modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {} };
    await service.edit("episode", { operationId: "director", expectedRevision: 1, ops: [{ type: "set_director_production", director }] });
    const base = () => service.get("episode").revision;
    const snapshot = () => structuredClone(service.get("episode").draft.director!.source as Record<string, any>);

    // 1) Resave SH_A with the shared line byte-for-byte identical (plus its window): must succeed and touch nothing else.
    const before = snapshot();
    const resaved = await service.edit("episode", { operationId: "resave-unchanged", expectedRevision: base(), ops: [{ type: "set_director_shot_utterances", shotId: "SH_A", utterances: [{ utteranceId: "UTT_SH_A_8", speakerSubjectId: "SUB_P", text: sharedLine, voiceover: true, localStartFrame: 0, localEndFrame: 96 }] }] });
    assert.ok(resaved.revision > base() - 1);
    const after = snapshot();
    assert.deepEqual(after.utterances, before.utterances, "shared record must not be rewritten");
    assert.deepEqual(after.shots[0].utterance_refs, before.shots[0].utterance_refs, "text slice must survive the resave");
    assert.deepEqual(after.shots[1].utterance_refs, before.shots[1].utterance_refs, "the other shot's ref must be untouched");

    // Updating only delivery on a shared utterance must persist without changing
    // its canonical text or either Shot's timing/text slice.
    const delivery = "先在反打镜头原地说出前半句；切镜后再开始移动并说完后半句。";
    const deliveryEdit = await service.edit("episode", { operationId: "edit-shared-delivery", expectedRevision: base(), ops: [{ type: "set_director_shot_utterances", shotId: "SH_A", utterances: [{
        utteranceId: "UTT_SH_A_8", speakerSubjectId: "SUB_P", text: sharedLine, textMode: "partition", textCuts: [5], delivery,
        voiceover: true, localStartFrame: 0, localEndFrame: 96,
    }] }] });
    const deliverySource = deliveryEdit.draft.director!.source as Record<string, any>;
    assert.equal(deliverySource.utterances[0].delivery, delivery, "delivery-only changes must persist on the shared utterance");
    assert.equal(deliverySource.utterances[0].text, sharedLine, "delivery-only changes must preserve authored dialogue");
    assert.deepEqual(deliverySource.shots[0].utterance_refs, before.shots[0].utterance_refs, "delivery-only changes must preserve the first text/timing slice");
    assert.deepEqual(deliverySource.shots[1].utterance_refs, before.shots[1].utterance_refs, "delivery-only changes must preserve the continuation slice");
    const mutableService = service as any, originalEditedCandidate = mutableService.editedCandidate;
    mutableService.editedCandidate = function (...args: any[]) {
        const candidate = originalEditedCandidate.apply(this, args);
        candidate.draft.director.source.utterances[0].delivery = "模拟漏写";
        return candidate;
    };
    try {
        const revision = base();
        await assert.rejects(async () => await service.edit("episode", { operationId: "edit-delivery-rollback", expectedRevision: revision, ops: [{ type: "set_director_shot_utterances", shotId: "SH_A", utterances: [{
            utteranceId: "UTT_SH_A_8", speakerSubjectId: "SUB_P", text: sharedLine, textMode: "partition", textCuts: [5], delivery: "应保存的指导",
            voiceover: true, localStartFrame: 0, localEndFrame: 96,
        }] }] }), (error: any) => error.diagnostics?.some((item: any) => item.code === "WRITE_VERIFICATION_FAILED"));
        assert.equal(service.get("episode").revision, revision, "a failed field verification rolls back the entire edit");
        assert.equal((service.get("episode").draft.director!.source.utterances as any[])[0].delivery, delivery);
    } finally { mutableService.editedCandidate = originalEditedCandidate; }

    // 2) Each Shot edits only its own text slice; the shared canonical utterance stays concatenated without duplication.
    const editedPart = await service.edit("episode", { operationId: "edit-first-part", expectedRevision: base(), ops: [{ type: "set_director_shot_utterances", shotId: "SH_A", utterances: [{ utteranceId: "UTT_SH_A_8", speakerSubjectId: "SUB_P", text: "她抱紧信封", textMode: "segment", delivery, voiceover: true, localStartFrame: 0, localEndFrame: 96 }] }] });
    const editedSource = editedPart.draft.director!.source as Record<string, any>;
    assert.equal(editedSource.utterances[0].text, "她抱紧信封不走。", "the edited slice is stored once with the untouched continuation");
    assert.equal(editedSource.utterances[0].delivery, delivery, "editing a text slice must preserve the submitted delivery guidance");
    assert.deepEqual(editedSource.shots[1].utterance_refs[0], before.shots[1].utterance_refs[0], "the continuation window and text range stay intact");
    // 3) Removing the shared line from one shot stays blocked; other shots still speak it.
    await assert.rejects(async () => await service.edit("episode", { operationId: "remove-shared", expectedRevision: base(), ops: [{ type: "set_director_shot_utterances", shotId: "SH_A", utterances: [] }] }), /不能从本镜删除/);
    // 4) Exclusive lines keep working normally while the shared one rides along untouched.
    const extended = await service.edit("episode", { operationId: "add-exclusive", expectedRevision: base(), ops: [{ type: "set_director_shot_utterances", shotId: "SH_A", utterances: [{ utteranceId: "UTT_SH_A_8", speakerSubjectId: "SUB_P", text: "她抱紧信封", textMode: "segment", voiceover: true, localStartFrame: 0, localEndFrame: 96 }, { speakerSubjectId: "SUB_P", text: "是留给我的。", voiceover: false, localStartFrame: 70, localEndFrame: 90 }] }] });
    const nextSource = extended.draft.director!.source as Record<string, any>;
    assert.equal(nextSource.utterances.length, 2, "the exclusive line is added without touching the shared record");
    assert.equal(nextSource.utterances.find((line: any) => String(line.id) === "UTT_SH_A_8").text, "她抱紧信封不走。");
    assert.deepEqual(nextSource.shots[1].utterance_refs, before.shots[1].utterance_refs);
    const temporary = await service.edit("episode", { operationId: "add-temporary-speaker", expectedRevision: base(), ops: [{ type: "set_director_shot_utterances", shotId: "SH_A", utterances: [
        { utteranceId: "UTT_SH_A_8", speakerSubjectId: "SUB_P", text: "她抱紧信封", textMode: "segment", voiceover: true, localStartFrame: 0, localEndFrame: 96 },
        { speakerName: "窗外的守卫", text: "站住！", voiceover: true, localStartFrame: 70, localEndFrame: 90 },
    ] }] });
    const temporarySource = temporary.draft.director!.source as Record<string, any>;
    const temporaryLine = temporarySource.utterances.find((line: any) => line.speakerName === "窗外的守卫");
    assert.ok(temporaryLine, "the typed name is saved on the dialogue event");
    assert.equal(temporaryLine.speakerSubjectId, undefined, "a temporary speaker does not create or reference a registered Subject");
});

const governEngine = { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" };

function governSource() {
    return {
        version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        character_registry: [], asset_plan: [], utterances: [],
        scene_registry: [{ id: "ENV_A", name: "屋前" }, { id: "ENV_B", name: "蟒腹内" }],
        subject_registry: [{ id: "SUB_ENV_A", kind: "scene", entityRef: { ownerKind: "episode", ownerId: "episode", kind: "scene", id: "ENV_A" }, pictureBindings: [] }],
        script_scenes: [
            { id: "scene-1", scene_id: "ENV_A", scene_name: "场1", blocks: [{ id: "s1-b1", kind: "action", text: "甲" }] },
            { id: "scene-2", scene_id: "ENV_A", scene_name: "场2", blocks: [{ id: "s2-b1", kind: "action", text: "乙" }, { id: "s2-b2", kind: "dialogue", text: "丙" }] },
            { id: "scene-3", scene_id: "ENV_B", scene_name: "场3", blocks: [{ id: "s3-b1", kind: "action", text: "丁" }] },
            { id: "scene-4", scene_name: "场4", blocks: [{ id: "s4-b1", kind: "action", text: "戊" }] },
        ],
        shots: [{ id: "SH_A", scene_id: "ENV_A", source_scene_id: "scene-2", timeline_id: "main", story_order: 0, duration_frames: 96,
            visual: "她抬头。", camera: { description: "static" }, subject_usages: [], keyframes: [], utterance_refs: [] }],
        segments: [{ id: "CLIP_1", shot_ids: ["SH_A"], mode: "T2VA" }],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
    };
}

async function governDirector(service: EpisodeProductionService) {
    const source = governSource();
    const director = { schemaVersion: 1, engine: governEngine, source, sourceHash: directorHash(source), modules: {}, artifacts: [],
        assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {} };
    await service.edit("episode", { operationId: "govern-director", expectedRevision: 0, ops: [{ type: "set_director_production", director }] });
    return () => structuredClone(service.get("episode").draft.director!.source as Record<string, any>);
}

test("merging director scenes keeps every block in order and rewrites shot scene refs", async (t) => {
    const { service } = fixture(t);
    const source = await governDirector(service);
    const revision = service.get("episode").revision;
    await service.edit("episode", { operationId: "merge-same-env", expectedRevision: revision, ops: [
        { type: "merge_director_scenes", sceneIds: ["scene-1", "scene-2"], targetSceneId: "scene-2", title: "场1 合并" },
    ] });
    const merged = source();
    assert.deepEqual(merged.script_scenes.map((row: any) => row.id), ["scene-2", "scene-3", "scene-4"], "merged row keeps the target position and the others survive");
    assert.deepEqual(merged.script_scenes[0].blocks.map((block: any) => block.id), ["s1-b1", "s2-b1", "s2-b2"], "blocks follow the requested order without loss");
    assert.equal(merged.script_scenes[0].scene_name, "场1 合并");
    assert.equal(merged.script_scenes[0].scene_id, "ENV_A", "merged scene keeps its environment");
    assert.equal(merged.shots[0].source_scene_id, "scene-2", "shot pointing at the target keeps its ref");
});

test("merging scenes that point at different environments is rejected", async (t) => {
    const { service } = fixture(t);
    await governDirector(service);
    const revision = service.get("episode").revision;
    await assert.rejects(async () => await service.edit("episode", { operationId: "merge-cross-env", expectedRevision: revision, ops: [
        { type: "merge_director_scenes", sceneIds: ["scene-1", "scene-3"], targetSceneId: "scene-1" },
    ] }), /只能合并同一环境的场次/);
    assert.equal(service.get("episode").revision, revision, "a rejected merge leaves the revision untouched");
});

test("scene reorder requires the full list and reorders the script rows", async (t) => {
    const { service } = fixture(t);
    const source = await governDirector(service);
    const revision = service.get("episode").revision;
    await assert.rejects(async () => await service.edit("episode", { operationId: "reorder-partial", expectedRevision: revision, ops: [
        { type: "reorder_director_scenes", ids: ["scene-1", "scene-2"] },
    ] }), /必须一次包含全部场次/);
    await service.edit("episode", { operationId: "reorder-full", expectedRevision: revision, ops: [
        { type: "reorder_director_scenes", ids: ["scene-2", "scene-1", "scene-4", "scene-3"] },
    ] });
    assert.deepEqual(source().script_scenes.map((row: any) => row.id), ["scene-2", "scene-1", "scene-4", "scene-3"]);
});

test("?????????????????????????", async (t) => {
    const { service } = fixture(t);
    const camera = { framing: "MS", movement: "static", attention_subject_ids: ["SUB_P"] };
    const usages = [{ subjectId: "SUB_P", presentation: "visible", referencePurpose: ["identity"] }];
    const source: any = { version: 2, prompt_assembly: { version: 2 }, brief: "???????", fps_num: 24, fps_den: 1,
        subject_registry: [{ id: "SUB_P", kind: "character", entityRef: { ownerKind: "episode", ownerId: "episode", kind: "character", id: "P" }, pictureBindings: [] }],
        character_registry: [{ id: "P", name: "??" }], scene_registry: [{ id: "SC1", name: "??" }], script_scenes: [{ id: "SCENE1", scene_id: "SC1", text: "???" }],
        shots: ["SH1", "SH2"].map((id, index) => ({ id, scene_id: "SC1", timeline_id: "main", story_order: index, duration_frames: 96, visual: "?????", camera, subject_usages: usages, keyframes: [], utterance_refs: [] })),
        segments: [{ id: "CLIP_A", shot_ids: ["SH1"], mode: "T2VA" }, { id: "CLIP_B", shot_ids: ["SH2"], mode: "T2VA" }], utterances: [], asset_plan: [], asset_cards: [],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] } };
    const director = { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" }, source,
        sourceHash: directorHash(source), modules: {}, artifacts: [], assets: {}, shotInputs: Object.fromEntries(["SH1", "SH2"].map(id => [id, { keyframePolicy: "none", assetIds: [] }])), boundaries: [], executionAuthorized: false, unresolved: [], workflow: {} };
    const seeded = await service.edit("episode", { operationId: "seed-no-auto-refresh", expectedRevision: service.get("episode").revision, ops: [{ type: "set_director_production", director }] });
    const edited = await service.edit("episode", { operationId: "edit-shots-only", expectedRevision: seeded.revision, ops: [
        { type: "patch_director_source", entity: "shot", id: "SH1", patch: { visual: "??????" } },
        { type: "patch_director_source", entity: "shot", id: "SH2", patch: { visual: "??????" } },
    ] });
    assert.equal(((edited as any).clipRefreshes ?? []).length, 0, "??????????????");
    assert.equal(service.clipRefreshStore("episode").byEditAll("edit-shots-only").length, 0, "??????????????????");
    assert.equal((edited.draft.director!.source.shots as any[])[0].visual, "??????", "???????????");
});

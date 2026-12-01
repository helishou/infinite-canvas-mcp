import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildReusedCharacterSeeds, knownCharactersFromSources } from "./pipeline.js";
import { deriveSegmentReferenceBindings } from "./segment-reference-bindings.js";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "./production.js";

test("跨集角色索引只取真实登记，asset_plan 身份优先且按归一名去重", () => {
    const current = {
        asset_plan: [
            { id: "asset-prop-1", kind: "prop", asset_name: "提灯" },
            { id: "asset-scene-1", kind: "scene", entity_id: "entity-scene-1", asset_name: "山路" },
        ],
        character_registry: [],
    };
    const sibling = {
        asset_plan: [
            { id: "asset-character-chongliang", kind: "character", entity_id: "entity-character-chongliang", asset_name: "崇良", aliases: ["良儿"] },
            { id: "asset-character-python", kind: "character", entity_id: "entity-character-python", asset_name: "巨蟒", aliases: ["蟒妻", "妻"] },
        ],
        character_registry: [
            { id: "entity-character-chongliang", name: "崇良", aliases: ["崇郎"] },
        ],
    };
    const known = knownCharactersFromSources([current, sibling]);
    assert.deepEqual(known.map(item => item.name), ["崇良", "巨蟒"]);
    assert.equal(known[0].id, "asset-character-chongliang");
    assert.equal(known[0].entityId, "entity-character-chongliang");
    assert.deepEqual(known[0].aliases, ["良儿"], "asset_plan 先占位，后续 registry 不覆盖首条别名");
    assert.deepEqual(known[1].aliases, ["蟒妻", "妻"]);
    assert.equal(known.some(item => item.name === "提灯" || item.name === "山路"), false);
});

test("拆镜前种子沿用兄弟集 asset/entity 身份，未登记时才按名字稳定派生", () => {
    const seeds = buildReusedCharacterSeeds([
        { name: "崇良", aliases: ["良儿"], id: "asset-character-526xuk", entityId: "entity-character-16pxnor" },
        { name: "无名客", aliases: [], id: "", entityId: "" },
    ], value => `h-${value}`);
    assert.equal(seeds[0].plan.id, "asset-character-526xuk");
    assert.equal(seeds[0].plan.entity_id, "entity-character-16pxnor");
    assert.deepEqual(seeds[0].registry, { id: "entity-character-16pxnor", name: "崇良", aliases: ["良儿"] });
    assert.equal(seeds[1].plan.id, "asset-character-h-character:无名客");
    assert.equal(seeds[1].plan.entity_id, "entity-character-h-无名客");
    assert.equal(seeds[1].plan.kind, "character");
});

test("计划里已有角色时不再追加兄弟集角色；缺角色计划分支确实调用跨集复用", () => {
    const source = readFileSync(new URL("./pipeline.ts", import.meta.url), "utf8");
    assert.match(source, /if \(!assets\.some\(item => item\.kind === "character"\)\) \{[\s\S]{0,1600}knownCharactersFromSources\(\[initialSource, \.\.\.siblingSources\]\)/);
    assert.match(source, /const entityId = asset\.kind === "prop" \? "" : textOf\(asset\.entityId\) \|\|/);
    // 跨集身份只复用真实登记，不能按分场文本凭空造角色。
    assert.match(source, /synopsisKey\.includes\(normalizeName\(alias\)\)/);
    // script 阶段必须在算 characterRefs 之前把跨集角色种子登记进 source，并随镜头同批次落库。
    assert.match(source, /knownCharactersFromSources\(\[source, \.\.\.siblingSources\]\)/);
    assert.match(source, /const characterRefs = characterRefsOf\(source\)/);
    assert.match(source, /本集注册表为空但兄弟集已有真角色卡时，拆镜前先复用真实登记/);
    assert.match(source, /cleared\.source\.asset_plan = \[\.\.\.plan, \.\.\.reusedCharacterSeeds/);
});

test("复用种子经正式制作稿写回后仍能被段绑定派生命中", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reused-character-"));
    const db = new BackendDatabase(join(dir, "production.sqlite"));
    try {
        db.upsertCanvasFolder({ id: "drama", name: "测试剧目", createdAt: new Date().toISOString(), isDrama: true });
        db.createCanvasProject({ id: "canvas", title: "第一集", revision: 0, nodes: [], connections: [] });
        db.upsertDramaEpisode({ id: "episode", dramaId: "drama", episodeNumber: 3, title: "第三章", synopsis: "崇良与巨蟒对峙", fullPlot: "", canvasId: "canvas", createdAt: "now", updatedAt: "now" });
        const service = new EpisodeProductionService(db, undefined, dir);
        await service.edit("episode", { operationId: "seed-brief", expectedRevision: 0, ops: [{ type: "set_director_brief", brief: "第三章" }] });
        const director = structuredClone(service.get("episode").draft.director!) as Record<string, any>;
        const seeds = buildReusedCharacterSeeds(knownCharactersFromSources([{
            asset_plan: [{ id: "asset-character-chongliang", kind: "character", entity_id: "entity-character-chongliang", asset_name: "崇良" }],
            character_registry: [],
        }]), value => `h-${value}`);
        director.source.asset_plan = [...(director.source.asset_plan || []), ...seeds.map(seed => seed.plan)];
        director.source.character_registry = [...(director.source.character_registry || []), ...seeds.map(seed => seed.registry)];
        director.source.shots = [{ id: "shot-1", duration_frames: 48, characters: [{ id: "entity-character-chongliang" }], scene_id: "" }];
        director.source.segments = [{ id: "seg-1", shot_ids: ["shot-1"] }];
        director.assets = { "asset-character-chongliang": { version: "v1", status: "generated", storageKey: "image:real-chongliang" } };
        await service.edit("episode", { operationId: "seed-reused", expectedRevision: service.get("episode").revision,
            ops: [{ type: "set_director_production", director: director as any }] });
        const written = service.get("episode").draft.director as Record<string, any>;
        assert.equal(written.source.character_registry[0].id, "entity-character-chongliang");
        assert.equal(written.source.asset_plan[0].id, "asset-character-chongliang");

        const derived = deriveSegmentReferenceBindings(written.source, written as any, "seg-1", ["shot-1"], written.source.shots);
        assert.equal(derived.bindings.length, 1);
        assert.equal(derived.bindings[0].assetId, "asset-character-chongliang");
        assert.equal(derived.bindings[0].storageKey, "image:real-chongliang");
        assert.equal(derived.bindings[0].label, "<Picture 1>");
    } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("五集正式稿写回后每段都派生到真实资产图", async () => {
    const dir = mkdtempSync(join(tmpdir(), "five-episode-formal-"));
    const db = new BackendDatabase(join(dir, "production.sqlite"));
    try {
        db.upsertCanvasFolder({ id: "drama", name: "测试剧目", createdAt: new Date().toISOString(), isDrama: true });
        for (let no = 1; no <= 5; no += 1) {
            const episodeId = `episode-${no}`, canvasId = `canvas-${no}`;
            const charId = `entity-character-e${no}`, sceneId = `entity-scene-e${no}`;
            const charAsset = `asset-character-e${no}`, propAsset = `asset-prop-e${no}`, sceneAsset = `asset-scene-e${no}`;
            db.createCanvasProject({ id: canvasId, title: `第${no}集`, revision: 0, nodes: [], connections: [] });
            db.upsertDramaEpisode({ id: episodeId, dramaId: "drama", episodeNumber: no, title: `第${no}集`, synopsis: "角色在场景中使用道具", fullPlot: "", canvasId, createdAt: "now", updatedAt: "now" });
            const service = new EpisodeProductionService(db, undefined, dir);
            await service.edit(episodeId, { operationId: `brief-${no}`, expectedRevision: 0, ops: [{ type: "set_director_brief", brief: `第${no}集` }] });
            const director = structuredClone(service.get(episodeId).draft.director!) as Record<string, any>;
            director.source.asset_plan = [
                { id: charAsset, kind: "character", entity_id: charId, asset_name: `角色${no}` },
                { id: propAsset, kind: "prop", asset_name: `道具${no}` },
                { id: sceneAsset, kind: "scene", entity_id: sceneId, asset_name: `场景${no}` },
            ];
            director.source.character_registry = [{ id: charId, name: `角色${no}` }];
            director.source.scene_registry = [{ id: sceneId, name: `场景${no}` }];
            director.source.shots = [{ id: `shot-${no}`, duration_frames: 48, characters: [{ id: charId }], scene_id: sceneId }];
            director.source.segments = [{ id: `seg-${no}`, shot_ids: [`shot-${no}`] }];
            director.shotInputs = { [`shot-${no}`]: { assetIds: [propAsset] } };
            director.assets = {
                [charAsset]: { version: "v1", status: "generated", storageKey: `image:char-${no}` },
                [propAsset]: { version: "v1", status: "generated", storageKey: `image:prop-${no}` },
                [sceneAsset]: { version: "v1", status: "generated", storageKey: `image:scene-${no}` },
            };
            await service.edit(episodeId, { operationId: `formal-${no}`, expectedRevision: service.get(episodeId).revision,
                ops: [{ type: "set_director_production", director: director as any }] });
            const written = service.get(episodeId).draft.director as Record<string, any>;
            const derived = deriveSegmentReferenceBindings(written.source, written as any, `seg-${no}`, [`shot-${no}`], written.source.shots);
            assert.equal(derived.bindings.length, 3, `第${no}集应有三张参考图`);
            assert.deepEqual(derived.bindings.map((binding) => binding.storageKey).sort(),
                [`image:char-${no}`, `image:prop-${no}`, `image:scene-${no}`].sort());
            assert.equal(derived.warnings.length, 0, `第${no}集不应有缺图告警`);
        }
    } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

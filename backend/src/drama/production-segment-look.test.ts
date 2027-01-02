import { lookSubjectIndex, segmentLookBaselines } from "./shot-outfits.js";
import { compileReferenceSubmission, observedSegmentLook } from "@basketikun/canvas-agent/reference-contract";
import { clipInputHash, productionClipProjection } from "./clip-inputs.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { directorModules, directorProductionSchema, resolveSubjectPictureBindingIds, type DirectorProduction, type ProductionOperation } from "@basketikun/canvas-agent/drama/production-contract";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { EpisodeProductionService } from "./production.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { directorHash } from "./director.js";
import { createStores } from "../stores/index.js";
import { EpisodeProductionRunner } from "./production-runner.js";
import type { CanvasGenerationService } from "../canvas/generation-service.js";
import { h3Prompt } from "../../tests/h3-prompt.js";

function fixture(t: test.TestContext, shared = false, seed?: (db: BackendDatabase, directory: string) => void) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "segment-look-"));
    const db = new BackendDatabase(path.join(directory, "runtime.sqlite")), events = new BackendEventBus();
    db.upsertCanvasFolder({ id: "drama", name: "Drama", createdAt: new Date().toISOString(), isDrama: true });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Episode", synopsis: "" });
    const looks = [{ storageKey: "image:look-a", outfit: "常服" }, { storageKey: "image:look-b", outfit: "嫁衣" }];
    if (shared) {
        // 共享资产真值节点在共享画布；分集节点只是 writeThrough 投影，没有本地 characterImages。
        db.createCanvasProject({
            id: "SHARED", title: "Shared canvas", connections: [],
            nodes: [{ id: "shared-char", type: "character", title: "人物", position: { x: 0, y: 0 }, width: 240, height: 320,
                metadata: { characterName: "人物", characterPrimaryIndex: 0, characterImages: looks } }],
        });
    }
    db.createCanvasProject({
        id: "CANVAS_EP", title: "Fixture canvas", connections: [],
        nodes: [
            { id: "IMAGE_P", type: "character", title: "人物", position: { x: 0, y: 0 }, width: 240, height: 320,
                metadata: { productionEntity: { ownerKind: "episode", ownerId: "ep", kind: "character", entityId: "P" }, ...(shared
                    ? { characterName: "人物", sharedAssetReference: { dramaId: "drama", assetId: "shared-char", sourceProjectId: "SHARED", sourceNodeId: "shared-char", writeThrough: true } }
                    : { characterName: "人物", characterPrimaryIndex: 0, characterImages: looks }) } },
            { id: "IMAGE_Q", type: "character", title: "替身", position: { x: 300, y: 0 }, width: 240, height: 320,
                metadata: { characterName: "替身", characterPrimaryIndex: 0, characterImages: [{ storageKey: "image:q-1", outfit: "替身常服" }, { storageKey: "image:q-2", outfit: "替身真身" }] } },
        ],
    });
    db.updateDramaEpisode("ep", { canvasId: "CANVAS_EP" });
    seed?.(db, directory);
    const service = new EpisodeProductionService(db, events, directory, false, () => {});
    t.after(() => { db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    return service;
}

function directorV2(): DirectorProduction {
    const source = {
        version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1,
        character_registry: [{ id: "P", name: "人物" }], scene_registry: [{ id: "SCENE", name: "鸡窝外" }],
        script_scenes: [{ id: "SCENE", scene_id: "SCENE", scene_name: "鸡窝外", text: "", beat_ids: [] }],
        subject_registry: [{ id: "P", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "P" }, pictureBindings: [
            { id: "P_ID", assetId: "A1", sourceNode: { projectId: "CANVAS_EP", nodeId: "IMAGE_P" }, selection: { mode: "node_selection" }, provides: ["identity"], retain: ["identity"], exclude: ["pose"], applicableState: {}, defaultFor: ["identity"] },
        ] }],
        asset_plan: [{ id: "A1", kind: "character", shot_ids: ["S1"] }], asset_cards: [], utterances: [],
        shots: [{ id: "S1", scene_id: "SCENE", timeline_id: "main", story_order: 0, duration_frames: 48,
            subject_usages: [{ subjectId: "P", presentation: "visible", pictureBindingIds: ["P_ID"], referencePurpose: ["identity"], continuityFactIds: [], stateRequirements: [] }],
            camera: { framing: "MCU", attention_subject_ids: ["P"], editorial_reason: "Keep the character readable." },
            visual: "The character looks toward the window.", keyframes: [], utterance_refs: [] }],
        segments: [{ id: "C1", shot_ids: ["S1"], mode: "Ref2VA", mode_lock: "Ref2VA", mode_selection_reason: "Use the approved identity reference." }],
        ledger: { contract_version: 2, facts: [], timelines: [{ id: "main" }], initial: [], events: [], requirements: [], coverage: [] },
        unrelated_story_material: "unrelated archived production notes ".repeat(200),
    };
    const director = directorProductionSchema.parse({ schemaVersion: 1,
        engine: { commit: "a".repeat(40), patchVersion: "fixture", runtimeId: "fixture", version: "4.3.9" },
        source, sourceHash: "b".repeat(64),
        modules: Object.fromEntries(directorModules.map(module => [module, { status: "planned", evidence: [], unresolved: [] }])),
        artifacts: [], assets: { A1: { assetId: "A1", version: "v1", status: "planned" } },
        shotInputs: { S1: { keyframePolicy: "none", assetIds: [] } }, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {},
    });
    director.sourceHash = directorHash(director.source);
    return director;
}

test("角色主图可以追溯到同画布流水线结果节点，错误的任务归属仍拒绝", t => {
    const director = directorV2(), storageKey = "image:look-a", bytes = Buffer.from("portrait");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const selectedResult = { projectId: "CANVAS_EP", nodeId: "IMAGE_P", taskId: "task", storageKey };
    Object.assign(director.assets.A1, { storageKey, sha256, nodeId: "IMAGE_P", selectedResult });
    const service = fixture(t, false, (db, dir) => {
        const filePath = path.join(dir, "portrait.png");
        fs.writeFileSync(filePath, bytes);
        db.upsertMediaFile({ storageKey, filePath, mimeType: "image/png", bytes: bytes.length, width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
        const result = { storageKey, generationTaskId: "task" };
        db.applyCanvasProjectOperations("CANVAS_EP", undefined, [
            { type: "add_node", id: "result", nodeType: "image", metadata: result },
            { type: "update_node", id: "IMAGE_P", metadata: { ...result, productionAssetId: "A1", characterImages: [result] } },
        ], { runtimeWrite: true });
        db.createTask("task", "canvas-image", { projectId: "CANVAS_EP", nodeId: "result" }, {});
        db.updateTask("task", { status: "succeeded", result: { media: [{ storageKey }] } });
    });
    service.get("ep");
    assert.equal(service.resolveSubjectPictureInputs("ep", director).assets.A1.storageKey, storageKey);
    selectedResult.nodeId = "IMAGE_Q";
    assert.throws(() => service.resolveSubjectPictureInputs("ep", director), /成功任务和归档结果/);
});

test("共享画布智能出图登记到角色卡后可跨节点使用，拒绝错配任务和归档", t => {
    const storageKey = "image:look-a", bytes = Buffer.from("shared smart portrait");
    const image = { storageKey, generationTaskId: "smart-portrait" };
    let db!: BackendDatabase, library = "";
    const service = fixture(t, false, (database, dir) => {
        db = database;
        const filePath = path.join(dir, "portrait.png");
        fs.writeFileSync(filePath, bytes);
        db.upsertMediaFile({ storageKey, filePath, mimeType: "image/png", bytes: bytes.length, width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
        library = ensureProductionCanvas(db, "shared-assets", "drama").project.id;
        db.applyCanvasProjectOperations(library, undefined, [
            { type: "add_node", nodeType: "config", id: "smart", metadata: image },
            { type: "add_node", nodeType: "character", id: "shared", metadata: {
                storageKey, characterImages: [image], characterPrimaryIndex: 0, sharedLibraryAssetId: "A1" } },
        ], { runtimeWrite: true });
        db.createTask(image.generationTaskId, "canvas-image", { projectId: library, nodeId: "smart" }, {});
        db.updateTask(image.generationTaskId, { status: "succeeded", result: { media: [{ storageKey }] } });
    });
    service.get("ep");
    const director = directorV2(), src = director.source as Record<string, any>;
    src.asset_plan[0].sharedSource = { dramaId: "drama", sourceProjectId: library, sourceNodeId: "shared", assetId: "A1" };
    src.subject_registry[0].pictureBindings[0].sourceNode = { projectId: library, nodeId: "shared" };
    const resolve = () => service.resolveSubjectPictureInputs("ep", director).assets.A1;
    assert.equal(resolve().sha256, createHash("sha256").update(bytes).digest("hex"));
    db.updateTask(image.generationTaskId, { result: { media: [{ storageKey: "image:other" }] } });
    assert.throws(resolve, /成功任务和归档结果/);
    db.updateTask(image.generationTaskId, { result: { media: [{ storageKey }] } });
    db.applyCanvasProjectOperations(library, undefined, [{ type: "update_node", id: "smart", metadata: { generationTaskId: "other" } }], { runtimeWrite: true });
    assert.throws(resolve, /成功任务和归档结果/);
});

test("跨集角色图沿共享源反查原始任务，不接受别的角色借用同一图片", t => {
    const storageKey = "image:look-a", bytes = Buffer.from("shared portrait");
    const image = { storageKey, generationTaskId: "portrait", sha256: createHash("sha256").update(bytes).digest("hex") };
    let db!: BackendDatabase;
    const service = fixture(t, false, (database, dir) => {
        db = database;
        const filePath = path.join(dir, "shared.png");
        fs.writeFileSync(filePath, bytes);
        db.upsertMediaFile({ storageKey, filePath, mimeType: "image/png", bytes: bytes.length, width: 8, height: 8, durationMs: null, createdAt: new Date().toISOString() });
        const library = ensureProductionCanvas(db, "shared-assets", "drama").project.id;
        const ref = { dramaId: "drama", sourceProjectId: library, sourceNodeId: "shared", assetId: "A1" };
        const meta = { productionAssetId: "A1", storageKey, characterImages: [image], characterPrimaryIndex: 0 };
        db.upsertAssetRecord({ id: "A1", kind: "character", title: "人物", coverUrl: "", tags: [], folderId: null,
            dramaId: "drama", source: "production-shared", note: null, data: {}, metadata: { sharedAssetSource: ref },
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
        db.applyCanvasProjectOperations(library, undefined, [{ type: "add_node", nodeType: "character", id: "shared",
            metadata: { ...meta, sharedLibraryAssetId: "A1" } }], { runtimeWrite: true });
        db.createCanvasProject({ id: "origin", nodes: [], connections: [] });
        db.upsertDramaEpisode({ id: "ep2", dramaId: "drama", episodeNumber: 2, title: "Origin", canvasId: "origin", synopsis: "" });
        db.applyCanvasProjectOperations("origin", undefined, [
            { type: "add_node", id: "result", nodeType: "image", metadata: image },
            { type: "add_node", id: "actor", nodeType: "character", metadata: { sharedAssetReference: ref } },
        ], { runtimeWrite: true });
        db.applyCanvasProjectOperations("CANVAS_EP", undefined, [{ type: "update_node", id: "IMAGE_P", metadata: meta }], { runtimeWrite: true });
        db.createTask("portrait", "canvas-image", { projectId: "origin", nodeId: "result" }, {});
        db.updateTask("portrait", { status: "succeeded", result: { media: [{ storageKey }] } });
    });
    service.get("ep");
    assert.equal(service.resolveSubjectPictureInputs("ep", directorV2()).assets.A1.storageKey, storageKey);
    db.applyCanvasProjectOperations("CANVAS_EP", undefined, [{ type: "update_node", id: "IMAGE_P", metadata: { productionAssetId: "other" } }], { runtimeWrite: true });
    assert.throws(() => service.resolveSubjectPictureInputs("ep", directorV2()), /成功任务和归档结果/);
    // 消费分集已登记新目录 ID，原始出图分集保留历史 ID，但共享节点本身没有换。
    const sourceProjectId = ensureProductionCanvas(db, "shared-assets", "drama").project.id;
    const sharedSource = { dramaId: "drama", sourceProjectId, sourceNodeId: "shared", assetId: "catalog-v2" };
    db.db.prepare("INSERT INTO shared_asset_aliases VALUES('drama','character','asset','','catalog-v2','A1','fixture verified historical catalog')").run();
    const migrated = directorV2();
    const src = migrated.source as Record<string, any>;
    Object.assign(src.asset_plan[0], { id: sharedSource.assetId, sharedSource });
    Object.assign(src.subject_registry[0].pictureBindings[0], { assetId: sharedSource.assetId,
        sourceNode: { projectId: sourceProjectId, nodeId: sharedSource.sourceNodeId } });
    assert.equal(service.resolveSubjectPictureInputs("ep", migrated).assets[sharedSource.assetId].storageKey, storageKey);
    // 本集投影和原始出图分集仍携带已验证的 canonical ID。
    // 仅目录 ID 更名，不应导致同一实体的图片被拒绝，也不能接受任意伪造目录 ID。
    db.applyCanvasProjectOperations("CANVAS_EP", undefined, [{ type: "add_node", id: "alias-consumer", nodeType: "character",
        metadata: { sharedAssetReference: { ...sharedSource, assetId: "A1" } } }], { runtimeWrite: true });
    src.subject_registry[0].pictureBindings[0].sourceNode = { projectId: "CANVAS_EP", nodeId: "alias-consumer" };
    assert.equal(service.resolveSubjectPictureInputs("ep", migrated).assets[sharedSource.assetId].storageKey, storageKey);
    src.asset_plan[0].sharedSource = { ...sharedSource, assetId: "unverified-directory" };
    assert.throws(() => service.resolveSubjectPictureInputs("ep", migrated), /共享来源身份|历史来源无法验证/);
    src.subject_registry[0].pictureBindings[0].sourceNode = { projectId: sourceProjectId, nodeId: sharedSource.sourceNodeId };
    assert.throws(() => service.resolveSubjectPictureInputs("ep", migrated), /成功任务和归档结果|历史来源无法验证/);
    src.asset_plan[0].sharedSource = { ...sharedSource, sourceNodeId: "missing" };
    assert.throws(() => service.resolveSubjectPictureInputs("ep", migrated), /共享来源节点|不存在/);
});

test("段级换造型：写 shot.subject_usages 显式选造型绑定，幂等复用同图绑定", t => {
    const service = fixture(t), director = directorV2();
    const created = service.get("ep");
    service.edit("ep", { operationId: "save-v2", expectedRevision: created.revision, ops: [{ type: "set_director_production", director }] });

    const before = service.get("ep");
    const saved = service.edit("ep", { operationId: "set-look", expectedRevision: before.revision, ops: [
        { type: "set_segment_subject_look", segmentId: "C1", subjectId: "P", storageKey: "image:look-b", fromStorageKey: "image:look-a" },
    ] });
    const source = saved.draft.director!.source as Record<string, any>;
    const segment = (source.segments as any[]).find(row => row.id === "C1");
    assert.deepEqual(segment.referenceOverrides.lookOverrides, [{ subjectId: "P", fromStorageKey: "image:look-a", toStorageKey: "image:look-b" }], "投影要依靠这条覆写压过画布旧图");
    const subject = (source.subject_registry as any[]).find(row => row.id === "P");
    const look = subject.pictureBindings.find((binding: any) => binding.selection?.mode === "selected_result");
    assert.ok(look, "应补一条 selected_result 造型绑定");
    assert.deepEqual(look.provides, ["identity", "clothing"], "造型就是这个角色的身份图（同时带出这套造型的服装）");
    assert.equal(look.selection.resultId, "IMAGE_P:character-image:image:look-b");
    assert.equal(look.sourceNode.nodeId, "IMAGE_P");
    const usage = (source.shots as any[])[0].subject_usages[0];
    assert.equal(usage.pictureBindingMode, "explicit");
    assert.deepEqual(usage.pictureBindingIds, [look.id]);

    // 再选回常服：同图绑定复用，不重复增长。
    const again = service.get("ep");
    const back = service.edit("ep", { operationId: "set-look-a", expectedRevision: again.revision, ops: [
        { type: "set_segment_subject_look", segmentId: "C1", subjectId: "P", storageKey: "image:look-a" },
    ] });
    const after = back.draft.director!.source as Record<string, any>;
    const looks = (after.subject_registry as any[]).find(row => row.id === "P").pictureBindings
        .filter((binding: any) => binding.selection?.mode === "selected_result");
    assert.equal(looks.length, 2, "两套造型各一条绑定，不重复");
    assert.equal((after.shots as any[])[0].subject_usages[0].pictureBindingIds[0],
        looks.find((binding: any) => binding.selection.resultId === "IMAGE_P:character-image:image:look-a")!.id);
});

test("段级换造型：共享资产 writeThrough 角色从共享画布节点读造型目录", t => {
    const service = fixture(t, true), director = directorV2();
    const created = service.get("ep");
    service.edit("ep", { operationId: "save-v2", expectedRevision: created.revision, ops: [{ type: "set_director_production", director }] });
    const before = service.get("ep");
    const saved = service.edit("ep", { operationId: "shared-look", expectedRevision: before.revision, ops: [
        { type: "set_segment_subject_look", segmentId: "C1", subjectId: "P", storageKey: "image:look-b" },
    ] });
    const source = saved.draft.director!.source as Record<string, any>;
    const look = (source.subject_registry as any[]).find(row => row.id === "P").pictureBindings
        .find((binding: any) => binding.selection?.mode === "selected_result");
    assert.equal(look?.selection.resultId, "IMAGE_P:character-image:image:look-b");
    assert.deepEqual((source.shots as any[])[0].subject_usages[0].pictureBindingIds, [look.id]);
});

test("段级换角色/换造型：把本段角色换成另一个主体的指定造型", t => {
    const service = fixture(t), director = directorV2();
    const source = director.source as Record<string, any>;
    // 追加第二个角色 Q（替身），带两条造型绑定与一条镜头出镜记录。
    (source.character_registry as any[]).push({ id: "Q", name: "替身" });
    (source.asset_plan as any[]).push({ id: "A2", kind: "character", shot_ids: ["S1"] });
    (source.subject_registry as any[]).push({ id: "Q", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "Q" }, pictureBindings: [
        { id: "Q_ID", assetId: "A2", sourceNode: { projectId: "CANVAS_EP", nodeId: "IMAGE_Q" }, selection: { mode: "node_selection" }, provides: ["identity"], retain: ["identity"], exclude: [], applicableState: {}, defaultFor: ["identity"] },
    ] });
    director.sourceHash = directorHash(director.source);
    const created = service.get("ep");
    service.edit("ep", { operationId: "save-v2", expectedRevision: created.revision, ops: [{ type: "set_director_production", director }] });

    const before = service.get("ep");
    const saved = service.edit("ep", { operationId: "swap-look", expectedRevision: before.revision, ops: [
        { type: "set_segment_subject_replacement", segmentId: "C1", subjectId: "P", replacementSubjectId: "Q", storageKey: "image:q-2" },
    ] });
    const after = saved.draft.director!.source as Record<string, any>;
    const usages = (after.shots as any[])[0].subject_usages;
    assert.equal(usages.some((usage: any) => usage.subjectId === "P"), false, "旧角色条目应被替换掉");
    const swapped = usages.find((usage: any) => usage.subjectId === "Q");
    assert.ok(swapped, "应出现替换后的角色");
    const look = (after.subject_registry as any[]).find(row => row.id === "Q").pictureBindings
        .find((binding: any) => binding.selection?.mode === "selected_result");
    assert.equal(look?.selection.resultId, "IMAGE_Q:character-image:image:q-2");
    assert.deepEqual(swapped.pictureBindingIds, [look.id]);
});

test("段级换造型：主体没有图片绑定时按 entityRef 定位本集角色节点并补身份绑定", t => {
    const service = fixture(t), director = directorV2();
    const source = director.source as Record<string, any>;
    (source.subject_registry as any[])[0].pictureBindings = [];
    (source.shots as any[])[0].subject_usages[0].pictureBindingIds = [];
    director.sourceHash = directorHash(director.source);
    const created = service.get("ep");
    service.edit("ep", { operationId: "save-v2", expectedRevision: created.revision, ops: [{ type: "set_director_production", director }] });

    const before = service.get("ep");
    const saved = service.edit("ep", { operationId: "look-without-binding", expectedRevision: before.revision, ops: [
        { type: "set_segment_subject_look", segmentId: "C1", subjectId: "P", storageKey: "image:look-b" },
    ] });
    const after = saved.draft.director!.source as Record<string, any>;
    const bindings = (after.subject_registry as any[]).find(row => row.id === "P").pictureBindings;
    const identity = bindings.find((binding: any) => binding.selection?.mode === "node_selection");
    assert.equal(identity?.sourceNode?.nodeId, "IMAGE_P", "应补一条指向本集角色节点的身份绑定");
    const look = bindings.find((binding: any) => binding.selection?.mode === "selected_result");
    assert.equal(look?.selection.resultId, "IMAGE_P:character-image:image:look-b");
    assert.deepEqual((after.shots as any[])[0].subject_usages[0].pictureBindingIds, [look.id]);
});

test("段级换造型：subjectId 传成历史实体节点 ID 时也能定位到主体（老绑定兼容）", t => {
    const service = fixture(t), director = directorV2();
    const created = service.get("ep");
    service.edit("ep", { operationId: "save-v2", expectedRevision: created.revision, ops: [{ type: "set_director_production", director }] });
    const before = service.get("ep");
    // 历史投影里 binding.subjectId 存的是制作实体节点 ID，不是 subject_registry 的 subjectId。
    const saved = service.edit("ep", { operationId: "look-by-node-id", expectedRevision: before.revision, ops: [
        { type: "set_segment_subject_look", segmentId: "C1", subjectId: "IMAGE_P", storageKey: "image:look-b" },
    ] });
    const source = saved.draft.director!.source as Record<string, any>;
    const usage = (source.shots as any[])[0].subject_usages[0];
    const look = (source.subject_registry as any[]).find(row => row.id === "P").pictureBindings
        .find((binding: any) => binding.selection?.mode === "selected_result");
    assert.deepEqual(usage.pictureBindingIds, [look.id], "节点 ID 也要能落到真实主体上");
});

test("段级换造型：共享资产裸 id library-AST-CHAR-MULI 能落到长 subjectId 主体", (t: test.TestContext) => {
    const service = fixture(t), director = directorV2();
    const source = director.source as Record<string, any>;
    const fullSubjectId = "CHAR_production-shared-assets-x_library-AST-CHAR-MULI";
    source.subject_registry[0].id = fullSubjectId;
    source.subject_registry[0].entityRef.id = fullSubjectId;
    source.shots[0].subject_usages[0].subjectId = fullSubjectId;
    director.sourceHash = directorHash(director.source);
    const created = service.get("ep");
    service.edit("ep", { operationId: "save-v2", expectedRevision: created.revision, ops: [{ type: "set_director_production", director }] });

    const before = service.get("ep");
    const saved = service.edit("ep", { operationId: "look-by-asset-suffix", expectedRevision: before.revision, ops: [
        { type: "set_segment_subject_look", segmentId: "C1", subjectId: "library-AST-CHAR-MULI", storageKey: "image:look-b" },
    ] });
    const after = (saved as any).draft.director!.source as Record<string, any>;
    const look = (after.subject_registry as any[]).find(row => row.id === fullSubjectId).pictureBindings
        .find((binding: any) => binding.selection?.mode === "selected_result");
    assert.ok(look, "裸资产后缀也要定位到主体并补服装绑定");
    assert.deepEqual((after.shots as any[])[0].subject_usages[0].pictureBindingIds, [look.id]);
});

test("段级换造型：非本角色节点的图与不在本段的角色都明确拒绝", t => {
    const service = fixture(t), director = directorV2();
    const created = service.get("ep");
    service.edit("ep", { operationId: "save-v2", expectedRevision: created.revision, ops: [{ type: "set_director_production", director }] });
    const current = service.get("ep");
    assert.throws(() => service.edit("ep", { operationId: "bad-image", expectedRevision: current.revision, ops: [
        { type: "set_segment_subject_look", segmentId: "C1", subjectId: "P", storageKey: "image:not-this-node" },
    ] }), /SEGMENT_LOOK_IMAGE_UNKNOWN/);
    assert.throws(() => service.edit("ep", { operationId: "bad-subject", expectedRevision: current.revision, ops: [
        { type: "set_segment_subject_look", segmentId: "C1", subjectId: "NOPE", storageKey: "image:look-b" },
    ] }), /SEGMENT_LOOK_SUBJECT_UNKNOWN/);
});

test("one look operation schedules two Shots, leaves a third untouched, rejects an invalid Shot atomically and replays", t => {
    const service = fixture(t), director = directorV2(), source = director.source as Record<string, any>;
    const shot = source.shots[0];
    for (const id of ["S2", "S3"]) {
        source.shots.push({ ...structuredClone(shot), id, story_order: source.shots.length });
        director.shotInputs[id] = structuredClone(director.shotInputs.S1);
        source.segments[0].shot_ids.push(id);
    }
    director.sourceHash = directorHash(source);
    const start = service.get("ep");
    service.edit("ep", { operationId: "init", expectedRevision: start.revision, ops: [{ type: "set_director_production", director }] });
    const op = { type: "set_segment_subject_look" as const, segmentId: "C1", subjectId: "P",
        shotLooks: [{ shotId: "S1", storageKey: "image:look-a" }, { shotId: "S2", storageKey: "image:look-b" }] };
    const revision = service.get("ep").revision;
    assert.throws(() => service.edit("ep", { operationId: "bad", expectedRevision: revision, ops: [{ ...op,
        shotLooks: [op.shotLooks[0], { ...op.shotLooks[1], shotId: "outside" }] }] }), /SEGMENT_LOOK_SHOT_UNKNOWN/);
    assert.equal(service.get("ep").revision, revision);
    const request = { operationId: "two-looks", expectedRevision: revision, ops: [op] };
    const saved = service.edit("ep", request);
    const updated = saved.draft.director!.source as Record<string, any>;
    const pictures = updated.subject_registry[0].pictureBindings;
    assert.deepEqual(updated.shots.map((s: any) => s.subject_usages[0].pictureBindingIds
        .map((id: string) => pictures.find((pic: any) => pic.id === id).selection.resultId ?? id)), [
        ["IMAGE_P:character-image:image:look-a"], ["IMAGE_P:character-image:image:look-b"], ["P_ID"],
    ]);
    const canvas = service.storageDatabase().getCanvasProject("CANVAS_EP")!;
    const clip = (canvas.nodes as any[]).flatMap(node => node.metadata?.segments || []).find(row => row.productionClipProjection?.targetId === "C1");
    assert.deepEqual(clip?.productionClipProjection.shotOutfits.map((row:any)=>[row.shot,row.storageKey]), [
        [1,"image:look-a"], [2,"image:look-b"],
    ], "the committed H3 row must already carry the new schedule in this same transaction");
    const replay = service.edit("ep", request);
    assert.equal(replay.revision, saved.revision);
    assert.deepEqual(replay.draft.director!.source, saved.draft.director!.source);
});

test("H3/Studio use the displayed per-Shot look baseline; disjoint writes merge, overlap rejects atomically", t => {
    const service = fixture(t), director = directorV2(), src = director.source as Record<string, any>;
    src.shots.push({ ...structuredClone(src.shots[0]), id: "S2", story_order: 1 });
    director.shotInputs.S2 = structuredClone(director.shotInputs.S1);
    src.segments[0].shot_ids.push("S2");
    director.sourceHash = directorHash(src);
    const initial = service.edit("ep", { operationId: "save", expectedRevision: service.get("ep").revision,
        ops: [{ type: "set_director_production", director }] });
    const projected = productionClipProjection({ nodes: [] }, initial.draft, initial.draft.clipGroups[0], "physical", undefined, false, undefined, undefined, [], true);
    assert.ok(projected.segment, projected.result.diagnostics.join("; "));
    const projection = projected.segment.productionClipProjection;
    const firstView = observedSegmentLook(projection, "P")!;
    assert.deepEqual(Object.keys("shots" in firstView ? firstView.shots : {}).sort(), ["S1", "S2"]);

    const edit = (operationId: string, op: ProductionOperation) => service.edit("ep", {
        operationId, expectedRevision: service.get("ep").revision, ops: [op] });
    const scoped = (shotId: string, storageKey: string): ProductionOperation => ({ type: "set_segment_subject_look",
        segmentId: "C1", subjectId: "P", shotLooks: [{ shotId, storageKey }], lookBaseline: firstView });
    edit("change-text", { type: "patch_director_source", entity: "shot", id: "S1", patch: { title: "Unrelated" } });
    edit("studio-first", scoped("S2", "image:look-b"));
    const whole = { type: "set_segment_subject_look" as const, segmentId: "C1", subjectId: "P",
        fromStorageKey: "image:look-a", storageKey: "image:look-a", lookBaseline: firstView };
    const before = service.get("ep");
    assert.throws(() => edit("stale-whole", whole), /SEGMENT_LOOK_CONFLICT.*S2/);
    assert.throws(() => edit("stale-legacy", { ...whole, lookBaseline: undefined }), /SEGMENT_LOOK_CONFLICT.*S2/);
    assert.throws(() => edit("stale-swap", { ...whole, type: "set_segment_subject_replacement", replacementSubjectId: "Q" }), /SEGMENT_LOOK_CONFLICT.*S2/);
    assert.throws(() => edit("stale-projection", { ...whole, lookBaseline: { sourceHash: projection.sourceHash } }), /SEGMENT_LOOK_CONFLICT/);
    assert.deepEqual(service.get("ep").draft.director, before.draft.director);
    assert.equal(service.get("ep").revision, before.revision);
    const merged = edit("h3-independent", scoped("S1", "image:look-a"));
    const after = merged.draft.director!.source as Record<string, any>;
    assert.equal(after.shots[0].title, "Unrelated");
    assert.equal(after.shots[1].subject_usages[0].pictureBindingIds[0],
        (before.draft.director!.source.shots as any[])[1].subject_usages[0].pictureBindingIds[0]);
});

test("registered Subject IDs beat borrowed node IDs; ambiguous historical aliases never edit a different character", () => {
    const registry = [
        { id: "Q", kind: "character", pictureBindings: [{ id: "q", sourceNode: { nodeId: "P" } }, { id: "q2", sourceNode: { nodeId: "borrowed" } }] },
        { id: "P", kind: "character", pictureBindings: [{ id: "p", sourceNode: { nodeId: "borrowed" } }] },
    ];
    const index = lookSubjectIndex(registry);
    assert.equal(index.requested("P"), registry[1]);
    assert.equal(index.requested("borrowed"), undefined);
    const src = { subject_registry: registry, shots: [{ id: "S", subject_usages: [{ subjectId: "P", pictureBindingIds: ["p"] }] }] };
    assert.deepEqual(Object.keys(segmentLookBaselines(src, ["S"])), ["P"]);
});

test("refreshing a stale Studio look baseline unblocks the next explicit selection without changing Clip inputs", async t => {
    const service = fixture(t), director = directorV2();
    const db = service.storageDatabase();
    const look = (baseline: NonNullable<ReturnType<typeof observedSegmentLook>>) => ({
        type: "set_segment_subject_look" as const, segmentId: "C1", subjectId: "P",
        storageKey: "image:look-b", lookBaseline: baseline,
    });
    const edit = (operationId: string, op: ProductionOperation) => service.edit("ep", {
        operationId, expectedRevision: service.get("ep").revision, ops: [op],
    });
    await edit("save", { type: "set_director_production", director });
    const runner = new EpisodeProductionRunner(service, createStores(db), {} as CanvasGenerationService);
    const prepare = (key: string) => runner.prepareTargets("ep", service.get("ep").revision, ["segment:C1"], key);
    await prepare("materialize");
    const clip = () => {
        const project = db.getCanvasProject("CANVAS_EP")!;
        const group = service.get("ep").draft.clipGroups.find(row => row.id === "C1")!;
        const node = (project.nodes as any[]).find(row => row.id === group.nodeId);
        return { project, group, row: node.metadata.segments.find((s: any) => s.id === group.segmentId)! };
    };
    const scaffold = clip();
    db.applyCanvasProjectOperations("CANVAS_EP", Number(scaffold.project.revision), [{
        type: "update_h3_segment", nodeId: scaffold.group.nodeId!, segmentId: scaffold.group.segmentId!,
        patch: { prompt: h3Prompt("The visitor looks out the window."), promptSourceHash: director.sourceHash,
            status: "success", resultStorageKey: "video:keep", results: [{ storageKey: "video:keep" }] },
    }], { operationId: "seed-finished-clip", runtimeWrite: true });
    await prepare("settle");
    const initial = clip();
    const { lookBaselines: _removed, ...projection } = initial.row.productionClipProjection;
    const stale = { ...projection, sourceHash: "a".repeat(64) };
    db.applyCanvasProjectOperations("CANVAS_EP", Number(initial.project.revision), [{
        type: "update_h3_segment", nodeId: initial.group.nodeId!, segmentId: initial.group.segmentId!,
        patch: { productionClipProjection: stale },
    }], { operationId: "seed-legacy-projection", runtimeWrite: true });
    const old = observedSegmentLook(clip().row.productionClipProjection, "P")!;
    assert.throws(() => edit("reject-stale-selection", look(old)), /SEGMENT_LOOK_CONFLICT/);
    assert.deepEqual(clip().row.productionClipProjection, stale, "a rejected choice does not rewrite the displayed inputs");
    const res = await prepare("repair-stale-look");
    assert.equal(res.referenceSync?.find(row => row.targetId === "C1")?.projected, true, JSON.stringify(res.referenceSync));
    const refreshed = clip().row;
    const baseline = observedSegmentLook(refreshed.productionClipProjection, "P")!;
    assert.ok("shots" in baseline);
    assert.equal(clipInputHash(refreshed), clipInputHash(initial.row));
    assert.deepEqual(refreshed.results, initial.row.results);
    assert.equal(refreshed.resultStorageKey, "video:keep");
    assert.equal(refreshed.inputOutdated, initial.row.inputOutdated);
    const saved = await edit("reselect-after-review", look(baseline));
    assert.notDeepEqual(saved.draft.director!.source.shots, director.source.shots);
    assert.equal(createStores(db).tasks.list().length, 0, "repair and reselection never enqueue media");
});

test("段级换造型后，本段造型图即身份图：readiness 不再报缺少 identity 已选绑定", t => {
    const service = fixture(t), director = directorV2();
    const created = service.get("ep");
    service.edit("ep", { operationId: "look-identity-save", expectedRevision: created.revision, ops: [{ type: "set_director_production", director }] });
    const before = service.get("ep");
    const saved = service.edit("ep", { operationId: "look-identity-select", expectedRevision: before.revision, ops: [
        { type: "set_segment_subject_look", segmentId: "C1", subjectId: "P", storageKey: "image:look-b" },
    ] });
    const source = saved.draft.director!.source as Record<string, any>;
    const usage = (source.shots as any[])[0].subject_usages[0];
    assert.equal(usage.pictureBindingMode, "explicit");
    assert.equal(usage.pictureBindingIds.length, 1);
    const readiness = service.workflowReadiness("ep", "draft");
    const segment = readiness.targets.find((target: any) => target.id === "segment:C1") as any;
    assert.ok(segment, "readiness 应列出 segment:C1");
    assert.ok(!segment.blockers.some((message: string) => message.includes("已选图片绑定")), JSON.stringify(segment.blockers));
    assert.equal(segment.identityPictureSuggestions, undefined, "造型已是身份图，不再给出补身份图建议");
    // 旧稿里这类只写了 clothing 的造型绑定，同样按身份图认。
    const look = (source.subject_registry as any[]).find(row => row.id === "P").pictureBindings.find((binding: any) => binding.selection?.mode === "selected_result");
    const legacy = structuredClone(saved.draft.director!);
    const legacyLook = (legacy.source.subject_registry as any[]).find(row => row.id === "P").pictureBindings.find((binding: any) => binding.id === look.id);
    legacyLook.provides = ["clothing"];
    const resolved = resolveSubjectPictureBindingIds((legacy.source.subject_registry as any[]).find(row => row.id === "P"), (legacy.source.shots as any[])[0].subject_usages[0]);
    assert.deepEqual(resolved.bindingIds, [look.id]);
    assert.deepEqual(resolved.issues, [], "旧的 clothing-only 造型绑定不再被身份校验拦下");
});

test("23 visible look changes use one HTTP edit-only transaction; stale scope, replay, overrides and history are protected", async t=>{
    const express=(await import("express")).default;
    const {once}=await import("node:events");
    const {registerDramaProductionRoutes}=await import("../server/drama-production-routes.js");
    const {execFile}=await import("node:child_process");
    const {promisify}=await import("node:util");
    const {fileURLToPath}=await import("node:url");
    const cli=fileURLToPath(new URL("../../../canvas-agent/dist/canvas-cli.js",import.meta.url));
    const service=fixture(t,false,(db,dir)=>{
        for(const key of ["look-a","look-b"]){
            const filePath=path.join(dir,key+".png"),bytes=Buffer.from("fixture "+key);
            fs.writeFileSync(filePath,bytes);
            db.upsertMediaFile({storageKey:"image:"+key,filePath,mimeType:"image/png",bytes:bytes.length,width:8,height:8,durationMs:null,createdAt:new Date().toISOString()});
        }
    });
    const db=service.storageDatabase(),d=directorV2(),src=d.source as Record<string,any>;
    const first=src.shots[0];src.shots=Array.from({length:26},(_,i)=>({...structuredClone(first),id:"S"+(i+1),story_order:i,
        subject_usages:i===25?[]:[{...structuredClone(first.subject_usages[0]),presentation:i===24?"offscreen_voice":"visible",
            pictureBindingIds:i===23?["P_PIN"]:["P_ID"],...(i===23?{pictureBindingMode:"explicit"}:{})}]}));
    src.subject_registry[0].pictureBindings.push({...src.subject_registry[0].pictureBindings[0],id:"P_PIN",selection:{mode:"selected_result",resultId:"IMAGE_P:character-image:image:look-b"},provides:["identity","clothing"],defaultFor:[]});
    src.segments=src.shots.map((s:any,i:number)=>({id:"C"+(i+1),shot_ids:[s.id],mode:i>=24?"T2VA":"Ref2VA"}));
    src.asset_plan[0].shot_ids=src.shots.slice(0,25).map((s:any)=>s.id);
    d.shotInputs=Object.fromEntries(src.shots.map((s:any)=>[s.id,{assetIds:[],keyframePolicy:"none"}]));
    d.sourceHash=directorHash(src);
    await service.edit("ep",{operationId:"seed-26",expectedRevision:service.get("ep").revision,ops:[{type:"set_director_production",director:d}]});
    const stores=createStores(db),runner=new EpisodeProductionRunner(service,stores,{} as CanvasGenerationService);
    await runner.prepareTargets("ep",service.get("ep").revision,src.segments.map((s:any)=>"segment:"+s.id),"prepare-26");
    const project=db.getCanvasProject("CANVAS_EP")!,groups=service.get("ep").draft.clipGroups,group=groups[0];
    // Simulate already prepared reference slots and a historical selected
    // result, just as checkout sees them. The archive bytes above are real.
    db.applyCanvasProjectOperations(project.id,Number(project.revision),groups.slice(0,24).map((g,i)=>({
        type:"update_h3_segment",nodeId:g.nodeId!,segmentId:g.segmentId!,patch:{
            taskMode:"ref2va",
            referenceBindings:[{id:"ref-"+i,assetId:"fixture-ref-"+i,subjectId:"P",pictureBindingId:i===23?"P_PIN":"P_ID",sourceNodeId:"IMAGE_P",
                storageKey:i===23?"image:look-b":"image:look-a",role:"character_identity",label:"<Picture 1>",enabled:true,
                mediaType:"image",usage:"reference",tags:[],picturePurpose:["identity"]}],
            ...(i===0?{prompt:h3Prompt("An ordinary window scene."),status:"success",resultStorageKey:"video:keep",results:[{storageKey:"video:keep"}]}:{})
        }
    })),{runtimeWrite:true,operationId:"historical-selection"});
    const app=express();app.use(express.json({limit:"10mb"}));
    const counts={get:0,post:0,reopened:0};app.use((req,_res,next)=>{if(req.method==="GET")counts.get++;else if(req.method==="POST")counts.post++;next();});
    registerDramaProductionRoutes(app,service,runner,undefined,new BackendEventBus(),undefined,()=>{counts.reopened++;});
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");t.after(()=>{server.closeAllConnections();server.close();});
    const url="http://127.0.0.1:"+(server.address() as any).port;
    const invoke=async(args:string[])=>JSON.parse((await promisify(execFile)(process.execPath,[cli,...args],{
        env:{...process.env,INFINITE_CANVAS_BACKEND_URL:url,INFINITE_CANVAS_BACKEND_TOKEN:"fixture"},maxBuffer:4*1024*1024
    })).stdout);
    const arguments_=["refs","episode-preview","--episode","ep","--subject","P","--from","image:look-a","--to","image:look-b"];
    const preview=await invoke(arguments_);
    assert.equal(preview.affectedClips.length,23,JSON.stringify(preview.skipped));
    assert.equal(preview.ops.length,23);assert.equal(counts.get,1);assert.equal(counts.post,0);
    const file=path.join(os.tmpdir(),"look-plan-"+process.pid+"-"+Date.now()+".json");t.after(()=>fs.unlinkSync(file));fs.writeFileSync(file,JSON.stringify(preview));
    // A caller cannot turn a current pinned look into a bulk default edit by
    // submitting its exact checkout basis. Backend independently enforces scope.
    const checkout=(await (await fetch(url+"/drama/episodes/ep/production?view=checkout")).json()).production;
    const locked=checkout.clips.find((c:any)=>c.targetId==="C24");
    const rejected=await fetch(url+"/drama/episodes/ep/production/ops",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
        operationId:"pinned-forged-batch",editOnly:true,ops:[{type:"set_segment_subject_look",segmentId:"C24",subjectId:"P",shotLooks:[{shotId:"S24",storageKey:"image:look-a"}]}],
        workspaceClipBases:[{targetId:locked.targetId,nodeId:locked.nodeId,segmentId:locked.segmentId,basis:locked.promptBasis}]
    })});
    assert.equal(rejected.status,400,await rejected.text());
    counts.get=1;counts.post=0;
    const before=service.get("ep"),beforeSrc=structuredClone(before.draft.director!.source);
    const result=await invoke(["refs","episode-apply","--plan",file,"--edit-only"]);
    assert.equal(result.production.revision,before.revision+1);assert.equal(result.mediaSubmitted,false);
    assert.equal(counts.post,1);assert.equal(counts.reopened,0);assert.equal(stores.tasks.list().length,0);
    const after=service.get("ep"),next=after.draft.director!.source as Record<string,any>;
    assert.equal(next.shots.slice(0,23).every((s:any)=>s.subject_usages[0].pictureBindingMode==="explicit"),true);
    assert.deepEqual(next.shots.slice(23), (beforeSrc as any).shots.slice(23));
    const updatedProject=db.getCanvasProject("CANVAS_EP")!;
    const updated=(updatedProject.nodes as any[]).find(node=>node.id===group.nodeId).metadata.segments.find((s:any)=>s.id===group.segmentId);
    assert.equal(updated.resultStorageKey,"video:keep");assert.equal(updated.inputOutdated,true);
    for(const g of groups.slice(0,23)){
        const clip=(updatedProject.nodes as any[]).find(node=>node.id===g.nodeId).metadata.segments.find((s:any)=>s.id===g.segmentId);
        const uses=clip.productionClipProjection.shotOutfits;
        assert.deepEqual(uses.map((o:any)=>o.storageKey),["image:look-b"],g.id);
        assert.deepEqual(compileReferenceSubmission(updatedProject,clip).references.filter(r=>r.subjectId==="P").map(r=>r.storageKey),["image:look-b"],g.id);
    }
    const replay=await invoke(["refs","episode-apply","--plan",file,"--edit-only"]);
    assert.equal(replay.production.replayed,true);assert.equal(service.get("ep").revision,after.revision);
    assert.equal(counts.get,1);assert.equal(counts.post,2);assert.equal(stores.tasks.list().length,0);
    // A different operation ID with the same now-stale multi-Clip bases must
    // reject the entire batch and never touch the prior selected media.
    const response=await fetch(url+"/drama/episodes/ep/production/ops",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
        operationId:"stale-batch",editOnly:true,ops:preview.ops,workspaceClipBases:preview.bases
    })});
    assert.equal(response.status,409,await response.text());
    assert.equal(service.get("ep").revision,after.revision);
    assert.deepEqual(service.get("ep").draft.director!.source,next);
    assert.equal(counts.reopened,0);assert.equal(stores.tasks.list().length,0);
});

import assert from "node:assert/strict";
// 双 runner：vitest 验收与项目 node:test runner 共用同一份用例。
type TestFn = (name: string, fn: () => void | Promise<void>) => void;
let test: TestFn;
if ((process.env as Record<string, string | undefined>).VITEST) {
    // @ts-ignore vitest 由 npx 临时提供
    test = (await import("vitest")).test as unknown as TestFn;
} else {
    test = (await import("node:test")).default as unknown as TestFn;
}
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BackendDatabase, type Asset } from "../db.js";
import { adoptSharedAssetImage, bindPipelineAssetImage, findPipelineAssetEntityNode, generatedMediaStorageKey, sharedSourceOfAsset, syncGeneratedProductionAssetImage, restoreAssetsFromCanvas } from "./pipeline-asset-image.js";
import { EpisodeProductionService } from "./production.js";
import { ensureProductionCanvas } from "./production-canvas.js";
import { commandFingerprint } from "../canvas/collaboration.js";

test("generatedMediaStorageKey 取结果里第一张真实媒体，并兼容顶层 storageKey", () => {
    assert.equal(generatedMediaStorageKey({ result: { media: [{ storageKey: "image:a" }, { storageKey: "image:b" }] } }), "image:a");
    assert.equal(generatedMediaStorageKey({ result: { media: [{ url: "/media/x" }, { storageKey: " image:b " }] } }), "image:b");
    assert.equal(generatedMediaStorageKey({ result: { storageKey: "image:top" } }), "image:top");
    assert.equal(generatedMediaStorageKey({ result: { media: [] } }), "");
    assert.equal(generatedMediaStorageKey(null), "");
});

test("findPipelineAssetEntityNode 仅按正式实体绑定定位，不按名称猜", () => {
    const nodes = [
        { id: "production-entity-ep-1-character-A", type: "character", title: "甲", metadata: { productionEntity: { entityId: "entity-A" }, characterName: "甲" } },
        { id: "production-entity-ep-1-character-B", type: "character", title: "乙", metadata: { productionEntity: { entityId: "entity-B" }, characterName: "乙" } },
        { id: "production-entity-ep-1-scene-S", type: "scene", title: "雪夜", metadata: { sceneName: "雪夜" } },
        { id: "production-entity-ep-1-prop-P", type: "prop", title: "玉佩", metadata: { propName: "玉佩" } },
    ];
    assert.equal(findPipelineAssetEntityNode(nodes, { kind: "character", name: "乙", entityId: "entity-B" })?.id,
        "production-entity-ep-1-character-B");
    assert.equal(findPipelineAssetEntityNode(nodes, { kind: "scene", name: "雪夜" }), null);
    assert.equal(findPipelineAssetEntityNode(nodes, { kind: "prop", name: "玉佩" }), null);
    // 两个同类候选、无绑定也无名称命中时不猜。
    assert.equal(findPipelineAssetEntityNode(nodes, { kind: "character", name: "" }), null);
    assert.equal(findPipelineAssetEntityNode(nodes, { kind: "character", name: "不存在的角色", entityId: "missing" }), null);
});

test("findPipelineAssetEntityNode 无绑定时即使只有一个同类型节点也不能写", () => {
    const nodes = [{ id: "legacy-node", type: "scene", title: "旧场景", metadata: {} }];
    assert.equal(findPipelineAssetEntityNode(nodes,{kind:"scene",name:""}),null);
});

function registerAdoptImage(db: BackendDatabase, dir: string, storageKey: string, bytes: Buffer) {
    const file = path.join(dir, `${storageKey.replace(/[^a-z0-9]/gi, "_")}.png`);
    fs.writeFileSync(file, bytes);
    db.upsertMediaFile({ storageKey, filePath: file, mimeType: "image/png", bytes: bytes.length, width: 8, height: 8,
        durationMs: null, createdAt: new Date().toISOString(), sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
}

function adoptFixture() {
    const db = new BackendDatabase(":memory:");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-adopt-"));
    const newBytes = Buffer.from("new-adopted-image");
    registerAdoptImage(db, dir, "image:old", Buffer.from("old-shared-image"));
    registerAdoptImage(db, dir, "image:new", newBytes);
    db.upsertCanvasFolder({ id: "drama", name: "剧目", isDrama: true, createdAt: new Date().toISOString() });
    const shared = ensureProductionCanvas(db, "shared-assets", "drama");
    db.applyCanvasProjectOperations(shared.project.id, undefined, [{ type: "add_node", id: "shared-character", nodeType: "character",
        title: "共享角色", position: { x: 20, y: 30 }, width: 240, height: 320,
        metadata: { productionAssetId: "C1", characterName: "共享角色", characterDescription: "共享设定", characterImages: [{ storageKey: "image:old", url: "/media/image%3Aold" }], characterPrimaryIndex: 0 } }], { runtimeWrite: true });
    const source = { dramaId: "drama", assetId: "shared-asset", sourceProjectId: shared.project.id, sourceNodeId: "shared-character" };
    const asset: Asset = { id: "shared-asset", kind: "character", dramaId: "drama", title: "共享角色", coverUrl: "", tags: [], folderId: null,
        note: null, source: "production-shared", metadata: { sharedAssetSource: source }, data: {}, createdAt: "now", updatedAt: "now" };
    db.upsertAssetRecord(asset);
    const episodeId = "episode-1", canvasId = "episode-canvas";
    db.createCanvasProject({ id: canvasId, nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: episodeId, dramaId: "drama", episodeNumber: 1, title: "第1集", synopsis: "", fullPlot: "",
        canvasId, createdAt: "now", updatedAt: "now" });
    db.applyCanvasProjectOperations(canvasId, undefined, [{ type: "add_node", id: "episode-ref", nodeType: "character", title: "共享角色",
        position: { x: 10, y: 10 }, width: 240, height: 320,
        metadata: { productionEntity: { ownerKind: "episode", ownerId: episodeId, kind: "character", entityId: "C1" },
            characterName: "共享角色", sharedAssetReference: { ...source, writeThrough: true } } }], { runtimeWrite: true });
    const director = {
        schemaVersion: 1, engine: "h3", sourceHash: "seed", artifacts: [], modules: {}, boundaries: [], unresolved: [],
        executionAuthorized: false, shotInputs: {}, workflow: {},
        source: { version: 1, asset_plan: [{ id: "asset", kind: "character", entity_id: "C1", version: "v1", status: "planned", sharedSource: source }],
            character_registry: [{ id: "C1", name: "共享角色", appearance: "共享设定", description: "共享设定" }],
            subject_registry: [{ id: "SUB", entityRef: { ownerKind: "episode", ownerId: episodeId, kind: "character", id: "C1" },
                pictureBindings: [{ id: "pb", assetId: "asset", sourceNode: { projectId: canvasId, nodeId: "episode-ref" },
                    provides: ["identity"], defaultFor: ["identity"], selection: { mode: "node_selection" } }] }],
            asset_cards: [], shots: [], segments: [], utterances: [] },
        assets: { asset: { storageKey: "image:old", status: "generated", version: "v1" } },
    };
    db.db.prepare("INSERT INTO episode_productions (episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES (?,?,?,NULL,0,?)")
        .run(episodeId, 1, JSON.stringify({ director, keyframes: [], keyframeReviews: [], settings: {} }), "now");
    return { db, dir, shared, episodeId, newBytes };
}

test("adopt-shared-image 写 canonical 节点并同步消费分集 assets，重复采用幂等", () => {
    const { db, dir, shared, episodeId, newBytes } = adoptFixture();
    try {
        const beforeRevision = Number(db.getCanvasProjectRevision(shared.project.id));
        const result = adoptSharedAssetImage(db, { projectId: shared.project.id, nodeId: "shared-character", storageKey: "image:new" });
        assert.equal(result.ok, true);
        assert.equal(result.sha256, crypto.createHash("sha256").update(newBytes).digest("hex"));
        assert.ok(result.canvasRevision > beforeRevision);
        const canonical = (db.getCanvasProject(shared.project.id)!.nodes as any[]).find(n => n.id === "shared-character");
        assert.equal(canonical.metadata.characterImages[canonical.metadata.characterPrimaryIndex].storageKey, "image:new");
        assert.equal(canonical.metadata.storageKey, "image:new");
        // writeThrough 引用 live projection 指向新图，本集不落本地图片副本。
        const projected = (db.getCanvasProject("episode-canvas")!.nodes as any[]).find(n => n.id === "episode-ref");
        assert.equal(projected.metadata.characterImages[projected.metadata.characterPrimaryIndex].storageKey, "image:new");
        const rawNode = JSON.parse((db.db.prepare("SELECT node_json FROM canvas_nodes WHERE project_id=? AND node_id=?").get("episode-canvas", "episode-ref") as any).node_json);
        assert.equal(rawNode.metadata.characterImages, undefined, "shared image stays a live projection, not a local copy");
        const draft = JSON.parse((db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as any).draft_json);
        assert.equal(draft.director.assets.asset.storageKey, "image:new");
        assert.equal(draft.director.assets.asset.sha256, result.sha256);
        assert.equal(draft.director.assets.asset.status, "generated");
        assert.equal(draft.director.assets.asset.selectedResult.storageKey, "image:new");
        const revision = Number(db.getCanvasProjectRevision(shared.project.id));
        adoptSharedAssetImage(db, { projectId: shared.project.id, nodeId: "shared-character", storageKey: "image:new" });
        assert.equal(Number(db.getCanvasProjectRevision(shared.project.id)), revision, "same operationId is idempotent");
    } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("adopt-shared-image 多消费分集同步同一张共享图，并在资产库版本表留真身份", () => {
    const { db, shared, episodeId, newBytes } = adoptFixture();
    try {
        // 第二个消费分集：同一共享角色、writeThrough 引用，但分集内 asset id 不同。
        const episode2 = "episode-2", canvas2 = "episode-canvas-2";
        db.createCanvasProject({ id: canvas2, nodes: [], connections: [] });
        db.upsertDramaEpisode({ id: episode2, dramaId: "drama", episodeNumber: 2, title: "第2集", synopsis: "", fullPlot: "",
            canvasId: canvas2, createdAt: "now", updatedAt: "now" });
        const sharedSource = { dramaId: "drama", assetId: "shared-asset", sourceProjectId: shared.project.id, sourceNodeId: "shared-character" };
        db.applyCanvasProjectOperations(canvas2, undefined, [{ type: "add_node", id: "episode-ref-2", nodeType: "character", title: "共享角色",
            position: { x: 10, y: 10 }, width: 240, height: 320,
            metadata: { productionEntity: { ownerKind: "episode", ownerId: episode2, kind: "character", entityId: "C2" },
                characterName: "共享角色", sharedAssetReference: { ...sharedSource, writeThrough: true } } }], { runtimeWrite: true });
        const director2 = {
            schemaVersion: 1, engine: "h3", sourceHash: "seed2", artifacts: [], modules: {}, boundaries: [], unresolved: [],
            executionAuthorized: false, shotInputs: {}, workflow: {},
            source: { version: 1, asset_plan: [{ id: "asset2", kind: "character", entity_id: "C2", version: "v1", status: "planned", sharedSource }],
                character_registry: [{ id: "C2", name: "共享角色", appearance: "共享设定", description: "共享设定" }],
                subject_registry: [{ id: "SUB2", entityRef: { ownerKind: "episode", ownerId: episode2, kind: "character", id: "C2" },
                    pictureBindings: [{ id: "pb2", assetId: "asset2", sourceNode: { projectId: canvas2, nodeId: "episode-ref-2" },
                        provides: ["identity"], defaultFor: ["identity"], selection: { mode: "node_selection" } }] }],
                asset_cards: [], shots: [], segments: [], utterances: [] },
            assets: { asset2: { storageKey: "image:old", status: "generated", version: "v1" } },
        };
        db.db.prepare("INSERT INTO episode_productions (episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES (?,?,?,NULL,0,?)")
            .run(episode2, 1, JSON.stringify({ director: director2, keyframes: [], keyframeReviews: [], settings: {} }), "now");

        const libraryIds = db.listSharedAssetRecordsForProject(shared.project.id)
            .filter(r => String((r.metadata as any)?.sharedAssetSource?.sourceNodeId || "") === "shared-character")
            .map(r => String(r.id));
        assert.ok(libraryIds.length > 0, "fixture 应先有资产库共享记录");
        const result = adoptSharedAssetImage(db, { projectId: shared.project.id, nodeId: "shared-character", storageKey: "image:new" });
        assert.equal(result.ok, true);
        for (const [episode, assetId] of [[episodeId, "asset"], [episode2, "asset2"]] as const) {
            const draft = JSON.parse((db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episode) as any).draft_json);
            assert.equal(draft.director.assets[assetId].storageKey, "image:new", `${episode} 跟随共享源图`);
            assert.equal(draft.director.assets[assetId].sha256, result.sha256, `${episode} 跟随共享源摘要`);
        }
        const version = db.db.prepare("SELECT * FROM drama_asset_versions WHERE source_node_id=? AND storage_key=?")
            .get("shared-character", "image:new") as any;
        assert.ok(version, "资产库版本表应留下采用记录");
        assert.ok(libraryIds.includes(String(version.asset_id)), "版本记录指向资产库真身份，不是分集内 asset id");
        assert.equal(libraryIds.includes("asset"), false);
        assert.equal(libraryIds.includes("asset2"), false);
        assert.equal(String(version.sha256), crypto.createHash("sha256").update(newBytes).digest("hex"));
        assert.equal(String(version.drama_id), "drama");
    } finally {
        db.close();
    }
});

test("adopt-shared-image 拒绝非共享画布、缺失媒体与缺失节点", () => {
    const { db, shared } = adoptFixture();
    try {
        assert.throws(() => adoptSharedAssetImage(db, { projectId: "episode-canvas", nodeId: "episode-ref", storageKey: "image:new" }), /NOT_SHARED_CANVAS/);
        assert.throws(() => adoptSharedAssetImage(db, { projectId: shared.project.id, nodeId: "shared-character", storageKey: "image:missing" }), /MEDIA_MISSING/);
        assert.throws(() => adoptSharedAssetImage(db, { projectId: shared.project.id, nodeId: "missing-node", storageKey: "image:new" }), /NODE_MISSING/);
    } finally { db.close(); }
});

test("shared adoption rejects a non-image or inconsistent archive without changing the shared source or its consumers", () => {
    const { db, dir, shared, episodeId, newBytes } = adoptFixture();
    try {
        const input = { projectId: shared.project.id, nodeId: "shared-character", storageKey: "image:new" };
        const media = db.getMediaFile(input.storageKey)!;
        const revision = db.getCanvasProjectRevision(input.projectId);
        const episode = db.db.prepare("SELECT revision, draft_json FROM episode_productions WHERE episode_id=?");
        const before = episode.get(episodeId);
        for (const override of [{ mimeType: "video/mp4" }, { bytes: newBytes.length + 1 }, { sha256: "0".repeat(64) }]) {
            db.upsertMediaFile({ ...media, ...override });
            assert.throws(() => adoptSharedAssetImage(db, input), /SHARED_ASSET_ADOPT_MEDIA_INVALID/);
            assert.equal(db.getCanvasProjectRevision(input.projectId), revision);
            assert.deepEqual(episode.get(episodeId), before);
        }
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

function episodeEntityFixture() {
    const db = new BackendDatabase(":memory:");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entity-writeback-"));
    registerAdoptImage(db, dir, "image:scene-new", Buffer.from("scene-image-bytes"));
    db.upsertCanvasFolder({ id: "drama", name: "剧目", isDrama: true, createdAt: "now" });
    const episodeId = "episode-1", canvasId = "episode-canvas";
    db.createCanvasProject({ id: canvasId, nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: episodeId, dramaId: "drama", episodeNumber: 1, title: "第1集", synopsis: "", fullPlot: "",
        canvasId, createdAt: "now", updatedAt: "now" });
    db.applyCanvasProjectOperations(canvasId, undefined, [{ type: "add_node", id: "entity-scene", nodeType: "scene", title: "雪夜",
        position: { x: 10, y: 20 }, width: 300, height: 200,
        metadata: { sceneName: "雪夜", prompt: "雪夜全景", storageKey: "image:scene-new",
            productionEntity: { ownerKind: "episode", ownerId: episodeId, kind: "scene", entityId: "SC-1" } } }], { runtimeWrite: true });
    const director = {
        schemaVersion: 1, engine: "h3", sourceHash: "seed", artifacts: [], modules: {}, boundaries: [], unresolved: [],
        executionAuthorized: false, shotInputs: {}, workflow: {},
        source: { version: 1, asset_plan: [{ id: "asset-scene", kind: "scene", entity_id: "SC-1", version: "v1", status: "planned" }],
            asset_cards: [], shots: [], segments: [], utterances: [] },
        assets: { "asset-scene": { status: "planned", version: "v1" } },
    };
    db.db.prepare("INSERT INTO episode_productions (episode_id,revision,draft_json,published_json,published_version,updated_at) VALUES (?,?,?,NULL,0,?)")
        .run(episodeId, 1, JSON.stringify({ director, keyframes: [], keyframeReviews: [], settings: {} }), "now");
    return { db, dir, episodeId, canvasId };
}

test("生成结果写回分集实体节点时同步制作稿资产与 sceneImage，并标为 generated", () => {
    const { db, dir, episodeId, canvasId } = episodeEntityFixture();
    try {
        const result = syncGeneratedProductionAssetImage(db, {
            projectId: canvasId, nodeId: "entity-scene", storageKey: "image:scene-new", taskId: "task-scene",
        });
        assert.deepEqual(result, { ok: true, scope: "episode", assetId: "asset-scene", storageKey: "image:scene-new" });
        const draft = JSON.parse((db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as any).draft_json);
        assert.equal(draft.director.assets["asset-scene"].storageKey, "image:scene-new");
        assert.equal(draft.director.assets["asset-scene"].status, "generated");
        assert.equal(draft.director.assets["asset-scene"].selectedResult.taskId, "task-scene");
        const node = (db.getCanvasProject(canvasId)!.nodes as any[]).find(n => n.id === "entity-scene");
        assert.equal(node.metadata.sceneImage.storageKey, "image:scene-new");
        assert.equal(node.metadata.generationTaskId, "task-scene");
        // 相同 storageKey 重复调用幂等：不重复加 revision。
        const revision = Number((db.db.prepare("SELECT revision FROM episode_productions WHERE episode_id=?").get(episodeId) as any).revision);
        syncGeneratedProductionAssetImage(db, { projectId: canvasId, nodeId: "entity-scene", storageKey: "image:scene-new", taskId: "task-scene" });
        assert.equal(Number((db.db.prepare("SELECT revision FROM episode_productions WHERE episode_id=?").get(episodeId) as any).revision), revision);
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("共享画布生成结果走 canonical 节点采用并传播消费分集", () => {
    const { db, dir, shared, episodeId } = adoptFixture();
    try {
        const result = syncGeneratedProductionAssetImage(db, {
            projectId: shared.project.id, nodeId: "shared-character", storageKey: "image:new", taskId: "task-shared",
        });
        assert.deepEqual(result, { ok: true, scope: "shared", assetId: "C1", storageKey: "image:new" });
        const canonical = (db.getCanvasProject(shared.project.id)!.nodes as any[]).find(n => n.id === "shared-character");
        assert.equal(canonical.metadata.characterImages[canonical.metadata.characterPrimaryIndex].storageKey, "image:new");
        const draft = JSON.parse((db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as any).draft_json);
        assert.equal(draft.director.assets.asset.storageKey, "image:new");
        assert.equal(draft.director.assets.asset.status, "generated");
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("已接共享来源的资产：bind-image 写共享 canonical 节点，不写分集引用节点", () => {
    const { db, dir, shared, episodeId } = adoptFixture();
    try {
        assert.deepEqual(sharedSourceOfAsset(db, episodeId, "asset"),
            { sourceProjectId: shared.project.id, sourceNodeId: "shared-character" });
        const result = bindPipelineAssetImage(db, { episodeId, assetId: "asset", nodeId: "episode-ref", storageKey: "image:new" });
        assert.equal(result.ok, true);
        assert.equal(result.nodeId, "shared-character", "写回目标必须是共享 canonical 节点");
        const canonical = (db.getCanvasProject(shared.project.id)!.nodes as any[]).find(n => n.id === "shared-character");
        assert.equal(canonical.metadata.characterImages[canonical.metadata.characterPrimaryIndex].storageKey, "image:new");
        // 分集引用节点不落本地副本（writeThrough 只做 live projection）。
        const raw = JSON.parse((db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as any).draft_json);
        assert.equal(raw.director.assets.asset.storageKey, "image:new");
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("非生产实体节点与缺失媒体明确跳过，不猜资产不造假图", () => {
    const { db, dir, canvasId } = episodeEntityFixture();
    try {
        db.applyCanvasProjectOperations(canvasId, undefined, [{ type: "add_node", id: "plain-image", nodeType: "image", title: "普通图",
            position: { x: 0, y: 0 }, width: 100, height: 100, metadata: {} }], { runtimeWrite: true });
        assert.deepEqual(syncGeneratedProductionAssetImage(db, { projectId: canvasId, nodeId: "plain-image", storageKey: "image:scene-new" }),
            { ok: false, reason: "NOT_ENTITY_NODE" });
        assert.deepEqual(syncGeneratedProductionAssetImage(db, { projectId: canvasId, nodeId: "entity-scene", storageKey: "image:missing" }),
            { ok: false, reason: "MEDIA_MISSING" });
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("v2 asset adoption creates a missing formal binding once and preserves pinned references", () => {
    const { db, dir, episodeId, canvasId } = episodeEntityFixture();
    const read = () => JSON.parse((db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as any).draft_json);
    const save = (draft: unknown) => db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id=?").run(JSON.stringify(draft), episodeId);
    try {
        const draft = read();
        const makeSubject = (id: string, entityId: string, pictureBindings: unknown[]) => ({ id,
            entityRef: { ownerKind: "episode", ownerId: episodeId, kind: "scene", id: entityId }, pictureBindings });
        Object.assign(draft.director.source, { version: 2, prompt_assembly: { version: 2 }, ledger: { contract_version: 2 },
            subject_registry: [makeSubject("S1", "SC-1", [])] });
        save(draft);
        const input = { episodeId, assetId: "asset-scene", nodeId: "entity-scene", storageKey: "image:scene-new" };
        const first = bindPipelineAssetImage(db, input);
        const next = read();
        const [binding] = next.director.source.subject_registry[0].pictureBindings;
        assert.deepEqual(binding.sourceNode, { projectId: canvasId, nodeId: "entity-scene" });
        assert.equal(binding.assetId, "asset-scene");
        assert.deepEqual(binding.defaultFor, ["environment"]);
        assert.notEqual(next.director.sourceHash, "seed");
        assert.deepEqual(bindPipelineAssetImage(db, input), first);

        const pinned = { ...binding, id: "pinned", sourceNode: { projectId: canvasId, nodeId: "other-scene" },
            selection: { mode: "pinned", storageKey: "image:pin" } };
        next.director.source.subject_registry[0].pictureBindings = [pinned];
        save(next);
        registerAdoptImage(db, dir, "image:second", Buffer.from("second-scene-image"));
        bindPipelineAssetImage(db, { ...input, storageKey: "image:second" });
        const reselect = bindPipelineAssetImage(db, input);
        assert.ok(reselect.canvasRevision > first.canvasRevision);
        assert.deepEqual(read().director.source.subject_registry[0].pictureBindings, [pinned]);
        const node = (db.getCanvasProject(canvasId)!.nodes as any[]).find(n => n.id === "entity-scene");
        assert.equal(node.metadata.sceneImage.storageKey, input.storageKey);
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("asset adoption rolls back the node, receipt and notification if the draft cannot commit", () => {
    const { db, dir, episodeId, canvasId } = episodeEntityFixture();
    try {
        const input = { episodeId, assetId: "asset-scene", nodeId: "entity-scene", storageKey: "image:scene-new" };
        const revision = db.getCanvasProjectRevision(canvasId);
        const readImage = () => (db.getCanvasProject(canvasId)!.nodes as any[]).find(n => n.id === "entity-scene").metadata.sceneImage;
        const before = readImage();
        const notifications: number[] = [];
        db.onCanvasCommit(commit => notifications.push(commit.revision));
        db.db.exec("CREATE TRIGGER fail_asset_draft BEFORE UPDATE ON episode_productions BEGIN SELECT RAISE(ABORT, 'draft write failed'); END");
        assert.throws(() => bindPipelineAssetImage(db, input), /draft write failed/);
        assert.equal(db.getCanvasProjectRevision(canvasId), revision);
        assert.deepEqual(notifications, []);
        assert.deepEqual(readImage(), before);
        db.db.exec("DROP TRIGGER fail_asset_draft");
        const result = bindPipelineAssetImage(db, input);
        assert.deepEqual(notifications, [result.canvasRevision]);
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("asset adoption rejects an unrelated formal node or altered archive before any write", () => {
    const { db, dir, episodeId, canvasId } = episodeEntityFixture();
    try {
        db.applyCanvasProjectOperations(canvasId, undefined, [{ type: "add_node", id: "entity-other", nodeType: "scene", title: "另一场",
            position: { x: 12, y: 26 }, width: 300, height: 200,
            metadata: { productionEntity: { ownerKind: "episode", ownerId: episodeId, kind: "scene", entityId: "SC-2" } } }], { runtimeWrite: true });
        const revision = db.getCanvasProjectRevision(canvasId);
        const input = { episodeId, assetId: "asset-scene", nodeId: "entity-scene", storageKey: "image:scene-new" };
        assert.throws(() => bindPipelineAssetImage(db, { ...input, nodeId: "entity-other" }), /ENTITY_MISMATCH/);
        fs.writeFileSync(db.getMediaFile(input.storageKey)!.filePath, Buffer.from("xxxx-image-bytes"));
        assert.throws(() => bindPipelineAssetImage(db, input), /MEDIA_INVALID/);
        assert.equal(db.getCanvasProjectRevision(canvasId), revision);
        assert.equal((db.db.prepare("SELECT revision FROM episode_productions WHERE episode_id=?").get(episodeId) as any).revision, 1);
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});


test("HTTP shared-image adoption remains successful and versioned while its failed projection recovers", async () => {
    const { db, dir, shared, episodeId } = adoptFixture();
    const { default: express } = await import("express");
    const { registerDramaPipelineRoutes } = await import("../server/drama-pipeline-routes.js");
    const { drainSharedProjections } = await import("../canvas/shared-projection-outbox.js");
    const app = express(); app.use(express.json());
    registerDramaPipelineRoutes(app, {} as never, db);
    const server = app.listen(0,"127.0.0.1");
    await new Promise<void>(res => server.once("listening",res));
    try {
        db.db.exec("CREATE TRIGGER fail_consumer_ack BEFORE INSERT ON shared_asset_projection_cursors BEGIN SELECT RAISE(ABORT,'temporary projection failure'); END");
        const endpoint = "http://127.0.0.1:" + (server.address() as {port:number}).port+"/drama/pipeline/assets/adopt-shared-image";
        const adopt = async () => {
            const resp = await fetch(endpoint,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({
                projectId:shared.project.id,nodeId:"shared-character",storageKey:"image:new",
            })});
            const result = await resp.json() as SharedHTTPResult;
            assert.equal(resp.status,200,JSON.stringify(result)); return result;
        };
        type SharedHTTPResult = {ok:boolean; projectionPending?:boolean;canvasRevision:number};
        const result = await adopt();
        assert.equal(result.ok,true); assert.equal(result.projectionPending,true);
        const before = db.db.prepare("SELECT count(*) AS n FROM drama_asset_versions WHERE source_project_id=? AND source_node_id='shared-character' AND storage_key='image:new'").get(shared.project.id)!.n;
        assert.equal(before,1);
        assert.equal((await adopt()).canvasRevision,result.canvasRevision);
        assert.equal((await adopt()).projectionPending,true);
        db.db.exec("DROP TRIGGER fail_consumer_ack; UPDATE shared_asset_projection_jobs SET due=0");
        assert.equal(drainSharedProjections(db).error,undefined);
        const replay = await adopt();
        assert.equal(replay.canvasRevision,result.canvasRevision); assert.equal(replay.projectionPending,undefined);
        assert.equal(db.db.prepare("SELECT count(*) AS n FROM tasks").get()!.n,0);
        assert.equal(db.db.prepare("SELECT count(*) AS n FROM drama_asset_versions WHERE source_project_id=? AND source_node_id='shared-character' AND storage_key='image:new'").get(shared.project.id)!.n,before);
        const snapshot = db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId)!;
        assert.equal(JSON.parse(String(snapshot.draft_json)).director.assets.asset.storageKey,"image:new");
    } finally {
        server.closeAllConnections(); await new Promise<void>(res=>server.close(()=>res()));
        db.close(); fs.rmSync(dir,{recursive:true,force:true});
    }
});


test("HTTP explicit shared image intents replay their own receipt after another adoption; A→B→A remains selectable", async () => {
    const { db, dir, shared } = adoptFixture();
    const { default: express } = await import("express");
    const { registerDramaPipelineRoutes } = await import("../server/drama-pipeline-routes.js");
    const app=express();app.use(express.json());registerDramaPipelineRoutes(app,{} as never,db);
    const server=app.listen(0,"127.0.0.1");await new Promise<void>(res=>server.once("listening",res));
    const endpoint="http://127.0.0.1:"+(server.address() as {port:number}).port+"/drama/pipeline/assets/adopt-shared-image";
    const adopt=(key:string,operationId?:string)=>fetch(endpoint,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
        projectId:shared.project.id,nodeId:"shared-character",storageKey:key,operationId,
    })});
    const key=()=>{const n=(db.getCanvasProject(shared.project.id)!.nodes as any[]).find(n=>n.id==="shared-character");return n.metadata.characterImages[n.metadata.characterPrimaryIndex].storageKey;};
    try {
        const first=await adopt("image:new","intent-A");
        assert.equal(first.status,200);
        // Deliberately discard first response; a retry after B must recover A, not apply A again.
        await first.body?.cancel();
        const firstRevision=db.getCanvasProjectRevision(shared.project.id);
        assert.equal(key(),"image:new");
        const second=await adopt("image:old","intent-B");assert.equal(second.status,200);await second.json();
        const secondRevision=db.getCanvasProjectRevision(shared.project.id);
        const recovered=await adopt("image:new","intent-A"); assert.equal(recovered.status,200);
        const receipt=await recovered.json() as any;
        assert.equal(receipt.currentSelectionChanged,true);assert.equal(receipt.canvasRevision,firstRevision);
        assert.equal(db.getCanvasProjectRevision(shared.project.id),secondRevision);assert.equal(key(),"image:old");
        assert.equal((await adopt("image:old","intent-A")).status,400,"conflicting reuse must fail");
        const third=await adopt("image:new","intent-C");assert.equal(third.status,200,await third.clone().text());
        assert.equal(key(),"image:new");
        assert.ok(Number(db.getCanvasProjectRevision(shared.project.id))>Number(secondRevision));
        const gallery=(db.getCanvasProject(shared.project.id)!.nodes as any[]).find(n=>n.id==="shared-character").metadata.characterImages;
        assert.deepEqual(gallery.map((x:any)=>x.storageKey),["image:old","image:new"]);
        assert.equal(db.db.prepare("SELECT count(*) AS n FROM drama_asset_versions").get()!.n,2);
        const stable=db.getCanvasProjectRevision(shared.project.id);
        assert.equal((await adopt("image:new","intent-C")).status,200);
        assert.equal(db.getCanvasProjectRevision(shared.project.id),stable);
        // Older clients still reselect an earlier archived image without reproducing stale intent A.
        const fourth=await adopt("image:old");assert.equal(fourth.status,200);await fourth.json();assert.equal(key(),"image:old");
        const fifth=await adopt("image:new");assert.equal(fifth.status,200);await fifth.json();assert.equal(key(),"image:new");
    } finally {server.closeAllConnections();await new Promise<void>(res=>server.close(()=>res()));db.close();fs.rmSync(dir,{recursive:true,force:true});}
});


test("shared adoption deduplicates equivalent verified source IDs and original v2 alias receipts",()=>{
    const {db,dir,shared}=adoptFixture();
    try {
        const nodeId="shared-character", projectId=shared.project.id;
        const canonical=String(db.db.prepare("SELECT canonical_asset_id FROM shared_asset_identities WHERE source_project_id=? AND source_node_id=?").get(projectId,nodeId)!.canonical_asset_id);
        const input={projectId,nodeId,storageKey:"image:new",taskId:"task-alias",operationId:"shared-test"};
        const first=adoptSharedAssetImage(db,{...input,assetId:"shared-asset"});
        assert.equal(adoptSharedAssetImage(db,{...input,assetId:canonical}).canvasRevision,first.canvasRevision);
        assert.equal(adoptSharedAssetImage(db,input).canvasRevision,first.canvasRevision);
        assert.throws(()=>adoptSharedAssetImage(db,{...input,assetId:"unverified"}),/SHARED_SOURCE_CONFLICT/);
        assert.throws(()=>adoptSharedAssetImage(db,{...input,taskId:"different-task"}),/operationId/);
        const oldHash=commandFingerprint({projectId,nodeId,storageKey:input.storageKey,assetId:"shared-asset",taskId:input.taskId,imageId:undefined});
        db.db.prepare("UPDATE shared_library_receipts SET request_hash=? WHERE operation_id LIKE 'pipeline-shared-adopt-v2:%'").run(oldHash);
        assert.equal(adoptSharedAssetImage(db,{...input,assetId:canonical}).canvasRevision,first.canvasRevision);
        assert.equal(adoptSharedAssetImage(db,input).canvasRevision,first.canvasRevision);
        assert.equal(db.db.prepare("SELECT count(*) AS n FROM drama_asset_versions").get()?.n,1);
    } finally {db.close();fs.rmSync(dir,{recursive:true,force:true});}
});

test("shared-reference reader verifies archived image and never resurrects a stale consumer in restore", () => {
    const { db, dir, shared, episodeId } = adoptFixture();
    try {
        const service = new EpisodeProductionService(db, undefined, dir);
        const row = db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?");
        const read = () => JSON.parse((row.get(episodeId) as any).draft_json);
        const source = read().director.source;
        const proof = () => service.sharedReferenceMedia(episodeId, source);
        assert.deepEqual(proof(), [{assetId:"asset",storageKey:"image:old",status:"resolved"}]);
        const media = db.getMediaFile("image:old")!;
        fs.unlinkSync(media.filePath);
        assert.deepEqual(proof(), [{assetId:"asset",storageKey:"",status:"media_unverified"}]);
        const before = shared.project.id;
        const revision = db.getCanvasProjectRevision(before);
        // Even if the consumer's prior cached image exists, it cannot promote
        // that cached image into the authoritative shared canvas on recovery.
        const draft = read();
        draft.director.assets.asset.storageKey = "image:new";
        db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id=?").run(JSON.stringify(draft),episodeId);
        assert.deepEqual(restoreAssetsFromCanvas(db, episodeId), { restored:0,skipped:1 });
        assert.equal(db.getCanvasProjectRevision(before), revision);
        assert.deepEqual(proof(), [{assetId:"asset",storageKey:"",status:"media_unverified"}]);
        assert.equal(read().director.assets.asset.storageKey, "image:new");
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("restore validates current local node rather than an existing but outdated cache", () => {
    const { db, dir, episodeId, canvasId } = episodeEntityFixture();
    try {
        registerAdoptImage(db, dir, "image:stale-cache", Buffer.from("old archived media"));
        const read = () => JSON.parse((db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(episodeId) as any).draft_json);
        const draft = read();
        draft.director.assets["asset-scene"].storageKey = "image:stale-cache";
        db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id=?").run(JSON.stringify(draft),episodeId);
        assert.deepEqual(restoreAssetsFromCanvas(db, episodeId), { restored:1,skipped:0 });
        assert.equal(read().director.assets["asset-scene"].storageKey,"image:scene-new");
        assert.deepEqual(restoreAssetsFromCanvas(db, episodeId), { restored:0,skipped:1 });
        const approved = read();
        approved.director.assets["asset-scene"].status = "approved";
        approved.director.assets["asset-scene"].inputOutdated = true;
        db.db.prepare("UPDATE episode_productions SET draft_json=? WHERE episode_id=?").run(JSON.stringify(approved),episodeId);
        assert.deepEqual(restoreAssetsFromCanvas(db, episodeId), { restored:0,skipped:1 });
        assert.equal(read().director.assets["asset-scene"].status, "approved");
        assert.equal(read().director.assets["asset-scene"].inputOutdated, true);
        fs.unlinkSync(db.getMediaFile("image:scene-new")!.filePath);
        const revision = db.getCanvasProjectRevision(canvasId);
        assert.deepEqual(restoreAssetsFromCanvas(db, episodeId), { restored:0,skipped:1 });
        assert.equal(db.getCanvasProjectRevision(canvasId),revision);
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

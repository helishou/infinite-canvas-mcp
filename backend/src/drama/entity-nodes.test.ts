import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import { CLIP_PROJECTION_FIELDS } from "./clip-inputs.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BackendDatabase } from "../db.js";
import { BackendEventBus } from "../events.js";
import { createStores } from "../stores/index.js";
import { EpisodeProductionService } from "./production.js";
import { EpisodeProductionRunner } from "./production-runner.js";
import { directorHash } from "./director.js";
import { canonicalProduction, directorProductionSchema } from "@basketikun/canvas-agent/drama/production-contract";
import { resolveCanvasImageReferenceNode } from "../canvas/image-references.js";
import { startServer } from "../server.js";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import { registerDramaProductionRoutes } from "../server/drama-production-routes.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

function fixture(t: test.TestContext, bound = true) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entity-nodes-")), db = new BackendDatabase(path.join(dir, "db.sqlite"));
    t.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    db.upsertCanvasFolder({ id: "drama", name: "剧目", isDrama: true, createdAt: new Date().toISOString() });
    if (bound) db.createCanvasProject({ id: "canvas", nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "第一集", synopsis: "", canvasId: bound ? "canvas" : null });
    const source = { version: 2, prompt_assembly: { version: 2 }, fps_num: 24, fps_den: 1, subject_registry: [], character_registry: [{ id: "C1", name: "同名", appearance: { description: "机械人", identity: "保留身份" } }, { id: "C2", name: "同名", description: "另一个角色" }], scene_registry: [{ id: "S1", name: "船舱", description: "铁壁" }], shots: [], segments: [], utterances: [], asset_plan: [{ id: "P1", kind: "prop", asset_name: "扳手", description: "生锈" }, { id: "STYLE", kind: "style", asset_name: "风格" }], asset_cards: [], ledger: { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] } };
    const director = directorProductionSchema.parse({ schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "test", runtimeId: "test", version: "test" }, source, sourceHash: directorHash(source), assets: {}, shotInputs: {}, modules: {}, artifacts: [], boundaries: [], unresolved: [], workflow: {}, executionAuthorized: false });
    const service = new EpisodeProductionService(db, new BackendEventBus(), dir, false, () => {});
    const saved = service.edit("ep", { operationId: "init", expectedRevision: 0, ops: [{ type: "set_director_production", director }] });
    return { db, service, saved, runner: new EpisodeProductionRunner(service, createStores(db), {} as any) };
}
const entity = (db: BackendDatabase, id: string) => (db.getCanvasProject("canvas")!.nodes as any[]).find(node => node.metadata?.productionEntity?.entityId === id);
const projectionHash = (value: unknown) => crypto.createHash("sha256").update(canonicalProduction(value ?? null)).digest("hex");
function clipProjectionInputHash(segment: Record<string, any>) {
    const fields: Array<[string, unknown]> = CLIP_PROJECTION_FIELDS.map(key => [key, segment[key] ?? null]);
    if (segment.productionClipProjection?.styleTemplateDeclared === true) fields.push(["styleTemplateDeclared", true]);
    return projectionHash(fields);
}

test("source creates one typed node per registry identity, excludes style, and preparation replays without duplication", async t => {
    const f = fixture(t);
    assert.deepEqual((f.db.getCanvasProject("canvas")!.nodes as any[]).filter(node => node.metadata?.productionEntity).map(node => node.type).sort(), ["character", "character", "prop", "scene"]);
    assert.notEqual(entity(f.db, "C1").id, entity(f.db, "C2").id);
    await assert.rejects(() => f.runner.prepareTargets("ep", f.saved.revision, ["entity:character:missing"], "invalid-entity"), /制作实体不存在/);
    assert.equal(f.db.db.prepare("SELECT 1 FROM production_preparations WHERE operation_id=?").get("invalid-entity"), undefined);
    const result = await f.runner.prepareTargets("ep", f.saved.revision, ["entity:character:C1"], "prepare-entities");
    const replay = await f.runner.prepareTargets("ep", f.saved.revision, ["entity:character:C1"], "prepare-entities");
    assert.equal(replay.replayed, true); assert.equal(result.revision, replay.revision);
    assert.equal((f.db.getCanvasProject("canvas")!.nodes as any[]).filter(node => node.metadata?.productionEntity).length, 4);
});

test("deleting an episode Subject also removes its bound canvas entity node", async t => {
    const f = fixture(t), current = f.service.get("ep"), source = structuredClone(current.draft.director!.source) as any;
    source.subject_registry.push({ id: "SUB_C1", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "C1" }, pictureBindings: [] });
    const registered = await f.service.edit("ep", { operationId: "register-delete-subject", expectedRevision: current.revision, ops: [{ type: "set_director_production", director: { ...current.draft.director!, source, sourceHash: directorHash(source) } }] });
    const nodeId = entity(f.db, "C1").id;
    await f.service.edit("ep", { operationId: "delete-subject-and-node", expectedRevision: registered.revision, ops: [{ type: "delete_director_subject", id: "SUB_C1" }] });
    assert.equal((f.db.getCanvasProject("canvas")!.nodes as any[]).some(node => node.id === nodeId), false);
    assert.equal((f.service.get("ep").draft.director!.source.subject_registry as any[]).some(subject => subject.id === "SUB_C1"), false);
});

test("node edits and workbench edits share the draft, retain structured fields, geometry and adjacent entities", async t => {
    const f = fixture(t), node = entity(f.db, "C1"), before = f.service.get("ep");
    const ops = [{ type: "update_node", id: node.id, patch: { title: "铆钉", position: { x: 123, y: 456 } }, metadata: { characterName: "铆钉", characterDescription: "蓝色机械人" } }];
    const commit = f.db.applyCanvasProjectOperations("canvas", Number(f.db.getCanvasProject("canvas")!.revision), ops, { operationId: "edit-node" });
    const source = f.service.get("ep").draft.director!.source as any;
    assert.equal(source.character_registry[0].name, "铆钉");
    assert.deepEqual(source.character_registry[0].appearance, { description: "蓝色机械人", identity: "保留身份" });
    assert.equal(before.draft.director!.sourceHash === f.service.get("ep").draft.director!.sourceHash, false);
    const replay = f.db.applyCanvasProjectOperations("canvas", commit.revision - 1, ops, { operationId: "edit-node" });
    assert.equal(replay.duplicated, true);
    const current = f.service.get("ep");
    await f.service.edit("ep", { operationId: "edit-workbench", expectedRevision: current.revision, ops: [{ type: "patch_director_source", entity: "character", id: "C1", patch: { name: "新名字" } }] });
    assert.equal(entity(f.db, "C1").metadata.characterName, "新名字");
    assert.equal(entity(f.db, "C1").metadata.characterDescription, "蓝色机械人");
    assert.deepEqual(entity(f.db, "C1").position, { x: 123, y: 456 });
    assert.equal(entity(f.db, "C2").metadata.characterName, "同名");
    assert.throws(() => f.db.applyCanvasProjectOperations("canvas", Number(f.db.getCanvasProject("canvas")!.revision), [{ type: "update_node", id: node.id, metadata: { productionEntity: { ...node.metadata.productionEntity, entityId: "C2" } } }], { operationId: "forge" }), /Backend/);
});

test("character voice binding and description sync through the production source used by compilation", async t => {
    const f = fixture(t), node = entity(f.db, "C1");
    const voiceMetadata = {
        characterVoiceUrl: "/media/voice.wav", characterVoiceName: "清冷女声",
        characterVoiceStorageKey: "voice-key", characterVoiceAssetId: "VOICE_1",
        characterVoiceDescription: "中低音域，清亮克制，语速偏慢。",
    };
    f.db.applyCanvasProjectOperations("canvas", Number(f.db.getCanvasProject("canvas")!.revision), [{ type: "update_node", id: node.id, metadata: voiceMetadata }], { operationId: "bind-character-voice" });
    const character = (f.service.get("ep").draft.director!.source.character_registry as any[]).find(item => item.id === "C1");
    assert.equal(character.voice_description, voiceMetadata.characterVoiceDescription);
    assert.deepEqual(character.voice, { url: voiceMetadata.characterVoiceUrl, name: voiceMetadata.characterVoiceName, storageKey: voiceMetadata.characterVoiceStorageKey, assetId: voiceMetadata.characterVoiceAssetId });
    const current = f.service.get("ep");
    await f.service.edit("ep", { operationId: "edit-character-voice", expectedRevision: current.revision, ops: [{ type: "patch_director_source", entity: "character", id: "C1", patch: { voice_description: "沙哑低沉，尾音短促。" } }] });
    assert.equal(entity(f.db, "C1").metadata.characterVoiceDescription, "沙哑低沉，尾音短促。");
    assert.equal(entity(f.db, "C1").metadata.characterVoiceStorageKey, "voice-key");
});

test("prop image resolves into the same generation reference path as scene images", () => {
    const result = resolveCanvasImageReferenceNode({ id: "prop", type: "prop", metadata: { propImage: { storageKey: "archived-prop", name: "扳手" } } });
    assert.equal(result[0].storageKey, "archived-prop"); assert.equal(result[0].name, "扳手");
});

test("a Subject identity picture projects onto its prop node and follows later source image updates", async t => {
    const f = fixture(t), current = f.service.get("ep");
    f.db.applyCanvasProjectOperations("canvas", undefined, [{ type: "add_node", id: "prop-picture", nodeType: "config", title: "扳手身份图", metadata: {
        generationMode: "image", status: "success", storageKey: "prop-image-v1", content: "/media/prop-image-v1.png", mimeType: "image/png", naturalWidth: 640, naturalHeight: 640,
    } }], { runtimeWrite: true });
    await f.service.edit("ep", { operationId: "register-prop-picture-subject", expectedRevision: current.revision, ops: [{ type: "upsert_director_subject", subject: {
        id: "SUBJECT_P1", kind: "prop", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "asset", id: "P1" },
        pictureBindings: [{ id: "P1-identity", assetId: "P1", sourceNode: { projectId: "canvas", nodeId: "prop-picture" }, selection: { mode: "node_selection" }, provides: ["identity"], retain: ["扳手身份"], exclude: [], applicableState: {}, defaultFor: ["identity"] }],
    } }] });
    assert.equal(entity(f.db, "P1").metadata.propImage.storageKey, "prop-image-v1");
    f.db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_node", id: "prop-picture", metadata: { storageKey: "prop-image-v2", content: "/media/prop-image-v2.png" } }], { runtimeWrite: true, source: { kind: "task", clientId: "task:prop-picture" } });
    assert.equal(entity(f.db, "P1").metadata.propImage.storageKey, "prop-image-v2");
    assert.equal(entity(f.db, "P1").metadata.propImage.url, "/media/prop-image-v2.png");
});

test("scene image source changes flow into linked H3 scene references and mark prior output outdated", async t => {
    const f = fixture(t), scene = entity(f.db, "S1"), current = f.service.get("ep");
    f.db.applyCanvasProjectOperations("canvas", undefined, [{ type: "add_node", id: "scene-picture", nodeType: "image", title: "场景图", metadata: {
        status: "success", storageKey: "scene-image-v1", content: "/media/scene-image-v1.png", mimeType: "image/png",
    } }], { runtimeWrite: true });
    await f.service.edit("ep", { operationId: "register-scene-picture-subject", expectedRevision: current.revision, ops: [{ type: "upsert_director_subject", subject: {
        id: "SUBJECT_S1", kind: "scene", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "scene", id: "S1" },
        pictureBindings: [{ id: "S1-identity", assetId: "S1", sourceNode: { projectId: "canvas", nodeId: "scene-picture" }, selection: { mode: "node_selection" }, provides: ["identity"], retain: ["场景身份"], exclude: [], applicableState: {}, defaultFor: ["identity"] }],
    } }] });
    const referenceBindings = [
        { id: "scene-ref", assetId: "scene-asset", label: "场景", role: "scene", mediaType: "image", sourceNodeId: scene.id, url: "/media/scene-image-v1.png", storageKey: "scene-image-v1", mimeType: "image/png", enabled: true },
        { id: "manual-ref", assetId: "manual-asset", label: "手动参考", role: "other", mediaType: "image", url: "/media/manual.png", storageKey: "manual-image", mimeType: "image/png", enabled: true },
    ];
    const segment: Record<string, any> = { id: "clip", prompt: "雨夜廊下", referenceBindings, result: "/media/old-clip.mp4", resultStorageKey: "video:old-clip", productionClipProjection: { fieldHashes: { referenceBindings: projectionHash(referenceBindings) } } };
    segment.productionClipProjection.inputHash = clipProjectionInputHash(segment);
    f.db.applyCanvasProjectOperations("canvas", undefined, [{ type: "add_node", id: "h3", nodeType: "minimax-h3:video", title: "H3", metadata: { segments: [segment] } }], { runtimeWrite: true });

    f.db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_node", id: "scene-picture", metadata: { storageKey: "scene-image-v2", content: "/media/scene-image-v2.png" } }], { runtimeWrite: true });

    const project = f.db.getCanvasProject("canvas")!, nextScene = (project.nodes as any[]).find(node => node.id === scene.id), h3 = (project.nodes as any[]).find(node => node.id === "h3");
    const nextSegment = h3.metadata.segments[0];
    assert.equal(nextScene.metadata.sceneImage.storageKey, "scene-image-v2");
    assert.equal(nextSegment.referenceBindings[0].storageKey, "scene-image-v2");
    assert.equal(nextSegment.referenceBindings[0].url, "/media/scene-image-v2.png");
    assert.equal(nextSegment.referenceBindings[1].storageKey, "manual-image");
    assert.equal(nextSegment.inputOutdated, true);
    assert.equal(nextSegment.resultStorageKey, "video:old-clip");
    assert.equal(nextSegment.productionClipProjection.fieldHashes.referenceBindings, projectionHash(nextSegment.referenceBindings));
    assert.equal(nextSegment.productionClipProjection.inputHash, clipProjectionInputHash(nextSegment));

    f.db.applyCanvasProjectOperations("canvas", undefined, [{ type: "update_node", id: scene.id, metadata: { sceneImage: { url: "/media/scene-image-v3.png", storageKey: "scene-image-v3", mimeType: "image/png" } } }], {
        runtimeWrite: true, source: { kind: "system", clientId: "system:shared-library", label: "同步共享资产" },
    });
    assert.equal((f.db.getCanvasProject("canvas")!.nodes as any[]).find(node => node.id === "h3").metadata.segments[0].referenceBindings[0].storageKey, "scene-image-v3");
});

test("renaming a typed node title writes its entity name and replays the original unmodified command", t => {
    const f = fixture(t), node = entity(f.db, "P1"), revision = Number(f.db.getCanvasProject("canvas")!.revision);
    const ops = [{ type: "update_node", id: node.id, patch: { title: "新扳手" } }];
    const first = f.db.applyCanvasProjectOperations("canvas", revision, ops, { operationId: "rename-prop" });
    assert.equal((f.service.get("ep").draft.director!.source.asset_plan as any[])[0].asset_name, "新扳手");
    assert.equal(entity(f.db, "P1").metadata.propName, "新扳手");
    assert.equal(Object.hasOwn(ops[0], "metadata"), false);
    assert.equal(f.db.applyCanvasProjectOperations("canvas", revision, ops, { operationId: "rename-prop" }).revision, first.revision);
});

test("saving entities on an unbound episode creates and binds its canvas in the source transaction", t => {
    const f = fixture(t, false), canvasId = f.db.getDramaEpisode("ep")!.canvasId!;
    assert.ok(canvasId);
    assert.equal((f.db.getCanvasProject(canvasId)!.nodes as any[]).filter(node => node.metadata?.productionEntity).length, 4);
});

test("workbench edits on a promoted entity persist as reference intent until explicit library update", async t => {
    const f = fixture(t), node = entity(f.db, "C1");
    const asset = f.db.upsertAsset({ id: "shared-C1", kind: "character", dramaId: "drama", title: node.title, coverUrl: "", tags: [], folderId: null, note: null, source: "Canvas", metadata: {}, data: { images: [], description: node.metadata.characterDescription }, createdAt: "now", updatedAt: "now" }, { operationId: "promote-entity", canvasSource: { projectId: "canvas", nodeId: node.id } });
    const current = f.service.get("ep");
    await f.service.edit("ep", { operationId: "workbench-reference-edit", expectedRevision: current.revision, ops: [{ type: "patch_director_source", entity: "character", id: "C1", patch: { name: "本集名称" } }] });
    const reference = entity(f.db, "C1");
    assert.equal(reference.metadata.characterName, "本集名称");
    assert.equal(reference.metadata.sharedAssetReference.edits["metadata.characterName"].value, "本集名称");
    assert.equal(f.db.getAsset(asset.id)!.title, "同名");
    f.db.upsertAsset(f.db.getAsset(asset.id)!, { operationId: "update-entity-library", canvasSource: { projectId: "canvas", nodeId: node.id } });
    assert.equal(f.db.getAsset(asset.id)!.title, "本集名称");
    assert.equal(entity(f.db, "C1").metadata.sharedAssetReference.edits, undefined);
    assert.equal((f.db.getCanvasProject(asset.metadata!.sharedAssetSource.sourceProjectId)!.nodes as any[]).length, 1);
    f.db.upsertAsset({ ...f.db.getAsset(asset.id)!, title: "公共名称", data: { ...f.db.getAsset(asset.id)!.data, name: "公共名称" } }, { operationId: "direct-library-entity-edit" });
    assert.equal(entity(f.db, "C1").metadata.characterName, "公共名称");
    assert.equal((f.service.get("ep").draft.director!.source.character_registry as any[])[0].name, "公共名称");

});

test("HTTP MCP prepares entity nodes, reads exact identity, edits and promotes the same node, and rejects deleting an in-use source", async t => {
    const f = fixture(t), token = "entity-mcp-test", previousToken = process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    process.env.INFINITE_CANVAS_BACKEND_TOKEN = token;
    t.after(() => { if (previousToken === undefined) delete process.env.INFINITE_CANVAS_BACKEND_TOKEN; else process.env.INFINITE_CANVAS_BACKEND_TOKEN = previousToken; });
    const config = { url: "http://127.0.0.1", token, port: 0, origins: [] as string[] };
    const { app, events } = startServer(f.db, config);
    registerDramaProductionRoutes(app, f.service, f.runner, undefined, events);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    config.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const mcp = registerBackendMcpHttpRoutes(app, config), client = new Client({ name: "entity-mcp-fixture", version: "1" });
    t.after(async () => { await client.close(); await mcp.closeAll(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    await client.connect(new StreamableHTTPClientTransport(new URL(config.url + "/mcp"), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const listed = await client.listTools();
    assert.match(listed.tools.find(tool => tool.name === "production_prepare_targets")!.description!, /entity:/);
    assert.ok(listed.tools.some(tool => tool.name === "canvas_apply_commands"));
    let calls = 0, bytes = 0; const started = performance.now();
    const call = async (name: string, args: Record<string, any>, error = false) => {
        const result: any = await client.callTool({ name, arguments: args }); calls++; bytes += Buffer.byteLength(JSON.stringify(result));
        if (error) { assert.equal(result.isError, true); return result; }
        assert.notEqual(result.isError, true, JSON.stringify(result));
        return JSON.parse(result.content[0].text);
    };
    const preparedInput = { kind: "episode", id: "ep", operationId: "mcp-entity-prepare", expectedRevision: f.saved.revision, targets: ["entity:character:C1", "entity:scene:S1", "entity:prop:P1"] };
    const prepared = await call("production_prepare_targets", preparedInput);
    const repeated = await call("production_prepare_targets", preparedInput);
    assert.equal(repeated.production.replayed, true); assert.equal(prepared.production.revision, repeated.production.revision);
    assert.equal(Object.hasOwn(prepared.production, "draft"), false);
    const registered = await call("production_edit", { kind: "episode", id: "ep", operationId: "mcp-entity-subject", expectedRevision: prepared.production.revision, ops: [{ type: "upsert_director_subject", subject: { id: "SUBJECT_C1", kind: "character", entityRef: { ownerKind: "episode", ownerId: "ep", kind: "character", id: "C1" }, pictureBindings: [] } }] });
    const read = await call("production_get_workbench", { kind: "episode", id: "ep", targetId: "SUBJECT_C1", view: "subject_workbench" });
    const node = entity(f.db, "C1");
    const { chunk } = read.production;
    assert.equal(chunk.bytes, Buffer.byteLength(chunk.text));
    assert.equal(chunk.sha256, crypto.createHash("sha256").update(chunk.text).digest("hex"));
    assert.deepEqual(JSON.parse(chunk.text).entityNodeSource, { projectId: "canvas", nodeId: node.id, kind: "character", entityId: "C1" });
    await call("production_edit", { kind: "episode", id: "ep", operationId: "mcp-entity-name", expectedRevision: registered.production.revision, ops: [{ type: "patch_director_source", entity: "character", id: "C1", patch: { name: "MCP角色" } }] });
    assert.equal(entity(f.db, "C1").metadata.characterName, "MCP角色");
    const image = { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aO7sAAAAASUVORK5CYII=", width: 1, height: 1, bytes: 68, mimeType: "image/png", name: "测试角色图" };
    await call("canvas_apply_commands", { projectId: "canvas", operationId: "mcp-entity-photo", baseRevision: Number(f.db.getCanvasProject("canvas")!.revision), operations: [{ type: "update_node", id: node.id, metadata: { characterImages: [image], characterPrimaryIndex: 0 } }] });
    await call("assets_upsert_batch", { operationId: "mcp-entity-promote", items: [{ id: "mcp-shared-C1", kind: "character", dramaId: "drama", title: "MCP角色", data: { name: "MCP角色", images: [image], description: node.metadata.characterDescription }, canvasSource: { projectId: "canvas", nodeId: node.id } }] });
    const asset = f.db.getAsset("mcp-shared-C1")!, source = asset.metadata!.sharedAssetSource;
    assert.ok(source); assert.ok(entity(f.db, "C1").metadata.sharedAssetReference);
    await call("canvas_apply_commands", { projectId: "canvas", operationId: "mcp-entity-local-edit", baseRevision: Number(f.db.getCanvasProject("canvas")!.revision), operations: [{ type: "update_node", id: node.id, metadata: { characterDescription: "MCP本地修改" } }] });
    assert.equal(f.db.getAsset(asset.id)!.data.description, "机械人");
    await call("assets_upsert_batch", { operationId: "mcp-entity-update", items: [{ id: asset.id, kind: "character", dramaId: "drama", title: "MCP角色", data: { name: "MCP角色", images: [image], description: "MCP本地修改" }, canvasSource: { projectId: "canvas", nodeId: node.id } }] });
    assert.equal(f.db.getAsset(asset.id)!.data.description, "MCP本地修改");
    await call("canvas_apply_commands", { projectId: source.sourceProjectId, operationId: "mcp-entity-delete-in-use", baseRevision: Number(f.db.getCanvasProject(source.sourceProjectId)!.revision), operations: [{ type: "delete_node", id: source.sourceNodeId }] }, true);
    assert.ok(f.db.getAsset(asset.id));
    await call("canvas_apply_commands", { projectId: "canvas", operationId: "mcp-entity-remove-reference", baseRevision: Number(f.db.getCanvasProject("canvas")!.revision), operations: [{ type: "delete_node", id: node.id }] });
    assert.ok(f.db.getAsset(asset.id));
    await call("canvas_apply_commands", { projectId: source.sourceProjectId, operationId: "mcp-entity-remove-unused-source", baseRevision: Number(f.db.getCanvasProject(source.sourceProjectId)!.revision), operations: [{ type: "delete_node", id: source.sourceNodeId }] });
    assert.equal(f.db.getAsset(asset.id), null);
    assert.equal((f.db.getCanvasProject(source.sourceProjectId)!.nodes as any[]).some(n => n.id === source.sourceNodeId), false);
    console.log(JSON.stringify({ scenario: "entity MCP round trip", calls, responseBytes: bytes, elapsedMs: Math.round(performance.now() - started), mediaSubmitted: false }));
});

test("Studio canvas deletion removes unused scene and prop from the source and directory atomically", async t => {
    const f = fixture(t);
    const prop = entity(f.db, "P1"), scene = entity(f.db, "S1");
    const before = f.db.db.prepare("SELECT * FROM media_files").all();
    f.db.applyCanvasProjectOperations("canvas", Number(f.db.getCanvasProject("canvas")!.revision), [
        { type: "delete_node", ids: [prop.id, scene.id] },
    ], { operationId: "studio-delete-episode-assets", strictRevision: true });
    const source = f.service.get("ep").draft.director!.source as any;
    assert.equal(source.scene_registry.length, 0);
    assert.ok(!source.asset_plan.some((plan: any) => plan.id === "P1"));
    assert.equal(entity(f.db, "P1"), undefined);
    assert.equal(entity(f.db, "S1"), undefined);
    assert.ok(entity(f.db, "C1"));
    assert.deepEqual(f.db.db.prepare("SELECT * FROM media_files").all(), before);
});

test("registered shared scene and prop can be deleted without their own current definition blocking them", async t => {
    const f = fixture(t);
    const { ensureProductionCanvas } = await import("./production-canvas.js");
    const shared = ensureProductionCanvas(f.db, "shared-assets", "drama").project.id;
    const service = new EpisodeProductionService(f.db, new BackendEventBus(), os.tmpdir(), true, () => {});
    for (const kind of ["scene", "prop"] as const) {
        const id = "SHARED_" + kind, entityId = kind === "scene" ? "SCENE_SHARED" : id;
        f.db.upsertAsset({ id, kind, dramaId: "drama", title: "同名", coverUrl: "", tags: [], folderId: null, note: null, source: "studio", metadata: {}, data: { name: "同名", description: "测试" }, createdAt: "now", updatedAt: "now" });
        const op = { type: "create_manual_director_asset" as const, assetPlan: { id, kind, asset_name: "同名", version: "v1", description: "测试", purpose: "测试", depends_on: [], status: "planned" as const, canvas_scope: "shared" as const, ...(kind === "scene" ? { entity_id: entityId } : {}) },
            assetCard: { id, asset_id: id, asset_kind: kind, asset_version: "v1", prompt: "测试", references: [] },
            ...(kind === "scene" ? { registryKind: "scene" as const, registryEntity: { id: entityId, name: "同名", description: "测试" } } : {}) };
        await service.edit(shared, { operationId: "studio-seed-" + kind, expectedRevision: service.get(shared).revision, ops: [op] });
        const node = (f.db.getCanvasProject(shared)!.nodes as any[]).find(n => n.metadata.productionEntity?.entityId === entityId);
        assert.ok(node);
        // A real consumer blocks deletion; removing only the consumer allows a retry.
        const asset = f.db.getAssetRecord(id)!;
        f.db.applyCanvasProjectOperations("canvas", undefined, [{ type: "add_node", id: "consumer-" + kind, nodeType: kind, metadata: { sharedAssetReference: asset.metadata.sharedAssetSource } }]);
        const before = service.get(shared).revision;
        assert.throws(() => f.db.applyCanvasProjectOperations(shared, Number(f.db.getCanvasProject(shared)!.revision), [{ type: "delete_node", id: node.id }]), /仍被画布引用/);
        assert.equal(service.get(shared).revision, before);
        assert.ok(f.db.getAssetRecord(id));
        f.db.applyCanvasProjectOperations("canvas", undefined, [{ type: "delete_node", id: "consumer-" + kind }]);
        // No other consumer; a formal entry's own current draft contains its binding.
        f.db.applyCanvasProjectOperations(shared, Number(f.db.getCanvasProject(shared)!.revision), [{ type: "delete_node", id: node.id }], { operationId: "studio-delete-" + kind, strictRevision: true });
        assert.equal(f.db.getAssetRecord(id), null);
        assert.ok(!(f.db.getCanvasProject(shared)!.nodes as any[]).some(n => n.id === node.id));
        assert.ok(!(service.get(shared).draft.director!.source.asset_plan as any[]).some(p => p.id === id));
        assert.ok(!(service.get(shared).draft.director!.source.scene_registry as any[]).some(p => p.id === entityId));
    }
});

test("deleting an entity with a running image task is atomic and retryable", async t => {
    const f = fixture(t), prop = entity(f.db, "P1"), scene = entity(f.db, "S1");
    const current = f.service.get("ep");
    const task = f.db.createTask("busy-prop", "canvas-image", { projectId: "canvas", nodeId: prop.id }, {});
    assert.throws(() => f.db.applyCanvasProjectOperations("canvas", Number(f.db.getCanvasProject("canvas")!.revision), [{ type: "delete_node", id: prop.id }]), /仍有生成任务/);
    assert.equal(f.service.get("ep").revision, current.revision);
    assert.ok(entity(f.db, "P1"));
    f.db.updateTask(task.id, { status: "cancelled" });
    f.db.applyCanvasProjectOperations("canvas", Number(f.db.getCanvasProject("canvas")!.revision), [{ type: "delete_node", id: prop.id }]);
    assert.equal(entity(f.db, "P1"), undefined);
    assert.equal(entity(f.db, "S1").id, scene.id);
    assert.equal(f.db.getTask(task.id)?.status, "cancelled");
});

test("referenced prop deletion reports the specific dependency and leaves the source untouched", async t => {
    const f = fixture(t), prop = entity(f.db, "P1");
    const current = f.service.get("ep");
    await f.service.edit("ep", { operationId: "dependent-asset", expectedRevision: current.revision, ops: [{
        type: "create_manual_director_asset",
        assetPlan: { id: "P2", kind: "prop", asset_name: "另一个道具", version: "v1", description: "", purpose: "测试", depends_on: [], status: "planned" },
        assetCard: { id: "P2", asset_id: "P2", asset_kind: "prop", asset_version: "v1", prompt: "", references: [] },
    }] });
    const added = f.service.get("ep");
    await f.service.edit("ep", { operationId: "dependent-link", expectedRevision: added.revision, ops: [{ type: "patch_director_source", entity: "asset", id: "P2", patch: { depends_on: ["P1"] } }] });
    const before = f.service.get("ep");
    assert.throws(() => f.db.applyCanvasProjectOperations("canvas", Number(f.db.getCanvasProject("canvas")!.revision), [{ type: "delete_node", id: prop.id }]), /仍被分镜、剧本或资产引用/);
    assert.equal(f.service.get("ep").revision, before.revision);
    assert.ok(entity(f.db, "P1"));
});

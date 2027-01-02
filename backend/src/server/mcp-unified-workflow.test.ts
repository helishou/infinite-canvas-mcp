import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import express from "express";
import { BackendDatabase } from "../db.js";
import { startServer } from "../server.js";
import { EpisodeProductionService } from "../drama/production.js";
import { registerDramaProductionRoutes } from "./drama-production-routes.js";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

test("HTTP retires manual compilation and rejects compile preflight", async t => {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "retired-production-routes-"));
    const db = new BackendDatabase(path.join(temporary, "fixture.sqlite"));
    const app = express(); app.use(express.json());
    registerDramaProductionRoutes(app, new EpisodeProductionService(db, undefined, temporary));
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    t.after(async () => {
        server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
        db.close(); await fs.rm(temporary, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${(server.address() as any).port}/drama/episodes/missing/production`;
    const post = (endpoint: string, body: unknown) => fetch(`${base}/${endpoint}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal((await post("compile", { expectedRevision: 0, operationId: "retired" })).status, 404);
    assert.equal((await post("apply-compilation", { preparedId: "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa" })).status, 404);
    assert.equal((await post("preflight", { action: "compile", request: { expectedRevision: 0 } })).status, 400);
});

test("unified MCP keeps same-ID owners isolated across sessions and completes edit/check/publish/read/recover without generation", async t => {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "unified-production-"));
    const priorToken = process.env.INFINITE_CANVAS_BACKEND_TOKEN; process.env.INFINITE_CANVAS_BACKEND_TOKEN = "fixture";
    const db = new BackendDatabase(path.join(temporary, "fixture.sqlite"));
    db.upsertCanvasFolder({ id: "drama", name: "fixture", isDrama: true, createdAt: new Date().toISOString() });
    for (const id of ["same", "episode-canvas", "unrelated"]) db.createCanvasProject({ id, title: id, revision: 0, nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: "same", dramaId: "drama", episodeNumber: 1, title: "episode", synopsis: "", canvasId: "episode-canvas" });
    const config = { url: "http://127.0.0.1", token: "fixture", port: 0, origins: [] };
    const { app, stores } = startServer(db, config);
    const episode = new EpisodeProductionService(db, undefined, temporary);
    const canvas = new EpisodeProductionService(db, undefined, temporary, true);
    registerDramaProductionRoutes(app, episode);
    registerDramaProductionRoutes(app, canvas, undefined, "/canvas/projects/:episodeId/production");
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    config.url = `http://127.0.0.1:${(server.address() as any).port}`;
    const routes = registerBackendMcpHttpRoutes(app, config);
    const clients = [new Client({ name: "episode-session", version: "1" }), new Client({ name: "canvas-session", version: "1" })];
    t.after(async () => {
        await Promise.all(clients.map(client => client.close())); await routes.closeAll(); server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve())); db.close(); await fs.rm(temporary, { recursive: true, force: true });
        if (priorToken === undefined) delete process.env.INFINITE_CANVAS_BACKEND_TOKEN; else process.env.INFINITE_CANVAS_BACKEND_TOKEN = priorToken;
    });
    await Promise.all(clients.map(client => client.connect(new StreamableHTTPClientTransport(new URL(config.url + "/mcp")))));
    for (const [index, kind] of (["episode", "canvas"] as const).entries()) {
        const client = clients[index], input = { kind, id: "same" }, cost = { calls: 0, bytes: 0, elapsedMs: 0 };
        const call = async (name: string, arguments_: Record<string, unknown>) => {
            const started = performance.now(); const result: any = await client.callTool({ name, arguments: arguments_ });
            cost.calls++; cost.bytes += Buffer.byteLength(JSON.stringify(result)); cost.elapsedMs += performance.now() - started;
            assert.equal(result.isError, undefined, JSON.stringify(result)); return JSON.parse(result.content[0].text);
        };
        await call("canvas_set_active_project", { id: "unrelated" });
        const initial = await call("production_get", input);
        assert.equal(initial.production.canvasId, kind === "episode" ? "episode-canvas" : "same");
        assert.equal(initial.production.canvasRevision, db.getCanvasProjectRevision(initial.production.canvasId));
        assert.equal(initial.production.revision, 0);
        const numbering = await call("production_get", { ...input, view: "numbering" });
        assert.equal(numbering.production.canvasId, initial.production.canvasId);
        const edit = { ...input, operationId: `original-${kind}`, expectedRevision: initial.production.revision, ops: [{ type: "upsert_scene", scene: { id: "scene", heading: "内景", location: "房间", timeOfDay: "夜", blocks: [{ id: "block", kind: "action", text: `${kind} 中文\n正文😀` }] } }] };
        const changed = await call("production_edit", edit);
        const { kind: _kind, id: _id, ...webBody } = edit;
        const webReplay = await fetch(`${config.url}${kind === "episode" ? "/drama/episodes" : "/canvas/projects"}/same/production/ops`, {
            method: "POST", headers: { Authorization: "Bearer fixture", "content-type": "application/json" }, body: JSON.stringify(webBody),
        });
        assert.equal(webReplay.status, 200);
        assert.equal((await webReplay.json() as any).production.replayed, true);
        const replay = await call("production_edit", edit); assert.equal(replay.production.replayed, true);
        const historicalReceipt = await call("production_get_operation_receipt", { ...input, operationId: edit.operationId });
        assert.equal(historicalReceipt.found, true);
        assert.equal(historicalReceipt.production.revision, changed.production.revision);
        assert.equal(historicalReceipt.production.draft, undefined);
        const absent = await call("production_get_operation_receipt", { ...input, operationId: "missing" });
        assert.equal(absent.found, false);
        const check = await call("production_preflight", { ...input, action: "publish", request: { operationId: `publish-${kind}`, expectedRevision: changed.production.revision, stage: "script" } });
        assert.equal(check.preflight.valid, true);
        const published = await call("production_publish", { ...input, operationId: `publish-${kind}`, expectedRevision: changed.production.revision, stage: "script" });
        const historical = await call("production_get_version_source", { ...input, version: published.production.publishedVersion, sourceSection: "script", targetIds: ["scene"] });
        assert.equal(historical.version.snapshot.source.items[0].blocks[0].text, `${kind} 中文\n正文😀`);
        await call("production_list_versions", input); await call("production_get_readiness", input);
        const task = stores.tasks.create(`existing-${kind}`, "canvas-image", { projectId: kind === "episode" ? "episode-canvas" : "same", nodeId: "existing" }, {});
        stores.tasks.update(task.id, { status: "succeeded", progress: 1, result: { media: [] } });
        const status = await call("canvas_task_status", { taskId: task.id }); assert.equal(status.tasks[0].taskId, task.id);
        const restored = await call("production_restore", { ...input, operationId: `restore-${kind}`, expectedRevision: published.production.revision, version: published.production.publishedVersion });
        assert.ok(restored.production.revision > published.production.revision);
        console.log(JSON.stringify({ flow: "edit_check_publish_query_restore", kind, ...cost }));
    }
    assert.equal(episode.get("same").draft.scenes[0].blocks[0].text, "episode 中文\n正文😀");
    assert.equal(canvas.get("same").draft.scenes[0].blocks[0].text, "canvas 中文\n正文😀");
    assert.equal(stores.tasks.list().length, 2, "only the explicitly seeded completed tasks may exist");
});

test("unsupported production format returns the same upgrade hint over HTTP and MCP without rewriting the source", async t => {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "unsupported-production-format-"));
    const priorToken = process.env.INFINITE_CANVAS_BACKEND_TOKEN; process.env.INFINITE_CANVAS_BACKEND_TOKEN = "fixture";
    const db = new BackendDatabase(path.join(temporary, "fixture.sqlite"));
    db.upsertCanvasFolder({ id: "drama", name: "fixture", isDrama: true, createdAt: new Date().toISOString() });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "fixture", synopsis: "", canvasId: null });
    const service = new EpisodeProductionService(db, undefined, temporary);
    // Seed an actual historical row, bypassing today's write schema only in this SQLite fixture.
    const validEmptyDraft = structuredClone(service.get("ep").draft);
    db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, published_version, updated_at) VALUES (?, ?, ?, ?, ?)")
        .run("ep", 1, JSON.stringify({ ...validEmptyDraft, director: {
            schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" },
            source: { prompt_assembly: { version: 1 }, ledger: { contract_version: 1 } }, sourceHash: "b".repeat(64),
            modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [], unresolved: [], workflow: {},
        } }), 0, new Date().toISOString());
    const config = { url: "http://127.0.0.1", token: "fixture", port: 0, origins: [] };
    const { app } = startServer(db, config);
    registerDramaProductionRoutes(app, service);
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    config.url = `http://127.0.0.1:${(server.address() as any).port}`;
    const routes = registerBackendMcpHttpRoutes(app, config);
    const client = new Client({ name: "unsupported-format", version: "1" });
    t.after(async () => {
        await client.close(); await routes.closeAll(); server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve())); db.close(); await fs.rm(temporary, { recursive: true, force: true });
        if (priorToken === undefined) delete process.env.INFINITE_CANVAS_BACKEND_TOKEN; else process.env.INFINITE_CANVAS_BACKEND_TOKEN = priorToken;
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(config.url + "/mcp")));
    const http = await fetch(`${config.url}/drama/episodes/ep/production?token=fixture`);
    assert.equal(http.status, 422);
    const body = await http.json() as { code: string; error: string };
    assert.equal(body.code, "UNSUPPORTED_PRODUCTION_FORMAT");
    assert.match(body.error, /生产源稿维护命令.*显式迁移/);
    const mcp: any = await client.callTool({ name: "production_get", arguments: { kind: "episode", id: "ep" } });
    assert.equal(mcp.isError, true);
    const detail = mcp.content.map((item: any) => item.text || "").join("\n");
    assert.match(detail, /UNSUPPORTED_PRODUCTION_FORMAT/);
    assert.match(detail, /生产源稿维护命令.*显式迁移/);
    const unchanged = JSON.parse((db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get("ep") as { draft_json: string }).draft_json);
    assert.equal(unchanged.director.source.prompt_assembly.version, 1);
    assert.equal(unchanged.director.source.ledger.contract_version, 1);
});

test("real HTTP MCP reads the authoritative episode canvas and exact Clip without guessing IDs or creating any task", async t => {
    const previous = process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    process.env.INFINITE_CANVAS_BACKEND_TOKEN = "fixture";
    const db = new BackendDatabase(":memory:");
    db.upsertCanvasFolder({ id: "drama", name: "fixture", isDrama: true, createdAt: new Date().toISOString() });
    const projectId = "production-episode-actual";
    const nodeId = "production-h3-scene-opaque";
    const fixtureNode = (id: string, physical: string, target: string) => ({
        id, type: "minimax-h3:video", metadata: { segments: [{ id: physical, status: "success", duration: 5,
            productionClipProjection: { targetId: target }, resultStorageKey: "video:sample" }] },
    });
    db.createCanvasProject({ id: projectId, title: "bound", revision: 9, connections: [], nodes: [
        fixtureNode(nodeId, "physical-clip", "formal-target"), fixtureNode("other-node", "other-clip", "duplicate"),
        fixtureNode("third-node", "third-clip", "duplicate"),
    ] });
    db.upsertDramaEpisode({ id: "episode-record", dramaId: "drama", episodeNumber: 1, title: "fixture", synopsis: "", canvasId: projectId });
    db.upsertDramaEpisode({ id: "unbound", dramaId: "drama", episodeNumber: 2, title: "unbound", synopsis: "", canvasId: null });
    db.replacePluginDeclarations([{ id: "minimax-h3", enabled: true, name: "MiniMax H3", version: "1.5.16", tools: [], updatedAt: new Date().toISOString() }]);
    const config = { url: "http://127.0.0.1", token: "fixture", port: 0, origins: [] };
    const { app } = startServer(db, config);
    registerDramaProductionRoutes(app, new EpisodeProductionService(db));
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    config.url = "http://127.0.0.1:" + (server.address() as any).port;
    const routes = registerBackendMcpHttpRoutes(app, config);
    const client = new Client({ name: "clip-identity-real", version: "1" });
    t.after(async () => {
        await client.close(); await routes.closeAll(); server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve())); db.close();
        if (previous === undefined) delete process.env.INFINITE_CANVAS_BACKEND_TOKEN; else process.env.INFINITE_CANVAS_BACKEND_TOKEN = previous;
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(config.url + "/mcp")));
    const call = async (name: string, args: Record<string, unknown>) => {
        const result: any = await client.callTool({ name, arguments: args });
        const value = JSON.parse(result.content[0].text);
        assert.deepEqual(result.structuredContent, value);
        return { result, value };
    };
    const initial = db.getCanvasProject(projectId);
    const summary = await call("production_get", { kind: "episode", id: "episode-record" });
    assert.equal(summary.value.production.canvasId, projectId);
    assert.equal(summary.value.production.canvasRevision, initial!.revision);
    const unbound = await call("production_get", { kind: "episode", id: "unbound" });
    assert.equal(unbound.value.production.canvasId, null);
    assert.equal(unbound.value.production.canvasRevision, null);
    const read = (input: Record<string, unknown>) => call("h3_get_clip", { projectId, segmentId: "formal-target", ...input });
    const correct = await read({});
    assert.notEqual(correct.result.isError, true);
    assert.equal(correct.value.projectId, projectId);
    assert.equal(correct.value.nodeId, nodeId);
    assert.equal(correct.value.segmentId, "formal-target");
    assert.equal(correct.value.targetId, "formal-target");
    assert.equal(correct.value.clipId, "physical-clip");
    assert.equal(correct.value.segment.id, "physical-clip");
    const relocated = await read({ nodeId: "stale-node" });
    assert.equal(relocated.value.nodeId, nodeId);
    const invalid = await read({ projectId: "opaque", nodeId });
    assert.equal(invalid.result.isError, true);
    assert.equal(invalid.value.error.code, "PROJECT_NOT_FOUND");
    assert.equal(invalid.value.error.doNotRetry, true);
    const ambiguous = await read({ segmentId: "duplicate" });
    assert.equal(ambiguous.result.isError, true);
    assert.equal(ambiguous.value.error.code, "AMBIGUOUS_SEGMENT_ID");
    assert.deepEqual(ambiguous.value.error.details.nodeIds, ["other-node", "third-node"]);
    assert.equal(ambiguous.value.error.doNotRetry, true);
    assert.deepEqual(db.getCanvasProject(projectId), initial);
    assert.equal(db.listTasks().length, 0);
});

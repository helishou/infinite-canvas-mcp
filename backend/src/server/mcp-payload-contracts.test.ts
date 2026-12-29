import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import { once } from "node:events";
import { BackendDatabase } from "../db.js";
import { EpisodeProductionService } from "../drama/production.js";
import { registerDramaProductionRoutes } from "./drama-production-routes.js";
import { registerComfyRoutes } from "./comfy-routes.js";
import { createStores } from "../stores/index.js";
import { compilationHash } from "@basketikun/canvas-agent/drama/compilation-scope";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import { KNOWN_FIRST_PARTY } from "@basketikun/canvas-agent/plugin-mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

test("HTTP MCP defaults stay compact while historic source and model catalog remain completely readable", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-payload-contract-"));
    const db = new BackendDatabase(path.join(root, "fixture.sqlite"));
    db.upsertCanvasFolder({ id: "drama", name: "fixture", createdAt: new Date().toISOString(), isDrama: true });
    db.createCanvasProject({ id: "canvas", title: "fixture", nodes: [], connections: [] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "fixture", synopsis: "", fullPlot: "", canvasId: "canvas" });
    const service = new EpisodeProductionService(db, undefined, root);
    const text = "完整历史剧本😀".repeat(50000);
    const scene = { id: "s", scene_id: "ROOM", scene_name: "房间", kind: "action", text };
    const source = { version: 2, prompt_assembly: { version: 2 }, brief: "Large historic fixture", fps_num: 24, fps_den: 1, script_scenes: [scene],
        subject_registry: [], scene_registry: [{ id: "ROOM", name: "房间" }], character_registry: [], shots: [], segments: [], asset_cards: [], asset_plan: [], utterances: [],
        ledger: { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] } };
    await service.edit("ep", { operationId: "write", expectedRevision: 0, ops: [{ type: "set_director_production", director: {
        schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "fixture", runtimeId: "fixture", version: "fixture" },
        source, sourceHash: compilationHash(source), modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [], unresolved: [],
    } }] });
    await service.publish("ep", { operationId: "publish", expectedRevision: 1, stage: "director" });
    const api = express(); api.use(express.json());
    api.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [{ id: "minimax-h3", enabled: true, version: KNOWN_FIRST_PARTY["minimax-h3"].version, tools: [] }] }));
    api.post("/mcp/observability/events", (_req, res) => res.json({ ok: true }));
    registerDramaProductionRoutes(api, service);
    const config = { url: "http://127.0.0.1", token: "fixture", port: 0, origins: [] };
    const engine = express();
    engine.get("/health", (_req, res) => res.json({ ok: true }));
    engine.get("/v1/models", (_req, res) => res.json({ data: [
        ...Array.from({ length: 10000 }, (_, i) => ({ id: `H3-${i}`, capability: "video" })),
        { id: "unrelated-image", capability: "image" },
    ] }));
    const engineServer = engine.listen(0, "127.0.0.1"); await once(engineServer, "listening");
    t.after(() => { engineServer.closeAllConnections(); return new Promise<void>(resolve => engineServer.close(() => resolve())); });
    const address = engineServer.address() as { port: number };
    registerComfyRoutes({ app: api, config, stores: createStores(db) }, { resolveEngine: () => [{ baseUrl: `http://127.0.0.1:${address.port}` }] });
    const server = api.listen(0, "127.0.0.1"); await once(server, "listening");
    config.url = `http://127.0.0.1:${(server.address() as any).port}`;
    const routes = registerBackendMcpHttpRoutes(api, config);
    const client = new Client({ name: "payload-fixture", version: "1" });
    t.after(async () => { await client.close(); await routes.closeAll(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); db.close(); await fs.rm(root, { recursive: true, force: true }); });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${config.url}/mcp`)));
    const call = async (name: string, args: Record<string, unknown>) => {
        const result: any = await client.callTool({ name, arguments: args });
        assert.equal(result.isError, undefined, JSON.stringify(result));
        return JSON.parse(result.content[0].text);
    };
    const tools = await client.listTools();
    assert.ok((tools.tools.find(tool => tool.name === "production_get")!.inputSchema.properties as any).ifRevision);
    assert.deepEqual((tools.tools.find(tool => tool.name === "production_get")!.inputSchema.properties as any).view.enum, ["summary", "numbering", "checkout"]);
    // sourceSection 与 sourceSections 二选一：多段读取是同一入口的可发现能力，不再强制单段。
    const sourceTool = tools.tools.find(tool => tool.name === "production_get_source")!;
    assert.ok((sourceTool.inputSchema.properties as any).sourceSections);
    assert.ok(!((sourceTool.inputSchema.required as string[]) || []).includes("sourceSection"));
    assert.ok((tools.tools.find(tool => tool.name === "production_get_artifact")!.inputSchema.required as string[]).includes("targetId"));
    const oldWholeRead = await client.callTool({ name: "production_get", arguments: { kind: "episode", id: "ep", view: "full" } });
    assert.equal(oldWholeRead.isError, true);
    const cachedProduction: any = await (await fetch(`${config.url}/drama/episodes/ep/production`)).json();
    const conditional = await call("production_get", { kind: "episode", id: "ep", ifRevision: cachedProduction.production.revision });
    assert.equal(conditional.production.unchanged, true);
    assert.equal(conditional.production.draft, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(conditional)) < 2000);
    const staleRead = await call("production_get_source", { kind: "episode", id: "ep", sourceSection: "script", targetIds: ["s"], ifRevision: 0, chunkBytes: 65536 });
    assert.equal(staleRead.production.unchanged, undefined);
    assert.ok(staleRead.production.chunk.text.length > 0);
    const contractTool = tools.tools.find(tool => tool.name === "production_get_contract")!;
    assert.match((contractTool.inputSchema.properties as any).runtimeId.description, /Deprecated/);
    const contract = await call("production_get_contract", { runtimeId: "historical-runtime-no-longer-installed" });
    assert.match(contract.contract.notice, /deprecated/);
    const { resolveAchengEngine } = await import("@basketikun/canvas-agent/skills/acheng");
    assert.equal(contract.contract.engine.runtimeId, resolveAchengEngine().runtimeId);
    assert.equal((tools.tools.find(tool => tool.name === "production_get_version")!.inputSchema.properties as any).view, undefined);
    const summary = await call("production_get_version", { kind: "episode", id: "ep", version: 1 });
    assert.ok(JSON.stringify(summary).length < 3000); assert.equal(summary.version.snapshot.draft.counts.scenes, 1);
    assert.equal(summary.version.snapshot.nextRead.tool, "production_get_version_artifact_index");
    const original = (await (await fetch(`${config.url}/drama/episodes/ep/production/versions/1`)).json() as any).version;
    assert.equal(original.snapshot.director.source.script_scenes[0].text, text, "unselected HTTP reads preserve Web behavior");
    let cursor: string | undefined; let reconstructed = "";
    do {
        const page = await call("production_get_version_source", { kind: "episode", id: "ep", version: 1, sourceSection: "script", targetIds: ["s"], chunkBytes: 65536, cursor });
        reconstructed += page.version.snapshot.chunk.text; cursor = page.version.snapshot.chunk.nextCursor || undefined;
    } while (cursor);
    assert.deepEqual(JSON.parse(reconstructed), original.snapshot.director.source.script_scenes[0]);
    const modelSummary = await call("h3_list_models", {});
    assert.equal(modelSummary.counts.models, 10000); assert.ok(JSON.stringify(modelSummary).length < 1000);
    const filtered = await call("h3_list_models", { view: "entries", categories: ["models"], query: "H3-9999", pageSize: 1 });
    assert.equal(filtered.total, 1); assert.equal(filtered.entries[0].name, "H3-9999");
    console.log(`historical projection: ${Buffer.byteLength(JSON.stringify(original))} -> ${Buffer.byteLength(JSON.stringify(summary))} bytes; selected source section reconstructed`);
});

test("HTTP MCP discloses native episode operations without an installed director bundle", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "native-contract-mcp-"));
    const previous = process.env.INFINITE_CANVAS_ACHENG_HOME;
    process.env.INFINITE_CANVAS_ACHENG_HOME = root;
    t.after(() => {
        if (previous === undefined) delete process.env.INFINITE_CANVAS_ACHENG_HOME;
        else process.env.INFINITE_CANVAS_ACHENG_HOME = previous;
    });
    const db = new BackendDatabase(path.join(root, "fixture.sqlite"));
    const api = express(); api.use(express.json());
    api.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
    api.post("/mcp/observability/events", (_req, res) => res.json({ ok: true }));
    registerDramaProductionRoutes(api, new EpisodeProductionService(db));
    const server = api.listen(0, "127.0.0.1"); await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const routes = registerBackendMcpHttpRoutes(api, { url, token: "fixture", port: 0, origins: [] });
    const client = new Client({ name: "native-contract", version: "1" });
    t.after(async () => {
        await client.close(); await routes.closeAll(); server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve())); db.close(); await fs.rm(root, { recursive: true, force: true });
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp")));
    const tools = await client.listTools();
    assert.ok(tools.tools.some(item => item.name === "production_get_contract"));
    const read = async (args: Record<string, unknown>) => {
        const response: any = await client.callTool({ name: "production_get_contract", arguments: args });
        assert.equal(response.isError, undefined, JSON.stringify(response));
        return JSON.parse(response.content[0].text).contract;
    };
    const guide = await read({});
    assert.ok(guide.queryGuide.availableOperationTypes.includes("set_episode_story_beats"));
    assert.deepEqual(guide.queryGuide.availableModuleIds, []);
    assert.equal(guide.engine, null);
    const scoped = await read({ operationType: "set_episode_story_beats" });
    assert.deepEqual(scoped.operations.map((op: {type: string}) => op.type), ["set_episode_story_beats"]);
    assert.equal(scoped.jsonSchema.properties.hook.maxLength, 500);
    assert.equal(scoped.jsonSchema.properties.cliffhanger.maxLength, 500);
    assert.equal(scoped.sourceContract, undefined);
    const unavailable: any = await client.callTool({ name: "production_get_contract", arguments: { moduleId: "shots" } });
    assert.equal(unavailable.isError, true);
    assert.match(unavailable.content[0].text, /未安装导演运行包/);
});

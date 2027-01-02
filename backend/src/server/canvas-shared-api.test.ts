import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { BackendDatabase } from "../db.js";
import { startServer } from "../server.js";
import { registerBackendMcpHttpRoutes } from "../mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CanvasReferenceService } from "../canvas/reference-service.js";
import { registerCanvasReferenceRoutes } from "./canvas-reference-routes.js";
import { KNOWN_FIRST_PARTY } from "@basketikun/canvas-agent/plugin-mcp";
import { assetLibraryPath } from "@basketikun/canvas-agent/asset-library-api";
import { canvasOpsPath, canvasReceiptPath, canvasTextPath, canvasReferenceAssetsPath } from "@basketikun/canvas-agent/collaboration-api";

test("HTTP and MCP share real canvas receipts, text CAS and reference asset normalization", async t => {
    const previous = process.env.INFINITE_CANVAS_BACKEND_TOKEN;
    process.env.INFINITE_CANVAS_BACKEND_TOKEN = "fixture";
    const db = new BackendDatabase(":memory:");
    db.createCanvasProject({ id: "p", title: "before", globalPrompt: "原文", nodes: [], connections: [] });
    db.createCanvasProject({ id: "other", title: "untouched", nodes: [], connections: [] });
    const config = { url: "http://127.0.0.1", token: "fixture", port: 0, origins: [] };
    const { app, stores } = startServer(db, config);
    registerCanvasReferenceRoutes(app, new CanvasReferenceService(stores));
    // First-party declarations are tested using the actual MCP registry, not a fake handler.
    db.replacePluginDeclarations([{ id: "minimax-h3", enabled: true, version: KNOWN_FIRST_PARTY["minimax-h3"].version, tools: [] }]);
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    config.url = "http://127.0.0.1:" + (server.address() as any).port;
    const routes = registerBackendMcpHttpRoutes(app, config);
    const client = new Client({ name: "canvas-shared-api", version: "1" });
    t.after(async () => {
        await client.close(); await routes.closeAll(); server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve())); db.close();
        if (previous === undefined) delete process.env.INFINITE_CANVAS_BACKEND_TOKEN; else process.env.INFINITE_CANVAS_BACKEND_TOKEN = previous;
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(config.url + "/mcp")));
    const req = async (path: string, body?: unknown) => {
        const response = await fetch(config.url + path, { headers: { Authorization: "Bearer fixture", "content-type": "application/json" }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
        return { status: response.status, body: await response.json() as any };
    };
    const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        assert.notEqual(result.isError, true, JSON.stringify(result.content));
        return JSON.parse(String((result.content as any[])[0].text));
    };
    const operation = { operationId: "shared", baseRevision: 0, operations: [{ type: "update_project", patch: { title: "网页保存" } }] };
    const write = await req(canvasOpsPath("p"), operation);
    assert.equal(write.status, 200); assert.equal(write.body.revision, 1);
    const replay = await call("canvas_apply_commands", { projectId: "p", ...operation });
    assert.equal(replay.duplicated, true); assert.equal(replay.revision, 1);
    const second = await call("canvas_apply_commands", { projectId: "p", operationId: "next", baseRevision: 1, operations: [{ type: "update_project", patch: { title: "MCP 保存" } }] });
    assert.equal(second.revision, 2);
    assert.equal((await req(canvasReceiptPath("p", "next"))).body.revision, 2);
    assert.equal((await req(canvasOpsPath("p"), { ...operation, operations: [{ type: "update_project", patch: { title: "not allowed" } }] })).body.code, "OPERATION_ID_REUSED");
    assert.equal((await req(canvasOpsPath("p"), { operationId: "strict", expectedRevision: 0, strictRevision: true, operations: operation.operations })).body.code, "REVISION_CONFLICT");
    assert.equal((await req(canvasOpsPath("p"), { operationId: "malformed", operations: [null] })).status, 400);
    assert.equal(db.getCanvasProject("p")?.title, "MCP 保存");
    const target = { field: "globalPrompt" };
    const doc = (await req(canvasTextPath("p", target))).body;
    const replace = { type: "text_replace", target, documentId: doc.documentId, expectedText: "原文", text: "MCP 中文😀" };
    const text = await call("canvas_replace_text", { projectId: "p", operationId: "text", target, documentId: doc.documentId, expectedText: "原文", text: "MCP 中文😀" });
    assert.equal((await req(canvasOpsPath("p"), { operationId: "text", operations: [replace] })).body.duplicated, true);
    assert.equal((await req(canvasTextPath("p", target))).body.text, "MCP 中文😀");
    assert.equal((await req(canvasOpsPath("p"), { operationId: "stale", operations: [{ ...replace, text: "stale" }] })).body.code, "TEXT_CONFLICT");
    assert.equal(db.getCanvasProjectRevision("p"), text.revision);
    const assetsPath = canvasReferenceAssetsPath("p");
    const initial = await req(assetsPath, { id: "ref", label: "角色参考图片", role: "character", subjectId: "canonical", tags: ["keep"], storageKey: "image:fixture" });
    assert.equal(initial.status, 201);
    const revision = initial.body.revision;
    const update = await call("canvas_update_reference_asset", { projectId: "p", asset: { id: "ref", subjectId: "different" } });
    assert.equal(update.asset.subjectId, "canonical");
    assert.deepEqual(update.asset.tags, ["keep"]);
    assert.equal(update.revision, revision, "unchanged update cannot create another revision");
    const list = await call("canvas_list_reference_assets", { projectId: "p" });
    assert.deepEqual(list.assets, (await req(assetsPath)).body.assets);
    const analysis = { projectId: "p", assetId: "ref", role: "character", tags: ["blue"], summary: "蓝色长发及浅色衣袍", model: "fixture" };
    const analyzed = await call("canvas_analyze_reference_asset", analysis);
    assert.equal(analyzed.asset.analysis.summary, analysis.summary);
    assert.equal((await call("canvas_analyze_reference_asset", analysis)).revision, analyzed.revision);
    assert.equal((await req(assetsPath, { id: "ref", analysis: { summary: "角色参考图片" } })).status, 400);
    assert.equal(db.getCanvasProjectRevision("p"), analyzed.revision);
    assert.equal(db.getCanvasProjectRevision("other"), 0);
    const add = (id: string, dramaId?: string) => req(assetLibraryPath(), {
        id, kind: "text", title: id, data: { content: "test" }, tags: [], metadata: {}, dramaId,
        createdAt: "2026-01-01", updatedAt: "2026-01-01",
    });
    assert.equal((await add("asset-a")).status, 201);
    assert.equal((await add("asset-b")).status, 201);
    const page = await call("assets_list", { kind: "text", keyword: "asset-a", pageSize: 1 });
    assert.equal(page.total, 1);
    assert.deepEqual(page.items, (await req(assetLibraryPath({ kind: "text", keyword: "asset-a", page: 1, pageSize: 1 }, "summary"))).body.items);
    assert.equal(stores.tasks.list().length, 0);
});

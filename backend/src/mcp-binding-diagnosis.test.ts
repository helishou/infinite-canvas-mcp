import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BackendDatabase } from "./db.js";
import { EpisodeProductionService } from "./drama/production.js";
import { registerDramaProductionRoutes } from "./server/drama-production-routes.js";
import { registerBackendMcpHttpRoutes } from "./mcp.js";
import { bindingDiagnosisPage } from "./drama/binding-diagnosis-page.js";
import { MAX_TOOL_OUTPUT_BYTES } from "./mcp-payload-limit.js";

test("HTTP MCP can recover every binding issue once at pageSize 1 even when integrity alone exceeds the output cap", async t => {
    const root = mkdtempSync(join(tmpdir(), "bindings-read-"));
    const db = new BackendDatabase(":memory:");
    t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
    const segments = Array.from({ length: 14 }, (_, n) => ({
        id: "clip-" + n, referenceBindings: Array.from({ length: n === 2 ? 2400 : 180 }, (_, i) =>
            ({ id: "ref-" + i + "-" + "重复参考🎬".repeat(16), enabled: true, mediaType: "image", storageKey: "image:same" })),
    }));
    db.upsertCanvasFolder({ id: "drama", name: "Sample", isDrama: true, createdAt: "2026-01-01" });
    db.createCanvasProject({ id: "canvas", title: "Canvas", nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { segments } }], connections: [] });
    db.upsertDramaEpisode({ id: "ep", dramaId: "drama", episodeNumber: 1, title: "Sample", synopsis: "场景：房间。", fullPlot: "一人走入房间。", canvasId: "canvas" });
    const service = new EpisodeProductionService(db, undefined, root, false, () => {});
    await service.edit("ep", { operationId: "seed", expectedRevision: 0, ops: [{ type: "initialize_director_from_demand" }] });
    const app = express(); app.use(express.json());
    app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
    app.post("/mcp/observability/events", (_req, res) => res.json({ ok: true }));
    registerDramaProductionRoutes(app, service);
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    const port = (server.address() as { port: number }).port, url = `http://127.0.0.1:${port}`;
    const routes = registerBackendMcpHttpRoutes(app, { url, token: "fixture", port, origins: [] });
    const client = new Client({ name: "binding-diagnosis", version: "1" });
    t.after(async () => { await client.close(); await routes.closeAll(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp")));
    const report = (await (await fetch(url + "/drama/episodes/ep/production/bindings")).json()).bindings;
    assert.equal(report.integrity.issues.length, segments.length, "unpaged REST preserves the full existing Web view");
    assert.ok(Buffer.byteLength(JSON.stringify(report.integrity)) > 512 * 1024);
    const before = [service.get("ep").revision, db.getCanvasProject("canvas")?.revision];
    const all: string[] = [], assets: unknown[] = [], parts: string[] = [];
    let calls = 0, chunked = 0, firstCursor = "", wireBytes = 0;
    let read: any = { tool: "production_diagnose_bindings", input: { kind: "episode", id: "ep", pageSize: 1 } };
    const started = Date.now();
    while (read) {
        const response = await client.callTool({ name: read.tool, arguments: read.input });
        assert.notEqual(response.isError, true, JSON.stringify(response.content).slice(0, 500));
        const content = (response.content as Array<{text: string}>)[0].text;
        wireBytes += Buffer.byteLength(content);
        assert.ok(!MAX_TOOL_OUTPUT_BYTES || Buffer.byteLength(content) <= MAX_TOOL_OUTPUT_BYTES + 100);
        const { bindings } = JSON.parse(content);
        if (!firstCursor) firstCursor = bindings.nextCursor;
        read = bindings.nextRead;
        assert.ok(++calls < 50);
        let page = bindings;
        if (bindings.chunk) {
            const part = bindings.chunk;
            assert.equal(part.offset, Buffer.byteLength(parts.join("")));
            parts.push(part.text);
            if (!part.complete) continue;
            const value = parts.join("");
            assert.equal(createHash("sha256").update(value).digest("hex"), part.sha256);
            page = JSON.parse(value); parts.length = 0; chunked++;
        }
        assert.equal(page.integrity.offset, all.length);
        assert.equal(page.integrity.totalIssues, segments.length);
        assert.equal(page.integrity.returnedCount, 1);
        assets.push(...page.assets);
        all.push(...page.integrity.issues.map((item: any) => item.segmentId));
    }
    assert.ok(chunked > 0);
    assert.deepEqual(all, segments.map(s => s.id));
    assert.deepEqual(assets, report.assets);
    assert.deepEqual([service.get("ep").revision, db.getCanvasProject("canvas")?.revision], before);
    console.log("BINDING_DIAG_PAGING=" + JSON.stringify({ calls, wireBytes, elapsedMs: Date.now() - started, issues: all.length, chunked }));
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "delete_node", id: "h3" }] as never);
    assert.equal(service.get("ep").revision, before[0]);
    const stale = await client.callTool({ name: "production_diagnose_bindings", arguments: { kind: "episode", id: "ep", pageSize: 1, cursor: firstCursor } });
    assert.equal(stale.isError, true); assert.match(JSON.stringify(stale.content), /READ_CURSOR_EXPIRED/);
});


test("one asset with oversized nested consumer references stays losslessly readable", () => {
    const owner = { kind: "episode", id: "ep" } as const;
    const asset = { assetId: "A", consumers: [{ targetId: "clip1", references: [{ evidence: ('\"证据🎬\n').repeat(65536) }] }] };
    const report = { revision: 3, integrity: { errorCount: 0, warningCount: 0, issues: [] }, assets: [asset] } as unknown as ReturnType<EpisodeProductionService["diagnoseBindings"]>;
    const parts: string[] = [];
    let cursor: string | undefined;
    do {
        const read = bindingDiagnosisPage(report, owner, 1, cursor);
        assert.ok("chunk" in read);
        assert.equal(read.chunk.offset, Buffer.byteLength(parts.join("")));
        parts.push(read.chunk.text);
        cursor = read.nextRead?.input.cursor;
        if (!cursor) assert.equal(read.chunk.complete, true);
        assert.ok(parts.length < 40);
    } while (cursor);
    const page = JSON.parse(parts.join(""));
    assert.deepEqual(page.assets, [asset]);
    assert.equal(page.integrity.totalIssues, 0); assert.equal(page.nextRead, null);
});

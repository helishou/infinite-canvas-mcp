import { once } from "node:events";
import type { AddressInfo } from "node:net";
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BackendDatabase } from "./db.js";
import { emptyEpisodeProduction } from "@basketikun/canvas-agent/drama/production-contract";
import { registerDramaProductionRoutes } from "./server/drama-production-routes.js";
import { EpisodeProductionService } from "./drama/production.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./server.js";
import { registerBackendMcpHttpRoutes } from "./mcp.js";

test("legacy history runs through real source pagination, discovery, and archive ownership without writing episode data", async t => {
    const db = new BackendDatabase(":memory:");
    const folder = { isDrama: true, createdAt: "2026-01-01" };
    db.upsertCanvasFolder({ ...folder, id: "drama", name: "原剧名", outline: "旧称：历史别名", tags: ["目录标签"] });
    db.upsertCanvasFolder({ ...folder, id: "other", name: "无关剧目" });
    const node = (id: string, segments: Array<Record<string, unknown>>, metadata = {}) => ({ id, type: "minimax-h3:video", metadata: { segments, ...metadata } });
    const clip = (id: string, targetId: string) => ({ id, title: id, productionClipProjection: { targetId }, results: [{ storageKey: "video:" + id }] });
    db.createCanvasProject({ id: "canvas", title: "独立画布标题", revision: 1, connections: [], nodes: [
        node("h3", [clip("current", "seg-51"), clip("old", "seg-prior")]),
        node("archive", [clip("archived", "seg-51")], { productionArchiveLabel: "archive" }),
        node("foreign", [clip("wrong-owner", "seg-prior")], { productionOwnerKind: "episode", productionOwnerId: "another" }),
    ] } as never);
    const ep = db.upsertDramaEpisode({ dramaId: "drama", episodeNumber: 1, title: "早期集名", synopsis: "原梗概", fullPlot: "原版剧本正文", canvasId: "canvas" });
    const second = db.upsertDramaEpisode({ dramaId: "drama", episodeNumber: 2, title: "另一集", synopsis: "" });
    const beforeRevision = db.getCanvasProject("canvas")?.revision;
    const originalToken = process.env.INFINITE_CANVAS_BACKEND_TOKEN, token = "fixture";
    process.env.INFINITE_CANVAS_BACKEND_TOKEN = token;
    t.after(() => { if (originalToken === undefined) delete process.env.INFINITE_CANVAS_BACKEND_TOKEN; else process.env.INFINITE_CANVAS_BACKEND_TOKEN = originalToken; });
    const config = { url: "http://127.0.0.1", port: 0, token, origins: ["*"] };
    const { app } = startServer(db, config);
    const root = mkdtempSync(join(tmpdir(),"legacy-hist-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    registerDramaProductionRoutes(app, new EpisodeProductionService(db, undefined, root, false, () => {}));
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const routes = registerBackendMcpHttpRoutes(app, { ...config, url });
    const client = new Client({ name: "legacy-lookup", version: "1" });
    t.after(async () => { await client.close(); await routes.closeAll(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); db.close(); });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp")));
    const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args });
        assert.notEqual(result.isError, true, JSON.stringify(result).slice(0, 240));
        return JSON.parse((result.content as Array<{ text: string }>)[0].text);
    };
    const search = (keyword: string, extra = {}) => call("drama_list_episodes", { keyword, ...extra });
    assert.equal((await search("早期集名")).matches[0].episodeId, ep.id);
    assert.equal((await search("原剧名")).matches[0].matchedBy, "drama-name");
    assert.equal((await search("目录标签")).matches[0].matchedBy, "drama-tag");
    assert.equal((await search("历史别名", { pageSize: 1, page: 2 })).matches[0].episodeId, second.id);
    assert.deepEqual((await search("早期集名", { dramaId: "other" })).matches, []);
    assert.equal((await call("canvas_list_projects", { keyword: "历史别名" })).total, 0);
    assert.equal((await call("canvas_list_projects", { keyword: "独立画布标题" })).projects[0].id, "canvas");
    const episode = await call("drama_get_episode", { episodeId: ep.id, view: "full" });
    assert.equal(episode.fullPlotChunk.text, "原版剧本正文");
    assert.equal(episode.episode.synopsis, "原梗概");
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM episode_productions").get()?.n, 0);
    assert.equal(db.getCanvasProject("canvas")?.revision, beforeRevision);
    const history = (extra = {}) => call("drama_get_legacy_clips", { episodeId: ep.id, pageSize: 1, ...extra });
    assert.deepEqual((await history()).history, [], "no current segment evidence must not turn active takes into history");
    assert.equal(db.db.prepare("SELECT count(*) AS n FROM episode_productions").get()?.n, 0);

    const draft = emptyEpisodeProduction();
    const source = { version: 2, prompt_assembly: { version: 2 }, subject_registry: [], shots: [], segments: Array.from({ length: 51 }, (_, i) => ({ id: "seg-" + (i + 1), shot_ids: [], privateNotes: "do not expose source text" })),
        utterances: [], asset_plan: [], character_registry: [], scene_registry: [], ledger: { contract_version: 2, facts: [], timelines: [], initial: [], events: [], requirements: [], coverage: [] } };
    draft.director = { schemaVersion: 1, engine: { commit: "a".repeat(40), patchVersion: "p", runtimeId: "r", version: "4.3.9" },
        source, sourceHash: "b".repeat(64), modules: {}, artifacts: [], assets: {}, shotInputs: {}, boundaries: [], executionAuthorized: false, unresolved: [], workflow: {} };
    const bytes = JSON.stringify(draft);
    db.db.prepare("INSERT INTO episode_productions (episode_id, revision, draft_json, updated_at) VALUES (?,1,?,?)").run(ep.id, bytes, "2026-01-01");
    for (let i = 0; i <= 500; i++) db.createGenerationLog({ id: "log-" + i, projectId: "canvas", nodeId: "h3", segmentId: i === 0 ? "old" : "noise",
        platform: "comfyui", model: "fixture", status: "success", startedAt: new Date(1735689600000 + i).toISOString(), outputs: [{ storageKey: "video:take-" + i }],
        prompt: "private log prompt", params: {}, references: [], inputCounts: {} } as never);
    const first = await history();
    assert.equal(first.total, 2);
    const secondPage = await history({ cursor: first.nextCursor });
    const rows = [...first.history, ...secondPage.history];
    assert.deepEqual(rows.map(row => row.clipId).sort(), ["archived", "old"]);
    assert.equal(rows.find(row => row.clipId === "old").versions.find((take: any) => take.storageKey === "video:take-0").version, 1);
    assert.ok(!JSON.stringify(rows).includes("private")); assert.equal(secondPage.nextCursor, null);
    assert.equal(db.db.prepare("SELECT draft_json FROM episode_productions WHERE episode_id=?").get(ep.id)?.draft_json, bytes);
    assert.equal(db.getCanvasProject("canvas")?.revision, beforeRevision);
    db.applyCanvasProjectOperations("canvas", undefined, [{ type: "delete_node", id: "archive" }] as never);
    const stale = await client.callTool({ name: "drama_get_legacy_clips", arguments: { episodeId: ep.id, pageSize: 1, cursor: first.nextCursor } });
    assert.equal(stale.isError, true); assert.match(JSON.stringify(stale.content), /INVALID_CURSOR/);
});

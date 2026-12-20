import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { KNOWN_FIRST_PARTY } from "@basketikun/canvas-agent/plugin-mcp";
import { BackendDatabase } from "./db.js";
import { EpisodeProductionService } from "./drama/production.js";
import { shotEpisodeMismatch } from "./drama/production-edit/episode-target.js";
import { registerDramaProductionRoutes } from "./server/drama-production-routes.js";
import { registerBackendMcpHttpRoutes } from "./mcp.js";

test("only marked Shot address fields are compared, not prose, shared references or opaque IDs", () => {
    const bad = "SC04-EP02-SH01";
    for (const op of [
        { type: "patch_director_source", entity: "shot", id: bad, patch: { title: "OK" } },
        { type: "edit_director_shot", action: "duplicate", newShotId: bad },
        { type: "edit_director_shot", action: "insert", shots: [{ id: bad }] },
        { type: "patch_shot_inputs", patch: { [bad]: { keyframePolicy: "none" } } },
        { type: "replace_director_scene_storyboard", shots: [], segments: [{ shot_ids: [bad] }], shotInputs: {} },
        { type: "set_director_production", director: { source: { shots: [{ id: bad }] }, shotInputs: {} } },
        { type: "edit_director_continuity", changes: [{ value: { shot_id: bad } }] },
        { type: "patch_director_source", entity: "segment", patch: { audio_bindings: [{ shotIds: [bad] }] } },
        { type: "set_segment_subject_look", shotLooks: [{ shotId: bad, storageKey: "img" }] },
    ]) assert.equal(shotEpisodeMismatch([op as any], 1)?.targetId, bad, op.type);
    assert.equal(shotEpisodeMismatch([
        { type: "patch_director_source", entity: "shot", id: "opaque-sh01", patch: { visual: bad } },
        { type: "set_director_shot_keyframes", shotId: "SC04-EP001-SH1", keyframes: [] },
        { type: "set_segment_subject_look", segmentId: "SEG1", subjectId: bad, storageKey: "img" },
    ], 1), undefined);
});

test("formal MCP rejects the whole wrong-episode batch, then saves and replays the verified canonical episode through its canvas alias", async t => {
    const root = await mkdtemp(join(tmpdir(), "mcp-episode-target-"));
    const db = new BackendDatabase(":memory:");
    const episode = new EpisodeProductionService(db, undefined, root);
    const canvas = new EpisodeProductionService(db, undefined, root, true);
    db.upsertCanvasFolder({ id: "drama", name: "合成剧目", createdAt: new Date().toISOString(), isDrama: true });
    for (const number of [1, 2]) {
        db.createCanvasProject({ id: "c" + number, title: "canvas" + number, revision: 0, nodes: [], connections: [] });
        db.upsertDramaEpisode({ id: "e" + number, dramaId: "drama", title: "原集名" + number, episodeNumber: number, synopsis: "", canvasId: "c" + number });
    }
    const app = express(); app.use(express.json());
    app.get("/plugins/mcp", (_req, res) => res.json({ declarations: [{ id: "minimax-h3", enabled: true, version: KNOWN_FIRST_PARTY["minimax-h3"].version, tools: [] }] }));
    app.post("/mcp/observability/events", (_req, res) => res.json({ ok: true }));
    registerDramaProductionRoutes(app, episode);
    registerDramaProductionRoutes(app, canvas, undefined, "/canvas/projects/:episodeId/production");
    const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const routes = registerBackendMcpHttpRoutes(app, { url, token: "fixture", port: 0, origins: [] });
    const client = new Client({ name: "episode-targets", version: "1" });
    t.after(async () => { await client.close(); await routes.closeAll(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); db.close(); await rm(root, { recursive: true, force: true }); });
    await client.connect(new StreamableHTTPClientTransport(new URL(url + "/mcp")));
    assert.ok((await client.listTools()).tools.some(tool => tool.name === "production_edit"));
    const save = (args: Record<string, unknown>) => client.callTool({ name: "production_edit", arguments: args });
    const write = { kind: "canvas", id: "c1", operationId: "accepted", ops: [{ type: "set_settings", patch: { backgroundMusicEnabled: true } }] };
    const before = episode.get("e1"), beforeOther = episode.get("e2");
    const bad = { ...write, operationId: "mismatch", ops: [...write.ops, { type: "set_director_shot_keyframes", shotId: "SC04-EP02-SH1", keyframes: [] }] };
    const rejected = await save(bad);
    assert.equal(rejected.isError, true);
    assert.match(JSON.stringify(rejected.content), /EPISODE_SHOT_MISMATCH/);
    assert.equal(episode.get("e1").revision, before.revision);
    assert.equal(episode.get("e2").revision, beforeOther.revision);
    assert.equal(episode.operationReceipt("e1", "mismatch"), undefined);
    assert.equal(db.getCanvasProjectRevision("c1"), 0);
    const value = (receipt: any) => { assert.notEqual(receipt.isError, true, JSON.stringify(receipt.content)); return JSON.parse(receipt.content[0].text); };
    const receipt = value(await save(write));
    assert.deepEqual(receipt.targetIdentity, { kind: "episode", id: "e1", episodeId: "e1", dramaId: "drama", dramaName: "合成剧目", episodeNumber: 1, episodeTitle: "原集名1", revision: before.revision + 1 });
    assert.equal(receipt.production.episodeId, "e1");
    assert.equal(receipt.production.draft, undefined);
    db.updateDramaEpisode("e1", { episodeNumber: 3, title: "新集名" });
    const replay = value(await save(write));
    assert.equal(replay.production.replayed, true);
    assert.deepEqual(replay.targetIdentity, receipt.targetIdentity);
    assert.equal(episode.get("e1").revision, receipt.targetIdentity.revision);
    assert.equal(episode.get("e2").revision, beforeOther.revision);
    const next = value(await save({ ...write, operationId: "new-name" }));
    assert.equal(next.targetIdentity.episodeNumber, 3);
    assert.equal(next.targetIdentity.episodeTitle, "新集名");
});

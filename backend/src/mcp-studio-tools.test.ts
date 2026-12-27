import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BackendDatabase } from "./db.js";
import { registerBackendMcpHttpRoutes } from "./mcp.js";

function textOf(result: any) { return String(result.content?.find((entry: any) => entry.type === "text")?.text || ""); }

test("HTTP MCP exposes drama-studio pipeline, rescript and restyle tools with paged reads and short receipts", async t => {
  const db = new BackendDatabase(":memory:");
  const backend = express();
  backend.use(express.json());
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  backend.get("/drama/d1/pipeline/status", (req, res) => { calls.push({ method: "GET", path: req.originalUrl }); res.json({ ok: true, status: "running", jobs: [
    { id: "job-1", episodeId: "ep-1", stage: "script", status: "failed" },
    { id: "job-2", episodeId: "ep-2", stage: "video", status: "queued" },
  ], ...(req.query.segmentJobs === "1" ? { segmentJobs: [
    { id: "seg-1", episodeId: "ep-1" }, { id: "seg-2", episodeId: "ep-2" },
  ] } : {}) }); });
  for (const action of ["pause", "approve", "retry-job", "retry-failed", "start", "resume", "cancel-job", "segments/generate", "revoke", "options"]) backend.post(`/drama/d1/pipeline/${action}`, (req, res) => { calls.push({ method: "POST", path: req.originalUrl, body: req.body }); res.json({ ok: true, affected: action, resetJobs: ["job-1"] }); });
  backend.post("/drama/pipeline/script/rewrite", (req, res) => { calls.push({ method: "POST", path: req.originalUrl, body: req.body }); res.json({ ok: true, resetJobs: ["job-1"] }); });
  backend.post("/drama/projects/d1/episodes", (req, res) => {
    calls.push({ method: "POST", path: req.originalUrl, body: req.body });
    res.json({ ok: true, episode: { id: "ep-new", ...req.body } });
  });
  backend.get("/drama/episodes/ep-1", (_req, res) => res.json({ ok: true, episode: { id: "ep-1", canvasId: "canvas-1" }, canvas: { nodes: [{ id: "h3", type: "minimax-h3:video", metadata: { segments: [
    { id: "current", title: "当前", productionClipProjection: { targetId: "seg-current" }, results: [{ storageKey: "video:current" }] },
    { id: "old", title: "改编前", productionClipProjection: { targetId: "seg-old" }, results: [{ storageKey: "video:old" }] },
  ] } }] } }));
  backend.get("/drama/episodes/ep-1/production", (req, res) => {
    assert.deepEqual(JSON.parse(String(req.query.fields)), ["id"]);
    res.json({ ok: true, production: { partialSource: true, sourceFields: ["id"], revision: 3, sourceHash: "hash", source: { items: [{ id: "seg-current" }], nextCursor: null } } });
  });
  backend.get("/generation-logs", (_req, res) => res.json({ ok: true, logs: [{ id: "log-1", segmentId: "old", status: "success", startedAt: "2026-01-01T00:00:00.000Z", model: "h3", outputs: [{ storageKey: "video:old" }] }] }));
  backend.get("/drama/d1/cast/a1/impact", (req, res) => {
    calls.push({ method: "GET", path: req.originalUrl });
    res.json({ ok: true, episodes: ["ep-1", "ep-2"], targets: ["t1", "t2", "t3"].map(segmentId => ({ episodeId: "ep-1", segmentId, hasVideo: true, inputOutdated: false, hasActiveTask: false })) });
  });
  backend.post("/drama/d1/cast/a1/restyle", (req, res) => { calls.push({ method: "POST", path: req.originalUrl, body: req.body }); res.json({ ok: true, affectedSegments: 2, submitted: 0, skipped: { notGenerated: 1 } }); });
  backend.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
  backend.post("/mcp/observability/events", (req, res) => { db.createMcpObservabilityEvent(req.body); res.json({ ok: true }); });
  const api = backend.listen(0, "127.0.0.1");
  await once(api, "listening");
  const apiAddress = api.address();
  if (!apiAddress || typeof apiAddress === "string") throw new Error("API port missing");
  const host = express();
  host.use(express.json());
  const routes = registerBackendMcpHttpRoutes(host, { url: `http://127.0.0.1:${apiAddress.port}`, token: "studio-test", port: 1, origins: [], listenHost: "127.0.0.1" });
  const server = host.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP port missing");
  const client = new Client({ name: "mcp-studio-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp?token=studio-test`)));
  t.after(async () => {
    await client.close(); await routes.closeAll();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => api.close(() => resolve()));
    db.close();
  });

  const catalog = await client.listTools();
  for (const name of ["drama_pipeline_status", "drama_pipeline_control", "drama_rescript_episode", "drama_restyle_impact", "drama_restyle_apply", "drama_get_legacy_clips"]) assert.ok(catalog.tools.find(tool => tool.name === name), name);

  const source = "第一场：推门。".repeat(200);
  for (const fields of [{ sourceFormat: "script", sourceText: source }, { sourceFormat: "storyboard", chapterIds: ["ch1", "ch2"] }]) {
    const args = { dramaId: "d1", episodeNumber: 7, ...fields };
    const created = JSON.parse(textOf(await client.callTool({ name: "drama_create_episode", arguments: args })));
    assert.equal(created.episode.id, "ep-new");
    assert.equal(created.episode.sourceText, undefined);
    assert.equal(created.episode.sourceFormat, fields.sourceFormat);
    assert.equal(created.hasSource, true);
    assert.deepEqual(calls.at(-1)?.body, { episodeNumber: 7, ...fields });
  }
  calls.length = 0;

  const statusSchema = catalog.tools.find(tool => tool.name === "drama_pipeline_status")!.inputSchema;
  assert.ok(statusSchema.required?.includes("dramaId"));
  assert.ok(statusSchema.properties?.pageSize);
  const status = JSON.parse(textOf(await client.callTool({ name: "drama_pipeline_status", arguments: { dramaId: "d1" } })));
  assert.equal(status.status, "running", JSON.stringify({ status, calls }));
  assert.equal(status.totalJobs, 2);
  assert.equal(status.nextCursor, null);
  // 段级明细默认不下发：实测 182 条 / 1.08 MB，占整个响应 94%；jobs 分页仍在 MCP 层由游标完成。
  assert.equal(calls[0].path, "/drama/d1/pipeline/status?segmentJobs=0");
  const episodeStatus = JSON.parse(textOf(await client.callTool({ name: "drama_pipeline_status", arguments: { dramaId: "d1", episodeId: "ep-2", pageSize: 1 } })));
  await client.callTool({ name: "drama_pipeline_status", arguments: { dramaId: "d1", segmentJobs: true } });
  assert.equal(calls.at(-1)?.path, "/drama/d1/pipeline/status?segmentJobs=1");
  assert.deepEqual(episodeStatus.jobs.map((job: any) => job.id), ["job-2"]);
  assert.equal(episodeStatus.totalJobs, 1);
  const segments = JSON.parse(textOf(await client.callTool({ name: "drama_pipeline_status", arguments: { dramaId: "d1", episodeId: "ep-2", segmentJobs: true } })));
  assert.equal(calls.at(-1)?.path, "/drama/d1/pipeline/status?segmentJobs=1&episodeId=ep-2");
  assert.deepEqual(segments.segmentJobs.map((row: any) => row.id), ["seg-2"]);

  const paused = JSON.parse(textOf(await client.callTool({ name: "drama_pipeline_control", arguments: { dramaId: "d1", control: { action: "pause" } } })));
  assert.equal(paused.ok, true);
  assert.equal(paused.tool, "drama_pipeline_control");
  assert.equal(paused.dramaId, "d1");
  assert.deepEqual(paused.nextRead, { tool: "drama_pipeline_status", input: { dramaId: "d1" } });
  assert.deepEqual(calls.at(-1)?.body, {});

  const beforeMissing = calls.length;
  const missingApproval = await client.callTool({ name: "drama_pipeline_control", arguments: { dramaId: "d1", control: { action: "approve", episodeId: "ep-1" } } });
  assert.equal(missingApproval.isError, true);
  assert.equal(calls.length, beforeMissing);
  const approval = { episodeId: "ep-1", kind: "content", expectedFingerprint: "a".repeat(64), operationId: "approval-1" };
  await client.callTool({ name: "drama_pipeline_control", arguments: { dramaId: "d1", control: { action: "approve", ...approval } } });
  assert.deepEqual(calls.at(-1)?.body, approval);
  for (const [control, suffix, body] of [
    [{ action: "start", episodes: ["ep-1"], options: { episodeWindow: 3 } }, "start", { reviewMode: "auto", mediaMode: "auto", episodes: ["ep-1"], options: { episodeWindow: 3 } }],
    [{ action: "resume", scope: "drama" }, "resume", { scope: "drama" }],
    [{ action: "cancel_job", jobId: "job-1", stopVersion: "b".repeat(64) }, "cancel-job", { jobId: "job-1", stopVersion: "b".repeat(64) }],
    [{ action: "generate_segments", episodeId: "ep-1", segmentIds: ["s1"] }, "segments/generate", { episodeId: "ep-1", segmentIds: ["s1"] }],
  ] as const) {
    const result = await client.callTool({ name: "drama_pipeline_control", arguments: { dramaId: "d1", control } });
    assert.equal(result.isError, undefined, textOf(result));
    assert.match(calls.at(-1)!.path, new RegExp(suffix + "$"));
    assert.deepEqual(calls.at(-1)?.body, body);
  }
  const beforeStale = calls.length;
  const missingVersion = await client.callTool({ name: "drama_pipeline_control", arguments: { dramaId: "d1", control: { action: "retry_job", jobId: "job-1" } } });
  assert.equal(missingVersion.isError, true);
  assert.equal(calls.length, beforeStale);
  const retryVersion = "a".repeat(64);
  await client.callTool({ name: "drama_pipeline_control", arguments: { dramaId: "d1", control: { action: "retry_job", jobId: "job-1", retryVersion } } });
  assert.ok(calls.at(-1)?.path.includes("retry-job"));
  assert.deepEqual(calls.at(-1)?.body, { jobId: "job-1", retryVersion });

  const rescript = JSON.parse(textOf(await client.callTool({ name: "drama_rescript_episode", arguments: { dramaId: "d1", episodeId: "ep-1", instruction: "重写" } })));
  assert.equal(rescript.dramaId, "d1");
  assert.deepEqual(calls.at(-1)?.body, { dramaId: "d1", episodeId: "ep-1", instruction: "重写" });

  const firstImpact = JSON.parse(textOf(await client.callTool({ name: "drama_restyle_impact", arguments: { dramaId: "d1", assetId: "a1", lookId: "look-1", pageSize: 2 } })));
  assert.equal(firstImpact.total, 3);
  assert.deepEqual(firstImpact.targets.map((target: any) => target.segmentId), ["t1", "t2"]);
  assert.ok(firstImpact.nextCursor);
  const secondImpact = JSON.parse(textOf(await client.callTool({ name: "drama_restyle_impact", arguments: { dramaId: "d1", assetId: "a1", lookId: "look-1", pageSize: 2, cursor: firstImpact.nextCursor } })));
  assert.deepEqual(secondImpact.targets.map((target: any) => target.segmentId), ["t3"]);
  assert.equal(secondImpact.nextCursor, null);
  const stale = await client.callTool({ name: "drama_restyle_impact", arguments: { dramaId: "d1", assetId: "a1", lookId: "look-2", pageSize: 2, cursor: firstImpact.nextCursor } });
  assert.match(textOf(stale), /INVALID_CURSOR/);

  const restyle = JSON.parse(textOf(await client.callTool({ name: "drama_restyle_apply", arguments: { dramaId: "d1", assetId: "a1", lookId: "look-1" } })));
  assert.equal(restyle.affectedSegments, 2);
  assert.equal(restyle.submitted, 0);
  assert.deepEqual(calls.at(-1)?.body, { restyleSegments: true, submitGeneration: false });
  assert.equal((calls.at(-1)?.path || "").includes("lookId=look-1"), true);

  const legacy = JSON.parse(textOf(await client.callTool({ name: "drama_get_legacy_clips", arguments: { episodeId: "ep-1" } })));
  assert.equal(legacy.total, 1);
  assert.equal(legacy.history[0].clipId, "old");
  assert.equal(legacy.history[0].versions[0].version, 1);
  assert.equal(legacy.history[0].versions[0].storageKey, "video:old");
  assert.equal(legacy.nextCursor, null);
});

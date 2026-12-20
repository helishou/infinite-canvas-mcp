import assert from "node:assert/strict";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { registerBackendMcpHttpRoutes } from "./mcp.js";
import type { ResolvedConfig } from "./config.js";
import { BackendDatabase } from "./db.js";
import { BackendEventBus } from "./events.js";
import { createStores } from "./stores/index.js";
import { registerDramaManagementHttpRoutes } from "./server/drama-management-http-routes.js";

test("historical HTTP compilation receipts retain diagnostics and are not advertised by MCP", async t => {
  const { ProductionCompilationService } = await import("./drama/compilation.js");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-compilation-blocker-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { productionOperationContract } = await import("@basketikun/canvas-agent/drama/production-validation");
  const director: any = structuredClone(productionOperationContract("set_director_production").operations[0].example.director);
  director.source.brief = "Authored source ".repeat(10000);
  const service: any = { get: () => ({ revision: 1, draft: { director } }), compilationReferenceFiles: () => ({}),
    canvasStyleAnchorInput: () => null, resolveSubjectPictureInputs: (_id: string, input: unknown) => structuredClone(input) };
  let compilerCalls = 0;
  const diagnostics = ["SH1", "SH2"].map(shotId => ({ code: "PROMPT_EXTERNAL_CONTEXT", path: `director.source.shots.${shotId}.visual`, targetId: "SEG1", shotId, origin: "source" as const, matchedText: "preceding segment", blocksCompilation: true, severity: "error" as const, message: "Prompt depends on external prose: preceding segment" }));
  const jobs = new ProductionCompilationService(service, root, (input: any) => { compilerCalls++; return { director: input, exitCode: 2, diagnostics, audit: {}, sourceAdjustments: [], acceptance: {} }; });
  const app = express(); app.use(express.json());
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
  app.post("/mcp/observability/events", (_req, res) => res.status(201).json({ ok: true }));
  app.post("/drama/episodes/:id/production/compile", (req, res) => res.json({ ok: true, compilation: jobs.enqueue(req.params.id, "episode", req.body.operationId, req.body.expectedRevision) }));
  app.get("/drama/episodes/:id/production/compilations/:op", (req, res) => res.json({ ok: true, compilation: jobs.getCompilation(req.params.id, "episode", req.params.op, req.query.view as any, Number(req.query.offset || 0), req.query.pageSize ? Number(req.query.pageSize) : undefined) }));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const client = await mcpClient(t, await fixture(t, `http://127.0.0.1:${address.port}`));
  const tools = (await client.listTools()).tools;
  assert.ok(!tools.some(tool => tool.name === "production_get_compilation"));
  assert.ok(!tools.some(tool => tool.name === "production_get_clip_refresh"));
  assert.ok(!tools.some(tool => tool.name === "production_diagnose_clips"));
  const enqueue = async (operationId: string) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/drama/episodes/episode/production/compile`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ operationId, expectedRevision: 1 }),
    });
    assert.equal(response.ok, true);
    return (await response.json() as any).compilation;
  };
  let bytes = 0, calls = 0;
  const started = performance.now();
  const call = async (args: { operationId: string; view?: string; offset?: number; pageSize?: number }) => {
    const { operationId, ...query } = args;
    const params = new URLSearchParams(Object.entries(query).map(([key, value]) => [key, String(value)]));
    const response = await fetch(`http://127.0.0.1:${address.port}/drama/episodes/episode/production/compilations/${operationId}?${params}`);
    assert.equal(response.ok, true);
    const payload = await response.text(); const size = Buffer.byteLength(payload); bytes += size; calls++;
    assert.ok(size < 2000, "historical status remains compact");
    return JSON.parse(payload).compilation;
  };
  await enqueue("original");
  let status = await call({ operationId: "original" });
  for (let attempt = 0; attempt < 300 && ["queued", "running"].includes(status.status); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    status = await call({ operationId: "original" });
  }
  assert.equal(status.status, "blocked", JSON.stringify(status)); assert.equal(status.blockingDiagnostic.shotId, "SH1"); assert.equal(status.items, undefined);
  const replay = await enqueue("original");
  assert.equal(replay.replayed, true);
  let alias = await enqueue("alias");
  for (let attempt = 0; attempt < 300 && ["queued", "running"].includes(alias.status); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    alias = await call({ operationId: "alias" });
  }
  assert.equal(alias.reused, true); assert.equal(alias.reusedFromOperationId, "original");
  const pages = [];
  for (const offset of [0, 1, 2]) pages.push(await call({ operationId: "alias", view: "diagnostics", offset, pageSize: 1 }));
  assert.deepEqual(pages.slice(0, 2).flatMap(page => page.items.map((item: any) => item.shotId)), ["SH1", "SH2"]);
  assert.equal(pages[2].items[0].code, "COMPILER_EXITED_WITHOUT_OUTPUT");
  assert.equal(pages[0].nextOffset, 1); assert.equal(pages[2].nextOffset, null);
  assert.equal(compilerCalls, 1);
  console.log(JSON.stringify({ compilationRegression: { calls, bytes, compilerCalls, durationMs: Math.round(performance.now() - started) } }));
});

test("production workspace writes return compact receipts and source reads use explicit selectors", async t => {
  const app = express(); app.use(express.json());
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
  app.post("/mcp/observability/events", (_req, res) => res.status(201).json({ ok: true }));
  const longText = "Authored source and prompt. ".repeat(10000);
  const production = { episodeId: "owner", revision: 4, publishedVersion: 2, draft: { director: { sourceHash: "a".repeat(64), engine: { runtimeId: "fixed" }, workflow: {}, source: { brief: longText }, artifacts: [{ prompt: longText }] } }, referenceSync: [{ targetId: "SEG_A", status: "ready", referenceCount: 2 }] };
  // 场次制作族已按 DEPRECATED_WORKSPACE_TOOLS 下线（新制作台按分集操作），这里改用分集级等价入口。
  for (const endpoint of ["/drama/episodes/owner/production/prepare-targets", "/drama/episodes/owner/production/ops", "/drama/episodes/owner/production/publish"]) app.post(endpoint, (_req, res) => res.json({ ok: true, production, layoutReceipt: { planHash: "layout" }, mediaSubmitted: false }));
  app.get("/drama/episodes/owner/production", (req, res) => {
    assert.equal(req.query.view, "source"); assert.equal(req.query.sourceSection, "segments"); assert.equal(req.query.targetIds, "SEG_A");
    res.json({ ok: true, production: { revision: 4, source: [{ id: "SEG_A", styleTemplateId: "soft-light" }] } });
  });
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("missing address");
  const client = await mcpClient(t, await fixture(t, `http://127.0.0.1:${address.port}`));
  for (const [name, args] of [
    ["production_prepare_targets", { kind: "episode", id: "owner", operationId: "prepare", expectedRevision: 3, targets: ["segment:SEG_A"] }],
    ["production_edit", { kind: "episode", id: "owner", operationId: "edit", expectedRevision: 3, ops: [{ type: "patch_director_source", entity: "segment", id: "SEG_A", patch: { styleTemplateId: "soft-light" } }] }],
    ["production_publish", { kind: "episode", id: "owner", operationId: "publish", expectedRevision: 3, stage: "director" }],
  ] as const) {
    const result = textPayload(await client.callTool({ name, arguments: args }));
    assert.equal(result.production.revision, 4); assert.equal(result.production.draft, undefined);
    assert.equal(result.counts.referenceSync, 1); assert.equal(result.production.referenceSync, undefined); assert.equal(result.layoutReceipt.planHash, "layout");
    assert.equal(JSON.stringify(result).includes(longText), false);
  }
  const read = textPayload(await client.callTool({ name: "production_get_source", arguments: { kind: "episode", id: "owner", sourceSection: "segments", targetIds: ["SEG_A"] } }));
  assert.deepEqual(read.production.source, [{ id: "SEG_A", styleTemplateId: "soft-light" }]);
});

function indexFixture(project: Record<string, unknown>, ifRevision: unknown) {
  const nodes = (project.nodes || []) as Array<Record<string, unknown>>;
  const connections = (project.connections || []) as unknown[];
  return {
    id: project.id, title: project.title, revision: project.revision, updatedAt: project.updatedAt,
    nodeCount: nodes.length, connectionCount: connections.length,
    nodes: Number(ifRevision) === project.revision && ifRevision !== undefined ? [] : nodes.map((node) => ({
      id: node.id, type: node.type, title: node.title,
      ...((node.metadata as Record<string, unknown> | undefined)?.generationMode ? { generationMode: (node.metadata as Record<string, unknown>).generationMode } : {}),
    })),
  };
}

async function fixture(t: import("node:test").TestContext, backendUrl = "http://127.0.0.1:1", onRoutes?: (routes: ReturnType<typeof registerBackendMcpHttpRoutes>) => void) {
  const app = express();
  app.use(express.json());
  const routes = registerBackendMcpHttpRoutes(app, {
    url: backendUrl,
    token: "test-token",
    port: 1,
    origins: [],
    listenHost: "127.0.0.1",
  } satisfies ResolvedConfig);
  onRoutes?.(routes);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await routes.closeAll();
    server.close();
    await once(server, "close");
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return `http://127.0.0.1:${address.port}/mcp`;
}

async function mockBackend(t: import("node:test").TestContext, onMcpEvent?: (event: Record<string, unknown>) => void, h3 = false) {
  const app = express();
  app.use(express.json());
  app.post("/mcp/observability/events", (req, res) => {
    onMcpEvent?.(req.body as Record<string, unknown>);
    res.status(201).json({ ok: true });
  });
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
  const project = {
          id: "canvas-1",
          title: "测试画布",
          revision: 3,
          updatedAt: "2026-09-17T00:00:00.000Z",
          nodes: [
            {
              id: "image-1",
              type: "image",
              title: "角色参考",
              position: { x: 10, y: 20 },
              metadata: { storageKey: "media/image-1.png", status: "success" },
            },
            {
              id: "config-1",
              type: "config",
              title: "生图配置",
              position: { x: 430, y: 20 },
              metadata: { generationMode: "image", model: "test::image-model" },
            },
          ],
          connections: [],
          selectedNodeIds: ["image-1"],
        };
  app.get("/canvas/projects", (_req, res) => res.json({ ok: true, projects: [project] }));
  app.get("/canvas/projects/:id", (req, res) => {
    if (req.params.id !== project.id) return void res.status(404).json({ ok: false, error: "画布不存在" });
    res.json({ ok: true, project: req.query.view === "index" ? indexFixture(project, req.query.ifRevision) : project });
  });
  app.get("/canvas/projects/:id/collaboration", (req, res) => {
    if (req.params.id === "missing-canvas") {
      res.status(404).json({ ok: false, error: "画布不存在" });
      return;
    }
    res.json({
      ok: true,
      projectId: req.params.id,
      revision: 3,
      participants: [],
    });
  });
  app.get("/settings/ai-config", (_req, res) =>
    res.json({
      ok: true,
      config: {
        imageModel: "test::image-model",
        channels: [
          {
            id: "test",
            models: [{ name: "image-model", capability: "image" }],
          },
        ],
      },
    }),
  );
  const h3Task = { id: "h3-parent", kind: "canvas-h3-run", status: "awaiting_confirmation", progress: 0.5, input: { projectId: "canvas-1", nodeId: "h3-node" }, result: { confirmation: { revision: 2, pending: [{ nodeId: "h3-node", segmentId: "clip-1", firstPassFingerprint: "fp-1", firstPassResult: "/media/first.mp4" }] } }, createdAt: "2026-09-17T00:00:00.000Z", updatedAt: "2026-09-17T00:00:01.000Z" };
  app.post("/tasks/:id/h3-confirmation", (req, res) => res.json({ ok: true, task: { ...h3Task, status: "running", result: { ...h3Task.result, phase: "second_pass" }, input: h3Task.input, decision: req.body } }));
  app.get("/tasks", (_req, res) =>
    res.json({
      ok: true,
      tasks: h3 ? [h3Task] : [
        {
          id: "task-1",
          kind: "canvas-image",
          status: "running",
          progress: 0.5,
          input: { projectId: "canvas-1", nodeId: "config-1" },
          params: { model: "test::image-model" },
          createdAt: "2026-09-17T00:00:00.000Z",
          updatedAt: "2026-09-17T00:00:01.000Z",
        },
      ],
    }),
  );
  app.get("/tasks/:id", (req, res) =>
    h3 ? res.json({ ok: true, task: h3Task, events: [] }) :
    res.json({
      ok: true,
      task: {
        id: req.params.id,
        kind: "canvas-image",
        status: "running",
        progress: 0.5,
        input: { projectId: "canvas-1", nodeId: "config-1" },
        params: { model: "test::image-model" },
        createdAt: "2026-09-17T00:00:00.000Z",
        updatedAt: "2026-09-17T00:00:01.000Z",
      },
      events: [],
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await once(server, "close");
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return `http://127.0.0.1:${address.port}`;
}

async function mockOversizedBackend(t: import("node:test").TestContext, onMcpEvent?: (event: Record<string, unknown>) => void) {
  const app = express();
  app.use(express.json());
  app.post("/mcp/observability/events", (req, res) => {
    onMcpEvent?.(req.body as Record<string, unknown>);
    res.status(201).json({ ok: true });
  });
  // 显式选择节点详情仍受现有输出保护；整图导出已改为文件引用。
  const oversized = "x".repeat(1024 * 1024);
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
  // 素材库同样会超限：声明了 keyword/page/pageSize 但以前被忽略，永远返回全量。
  // 每个素材的内联 coverUrl 是 ~30KB 的 base64 dataURL（贴近真实：实测有资产是 2MB）。
  // 剥离后 pageSize=5 只剩几 KB（可正常返回）；不剥离则必然超限。
  const assetPayload = `data:image/png;base64,${"y".repeat(30 * 1024)}`;
  app.get("/canvas/assets", (req, res) => {
    const all = Array.from({ length: 60 }, (_, index) => ({
        id: `asset-${index}`,
        kind: "image",
        title: index === 7 ? "霓虹猫耳少女" : `素材 ${index}`,
        content: index === 7 ? "oversized-probe" : undefined,
        coverUrl: assetPayload,
      }));
    if (req.query.view !== "summary") return void res.json({ ok: true, folders: [], assets: all });
    const keyword = typeof req.query.keyword === "string" ? req.query.keyword.toLocaleLowerCase() : "";
    const filtered = all.filter((asset) => !keyword || `${asset.title} ${asset.content || ""}`.toLocaleLowerCase().includes(keyword));
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.max(1, Number(req.query.pageSize) || 20);
    const items = filtered.slice((page - 1) * pageSize, page * pageSize).map(({ id, kind, title, content }) => ({ id, kind, title, tags: [], folderId: null, updatedAt: "2026-09-17T00:00:00.000Z", coverUrl: "[inline-media:image/png]", hasContent: Boolean(content), contentLength: content?.length || 0 }));
    res.json({ ok: true, items, total: filtered.length, page, pageSize });
  });
  const project = {
          id: "canvas-oversized",
          title: "超大画布",
          revision: 3,
          updatedAt: "2026-09-17T00:00:00.000Z",
          nodes: [
            {
              id: "node-huge",
              type: "text",
              title: "超大节点",
              position: { x: 0, y: 0 },
              metadata: { content: oversized },
            },
          ],
          connections: [],
          selectedNodeIds: [],
        };
  app.get("/canvas/projects", (_req, res) => res.json({ ok: true, projects: [project] }));
  app.get("/canvas/projects/:id/selection", (_req, res) => res.json({ ok: true, project }));
  app.get("/canvas/projects/:id", (_req, res) => res.json({ ok: true, project }));
  app.get("/canvas/projects/:id/collaboration", (req, res) =>
    res.json({ ok: true, projectId: req.params.id, revision: 3, participants: [] }),
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await once(server, "close");
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return `http://127.0.0.1:${address.port}`;
}

async function mockH3ReadBackend(t: import("node:test").TestContext) {
  const app = express();
  app.use(express.json());
  const project = {
    id: "h3-project", title: "H3 测试", revision: 1, nodes: [
      { id: "h3-1", type: "minimax-h3", title: "视频节点", metadata: { segments: [{ id: "clip-1", title: "第一段", status: "idle" }] } },
      { id: "image-1", type: "image", title: "参考图", metadata: { storageKey: "image:1" } },
      { id: "image-2", type: "image", title: "其他图片", metadata: { storageKey: "image:2" } },
    ], connections: [
      { id: "edge-1", fromNodeId: "h3-1", toNodeId: "image-1" },
      { id: "edge-2", fromNodeId: "image-1", toNodeId: "image-2" },
    ],
  };
  app.post("/mcp/observability/events", (_req, res) => res.status(201).json({ ok: true }));
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [{ id: "minimax-h3", name: "MiniMax H3", version: "1.5.5", enabled: true, tools: [] }] }));
  app.get("/canvas/projects", (_req, res) => res.json({ ok: true, projects: [project] }));
  app.get("/canvas/projects/:id", (_req, res) => res.json({ ok: true, project }));
  app.get("/canvas/projects/:id/h3-context", (_req, res) => res.json({ ok: true, project }));
  app.get("/canvas/projects/:id/h3-node-summary", (_req, res) => res.json({ ok: true, project }));
  app.get("/canvas/projects/:id/production-context", (req, res) => res.json({ ok: true, projectId: req.params.id }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await once(server, "close"); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return `http://127.0.0.1:${address.port}`;
}

async function mockManyNodesBackend(t: import("node:test").TestContext, count: number, titleLength: number, onRead?: (path: string) => void, withPeer = false) {
  const app = express();
  app.use(express.json());
  const project = {
    id: "canvas-many", title: "多节点画布", revision: 7,
    nodes: Array.from({ length: count }, (_, index) => ({
      id: `node-${index}`, type: "text", title: `节点 ${index} ${"x".repeat(titleLength)}`,
      position: { x: index * 10, y: 0 }, width: 320, height: 240, metadata: { content: "不进入摘要" },
    })),
    connections: Array.from({ length: 488 }, (_, index) => ({
      id: `edge-${index}`, fromNodeId: `node-${index % count}`, toNodeId: `node-${(index + 1) % count}`,
    })),
  };
  const peer = { ...project, id: "canvas-peer", title: "另一个画布", nodes: [{ id: "peer-node", type: "text", title: "独有节点" }], connections: [] };
  app.post("/mcp/observability/events", (_req, res) => res.status(201).json({ ok: true }));
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
  app.get("/canvas/projects", (_req, res) => { onRead?.("list"); res.json({ ok: true, projects: withPeer ? [project, peer] : [project] }); });
  app.get("/canvas/projects/:id", (_req, res) => {
    onRead?.(_req.query.view === "index" ? "index" : "project");
    const chosen = _req.params.id === project.id ? project : withPeer && _req.params.id === peer.id ? peer : null;
    if (!chosen) return void res.status(404).json({ ok: false, error: "画布不存在" });
    res.json({ ok: true, project: _req.query.view === "index" ? indexFixture(chosen, _req.query.ifRevision) : chosen });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await once(server, "close"); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return `http://127.0.0.1:${address.port}`;
}

async function mockGenerationBackend(
  t: import("node:test").TestContext,
  options: { conflictOnOps?: boolean; runningTaskIds?: string[] } = {},
) {
  const app = express();
  app.use(express.json());
  app.post("/mcp/observability/events", (_req, res) => res.status(201).json({ ok: true }));
  let project: Record<string, unknown> = {
    id: "canvas-generate",
    title: "生成画布",
    revision: 0,
    updatedAt: "2026-09-17T00:00:00.000Z",
    nodes: [],
    connections: [],
  };
  let generationCommand: Record<string, unknown> | null = null;
  const mcpCommands = new Map<string, Record<string, unknown>>();
  let singleTaskRequests = 0;
  let bulkTaskRequests = 0;
  let aiConfigRequests = 0;
  let opsRequests = 0;
  const taskRecord = (id: string) => ({
    id,
    kind: "canvas-image",
    status: options.runningTaskIds?.includes(id) ? "running" : "succeeded",
    progress: options.runningTaskIds?.includes(id) ? 0.5 : 1,
    input: { projectId: "canvas-generate", nodeId: id === "task-generated" ? "image-generated" : `image-${id}` },
    params: { model: "test::default-image" },
    result: { media: [{ storageKey: id === "task-generated" ? "image:generated" : `image:${id}` }] },
    createdAt: "2026-09-17T00:00:00.000Z",
    updatedAt: "2026-09-17T00:00:01.000Z",
  });
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
  app.post("/mcp/commands/:operationId/check", (req, res) => {
    const command = mcpCommands.get(String(req.params.operationId));
    if (command && (command.tool !== req.body.tool || command.targetId !== req.body.targetId || command.projectId !== req.body.projectId)) return void res.status(409).json({ ok: false, code: "OPERATION_ID_REUSED", error: "operationId 已用于不同请求" });
    res.json({ ok: true, command: command || null });
  });
  app.post("/mcp/commands/:operationId/prepare", (req, res) => {
    const command = { ...req.body, status: "prepared" };
    mcpCommands.set(String(req.params.operationId), command);
    res.json({ ok: true, command });
  });
  app.get("/canvas/projects", (_req, res) => res.json({ ok: true, projects: [project] }));
  app.get("/canvas/projects/:id", (_req, res) => res.json({ ok: true, project }));
  app.get("/settings/ai-config", (_req, res) => {
    aiConfigRequests += 1;
    res.json({
      ok: true,
      config: {
        imageModel: "test::default-image",
        channels: [{ id: "test", models: [{ name: "default-image", capability: "image" }] }],
      },
    });
  });
  app.post("/canvas/projects/:id/ops", (req, res) => {
    opsRequests += 1;
    if (options.conflictOnOps) {
      res.status(409).json({ ok: false, code: "REVISION_CONFLICT", error: "revision conflict" });
      return;
    }
    const operations = Array.isArray(req.body.operations) ? req.body.operations : [];
    const nodes = [...(project.nodes as Array<Record<string, unknown>> || [])];
    const connections = [...(project.connections as Array<Record<string, unknown>> || [])];
    for (const operation of operations) {
      if (operation.type === "add_node") {
        nodes.push({
          id: operation.id,
          type: operation.nodeType,
          title: operation.title,
          position: operation.position,
          width: operation.width || 340,
          height: operation.height || 240,
          metadata: operation.metadata || {},
        });
      }
      if (operation.type === "connect_nodes") connections.push(operation);
    }
    project = { ...project, revision: 1, nodes, connections };
    res.json({ ok: true, project, revision: 1, operationResults: operations.map(() => ({ ok: true })) });
  });
  app.post("/canvas/generation", (req, res) => {
    generationCommand = req.body;
    res.status(201).json({ ok: true, taskId: "task-generated", executor: "direct", task: { id: "task-generated" } });
  });
  app.get("/tasks", (req, res) => {
    bulkTaskRequests += 1;
    const ids = typeof req.query.taskIds === "string"
      ? req.query.taskIds.split(",").map((id) => id.trim()).filter(Boolean)
      : [];
    res.json({ ok: true, tasks: ids.map(taskRecord) });
  });
  app.get("/tasks/:id", (req, res) => {
    singleTaskRequests += 1;
    res.json({
      ok: true,
      task: taskRecord(req.params.id),
      events: [],
    });
  });
  const assets = new Map<string, Record<string, unknown>>();
  app.get("/canvas/assets", (_req, res) => res.json({ ok: true, assets: [...assets.values()], folders: [] }));
  app.post("/canvas/assets", (req, res) => {
    assets.set(String(req.body.id), req.body as Record<string, unknown>);
    res.json({ ok: true, asset: req.body });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await once(server, "close");
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    generationCommand: () => generationCommand,
    project: () => project,
    opsRequestCount: () => opsRequests,
    taskRequestCounts: () => ({ single: singleTaskRequests, bulk: bulkTaskRequests }),
    aiConfigRequestCount: () => aiConfigRequests,
  };
}

async function mcpClient(t: import("node:test").TestContext, url: string) {
  const client = new Client({ name: "mcp-http-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  t.after(() => client.close());
  return client;
}

function textPayload(result: unknown) {
  const record = result && typeof result === "object" ? result as Record<string, unknown> : {};
  const content = Array.isArray(record.content) ? record.content[0] : null;
  assert.ok(content && typeof content === "object" && "type" in content && content.type === "text");
  assert.ok("text" in content && typeof content.text === "string");
  return JSON.parse(content.text);
}

test("production tools publish full operation schemas and forward read-only preflight requests", async t => {
  const app = express(); app.use(express.json());
  const calls: unknown[] = [];
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, plugins: [] }));
  app.get("/production/contract", (req, res) => res.json({ ok: true, contract: { runtimeId: req.query.runtimeId, operationType: req.query.operationType } }));
  app.post("/canvas/production/hash", (req, res) => res.json({ ok: true, hash: "a".repeat(64), source: req.body.source }));
  app.post(["/canvas/projects/:id/production/preflight", "/drama/episodes/:id/production/preflight"], (req, res) => {
    calls.push({ id: req.params.id, ...req.body });
    res.json({ ok: true, preflight: { valid: false, revision: 4, diagnostics: [{ code: "INVALID_SCHEMA", path: "request.ops.0.brief", severity: "error", message: "Expected string", example: { brief: "A complete authored brief." } }] } });
  });
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => server.close());
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const client = await mcpClient(t, `${await fixture(t, `http://127.0.0.1:${address.port}`)}?schema=full`);
  const { tools } = await client.listTools();
  for (const name of ["production_hash_source", "production_get_contract", "production_preflight", "production_preflight"]) assert.ok(tools.some(item => item.name === name));
  const hashSchema = tools.find(item => item.name === "production_hash_source")!.inputSchema;
  assert.deepEqual(hashSchema.required, ["source"]);
  const preflightSchema = tools.find(item => item.name === "production_preflight")!.inputSchema;
  assert.match(JSON.stringify(preflightSchema), /diagnostics/);
  assert.match(JSON.stringify(preflightSchema), /targets/);
  const hashed = textPayload(await client.callTool({ name: "production_hash_source", arguments: { source: { brief: "hash the full authored source" } } }));
  assert.equal(hashed.hash, "a".repeat(64));
  assert.deepEqual(hashed.source, { brief: "hash the full authored source" });
  for (const name of ["production_edit", "production_edit"]) {
    const schema = JSON.stringify(tools.find(item => item.name === name)?.inputSchema);
    assert.match(schema, /set_director_brief/); assert.match(schema, /committed/); assert.match(schema, /entity/);
  }
  const result = textPayload(await client.callTool({ name: "production_get_contract", arguments: { runtimeId: "pinned", operationType: "set_director_brief" } }));
  assert.equal(result.contract.runtimeId, "pinned");
  const request = { operationId: "op", expectedRevision: 4, ops: [{ type: "set_director_brief", brief: {} }] };
  for (const [name, owner] of [["production_preflight", { kind: "canvas", id: "canvas" }], ["production_preflight", { kind: "episode", id: "episode" }]] as const) {
    const response = textPayload(await client.callTool({ name, arguments: { ...owner, action: "edit", request } }));
    assert.equal(response.preflight.counts.diagnostics, 1);
    assert.equal(response.preflight.diagnostics, undefined);
    const detail = textPayload(await client.callTool({ name, arguments: { ...owner, action: "edit", request, view: "diagnostics" } }));
    assert.equal(detail.preflight.items[0].path, "request.ops.0.brief");
    assert.deepEqual(detail.preflight.items[0].example, { brief: "A complete authored brief." });
  }
  assert.equal(calls.length, 4);
});

test("production_initialize_from_current_demand submits one revisioned initialization op and reuses its receipt", async t => {
  const app = express(); app.use(express.json());
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, plugins: [] }));
  app.get("/drama/episodes/:id/production", (_req, res) => res.json({ ok: true, production: { revision: 6 } }));
  let received: unknown;
  let wrote = false;
  let posts = 0;
  app.post("/drama/episodes/:id/production/ops", (req, res) => { received = req.body; wrote = true; posts++; res.json({ ok: true, production: { revision: 7, draft: { director: { source: { version: 2 } } } } }); });
  app.get("/drama/episodes/:id/production/operations/:operationId/receipt", (_req, res) => res.json(wrote
    ? { ok: true, found: true, production: { revision: 7, draft: { director: { source: { version: 2 } } } } }
    : { ok: true, found: false }));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const client = await mcpClient(t, await fixture(t, `http://127.0.0.1:${address.port}`));
  const { tools } = await client.listTools();
  const tool = tools.find(item => item.name === "production_initialize_from_current_demand");
  assert.ok(tool);
  assert.deepEqual(tool.inputSchema.required, ["episodeId", "operationId"]);
  const result = textPayload(await client.callTool({ name: "production_initialize_from_current_demand", arguments: { episodeId: "episode-1", operationId: "start-draft-1" } }));
  assert.equal(result.production.revision, 7);
  assert.deepEqual(received, { operationId: "start-draft-1", expectedRevision: 6, ops: [{ type: "initialize_director_from_demand" }] });
  const replay = textPayload(await client.callTool({ name: "production_initialize_from_current_demand", arguments: { episodeId: "episode-1", operationId: "start-draft-1" } }));
  assert.equal(replay.revision, 7);
  assert.equal(posts, 1);
});

test("Retired MCP compile writers cannot call the retained Backend routes", async t => {
  const app = express(); app.use(express.json());
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
  let received: unknown;
  app.post(["/drama/episodes/:id/production/compile", "/drama/episodes/:id/production/apply-compilation"], (req, res) => { received = req.body; res.json({ ok: true, compilation: { status: "running" } }); });
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening"); t.after(() => server.close());
  const address = server.address(); assert.ok(address && typeof address !== "string");
  const client = await mcpClient(t, await fixture(t, `http://127.0.0.1:${address.port}`));
  for (const name of ["production_compile", "production_apply_compilation"]) {
    assert.ok(!(await client.listTools()).tools.some(tool => tool.name === name));
    const result = await client.callTool({ name, arguments: { kind: "episode", id: "episode", operationId: "compile-scene", expectedRevision: 4, preparedId: "prepared" } });
    assert.equal(result.isError, true);
  }
  assert.equal(received, undefined);
});

test("MCP HTTP returns 404 for an expired session so clients can reconnect", async (t) => {
  const url = await fixture(t);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-session-id": "expired-session",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
  });

  assert.equal(response.status, 404);
  assert.match(await response.text(), /session is no longer available/);
});

test("MCP HTTP keeps 400 for a non-initialize request without a session", async (t) => {
  const url = await fixture(t);
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
  });

  assert.equal(response.status, 400);
  assert.match(await response.text(), /No valid MCP session ID provided/);
});

test("MCP HTTP closes every transport and clears active sessions", async (t) => {
  let routes!: ReturnType<typeof registerBackendMcpHttpRoutes>;
  const backendUrl = await mockBackend(t);
  const url = await fixture(t, backendUrl, (value) => { routes = value; });
  const client = await mcpClient(t, url);
  assert.equal(routes.sessionCount(), 1);
  await routes.closeAll();
  assert.equal(routes.sessionCount(), 0);
  await client.close();
});

async function waitForSessionCount(routes: ReturnType<typeof registerBackendMcpHttpRoutes>, expected: number) {
  for (let attempt = 0; attempt < 100 && routes.sessionCount() !== expected; attempt++)
    await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(routes.sessionCount(), expected);
}

test("MCP HTTP reclaims idle sessions but keeps ones still within the idle window", async (t) => {
  let routes!: ReturnType<typeof registerBackendMcpHttpRoutes>;
  const url = await fixture(t, await mockBackend(t), (value) => { routes = value; });
  await mcpClient(t, url);
  assert.equal(routes.sessionCount(), 1);
  const now = Date.now();

  assert.equal(routes.sweepSessions(now + 60_000), 0, "未到空闲阈值的会话必须保留");
  assert.equal(routes.sessionCount(), 1);

  assert.equal(routes.sweepSessions(now + 31 * 60_000), 1, "超过空闲阈值应回收，避免泄漏常驻");
  await waitForSessionCount(routes, 0);
});

test("MCP HTTP closes the least recently used session when over the limit", async (t) => {
  let routes!: ReturnType<typeof registerBackendMcpHttpRoutes>;
  const url = await fixture(t, await mockBackend(t), (value) => { routes = value; });
  await mcpClient(t, url);
  await new Promise(resolve => setTimeout(resolve, 20));
  const newest = await mcpClient(t, url);
  assert.equal(routes.sessionCount(), 2);

  assert.equal(routes.sweepSessions(Date.now(), 1), 1, "超限时关闭最久未使用的会话");
  await waitForSessionCount(routes, 1);

  const result = await newest.callTool({ name: "canvas_inspect", arguments: {} });
  assert.notEqual(result.isError, true, "最近使用过的会话应保持可用");
});

test("canvas_inspect returns one actionable canvas context", async (t) => {
  const events: Array<Record<string, unknown>> = [];
  const backendUrl = await mockBackend(t, (event) => events.push(event));
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({ name: "canvas_inspect", arguments: {} });
  const payload = textPayload(result);

  assert.equal(payload.ready, true);
  assert.equal(payload.currentState.project.id, "canvas-1");
  assert.deepEqual(payload.selection.map((node: { id: string }) => node.id), ["image-1"]);
  assert.equal(payload.referenceCandidates[0].storageKey, "media/image-1.png");
  assert.equal("position" in payload.referenceCandidates[0], false, "候选列表复用 nodes 中的位置，不重复返回");
  assert.equal(payload.capabilities.find((item: { capability: string }) => item.capability === "image").available, true);
  assert.equal(typeof payload.traceId, "string");
  assert.deepEqual(events.map((event) => event.event), ["tool.started", "tool.succeeded"]);
  assert.equal(events[0].traceId, payload.traceId);
  assert.equal((events[0].inputSummary as Record<string, unknown>).textLength, 0);
  assert.equal(typeof (events[0].inputSummary as Record<string, unknown>).inputChars, "number");
  assert.equal(typeof (events[1].outputSummary as Record<string, unknown>).outputChars, "number");
});

test("collaboration tools share the common observability trace wrapper", async (t) => {
  const events: Array<Record<string, unknown>> = [];
  const backendUrl = await mockBackend(t, (event) => events.push(event));
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({
    name: "canvas_get_collaboration_state",
    arguments: { projectId: "canvas-1" },
  });
  const payload = textPayload(result);

  assert.equal(payload.projectId, "canvas-1");
  assert.equal(typeof payload.traceId, "string");
  assert.deepEqual(events.map((event) => event.event), ["tool.started", "tool.succeeded"]);
  assert.equal(events[0].tool, "canvas_get_collaboration_state");
  assert.equal(events[0].traceId, payload.traceId);
});

test("collaboration failures return the same structured error contract", async (t) => {
  const events: Array<Record<string, unknown>> = [];
  const backendUrl = await mockBackend(t, (event) => events.push(event));
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({
    name: "canvas_get_collaboration_state",
    arguments: { projectId: "missing-canvas" },
  });
  const payload = textPayload(result);

  assert.equal(result.isError, true);
  assert.equal(payload.error.code, "PROJECT_NOT_FOUND");
  assert.equal(typeof payload.traceId, "string");
  assert.deepEqual(events.map((event) => event.event), ["tool.started", "tool.failed"]);
  assert.equal(events[1].traceId, payload.traceId);
});

test("canvas_task_status defaults to the active canvas and suggests polling", async (t) => {
  const backendUrl = await mockBackend(t);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  await client.callTool({ name: "canvas_inspect", arguments: {} });
  const result = await client.callTool({ name: "canvas_task_status", arguments: {} });
  const payload = textPayload(result);

  assert.equal(payload.query.projectId, "canvas-1");
  assert.equal(payload.summary.byStatus.running, 1);
  assert.equal(payload.tasks[0].suggestedAction.tool, "canvas_wait_tasks");
  assert.deepEqual(payload.tasks[0].suggestedAction.input.taskIds, ["task-1"]);
});

test("H3 MCP 暂停态返回待确认 Clip，等待立即返回且确认命令复用父任务", async (t) => {
  const backendUrl = await mockBackend(t, undefined, true);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const status = textPayload(await client.callTool({ name: "canvas_task_status", arguments: { taskId: "h3-parent" } }));
  assert.equal(status.tasks[0].status, "awaiting_confirmation");
  assert.equal(status.tasks[0].confirmation.pending[0].segmentId, "clip-1");
  assert.equal(status.tasks[0].suggestedAction.tool, "canvas_h3_confirmation");
  const wait = textPayload(await client.callTool({ name: "canvas_wait_tasks", arguments: { taskIds: ["h3-parent"], timeoutMs: 1000 } }));
  assert.equal(wait.timedOut, false);
  assert.equal(wait.summary.needsAction, 1);
  assert.equal(wait.summary.workflowComplete, 0);
  assert.equal(wait.next.tool, "canvas_h3_confirmation");
  const decision = textPayload(await client.callTool({ name: "canvas_h3_confirmation", arguments: { taskId: "h3-parent", segmentId: "clip-1", expectedRevision: 2, action: "keep_first_pass" } }));
  assert.equal(decision.task.taskId, "h3-parent");
  assert.equal(decision.task.status, "running");
});

test("canvas_task_status with taskId ignores unrelated project and node filters", async (t) => {
  const backendUrl = await mockBackend(t);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({
    name: "canvas_task_status",
    arguments: { taskId: "task-1", projectId: "wrong-project", nodeId: "missing-node" },
  });
  const payload = textPayload(result);

  assert.equal(payload.summary.total, 1);
  assert.equal(payload.tasks[0].taskId, "task-1");
});

test("选区默认摘要读取，完整节点通过 canvas_get_state 定向读取", async (t) => {
  const events: Array<Record<string, unknown>> = [];
  const backendUrl = await mockOversizedBackend(t, (event) => events.push(event));
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({ name: "canvas_get_selection", arguments: { projectId: "canvas-oversized" } });
  const payload = textPayload(result);

  assert.notEqual(result.isError, true, "默认摘要不应受选中节点正文大小影响");
  assert.equal(payload.nodeCount, 1);
  assert.equal(payload.nodes[0].id, "node-huge");
  assert.equal("metadata" in payload.nodes[0], false);
  assert.equal(payload.nextRead.tool, "canvas_get_state");
  assert.deepEqual(events.map((event) => event.event), ["tool.started", "tool.succeeded"]);
});

test("assets_list 默认读取摘要并分页，完整媒体通过 assets_get 定向读取", async (t) => {
  const backendUrl = await mockOversizedBackend(t);
  const client = await mcpClient(t, await fixture(t, backendUrl));

  const summary = await client.callTool({ name: "assets_list", arguments: {} });
  assert.notEqual(summary.isError, true, `摘要页不应超限: ${JSON.stringify(textPayload(summary)).slice(0, 200)}`);
  const summaryBody = textPayload(summary);
  assert.equal(summaryBody.total, 60);
  assert.equal(summaryBody.page, 1);
  assert.equal(summaryBody.pageSize, 20);
  assert.equal((summaryBody.items as unknown[]).length, 20);
  assert.ok(!JSON.stringify(summaryBody).includes("data:image"), "摘要不得返回内联媒体正文");
  assert.equal((summaryBody.items as Array<Record<string, unknown>>)[0].hasContent, false);

  // 分页与 keyword 过滤：声明过的参数必须真正生效
  const paged = await client.callTool({ name: "assets_list", arguments: { pageSize: 5, page: 1 } });
  assert.notEqual(paged.isError, true);
  const pagedBody = textPayload(paged);
  assert.equal(pagedBody.total, 60, "total 应是过滤后的总数");
  assert.equal(pagedBody.pageSize, 5);
  assert.equal((pagedBody.items as unknown[]).length, 5, "应只返回 pageSize 条");
  // 内联媒体必须被替换成占位符，而不是原始 base64
  const firstItem = (pagedBody.items as Array<Record<string, unknown>>)[0];
  assert.equal(firstItem.coverUrl, "[inline-media:image/png]", "内联 coverUrl 应被剥离");

  const searched = await client.callTool({ name: "assets_list", arguments: { keyword: "霓虹猫耳", pageSize: 5 } });
  assert.notEqual(searched.isError, true);
  const searchedBody = textPayload(searched);
  assert.equal(searchedBody.total, 1, "keyword 应真正过滤（此前被静默忽略）");
  assert.equal((searchedBody.items as Array<Record<string, unknown>>)[0].title, "霓虹猫耳少女");
});

test("direct canvas tools return recoverable structured errors", async (t) => {
  const backendUrl = await mockBackend(t);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({
    name: "canvas_get_state",
    arguments: { projectId: "missing-canvas" },
  });
  const payload = textPayload(result);

  assert.equal(result.isError, true);
  assert.equal(payload.error.code, "PROJECT_NOT_FOUND");
  assert.equal(payload.error.recoverable, true);
  assert.equal(payload.currentState.requestedProjectId, "missing-canvas");
  assert.equal(payload.suggestedAction.tool, "canvas_list_projects");
});

test("existing-node tools reject stale node IDs before submitting operations", async (t) => {
  const backend = await mockGenerationBackend(t);
  const client = await mcpClient(t, await fixture(t, backend.url));
  const result = await client.callTool({
    name: "canvas_update_node",
    arguments: {
      projectId: "canvas-generate",
      id: "stale-node",
      patch: { title: "不应写入" },
    },
  });
  const payload = textPayload(result);

  assert.equal(result.isError, true);
  assert.equal(payload.error.code, "NODE_NOT_FOUND");
  assert.deepEqual(payload.errorContext.preflight.missingNodeIds, ["stale-node"]);
  assert.deepEqual(payload.errorContext.preflight.nodes, []);
  assert.equal(payload.suggestedAction.tool, "canvas_get_state");
  assert.equal(backend.opsRequestCount(), 0);
});

test("revision conflicts are returned without automatic replay", async (t) => {
  const backend = await mockGenerationBackend(t, { conflictOnOps: true });
  const client = await mcpClient(t, await fixture(t, backend.url));
  const result = await client.callTool({
    name: "canvas_apply_ops",
    arguments: {
      projectId: "canvas-generate",
      operationId: "apply-conflict-test",
      expectedRevision: 0,
      ops: [{ type: "add_node", id: "new-node", nodeType: "config", title: "保留冲突", metadata: { smart: true, generationMode: "image" } }],
    },
  });
  const payload = textPayload(result);

  assert.equal(result.isError, true);
  assert.equal(payload.error.code, "REVISION_CONFLICT");
  assert.equal(payload.suggestedAction.tool, "canvas_get_state");
  assert.equal(backend.opsRequestCount(), 1);
  assert.equal((backend.project().nodes as Array<unknown>).length, 0);
});

test("canvas_generate_image resolves the configured default model and returns the next wait call", async (t) => {
  const backend = await mockGenerationBackend(t);
  const client = await mcpClient(t, await fixture(t, backend.url));
  const result = await client.callTool({
    name: "canvas_generate_image",
    arguments: { prompt: "一只纸雕风格的白鹤" },
  });
  const payload = textPayload(result);

  assert.equal(payload.ok, true);
  assert.equal("state" in payload, false);
  assert.equal(payload.directTasks[0].taskId, "task-generated");
  assert.equal(payload.next.tool, "canvas_wait_tasks");
  assert.deepEqual(payload.next.input.taskIds, ["task-generated"]);
  assert.equal(backend.generationCommand()?.model, "test::default-image");
  const nodes = backend.project().nodes as Array<Record<string, unknown>>;
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].type, "config");
  assert.equal((nodes[0].metadata as Record<string, unknown>).smart, true);
});

test("canvas_generate_image_batch submits keyed items in one MCP call", async (t) => {
  const backend = await mockGenerationBackend(t);
  const client = await mcpClient(t, await fixture(t, backend.url));
  const result = await client.callTool({
    name: "canvas_generate_image_batch",
    arguments: {
      projectId: "canvas-generate",
      items: [
        { key: "scene-a", prompt: "雪院入口", title: "场景 A" },
        { key: "scene-b", prompt: "雪院回廊", title: "场景 B" },
      ],
    },
  });
  const payload = textPayload(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.count, 2);
  assert.deepEqual(payload.items.map((item: { key: string }) => item.key), ["scene-a", "scene-b"]);
  assert.equal(payload.items[0].directTasks[0].taskId, "task-generated");
  assert.deepEqual(payload.taskIds, ["task-generated"]);
  const nodes = backend.project().nodes as Array<Record<string, unknown>>;
  assert.equal(nodes.filter((node) => node.type === "text").length, 0);
  assert.equal(nodes.length, 2);
  assert.ok(nodes.every((node) => node.type === "config" && (node.metadata as Record<string, unknown>).smart === true));
});

test("canvas_generate_image_batch resolves the default model once per batch", async (t) => {
  const backend = await mockGenerationBackend(t);
  const client = await mcpClient(t, await fixture(t, backend.url));
  const result = await client.callTool({
    name: "canvas_generate_image_batch",
    arguments: {
      projectId: "canvas-generate",
      items: [
        { key: "scene-a", prompt: "雪院入口" },
        { key: "scene-b", prompt: "雪院回廊" },
        { key: "scene-c", prompt: "书房门口" },
      ],
    },
  });
  const payload = textPayload(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.count, 3);
  assert.equal(backend.aiConfigRequestCount(), 1);
});

test("canvas_wait_tasks returns terminal task output in taskId order", async (t) => {
  const backend = await mockGenerationBackend(t);
  const client = await mcpClient(t, await fixture(t, backend.url));
  const result = await client.callTool({
    name: "canvas_wait_tasks",
    arguments: { taskIds: ["task-generated"], pollMs: 250 },
  });
  const payload = textPayload(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.timedOut, false);
  assert.equal(payload.summary.complete, 1);
  assert.equal(payload.tasks[0].taskId, "task-generated");
  assert.equal(payload.tasks[0].outputs[0].storageKey, "image:generated");
});

test("canvas_wait_tasks polls all taskIds through one bulk request per round", async (t) => {
  const backend = await mockGenerationBackend(t);
  const client = await mcpClient(t, await fixture(t, backend.url));
  const result = await client.callTool({
    name: "canvas_wait_tasks",
    arguments: { taskIds: ["task-a", "task-b", "task-c"], pollMs: 250 },
  });
  const payload = textPayload(result);

  assert.equal(payload.ok, true);
  assert.equal(payload.timedOut, false);
  assert.equal(payload.pollCount, 1);
  assert.equal(payload.summary.total, 3);
  assert.equal(payload.summary.complete, 3);
  assert.deepEqual(payload.tasks.map((task: { taskId: string }) => task.taskId), ["task-a", "task-b", "task-c"]);
  assert.deepEqual(backend.taskRequestCounts(), { single: 0, bulk: 1 });
});

test("canvas_wait_tasks 超时只返回原任务继续等待入口，不创建新任务", async (t) => {
  const backend = await mockGenerationBackend(t, { runningTaskIds: ["task-1"] });
  const client = await mcpClient(t, await fixture(t, backend.url));
  const result = await client.callTool({ name: "canvas_wait_tasks", arguments: { taskIds: ["task-1"], timeoutMs: 1000, pollMs: 250 } });
  const payload = textPayload(result);
  assert.equal(payload.timedOut, true);
  assert.deepEqual(payload.pendingTaskIds, ["task-1"]);
  assert.deepEqual(payload.next.input.taskIds, ["task-1"]);
  assert.equal(payload.tasks[0].taskId, "task-1");
});

test("assets_upsert_batch requires a stable operationId", async (t) => {
  const backend = await mockGenerationBackend(t);
  const client = await mcpClient(t, await fixture(t, backend.url));
  const result = await client.callTool({
    name: "assets_upsert_batch",
    arguments: {
      operationId: "",
      items: [
        {
          id: "asset-scene-1",
          kind: "scene",
          title: "雪院入口",
          data: { image: { storageKey: "image:scene-1" }, colorCard: { storageKey: "image:card-1" } },
        },
      ],
    },
  });
  assert.equal(result.isError, true);
  const errorText = String((result as any).content?.[0]?.text || "");
  assert.match(errorText, /operationId/, "SDK input validation must explain the required stable operationId");
});

test("canvas_get_state 默认回完整节点目录，而不是布局和 metadata", async (t) => {
  const backendUrl = await mockBackend(t);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-1" } });
  const payload = textPayload(result);

  assert.notEqual(result.isError, true, "默认摘要不应报错");
  assert.ok(Array.isArray(payload.nodes), "应有 nodes 数组");
  assert.equal(typeof payload.totalNodes, "number", "应报告总数");
  assert.equal(payload.totalNodes, 2);
  assert.equal(payload.truncated, false);
  assert.equal(payload.connectionCount, 0);
  assert.equal("connections" in payload, false);
  assert.deepEqual(Object.keys(payload.nodes[0]).sort(), ["id", "title", "type"]);
  assert.equal(payload.nodes[1].generationMode, "image");
  for (const node of payload.nodes as Array<Record<string, unknown>>) {
    assert.ok(!("metadata" in node), "摘要节点不得携带完整 metadata");
  }
  assert.equal(JSON.stringify(payload).includes("generationSnapshot"), false);
});

test("canvas_get_state 默认按 100 项分页返回目录，graph 返回布局和相关连线", async (t) => {
  const reads: string[] = [];
  const backendUrl = await mockManyNodesBackend(t, 449, 12, (path) => reads.push(path));
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-many" } });
  const payload = textPayload(result);
  assert.notEqual(result.isError, true);
  assert.equal(payload.nodes.length, 100);
  assert.equal(payload.connectionCount, 488);
  assert.equal("connections" in payload, false);
  assert.equal(payload.truncated, true);
  assert.equal(payload.nextNodeOffset, 100);
  const graph = textPayload(await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-many", view: "graph" } }));
  assert.ok(graph.connections.length > 0 && graph.connections.length < 488);
  assert.equal(graph.nodes[0].position.x, 0);
  assert.equal(typeof graph.nodes[0].width, "number");
  assert.ok(Buffer.byteLength(JSON.stringify(payload), "utf8") < Buffer.byteLength(JSON.stringify(graph), "utf8"));
  assert.deepEqual(reads, ["index", "project"], "指定画布不应读取完整项目列表");
  const limited = textPayload(await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-many", nodeLimit: 200 } }));
  assert.equal(limited.nodes.length, 200);
  assert.equal(limited.nextNodeOffset, 200);
  assert.equal("connectionsTruncated" in limited, false);
  const next = textPayload(await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-many", nodeOffset: 200, nodeLimit: 200 } }));
  assert.equal(next.nodes.length, 200);
  assert.equal(next.nextNodeOffset, 400);
  const graphPage = textPayload(await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-many", view: "graph", nodeLimit: 200 } }));
  assert.equal(graphPage.nodes.length, 200);
  assert.equal(graphPage.connectionsTruncated, true);
  assert.equal(graphPage.nextNodeOffset, 200);
});

test("canvas_get_state 条件读取只在指定项目 revision 相同时省略目录", async (t) => {
  const backendUrl = await mockBackend(t);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const same = textPayload(await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-1", ifRevision: 3 } }));
  assert.equal(same.id, "canvas-1");
  assert.equal(same.revision, 3);
  assert.equal(same.unchanged, true);
  assert.equal("nodes" in same, false);
  const changed = textPayload(await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-1", ifRevision: 2 } }));
  assert.equal(changed.nodes.length, 2);
  assert.equal("unchanged" in changed, false);
  const invalid = await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-1", ifRevision: 3, nodeLimit: 1 } });
  assert.equal(invalid.isError, true);
  const missing = await client.callTool({ name: "canvas_get_state", arguments: { projectId: "missing-canvas", ifRevision: 3 } });
  assert.equal(missing.isError, true);
});

test("相同 revision 的两个画布仍按 projectId 分别读取目录", async (t) => {
  const backendUrl = await mockManyNodesBackend(t, 1, 4, undefined, true);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const first = textPayload(await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-many" } }));
  const peer = textPayload(await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-peer" } }));
  assert.equal(first.revision, peer.revision);
  assert.deepEqual(first.nodes.map((node: { id: string }) => node.id), ["node-0"]);
  assert.deepEqual(peer.nodes.map((node: { id: string }) => node.id), ["peer-node"]);
  const unchanged = textPayload(await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-peer", ifRevision: peer.revision } }));
  assert.equal(unchanged.id, "canvas-peer");
  assert.equal(unchanged.unchanged, true);
});

test("canvas_get_state 在 tools/list 中声明按需读取参数", async (t) => {
  const backendUrl = await mockBackend(t);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const listed = await client.listTools();
  const state = listed.tools.find((tool) => tool.name === "canvas_get_state");
  assert.ok(state);
  const properties = state.inputSchema.properties as Record<string, { description?: string; enum?: string[] }>;
  assert.deepEqual(properties.view.enum, ["index", "graph"]);
  assert.match(String(properties.ifRevision.description), /revision/);
  for (const name of ["production_get_readiness", "production_get_readiness", "production_start_run", "production_start_run", "production_get_batch", "production_get_batch", "production_pause_run", "production_pause_run", "production_resume_run", "production_resume_run"]) {
    assert.ok(listed.tools.some(tool => tool.name === name), `${name} should be in the native MCP catalog`);
  }
  const start = listed.tools.find(tool => tool.name === "production_start_run");
  assert.ok(start);
  const runProperties = start.inputSchema.properties as Record<string, unknown>;
  assert.ok(runProperties.runId && runProperties.idempotencyKey && runProperties.expectedRevision && runProperties.targets);
});

test("canvas_get_state 超过输出上限时自动分页并可取完全部节点", async (t) => {
  const backendUrl = await mockManyNodesBackend(t, 1200, 700);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const ids: string[] = [];
  let nodeOffset = 0;
  for (let page = 0; page < 20; page++) {
    const result = await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-many", nodeOffset } });
    const payload = textPayload(result);
    assert.notEqual(result.isError, true);
    assert.equal(payload.nodeOffset, nodeOffset);
    assert.ok(payload.nodes.length > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(payload), "utf8") <= 512 * 1024);
    ids.push(...payload.nodes.map((node: { id: string }) => node.id));
    if (payload.nextNodeOffset == null) break;
    assert.equal(payload.truncated, true);
    assert.ok(payload.nextNodeOffset > nodeOffset);
    nodeOffset = payload.nextNodeOffset;
  }
  assert.equal(ids.length, 1200);
  assert.equal(new Set(ids).size, 1200);
});

test("超长节点标题的目录项返回可识别的截断标记", async (t) => {
  const backendUrl = await mockManyNodesBackend(t, 1, 600 * 1024);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-many" } });
  const payload = textPayload(result);
  assert.notEqual(result.isError, true);
  assert.equal(payload.nodes[0].titleTruncated, true);
  assert.equal(payload.nodes[0].titleLength, "节点 0 ".length + 600 * 1024);
});

test("canvas_get_state 显式传 nodeIds 时回完整节点", async (t) => {
  const backendUrl = await mockBackend(t);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-1", nodeIds: ["image-1"] } });
  const payload = textPayload(result);
  const nodes = payload.nodes as Array<Record<string, unknown>>;

  assert.equal(nodes.length, 1, "只应回请求的节点");
  assert.equal(nodes[0].id, "image-1");
  assert.equal((nodes[0].metadata as Record<string, unknown>).storageKey, "media/image-1.png", "显式索取时应回完整 metadata");
});

test("canvas_get_state 显式节点过大时退回摘要，不报 OUTPUT_TOO_LARGE", async (t) => {
  const events: Array<Record<string, unknown>> = [];
  const backendUrl = await mockOversizedBackend(t, (event) => events.push(event));
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({ name: "canvas_get_state", arguments: { projectId: "canvas-oversized", nodeIds: ["node-huge"] } });
  const payload = textPayload(result);

  assert.notEqual(result.isError, true);
  assert.equal(payload.metadataTruncated, true);
  assert.equal(payload.nodes[0].id, "node-huge");
  assert.equal("metadata" in payload.nodes[0], false);
  assert.deepEqual(events.map((event) => event.event), ["tool.started", "tool.succeeded"]);
});

test("H3 Clip ID 失效时建议重读当前 Clip 索引", async (t) => {
  const backendUrl = await mockH3ReadBackend(t);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const missing = await client.callTool({ name: "h3_get_clip", arguments: { projectId: "h3-project", nodeId: "h3-1", segmentId: "old-clip" } });
  const error = textPayload(missing);
  assert.equal(missing.isError, true);
  assert.equal(error.error.code, "SEGMENT_NOT_FOUND");
  assert.equal(error.error.recoverable, true);
  assert.deepEqual(error.suggestedAction, { tool: "h3_get_node", input: { projectId: "h3-project", nodeId: "h3-1" } });
  const node = textPayload(await client.callTool({ name: error.suggestedAction.tool, arguments: error.suggestedAction.input }));
  assert.deepEqual(node.segments.map((segment: { id: string }) => segment.id), ["clip-1"]);

  const unlocated = await client.callTool({ name: "h3_get_clip", arguments: { projectId: "h3-project", segmentId: "old-clip" } });
  assert.equal(unlocated.isError, true);
  const { error: lookupError, suggestedAction } = textPayload(unlocated);
  assert.equal(lookupError.code, "SEGMENT_NOT_FOUND");
  assert.deepEqual(suggestedAction, { tool: "production_get_canvas_context", input: { projectId: "h3-project" } });
  const context = textPayload(await client.callTool({ name: suggestedAction.tool, arguments: suggestedAction.input }));
  assert.equal(context.projectId, "h3-project");
});

test("canvas_get_state 指定节点只返回相关连线", async (t) => {
  const backendUrl = await mockH3ReadBackend(t);
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const scoped = textPayload(await client.callTool({ name: "canvas_get_state", arguments: { projectId: "h3-project", nodeIds: ["h3-1"] } }));
  assert.deepEqual(scoped.connections.map((edge: { id: string }) => edge.id), ["edge-1"]);
  assert.equal(scoped.connectionCount, 2, "项目总连线数仍可见");
  const all = textPayload(await client.callTool({ name: "canvas_get_state", arguments: { projectId: "h3-project", view: "graph" } }));
  assert.deepEqual(all.connections.map((edge: { id: string }) => edge.id), ["edge-1", "edge-2"]);
});


// 模拟一个"业务失败但协议层成功"的 Backend 响应：ok:false + 顶层 message，没有 error 字段。
// canvas_validate_generation 之前就返回这种体，于是真实预检原因在观测里被替换成
// "MCP 工具执行失败"。
async function mockBusinessFailureBackend(t: import("node:test").TestContext, onMcpEvent?: (event: Record<string, unknown>) => void) {
  const app = express();
  app.use(express.json());
  app.post("/mcp/observability/events", (req, res) => {
    onMcpEvent?.(req.body as Record<string, unknown>);
    res.status(201).json({ ok: true });
  });
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
  const reason = "预检阻断：提示词引用了不存在的 Picture 3";
  // 协同工具走通用观测包装；让它读一个 ok:false + 顶层 message 的画布响应。
  app.get("/canvas/projects/:id/collaboration", (_req, res) => res.json({ ok: false, message: reason }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await once(server, "close");
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return `http://127.0.0.1:${address.port}`;
}

// 回归：`ok:false` 但没有 `error` 字段的业务失败体，此前只会被记成
// "MCP 工具执行失败"，真实原因（这里是预检阻断原因）彻底丢失。
test("业务失败体只有 ok:false 和 message 时，观测事件保留真实原因", async (t) => {
  const events: Array<Record<string, unknown>> = [];
  const backendUrl = await mockBusinessFailureBackend(t, (event) => events.push(event));
  const client = await mcpClient(t, await fixture(t, backendUrl));
  const result = await client.callTool({
    name: "canvas_get_collaboration_state",
    arguments: { projectId: "canvas-1" },
  });
  const payload = textPayload(result);

  const failed = events.filter((event) => event.event === "tool.failed");
  assert.equal(failed.length, 1, "应记为一次工具失败");
  assert.equal(
    (failed[0].outputSummary as Record<string, unknown>).message,
    "预检阻断：提示词引用了不存在的 Picture 3",
    "观测事件必须保留真实失败原因，而不是 MCP 工具执行失败",
  );
  assert.notEqual(payload.error?.message, "MCP 工具执行失败", "返回给调用方的错误也必须带真实原因");
});

test("drama episode MCP forwards separate synopsis and fullPlot fields", async (t) => {
  const backend = express();
  backend.use(express.json());
  backend.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
  backend.post("/mcp/observability/events", (_req, res) => res.status(201).json({ ok: true }));
  const db = new BackendDatabase(":memory:");
  t.after(() => db.close());
  db.upsertCanvasFolder({ id: "drama-1", name: "分集测试", isDrama: true, createdAt: "2026-01-01" });
  db.createCanvasProject({ id: "canvas-1", title: "分集画布", revision: 0, nodes: [], connections: [] });
  registerDramaManagementHttpRoutes(backend, { db, stores: createStores(db), events: new BackendEventBus(), renameEpisodeTitle: undefined });
  const server = backend.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await once(server, "close"); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = await mcpClient(t, await fixture(t, `http://127.0.0.1:${address.port}`));
  const fullPlot = "从开场到结尾的完整剧情。".repeat(100);
  const created = textPayload(await client.callTool({
    name: "drama_create_episode",
    arguments: { dramaId: "drama-1", episodeNumber: 1, synopsis: "一集梗概", fullPlot, canvasId: "canvas-1" },
  }));
  assert.equal(created.ok, true);
  const episodeId = created.episode.id;
  assert.ok(episodeId);
  const nextRead = { tool: "drama_get_episode", input: { episodeId, view: "summary" } };
  assert.deepEqual(created.nextRead, nextRead);
  assert.equal(created.episode.synopsis, "一集梗概");
  assert.equal(JSON.stringify(created).includes(fullPlot), false);
  assert.equal(Object.hasOwn(created.episode, "fullPlot"), false);

  async function verifyReads(synopsis: string, plot: string) {
    const summary = textPayload(await client.callTool({ name: nextRead.tool, arguments: nextRead.input }));
    assert.equal(summary.episode.synopsis, synopsis);
    assert.equal(Object.hasOwn(summary.episode, "fullPlot"), false);
    const full = textPayload(await client.callTool({ name: nextRead.tool, arguments: { episodeId, view: "full" } }));
    assert.equal(full.fullPlotChunk.text, plot);
    assert.equal(full.fullPlotChunk.nextCursor, null);
  }
  await verifyReads("一集梗概", fullPlot);

  const updated = textPayload(await client.callTool({
    name: "drama_update_episode", arguments: { episodeId, synopsis: "新版梗概", fullPlot: "新版完整剧情" },
  }));
  assert.equal(updated.episode.id, episodeId);
  assert.deepEqual(updated.updatedFields, ["synopsis", "fullPlot"]);
  assert.deepEqual(updated.nextRead, nextRead);
  assert.equal(Object.hasOwn(updated.episode, "fullPlot"), false);
  await verifyReads("新版梗概", "新版完整剧情");
});

test("unmapped 4xx input failures map to readable codes instead of CANVAS_TOOL_FAILED", async t => {
  const app = express(); app.use(express.json());
  app.post("/mcp/observability/events", (_req, res) => res.status(201).json({ ok: true }));
  app.get("/plugins/mcp", (_req, res) => res.json({ ok: true, declarations: [] }));
  // 不存在的分集 → EPISODE_NOT_FOUND（此前这类 404 落到 CANVAS_TOOL_FAILED）。
  app.get("/drama/episodes/:id/production", (req, res) => {
    if (req.params.id !== "exists") res.status(404).json({ ok: false, error: "分集不存在" });
    else res.json({ ok: true, production: { revision: 1, draft: { director: {} } } });
  });
  // 分块读取没选到合法产物 → ARTIFACT_NOT_FOUND。
  app.get("/canvas/projects/:id/production", (req, res) => {
    if (String(req.query.targetIds ?? "") === "SEG-bad") res.status(400).json({ ok: false, error: "分块读取必须选定一个产物" });
    else res.json({ ok: true, production: { revision: 1, draft: {} }, artifacts: [] });
  });
  app.get("/production/contract", (req, res) => {
    res.json({ ok: true, contract: { moduleId: typeof req.query.moduleId === "string" ? req.query.moduleId : null } });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.close(); await once(server, "close"); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const client = await mcpClient(t, await fixture(t, `http://127.0.0.1:${address.port}`));

  const episode = textPayload(await client.callTool({ name: "production_get", arguments: { kind: "episode", id: "ghost-ep", snapshot: "draft" } }));
  assert.equal(episode.error.code, "EPISODE_NOT_FOUND");
  assert.equal(episode.error.recoverable, true);
  assert.equal(episode.suggestedAction.tool, "drama_list_episodes");

  const artifact = textPayload(await client.callTool({ name: "production_get_artifact", arguments: { kind: "canvas", id: "canvas-1", snapshot: "draft", targetId: "SEG-bad", chunkBytes: 65536 } }));
  assert.equal(artifact.error.code, "ARTIFACT_NOT_FOUND");
  assert.equal(artifact.error.recoverable, true);
  assert.equal(artifact.suggestedAction.tool, "production_get_artifact_index");

  const contract = textPayload(await client.callTool({ name: "production_get_contract", arguments: {} }));
  assert.equal(contract.contract.moduleId, null, "省略范围参数时应返回轻量查询指南");
});
